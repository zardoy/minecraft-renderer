/**
 * The far land on the GPU: finds the faces of the picked tiles that can be seen (compute) and draws them.
 *
 * Nothing is stored per face. A column is a box, of which at most three faces can be seen: the top from above, and one side per axis,
 * where the next column towards the camera is lower. The crown of a tree is a second box that hangs above it, seen from above or from
 * below. The cull writes the faces into the visible list, one integer each: `tile << 12 | cell << 4 | crown << 3 | face`, `tile` being the
 * place in `FarLandTiles.records` and `face` numbered as for the blocks.
 */

import * as THREE from 'three/webgpu'
import {
  Fn,
  If,
  Loop,
  atomicAdd,
  cameraProjectionMatrix,
  clamp,
  float,
  floor,
  fract,
  fwidth,
  hash,
  instanceIndex,
  int,
  length,
  localId,
  max,
  mix,
  modelViewMatrix,
  select,
  smoothstep,
  step,
  uint,
  uniform,
  uvec2,
  vec2,
  vec3,
  vec4,
  vertexIndex,
  workgroupBarrier,
  workgroupId
} from 'three/tsl'

import type { BlockEffectsGPU } from '../blockEffectsGPU'
import { ARGS_LENGTH, ARG_COUNTER, DRAW_CHUNK_QUADS, VISIBLE_SENTINEL, behindPyramid, type CullUniforms } from '../cullCompute'
import type { DepthPyramid } from '../depthPyramid'
import { colorGrade } from '../shaders/blockEffectsNode'
import { farWaterSurface, waterSurface } from '../shaders/waterNode'
import { applyLightmapTsl, sideShadingTsl, type CubeBlockUniforms } from '../shaders/cubeBlockNode'
import { fogDistanceTsl } from '../shaders/fogNode'
import { node, storageTyped, workgroupArrayTyped } from '../shaders/tslCompat'
import { CROWN_LEVELS, DROP_SHIFT, SOIL_BIT, TOP_BIAS, TOP_MASK, WATER_BIT } from './farLandCells'
import { Beyond, RING_TILES, TILES_PER_LEVEL, TILE_CELLS, TOTAL_CELLS, TOTAL_CROWNS, VOID_WALL } from './farLandTiles'

/** Of all water out here, in blocks: about that of a river, the data does not have it. */
const WATER_DEPTH = 8
/** How far the surface of water is below the top of its block. */
const WATER_DROP = 1 - 8 / 9
/** Moves the far land back a little: where it lies in a real face (while a chunk fades in), the real one is in front. */
const DEPTH_PUSH = 1 - 1 / 2048

/** The grain of near land is gone at the end of it, this part of the way before it is full. */
const DETAIL_FROM = 0.7
/** How much brighter or darker the pixels, the 4 x 4 pixel spots and the cells get, so that near land does not look flat. */
const GRAIN = { pixel: 0.1, spot: 0.07, cell: 0.04 }
/** Water has less of it, and none when it is not the texture of the game. */
const WATER_GRAIN = 0.35

/**
 * Walls next to real chunks go down to the bottom of the world and are seen through caves that end there: from the first to the second
 * depth (blocks) they turn into stone in the dark.
 */
const UNDERGROUND = { from: 4, to: 14, light: 0.3 }

/** A wall below grass (blocks from its top): a strip of grass like on the side of the block, then dirt, then stone. */
const SOIL = { grass: 0.2, dirt: 4 }

const FACE = { up: 0, down: 1, east: 2, west: 3, south: 4, north: 5 }

/** Where the parts of an entry of the visible list begin. */
const CROWN_BIT = 3
const CELL_SHIFT = 4
const TILE_SHIFT = 12

export type FarLandResources = {
  /** uvec2 per cell, see `farLandCells.ts`. */
  cells: THREE.StorageBufferAttribute
  /** The same for the crowns above them, without those of the coarsest level. */
  crowns: THREE.StorageBufferAttribute
  /** ivec4 x 2 per tile, see `TILE_RECORD`. */
  tiles: THREE.StorageBufferAttribute
  visible: THREE.StorageBufferAttribute
}

/** The buffers every shader here reads. Made once per shader: each `storage` node takes one of the few bindings a shader has (8 on phones). */
type Land = { cells: any; crowns: any; tiles: any }

const landOf = (res: FarLandResources): Land => ({
  cells: storageTyped(res.cells, 'uvec2', TOTAL_CELLS).toReadOnly(),
  crowns: storageTyped(res.crowns, 'uvec2', TOTAL_CROWNS).toReadOnly(),
  tiles: storageTyped(res.tiles, 'ivec4', res.tiles.count).toReadOnly()
})

export type FarLandUniforms = ReturnType<typeof createFarLandUniforms>

export const createFarLandUniforms = () => ({
  /** Where the walls end. */
  worldMinY: uniform(0),
  /** What is in walls below grass. */
  dirt: uniform(new THREE.Color(0.525, 0.38, 0.265)),
  stone: uniform(new THREE.Color(0.49, 0.49, 0.49)),
  /** Up to here (blocks) near land has a grain like real blocks. */
  detailUntil: uniform(256)
})

type Tile = { x: any; z: any; level: any; maxTop: any; mask: any; edges: any; low: any }

function readTile({ tiles }: Land, index: any): Tile {
  const a = tiles.element(index.mul(uint(2))).toVar()
  const b = tiles.element(index.mul(uint(2)).add(uint(1))).toVar()
  return { x: a.x, z: a.y, level: uint(a.z).toVar(), maxTop: a.w, mask: uint(b.x), edges: uint(b.y), low: b.z }
}

/** Chunks have their cells next to each other: from the place in a tile to x and z, 0..15. */
function cellPlace(cell: any, level: any): { x: any; z: any } {
  const bits = node(uint(4).sub(level)).toVar()
  const one = uint(1)
  const inChunk = node(cell.bitAnd(node(one.shiftLeft(bits.mul(uint(2)))).sub(one))).toVar()
  const chunk = node(cell.shiftRight(bits.mul(uint(2)))).toVar()
  const chunkX = chunk.bitAnd(node(one.shiftLeft(level)).sub(one))
  const cellX = inChunk.bitAnd(node(one.shiftLeft(bits)).sub(one))
  return {
    x: node(chunkX.shiftLeft(bits)).bitOr(cellX).toVar(),
    z: node(chunk.shiftRight(level).shiftLeft(bits)).bitOr(inChunk.shiftRight(bits)).toVar()
  }
}

/** The other way round: where a cell is in the buffers. `tileX`, `tileZ`: any tile of the level, `x`, `z`: 0..15 in it. */
function cellIndex(level: any, tileX: any, tileZ: any, x: any, z: any): any {
  const wrap = int(RING_TILES - 1)
  const slot = level
    .mul(uint(TILES_PER_LEVEL))
    .add(uint(tileZ.bitAnd(wrap)).mul(uint(RING_TILES)))
    .add(uint(tileX.bitAnd(wrap)))
  const bits = node(uint(4).sub(level)).toVar()
  const inside = node(uint(1)).shiftLeft(bits).sub(uint(1))
  const inChunk = node(z.bitAnd(inside)).shiftLeft(bits).bitOr(x.bitAnd(inside))
  return slot
    .mul(uint(TILE_CELLS))
    .add(chunkInTile(level, x, z).shiftLeft(bits.mul(uint(2))))
    .add(inChunk)
}

const readCell = ({ cells }: Land, index: any): any => cells.element(index)

/** The crown above a cell, zeros where there is none. */
function readCrown({ crowns }: Land, level: any, index: any): any {
  const crown = uvec2(0, 0).toVar()
  If(level.lessThan(uint(CROWN_LEVELS)), () => {
    crown.assign(crowns.element(index))
  })
  return crown
}

const chunkInTile = (level: any, x: any, z: any): any => {
  const bits = node(uint(4).sub(level))
  return node(z.shiftRight(bits)).shiftLeft(level).bitOr(x.shiftRight(bits))
}

/** World y of the top of a cell, water a bit lower. */
const surfaceOf = (cell: any): any =>
  float(int(cell.y.bitAnd(uint(TOP_MASK))).sub(int(TOP_BIAS))).sub(float(cell.y.shiftRight(uint(WATER_BIT)).bitAnd(uint(1))).mul(WATER_DROP))

/** World y of the lower side of a crown, or of the lowest part of a coarse cell. */
const lowOf = (cell: any): any => surfaceOf(cell).sub(float(cell.y.shiftRight(uint(DROP_SHIFT))))

/** What the side `face` of a cell stands against: `Beyond`, and where that cell is. */
function nextTo(tile: Tile, x: any, z: any, face: any): { beyond: any; index: any } {
  const eastWest = face.lessThan(uint(FACE.south)).toVar()
  const step = select(face.equal(uint(FACE.east)).or(face.equal(uint(FACE.south))), int(1), int(-1)).toVar()
  const nx = int(x)
    .add(select(eastWest, step, int(0)))
    .toVar()
  const nz = int(z)
    .add(select(eastWest, int(0), step))
    .toVar()
  const wrappedX = uint(nx.bitAnd(int(15))).toVar()
  const wrappedZ = uint(nz.bitAnd(int(15))).toVar()
  const inside = nx.equal(int(wrappedX)).and(nz.equal(int(wrappedZ)))
  const along = node(select(eastWest, z, x)).shiftRight(uint(4).sub(tile.level))
  const edge = tile.edges.shiftRight(face.sub(uint(FACE.east)).mul(uint(4)).add(along).mul(uint(2))).bitAnd(uint(3))
  return {
    beyond: node(select(inside, tile.mask.shiftRight(chunkInTile(tile.level, wrappedX, wrappedZ)).bitAnd(uint(1)), edge)).toVar(),
    index: node(cellIndex(tile.level, tile.x.add(nx.shiftRight(int(4))), tile.z.add(nz.shiftRight(int(4))), wrappedX, wrappedZ)).toVar()
  }
}

/** World y down to where the side `face` of a cell can be seen. At or above `surface`: not at all. */
function sideBottom(land: Land, tile: Tile, x: any, z: any, face: any, surface: any, u: FarLandUniforms): any {
  const { beyond, index } = nextTo(tile, x, z, face)
  const bottom = float(u.worldMinY).toVar()
  If(beyond.notEqual(uint(Beyond.open)), () => {
    const next = readCell(land, index).toVar()
    const height = select(beyond.equal(uint(Beyond.finer)), lowOf(next), surfaceOf(next))
    bottom.assign(node(max)(bottom, select(next.y.equal(uint(0)), surface.sub(VOID_WALL), height)))
  })
  return bottom
}

/** The same for a crown, whose lower side is at `low`. Next to finer cells it is seen as a whole. */
function crownSideBottom(land: Land, tile: Tile, x: any, z: any, face: any, low: any): any {
  const { beyond, index } = nextTo(tile, x, z, face)
  const bottom = float(low).toVar()
  If(beyond.equal(uint(Beyond.same)), () => {
    const next = readCell(land, index).toVar()
    If(next.y.notEqual(uint(0)), () => {
      bottom.assign(node(max)(bottom, surfaceOf(next)))
    })
    const crown = readCrown(land, tile.level, index)
    // hidden from its lower side up, or else the part below the next crown can be seen
    If(crown.y.notEqual(uint(0)).and(lowOf(crown).lessThanEqual(bottom)), () => {
      bottom.assign(node(max)(bottom, surfaceOf(crown)))
    })
  })
  return bottom
}

/**
 * Whether the column at `x`, `z` (-1..16 in the tile) is higher than `surface`. Not known, so no, across a corner of the tile. Crowns
 * count only for other crowns: they do not stand on the ground.
 */
function isHigher(land: Land, tile: Tile, x: any, z: any, surface: any, isCrown: any): any {
  const { known, index } = columnAt(tile, x, z)
  // half a block: water is a bit lower than its block
  const rises = (cell: any) => cell.y.notEqual(uint(0)).and(surfaceOf(cell).greaterThan(surface.add(0.5)))
  const higher = node(rises(readCell(land, index).toVar())).toVar()
  If(isCrown, () => {
    higher.assign(higher.or(rises(readCrown(land, tile.level, index))))
  })
  return node(select(known.and(higher), float(1), float(0)))
}

/** World y of the ground of a column, far below everything where it is not known. */
function heightAt(land: Land, tile: Tile, x: any, z: any): any {
  const { known, index } = columnAt(tile, x, z)
  return node(select(known, surfaceOf(readCell(land, index)), float(-TOP_BIAS)))
}

/** The column at `x`, `z` (-1..16 in the tile): where its cell is, and whether it is drawn. Across a corner of the tile that is not known. */
function columnAt(tile: Tile, x: any, z: any): { known: any; index: any } {
  const tileX = node(x.shiftRight(int(4))).toVar()
  const tileZ = node(z.shiftRight(int(4))).toVar()
  const wrappedX = uint(x.bitAnd(int(15))).toVar()
  const wrappedZ = uint(z.bitAnd(int(15))).toVar()
  const direction = select(tileX.notEqual(int(0)), select(tileX.greaterThan(int(0)), uint(0), uint(1)), select(tileZ.greaterThan(int(0)), uint(2), uint(3)))
  const along = node(select(tileX.notEqual(int(0)), wrappedZ, wrappedX)).shiftRight(uint(4).sub(tile.level))
  const edge = tile.edges.shiftRight(node(direction).mul(uint(4)).add(along).mul(uint(2))).bitAnd(uint(3))
  const inside = tileX.equal(int(0)).and(tileZ.equal(int(0)))
  const known = node(select(inside, tile.mask.shiftRight(chunkInTile(tile.level, wrappedX, wrappedZ)).bitAnd(uint(1)), edge))
    .notEqual(uint(0))
    .and(tileX.equal(int(0)).or(tileZ.equal(int(0))))
  return { known, index: node(cellIndex(tile.level, tile.x.add(tileX), tile.z.add(tileZ), wrappedX, wrappedZ)).toVar() }
}

/** How many of the lowest `bits` bits are set. */
const countBits = (value: any, bits: number): any => {
  let sum = value.bitAnd(uint(1))
  for (let bit = 1; bit < bits; bit++) sum = sum.add(value.shiftRight(uint(bit)).bitAnd(uint(1)))
  return sum
}

/** The corner of a tile relative to the camera's section, in blocks. */
const tileCorner = (tile: Tile, axis: 'x' | 'z', u: Pick<CullUniforms, 'sectionOriginRel'>): any =>
  tile[axis].shiftLeft(tile.level).sub(int(u.sectionOriginRel[axis])).mul(int(16))

/** World y relative to the camera's section. */
const relativeY = (y: any, u: Pick<CullUniforms, 'sectionOriginRel'>): any => y.sub(float(u.sectionOriginRel.y).mul(16))

/** Cull node: one workgroup per tile in sight, one invocation per cell. With `pyramid` also without the tiles behind nearer blocks. */
export function createFarLandCull(
  res: FarLandResources & { args: THREE.IndirectStorageBufferAttribute },
  u: FarLandUniforms,
  cull: CullUniforms,
  fog: Pick<CubeBlockUniforms, 'fogEnabled' | 'fogNear' | 'fogFar' | 'fogDirections'>,
  pyramid?: DepthPyramid
) {
  const land = landOf(res)
  const visible = storageTyped(res.visible, 'uint', res.visible.count)
  const args = storageTyped(res.args, 'uint', ARGS_LENGTH).toAtomic()
  /** Where the faces of the tile go in the visible list. */
  const start = workgroupArrayTyped('uint', 1)
  /** 1 = the whole tile is behind nearer blocks. */
  const hidden = workgroupArrayTyped('uint', 1)
  /** How many faces each cell has. */
  const counts = workgroupArrayTyped('uint', TILE_CELLS)
  /** The same for 16 cells each; then how many the groups before it have. */
  const groups = workgroupArrayTyped('uint', TILE_CELLS / 16)

  return Fn(() => {
    const tileIndex = workgroupId.x.toVar()
    const lane = localId.x.toVar()
    const tile = readTile(land, tileIndex)
    const size = int(node(uint(1)).shiftLeft(tile.level)).toVar()
    const cornerX = tileCorner(tile, 'x', cull).toVar()
    const cornerZ = tileCorner(tile, 'z', cull).toVar()
    /** From the camera's section to the space of the culling: around the eye. */
    const shift = vec3(cull.originDelta).sub(cull.cameraOriginFrac).toVar()

    if (pyramid) {
      If(lane.equal(uint(0)), () => {
        const boxMin = vec3(float(cornerX), relativeY(node(max)(u.worldMinY, float(tile.low)), cull), float(cornerZ))
          .add(shift)
          .toVar()
        const width = float(size.mul(int(16)))
        const boxMax = vec3(float(cornerX).add(width), relativeY(float(tile.maxTop), cull), float(cornerZ).add(width))
          .add(shift)
          .toVar()
        hidden.element(uint(0)).assign(behindPyramid(pyramid, cull.toClip, boxMin, boxMax))
      })
      workgroupBarrier()
    }

    const place = cellPlace(lane, tile.level)
    const cameraX = node(cull.cameraOffset.x).sub(shift.x).toVar()
    const cameraZ = node(cull.cameraOffset.z).sub(shift.z).toVar()
    const startX = float(cornerX.add(int(place.x).mul(size))).toVar()
    const startZ = float(cornerZ.add(int(place.z).mul(size))).toVar()
    const sideX = select(cameraX.greaterThan(startX), uint(FACE.east), uint(FACE.west)).toVar()
    const sideZ = select(cameraZ.greaterThan(startZ), uint(FACE.south), uint(FACE.north)).toVar()
    /** Faces of the cell: bit 0 top, 1 side along x, 2 side along z, 3 top or lower side of the crown, 4 and 5 its sides. */
    const mine = uint(0).toVar()
    const crownEnd = uint(FACE.up).toVar()
    const isSeen = pyramid ? node(hidden.element(uint(0)).equal(uint(0))).toVar() : undefined
    const ifSeen = (then: () => void) => (isSeen ? If(isSeen, then) : then())
    ifSeen(() => {
      const index = node(cellIndex(tile.level, tile.x, tile.z, place.x, place.z)).toVar()
      const cell = readCell(land, index).toVar()
      const drawn = tile.mask.shiftRight(chunkInTile(tile.level, place.x, place.z)).bitAnd(uint(1))
      // what the fog hides would still stand out against the sky
      const middle = vec3(startX.sub(cameraX), 0, startZ.sub(cameraZ)).add(vec3(float(size).div(2), 0, float(size).div(2)))
      const inFog = fog.fogEnabled
        .greaterThan(float(0.5))
        .and(node(fogDistanceTsl(middle, fog.fogNear, fog.fogDirections)).greaterThan(fog.fogFar.add(float(size))))
      If(
        drawn
          .equal(uint(1))
          .and(cell.y.notEqual(uint(0)))
          .and(node(inFog).not()),
        () => {
          const surface = surfaceOf(cell).toVar()
          const crown = readCrown(land, tile.level, index)
          const hasCrown = crown.y.notEqual(uint(0)).toVar()
          const crownTop = surfaceOf(crown).toVar()
          const crownLow = lowOf(crown).toVar()
          const isAboveEye = (y: any) => relativeY(y, cull).add(shift.y).greaterThanEqual(cull.cameraOffset.y)
          // a trunk ends in the crown
          If(
            node(isAboveEye(surface))
              .not()
              .and(hasCrown.not().or(surface.lessThan(crownLow))),
            () => {
              mine.assign(uint(1))
            }
          )
          If(hasCrown, () => {
            If(node(isAboveEye(crownTop)).not(), () => {
              mine.assign(mine.bitOr(uint(8)))
            }).ElseIf(isAboveEye(crownLow), () => {
              // where the trunk is nothing can be seen of the lower side
              If(surface.lessThan(crownLow), () => {
                crownEnd.assign(uint(FACE.down))
                mine.assign(mine.bitOr(uint(8)))
              })
            })
          })
          // over the cell itself neither side of an axis can be seen
          const addSide = (camera: any, start: any, side: any, bit: number) => {
            If(camera.lessThan(start).or(camera.greaterThan(start.add(float(size)))), () => {
              If(sideBottom(land, tile, place.x, place.z, side, surface, u).lessThan(surface), () => {
                mine.assign(mine.bitOr(uint(bit)))
              })
              If(hasCrown, () => {
                If(crownSideBottom(land, tile, place.x, place.z, side, crownLow).lessThan(crownTop), () => {
                  mine.assign(mine.bitOr(uint(bit << 3)))
                })
              })
            })
          }
          addSide(cameraX, startX, sideX, 2)
          addSide(cameraZ, startZ, sideZ, 4)
        }
      )
    })
    counts.element(lane).assign(countBits(mine, 6))
    workgroupBarrier()

    // The faces keep the order of the cells: where two are in the same plane another one would win in every frame. All threads add up a few
    // each: one that adds up all 256 while the others wait took most of this step on a phone.
    const group = lane.shiftRight(uint(4)).toVar()
    /** Faces of the cells before this one in its group. */
    const before = uint(0).toVar()
    ifSeen(() => {
      Loop({ start: group.shiftLeft(uint(4)), end: lane, type: 'uint', condition: '<' }, ({ i }: { i: any }) => {
        before.addAssign(counts.element(i))
      })
      If(lane.bitAnd(uint(15)).equal(uint(15)), () => {
        groups.element(group).assign(before.add(counts.element(lane)))
      })
    })
    workgroupBarrier()
    If(isSeen ? lane.equal(uint(0)).and(isSeen) : lane.equal(uint(0)), () => {
      const total = uint(0).toVar()
      Loop({ start: uint(0), end: uint(TILE_CELLS / 16), type: 'uint', condition: '<' }, ({ i }: { i: any }) => {
        const inGroup = node(groups.element(i)).toVar()
        groups.element(i).assign(total)
        total.addAssign(inGroup)
      })
      If(total.greaterThan(uint(0)), () => {
        start.element(uint(0)).assign(atomicAdd(args.element(uint(ARG_COUNTER)), total))
      })
    })
    workgroupBarrier()
    const first = node(start.element(uint(0)))
      .add(groups.element(group))
      .add(before)
      .toVar()

    const entry = tileIndex
      .shiftLeft(uint(TILE_SHIFT))
      .bitOr(lane.shiftLeft(uint(CELL_SHIFT)))
      .toVar()
    // no counter that goes up per face: three left its additions out of the shader
    const put = (bit: number, face: any) => {
      If(mine.bitAnd(uint(1 << bit)).notEqual(uint(0)), () => {
        const inCell = bit === 0 ? uint(0) : countBits(mine, bit)
        visible.element(first.add(inCell)).assign(entry.bitOr(face))
      })
    }
    const crownFace = (face: any) => face.bitOr(uint(1 << CROWN_BIT))
    put(0, uint(FACE.up))
    put(1, sideX)
    put(2, sideZ)
    put(3, crownFace(crownEnd))
    put(4, crownFace(sideX))
    put(5, crownFace(sideZ))
  })().computeKernel([TILE_CELLS, 1, 1])
}

/** Brightness of a corner, `open`: 0 (closed in) .. 3, as in the shader of the blocks. */
const cornerShade = (open: any, block: CubeBlockUniforms): any => {
  const ao = node(open).add(1).div(4)
  return mix(ao.mul(0.8).add(0.2), ao, block.shadingTheme)
}

/** Around 0: one value per whole step of `place`, repeated after `wrap` + 1 of them; none where a pixel of the screen is as wide as a step. */
const pixelNoise = (place: any, pixel: any, wrap: number, strength: number): any => {
  const visible = float(1).sub(smoothstep(0.4, 1, pixel))
  const at = node(floor(place))
  const id = uint(int(at.x).bitAnd(int(wrap))).add(uint(int(at.y).bitAnd(int(wrap))).mul(uint(wrap + 1)))
  return node(hash(id))
    .sub(0.5)
    .mul(2 * strength)
    .mul(visible)
}

/**
 * Lit like a full block, with the same fog. The data has one colour per cell. `isNear`, for cells of one block: with shaded corners, a grain
 * in the size of texture pixels and waves on water. Larger cells are too far away for that, and without it they cost a phone half as much:
 * the shade of their corners is in their colour already (`shadeTops`), walls get darker towards their foot.
 */
export function createFarLandMaterial(
  res: FarLandResources,
  u: FarLandUniforms,
  block: CubeBlockUniforms,
  effects: BlockEffectsGPU,
  isNear: boolean
): THREE.NodeMaterial {
  const material = new THREE.NodeMaterial()
  material.name = isNear ? 'nearFarLandNodeMaterial' : 'farLandNodeMaterial'
  // done below, like in the block shaders
  material.fog = false
  // only faces towards the camera are in the list
  material.side = THREE.DoubleSide

  const graded = (color: any): any => (effects.switches.colorGrading ? colorGrade(color, effects.uniforms) : color)
  const land = landOf(res)
  const visible = storageTyped(res.visible, 'uint', res.visible.count).toReadOnly()
  const vColor = vec3(0).toVar('vColor').toVarying()
  const vFogDepth = float(0).toVar('vFogDepth').toVarying()
  /** Place on the face in blocks. */
  const vPlace = vec2(0).toVar('vPlace').toVarying()
  /** x: shading of the corners of a top, y: blocks above the foot of a wall, z: how much of the shading of walls and of the grain (less on water). */
  const vDetail = vec3(1).toVar('vDetail').toVarying()

  /** xyz: from the eye, w: sky light of the surface of water, -1 on everything else. */
  const vWater = effects.switches.water && isNear ? vec4(0).toVar('vWater').toVarying() : undefined
  /** Blocks below the top of a wall. x: next to real chunks, y: one with soil in it; 0 on everything else. */
  const vDepth = vec2(0).toVar('vDepth').toVarying()
  /** Up to where other walls stand at right angles in front of the two ends of a wall, `vPlace.y`; z: how much of the grain is left. */
  const vEnds = vec3(0).toVar('vEnds').toVarying()
  /** How bright the wall is: what `vColor` was multiplied by. */
  const vLight = vec3(0).toVar('vLight').toVarying()

  material.vertexNode = Fn(() => {
    const listed = visible
      .element(
        uint(instanceIndex)
          .mul(uint(DRAW_CHUNK_QUADS))
          .add(uint(vertexIndex).shiftRight(uint(2)))
      )
      .toVar()
    const live = listed.notEqual(uint(VISIBLE_SENTINEL)).toVar()
    const entry = select(live, listed, uint(0)).toVar()
    const face = entry.bitAnd(uint(7)).toVar()
    const isCrown = entry
      .bitAnd(uint(1 << CROWN_BIT))
      .notEqual(uint(0))
      .toVar()
    const tile = readTile(land, entry.shiftRight(uint(TILE_SHIFT)))
    const cellInTile = entry
      .shiftRight(uint(CELL_SHIFT))
      .bitAnd(uint(TILE_CELLS - 1))
      .toVar()
    const place = cellPlace(cellInTile, tile.level)
    const index = node(cellIndex(tile.level, tile.x, tile.z, place.x, place.z)).toVar()
    const cell = readCell(land, index).toVar()
    If(isCrown, () => {
      cell.assign(readCrown(land, tile.level, index))
    })
    const surface = surfaceOf(cell).toVar()

    const corner = uint(vertexIndex).bitAnd(uint(3)).toVar()
    const first = int(corner.bitAnd(uint(1))).toVar()
    const second = int(corner.shiftRight(uint(1))).toVar()
    const isTop = face.equal(uint(FACE.up)).toVar()
    const isFlat = isTop.or(face.equal(uint(FACE.down))).toVar()
    const eastWest = face.equal(uint(FACE.east)).or(face.equal(uint(FACE.west)))
    const far = select(face.equal(uint(FACE.east)).or(face.equal(uint(FACE.south))), int(1), int(0)).toVar()
    // which edge of the cell, 0 or 1. Whole blocks until the end: corners that touch are the same point
    const edgeX = select(isFlat, first, select(eastWest, far, first))
    const edgeZ = select(isFlat, second, select(eastWest, first, far))
    const size = int(node(uint(1)).shiftLeft(tile.level)).toVar()
    const x = tileCorner(tile, 'x', block).add(int(place.x).add(edgeX).mul(size))
    const z = tileCorner(tile, 'z', block).add(int(place.z).add(edgeZ).mul(size))
    const y = node(select(face.equal(uint(FACE.down)), lowOf(cell), surface)).toVar()
    const distance = length(vec2(float(x), float(z)).add(node(block.originDelta).xz).sub(node(block.cameraOriginFrac).xz)).toVar()
    const near = isNear
      ? float(1)
          .sub(smoothstep(u.detailUntil.mul(DETAIL_FROM), u.detailUntil, distance))
          .toVar()
      : float(0)
    const wall = float(1).toVar()
    const depth = vec2(0).toVar()
    /** The foot of a wall is darker. Without a pixel shader for it: by so much that the whole wall is as dark as it would be with one. */
    const footShade = float(1).toVar()
    // the upper corners need to know where the foot is only for the shading per pixel
    If(isNear ? isFlat.not() : isFlat.not().and(second.equal(int(0))), () => {
      const bottom = float(0).toVar()
      /** 1 where the wall ends in the air: no foot. */
      const hangs = float(0).toVar()
      If(isCrown, () => {
        const low = lowOf(cell).toVar()
        bottom.assign(crownSideBottom(land, tile, place.x, place.z, face, low))
        hangs.assign(select(bottom.greaterThan(low), float(0), float(1)))
      }).Else(() => {
        bottom.assign(sideBottom(land, tile, place.x, place.z, face, surface, u))
      })
      wall.assign(node(select(second.equal(int(0)), float(0), surface.sub(bottom))).add(hangs))
      If(second.equal(int(0)), () => {
        y.assign(bottom)
        const height = surface.sub(bottom).toVar()
        const hasSoil = cell.y.shiftRight(uint(SOIL_BIT)).bitAnd(uint(1)).notEqual(uint(0))
        depth.assign(vec2(select(bottom.equal(u.worldMinY), height, float(0)), select(hasSoil, height, float(0))))
        if (!isNear) {
          const darker = float(1)
            .sub(cornerShade(float(1), block))
            .mul(float(1).sub(hangs))
          footShade.assign(float(1).sub(darker.div(node(max)(height, 1))))
        }
      })
    })
    if (isNear) {
      const ends = vec3(-TOP_BIAS, -TOP_BIAS, near).toVar()
      If(isFlat.not().and(isCrown.not()), () => {
        const out = far.mul(int(2)).sub(int(1)).toVar()
        for (const [end, along] of [
          [ends.x, int(-1)],
          [ends.y, int(1)]
        ] as const) {
          const [endX, endZ] = [int(place.x).add(select(eastWest, out, along)), int(place.z).add(select(eastWest, along, out))]
          end.assign(relativeY(heightAt(land, tile, node(endX).toVar(), node(endZ).toVar()), block))
        }
      })
      vEnds.assign(ends)
    }
    const relativePos = vec3(float(x), relativeY(y, block), float(z)).add(block.originDelta).sub(block.cameraOriginFrac).toVar()

    const blockLight = float(cell.x.shiftRight(uint(24)).bitAnd(uint(15))).div(15)
    const skyLight = float(cell.x.shiftRight(uint(28))).div(15)
    const light = applyLightmapTsl(node(max)(blockLight, node(skyLight).min(block.skyLevel)), block)
    const color = vec3(
      float(cell.x.bitAnd(uint(255))),
      float(cell.x.shiftRight(uint(8)).bitAnd(uint(255))),
      float(cell.x.shiftRight(uint(16)).bitAnd(uint(255)))
    )
      .div(255)
      .toVar()
    const water = float(cell.y.shiftRight(uint(WATER_BIT)).bitAnd(uint(1))).toVar()
    if (isNear) {
      const corners = float(1).toVar()
      If(isTop.and(water.equal(0)), () => {
        const nextX = int(place.x)
          .add(first.mul(int(2)).sub(int(1)))
          .toVar()
        const nextZ = int(place.z)
          .add(second.mul(int(2)).sub(int(1)))
          .toVar()
        const sideA = isHigher(land, tile, nextX, int(place.z), surface, isCrown).toVar()
        const sideB = isHigher(land, tile, int(place.x), nextZ, surface, isCrown).toVar()
        const across = isHigher(land, tile, nextX, nextZ, surface, isCrown).toVar()
        // 0..3 as the mesher counts it for a block
        const open = select(sideA.add(sideB).greaterThan(1.5), float(0), float(3).sub(sideA).sub(sideB).sub(across))
        corners.assign(cornerShade(open, block))
      })
      vDetail.assign(vec3(corners, wall, mix(float(1), float(effects.switches.water ? 0 : WATER_GRAIN), water)))
      // sides: along the wall and up
      vPlace.assign(select(isFlat, vec2(float(x), float(z)), vec2(select(eastWest, float(z), float(x)), relativeY(y, block))))
    }
    const cellId = uint(tile.x)
      .mul(uint(73856093))
      .bitXor(uint(tile.z).mul(uint(19349663)))
      .bitXor(cellInTile)
    const grain = node(hash(cellId))
      .sub(0.5)
      .mul(2 * GRAIN.cell)
      .mul(float(1).sub(water))
      .add(1)
    const brightness = node(light)
      .mul(sideShadingTsl(int(face), block.shadingTheme, block.cardinalLight))
      .mul(grain)
      .mul(footShade)
      .toVar()
    vLight.assign(brightness)
    color.mulAssign(brightness)
    if (effects.switches.water && !isNear) {
      If(isTop.and(water.greaterThan(0.5)), () => {
        color.assign(farWaterSurface({ lit: color, depth: float(WATER_DEPTH), offset: relativePos, sky: skyLight }, effects.uniforms))
      })
    }
    vColor.assign(color)
    vDepth.assign(depth)
    vWater?.assign(vec4(relativePos, select(isTop.and(water.greaterThan(0.5)), skyLight, float(-1))))
    vFogDepth.assign(fogDistanceTsl(relativePos, block.fogNear, block.fogDirections))

    const clip = node(cameraProjectionMatrix.mul(modelViewMatrix.mul(vec4(relativePos, 1)))).toVar()
    // depth is reversed: smaller is farther
    clip.z.mulAssign(DEPTH_PUSH)
    If(live.not(), () => {
      clip.assign(vec4(2, 2, 2, 1))
    })
    return clip
  })()

  /** Shaded corners and grain: how bright a pixel of near land is. */
  const nearShade = (): any => {
    const { x: top, y: aboveFoot, z: strength } = node(vDetail)
    const { x: endBefore, y: endAfter, z: near } = node(vEnds)
    // at the foot of a wall and next to another one like where two blocks meet
    const foot = float(1).sub(clamp(aboveFoot, 0, 1))
    const { x: along, y: height } = node(vPlace)
    const beside = (end: any, closeness: any): any => node(closeness).mul(step(height, end))
    const ends = node(max)(beside(endBefore, float(1).sub(fract(along))), beside(endAfter, fract(along)))
    const corners = cornerShade(node(max)(float(3).sub(foot.mul(2)).sub(ends.mul(2)), 0), block)
    const change = node(fwidth(vPlace)).toVar()
    /** How many blocks a pixel of the screen is wide. */
    const pixel = node(max)(change.x, change.y).toVar()
    const grain = float(0).toVar()
    If(pixel.lessThan(1 / 4), () => {
      grain.assign(pixelNoise(vPlace.mul(4), pixel.mul(4), 63, GRAIN.spot))
      If(pixel.lessThan(1 / 16), () => {
        grain.addAssign(pixelNoise(vPlace.mul(16), pixel.mul(16), 15, GRAIN.pixel))
      })
    })
    return node(top)
      .mul(mix(float(1), corners, strength))
      .mul(grain.mul(strength).mul(near).add(1))
  }

  material.fragmentNode = Fn(() => {
    const shade = isNear ? nearShade() : float(1)
    const color = vec3(vColor).toVar()
    const soil = node(vDepth).y
    // as wide as a pixel of the screen, or else the strip flickers far away
    const blur = node(max)(fwidth(soil), 0.02).mul(0.5).toVar()
    If(soil.greaterThan(0), () => {
      const below = node(mix)(u.dirt, u.stone, smoothstep(float(SOIL.dirt).sub(blur), float(SOIL.dirt).add(blur), soil))
      color.assign(mix(color, below.mul(vLight), smoothstep(float(SOIL.grass).sub(blur), float(SOIL.grass).add(blur), soil)))
    })
    const dark = vec3(color.dot(vec3(0.3, 0.59, 0.11)).mul(UNDERGROUND.light))
    color.assign(mix(color, dark, smoothstep(UNDERGROUND.from, UNDERGROUND.to, node(vDepth).x)))
    // after the shading, like the blocks: it makes dark colours darker
    const out = vec4(graded(color.mul(shade)), 1).toVar()
    if (vWater) {
      const { xyz: offset, w: sky } = node(vWater)
      If(sky.greaterThanEqual(0), () => {
        const place = offset.add(block.cameraOriginFrac).sub(block.originDelta).add(effects.uniforms.swayOriginMod).xz
        out.rgb.assign(waterSurface({ lit: out.rgb, depth: float(WATER_DEPTH), offset, place, sky, sun: float(1) }, effects.uniforms).rgb)
      })
    }
    If(block.fogEnabled.greaterThan(0.5), () => {
      out.rgb.assign(mix(out.rgb, block.fogColor, smoothstep(block.fogNear, block.fogFar, vFogDepth)))
    })
    return out
  })()
  return material
}
