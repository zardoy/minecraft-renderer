/**
 * The far land on the GPU: finds the faces of the picked tiles that can be seen (compute) and draws them.
 *
 * Nothing is stored per face. A column is a box, of which at most three faces can be seen: the top from above, and one side per axis,
 * where the next column towards the camera is lower. The cull writes those into the visible list, one integer per face:
 * `tile << 11 | cell << 3 | face`, `tile` being the place in `FarLandTiles.records` and `face` numbered as for the blocks.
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
  uint,
  uniform,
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
import { applyLightmapTsl, sideShadingTsl, type CubeBlockUniforms } from '../shaders/cubeBlockNode'
import { fogDistanceTsl } from '../shaders/fogNode'
import { node, storageTyped, workgroupArrayTyped } from '../shaders/tslCompat'
import { DROP_SHIFT, TOP_BIAS, TOP_MASK, WATER_BIT } from './farLandCells'
import { Beyond, MAX_TILES, RING_TILES, TILES_PER_LEVEL, TILE_CELLS, TOTAL_CELLS, VOID_WALL } from './farLandTiles'

/** How far the surface of water is below the top of its block. */
const WATER_DROP = 1 - 8 / 9
/** Moves the far land back a little: where it lies in a real face (while a chunk fades in), the real one is in front. */
const DEPTH_PUSH = 1 - 1 / 2048

/** Corners and the feet of walls are shaded like those of real blocks up to here (blocks); farther away it is too small to see. */
const CORNERS_UNTIL = 256
/** How much brighter or darker the pixels, the 4 x 4 pixel spots and the cells get, so that near land does not look flat. */
const GRAIN = { pixel: 0.1, spot: 0.07, cell: 0.04 }
/** Water has less of it. */
const WATER_GRAIN = 0.35

const FACE = { up: 0, east: 2, west: 3, south: 4, north: 5 }

export type FarLandResources = {
  /** uvec2 per cell, see `farLandCells.ts`. */
  cells: THREE.StorageBufferAttribute
  /** ivec4 x 2 per tile, see `TILE_RECORD`. */
  tiles: THREE.StorageBufferAttribute
  visible: THREE.StorageBufferAttribute
}

export type FarLandUniforms = ReturnType<typeof createFarLandUniforms>

export const createFarLandUniforms = () => ({
  /** Where the walls end. */
  worldMinY: uniform(0)
})

type Tile = { x: any; z: any; level: any; maxTop: any; mask: any; edges: any; low: any }

function readTile(res: FarLandResources, index: any): Tile {
  const tiles = storageTyped(res.tiles, 'ivec4', MAX_TILES * 2).toReadOnly()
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

/** The other way round, and which of the tile's chunks it is in. `tileX`, `tileZ`: any tile of the level, `x`, `z`: 0..15 in it. */
function readCell(res: FarLandResources, level: any, tileX: any, tileZ: any, x: any, z: any): any {
  const cells = storageTyped(res.cells, 'uvec2', TOTAL_CELLS).toReadOnly()
  const wrap = int(RING_TILES - 1)
  const slot = level
    .mul(uint(TILES_PER_LEVEL))
    .add(uint(tileZ.bitAnd(wrap)).mul(uint(RING_TILES)))
    .add(uint(tileX.bitAnd(wrap)))
  const bits = node(uint(4).sub(level)).toVar()
  const inside = node(uint(1)).shiftLeft(bits).sub(uint(1))
  const inChunk = node(z.bitAnd(inside)).shiftLeft(bits).bitOr(x.bitAnd(inside))
  return cells.element(
    slot
      .mul(uint(TILE_CELLS))
      .add(chunkInTile(level, x, z).shiftLeft(bits.mul(uint(2))))
      .add(inChunk)
  )
}

const chunkInTile = (level: any, x: any, z: any): any => {
  const bits = node(uint(4).sub(level))
  return node(z.shiftRight(bits)).shiftLeft(level).bitOr(x.shiftRight(bits))
}

/** World y of the top of a cell, water a bit lower. */
const surfaceOf = (cell: any): any =>
  float(int(cell.y.bitAnd(uint(TOP_MASK))).sub(int(TOP_BIAS))).sub(float(cell.y.shiftRight(uint(WATER_BIT)).bitAnd(uint(1))).mul(WATER_DROP))

/** World y down to where the side `face` of a cell can be seen. At or above `surface`: not at all. */
function sideBottom(res: FarLandResources, tile: Tile, x: any, z: any, face: any, surface: any, u: FarLandUniforms): any {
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
  const beyond = node(select(inside, tile.mask.shiftRight(chunkInTile(tile.level, wrappedX, wrappedZ)).bitAnd(uint(1)), edge)).toVar()

  const bottom = float(u.worldMinY).toVar()
  If(beyond.notEqual(uint(Beyond.open)), () => {
    const next = readCell(res, tile.level, tile.x.add(nx.shiftRight(int(4))), tile.z.add(nz.shiftRight(int(4))), wrappedX, wrappedZ).toVar()
    const top = surfaceOf(next)
    const low = top.sub(float(next.y.shiftRight(uint(DROP_SHIFT))))
    const height = select(beyond.equal(uint(Beyond.finer)), low, top)
    bottom.assign(node(max)(bottom, select(next.y.equal(uint(0)), surface.sub(VOID_WALL), height)))
  })
  return bottom
}

/** Whether the column at `x`, `z` (-1..16 in the tile) is higher than `surface`. Not known, so no, across a corner of the tile. */
function isHigher(res: FarLandResources, tile: Tile, x: any, z: any, surface: any): any {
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
  const next = readCell(res, tile.level, tile.x.add(tileX), tile.z.add(tileZ), wrappedX, wrappedZ)
  // half a block: water is a bit lower than its block
  return node(select(known.and(next.y.notEqual(uint(0))).and(surfaceOf(next).greaterThan(surface.add(0.5))), float(1), float(0)))
}

/** The corner of a tile relative to the camera's section, in blocks. */
const tileCorner = (tile: Tile, axis: 'x' | 'z', u: Pick<CullUniforms, 'sectionOriginRel'>): any =>
  tile[axis].shiftLeft(tile.level).sub(int(u.sectionOriginRel[axis])).mul(int(16))

/** World y relative to the camera's section. */
const relativeY = (y: any, u: Pick<CullUniforms, 'sectionOriginRel'>): any => y.sub(float(u.sectionOriginRel.y).mul(16))

/** Cull node: one workgroup per picked tile, one invocation per cell. */
export function createFarLandCull(
  res: FarLandResources & { args: THREE.IndirectStorageBufferAttribute; frustumPlanes: THREE.StorageBufferAttribute },
  u: FarLandUniforms,
  cull: CullUniforms,
  fog: Pick<CubeBlockUniforms, 'fogEnabled' | 'fogFar'>,
  pyramid?: DepthPyramid
) {
  const visible = storageTyped(res.visible, 'uint', res.visible.count)
  const args = storageTyped(res.args, 'uint', ARGS_LENGTH).toAtomic()
  const planes = storageTyped(res.frustumPlanes, 'vec4', 6).toReadOnly()
  /** 1 = the tile is in sight; then where its faces go in the visible list. */
  const shared = workgroupArrayTyped('uint', 2)
  /** Faces of each cell: bit 0 top, 1 side along x, 2 side along z; from bit 3 on how many faces the cells before it have. */
  const faces = workgroupArrayTyped('uint', TILE_CELLS)

  return Fn(() => {
    const tileIndex = workgroupId.x.toVar()
    const lane = localId.x.toVar()
    const tile = readTile(res, tileIndex)
    const size = int(node(uint(1)).shiftLeft(tile.level)).toVar()
    const cornerX = tileCorner(tile, 'x', cull).toVar()
    const cornerZ = tileCorner(tile, 'z', cull).toVar()
    /** From the camera's section to the space of the culling: around the eye. */
    const shift = vec3(cull.originDelta).sub(cull.cameraOriginFrac).toVar()

    If(lane.equal(uint(0)), () => {
      const inSight = uint(1).toVar()
      const boxMin = vec3(float(cornerX), relativeY(node(max)(u.worldMinY, float(tile.low)), cull), float(cornerZ))
        .add(shift)
        .toVar()
      const width = float(size.mul(int(16)))
      const boxMax = vec3(float(cornerX).add(width), relativeY(float(tile.maxTop), cull), float(cornerZ).add(width))
        .add(shift)
        .toVar()
      If(cull.frustumCullEnabled.greaterThan(float(0.5)), () => {
        for (let p = 0; p < 6; p++) {
          const plane = planes.element(uint(p)).toVar()
          const far = vec3(
            plane.x.greaterThanEqual(float(0)).select(boxMax.x, boxMin.x),
            plane.y.greaterThanEqual(float(0)).select(boxMax.y, boxMin.y),
            plane.z.greaterThanEqual(float(0)).select(boxMax.z, boxMin.z)
          )
          If(plane.xyz.dot(far).add(plane.w).lessThan(float(0)), () => {
            inSight.assign(uint(0))
          })
        }
      })
      // completely in the fog
      const nearest = node(max)(node(max)(boxMin.xz, boxMax.xz.negate()), vec2(0))
      If(fog.fogEnabled.greaterThan(float(0.5)).and(node(length(nearest)).greaterThan(fog.fogFar)), () => {
        inSight.assign(uint(0))
      })
      if (pyramid) {
        If(inSight.equal(uint(1)), () => {
          inSight.assign(uint(1).sub(behindPyramid(pyramid, cull.toClip, boxMin, boxMax)))
        })
      }
      shared.element(uint(0)).assign(inSight)
    })
    workgroupBarrier()

    const place = cellPlace(lane, tile.level)
    const cameraX = node(cull.cameraOffset.x).sub(shift.x).toVar()
    const cameraZ = node(cull.cameraOffset.z).sub(shift.z).toVar()
    const startX = float(cornerX.add(int(place.x).mul(size))).toVar()
    const startZ = float(cornerZ.add(int(place.z).mul(size))).toVar()
    const sideX = select(cameraX.greaterThan(startX), uint(FACE.east), uint(FACE.west)).toVar()
    const sideZ = select(cameraZ.greaterThan(startZ), uint(FACE.south), uint(FACE.north)).toVar()
    const mine = uint(0).toVar()
    If(shared.element(uint(0)).equal(uint(1)), () => {
      const cell = readCell(res, tile.level, tile.x, tile.z, place.x, place.z).toVar()
      const drawn = tile.mask.shiftRight(chunkInTile(tile.level, place.x, place.z)).bitAnd(uint(1))
      If(drawn.equal(uint(1)).and(cell.y.notEqual(uint(0))), () => {
        const surface = surfaceOf(cell).toVar()
        If(relativeY(surface, cull).add(shift.y).lessThan(cull.cameraOffset.y), () => {
          mine.assign(uint(1))
        })
        // over the cell itself neither side of an axis can be seen
        If(cameraX.lessThan(startX).or(cameraX.greaterThan(startX.add(float(size)))), () => {
          If(sideBottom(res, tile, place.x, place.z, sideX, surface, u).lessThan(surface), () => {
            mine.assign(mine.bitOr(uint(2)))
          })
        })
        If(cameraZ.lessThan(startZ).or(cameraZ.greaterThan(startZ.add(float(size)))), () => {
          If(sideBottom(res, tile, place.x, place.z, sideZ, surface, u).lessThan(surface), () => {
            mine.assign(mine.bitOr(uint(4)))
          })
        })
      })
    })
    faces.element(lane).assign(mine)
    workgroupBarrier()

    If(lane.equal(uint(0)), () => {
      const total = uint(0).toVar()
      Loop({ start: uint(0), end: uint(TILE_CELLS), type: 'uint', condition: '<' }, ({ i }: { i: any }) => {
        const bits = node(faces.element(i)).toVar()
        faces.element(i).assign(bits.bitOr(total.shiftLeft(uint(3))))
        total.addAssign(
          bits
            .bitAnd(uint(1))
            .add(bits.shiftRight(uint(1)).bitAnd(uint(1)))
            .add(bits.shiftRight(uint(2)))
        )
      })
      If(total.greaterThan(uint(0)), () => {
        shared.element(uint(1)).assign(atomicAdd(args.element(uint(ARG_COUNTER)), total))
      })
    })
    workgroupBarrier()

    const entry = tileIndex
      .shiftLeft(uint(11))
      .bitOr(lane.shiftLeft(uint(3)))
      .toVar()
    const top = mine.bitAnd(uint(1)).toVar()
    const alongX = mine.shiftRight(uint(1)).bitAnd(uint(1)).toVar()
    // no counter that goes up per face: three left its additions out of the shader
    const put = (there: any, before: any, face: any) => {
      If(there.notEqual(uint(0)), () => {
        const first = node(shared.element(uint(1))).add(node(faces.element(lane)).shiftRight(uint(3)))
        visible.element(first.add(before)).assign(entry.bitOr(face))
      })
    }
    put(top, uint(0), uint(FACE.up))
    put(alongX, top, sideX)
    put(mine.shiftRight(uint(2)), top.add(alongX), sideZ)
  })().computeKernel([TILE_CELLS, 1, 1])
}

/** Brightness of a corner, `open`: 0 (closed in) .. 3, as in the shader of the blocks. */
const cornerShade = (open: any, block: CubeBlockUniforms): any => {
  const ao = node(open).add(1).div(4)
  return mix(ao.mul(0.8).add(0.2), ao, block.shadingTheme)
}

/** Around 0: one value per whole step of `place`, repeated after `wrap` + 1 of them; none where a step is smaller than a pixel of the screen. */
const pixelNoise = (place: any, wrap: number, strength: number): any => {
  const step = node(fwidth(place))
  const visible = float(1).sub(smoothstep(0.4, 1, node(max)(step.x, step.y)))
  const at = node(floor(place))
  const id = uint(int(at.x).bitAnd(int(wrap))).add(uint(int(at.y).bitAnd(int(wrap))).mul(uint(wrap + 1)))
  return node(hash(id))
    .sub(0.5)
    .mul(2 * strength)
    .mul(visible)
}

/** Lit like a full block, with the same fog. The data has one colour per cell; near ones get shaded corners and a grain in the size of texture pixels. */
export function createFarLandMaterial(res: FarLandResources, u: FarLandUniforms, block: CubeBlockUniforms, effects: BlockEffectsGPU): THREE.NodeMaterial {
  const material = new THREE.NodeMaterial()
  material.name = 'farLandNodeMaterial'
  // done below, like in the block shaders
  material.fog = false
  // only faces towards the camera are in the list
  material.side = THREE.DoubleSide

  const visible = storageTyped(res.visible, 'uint', res.visible.count).toReadOnly()
  const vColor = vec3(0).toVar('vColor').toVarying()
  const vFogDepth = float(0).toVar('vFogDepth').toVarying()
  /** Place on the face in blocks. */
  const vPlace = vec2(0).toVar('vPlace').toVarying()
  /** x: shading of the corners of a top, y: blocks above the foot of a wall, z: how much of the shading of walls and of the grain (less on water). */
  const vDetail = vec3(1).toVar('vDetail').toVarying()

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
    const tile = readTile(res, entry.shiftRight(uint(11)))
    const place = cellPlace(
      entry
        .shiftRight(uint(3))
        .bitAnd(uint(TILE_CELLS - 1))
        .toVar(),
      tile.level
    )
    const cell = readCell(res, tile.level, tile.x, tile.z, place.x, place.z).toVar()
    const surface = surfaceOf(cell).toVar()

    const corner = uint(vertexIndex).bitAnd(uint(3)).toVar()
    const first = int(corner.bitAnd(uint(1))).toVar()
    const second = int(corner.shiftRight(uint(1))).toVar()
    const isTop = face.equal(uint(FACE.up)).toVar()
    const eastWest = face.equal(uint(FACE.east)).or(face.equal(uint(FACE.west)))
    const far = select(face.equal(uint(FACE.east)).or(face.equal(uint(FACE.south))), int(1), int(0)).toVar()
    // which edge of the cell, 0 or 1. Whole blocks until the end: corners that touch are the same point
    const edgeX = select(isTop, first, select(eastWest, far, first))
    const edgeZ = select(isTop, second, select(eastWest, first, far))
    const size = int(node(uint(1)).shiftLeft(tile.level)).toVar()
    const x = tileCorner(tile, 'x', block).add(int(place.x).add(edgeX).mul(size))
    const z = tileCorner(tile, 'z', block).add(int(place.z).add(edgeZ).mul(size))
    const y = surface.toVar()
    const distance = length(vec2(float(x), float(z)).add(node(block.originDelta).xz).sub(node(block.cameraOriginFrac).xz)).toVar()
    const near = float(1)
      .sub(smoothstep(CORNERS_UNTIL * 0.7, CORNERS_UNTIL, distance))
      .toVar()
    const wall = float(1).toVar()
    // the upper corners need the foot only for the shading there
    If(isTop.not().and(second.equal(int(0)).or(near.greaterThan(0))), () => {
      const bottom = node(sideBottom(res, tile, place.x, place.z, face, surface, u)).toVar()
      wall.assign(select(second.equal(int(0)), float(0), surface.sub(bottom)))
      If(second.equal(int(0)), () => {
        y.assign(bottom)
      })
    })
    // from 1 on there is no shading
    wall.addAssign(float(1).sub(near))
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
    const corners = float(1).toVar()
    If(
      isTop
        .and(water.equal(0))
        .and(tile.level.equal(uint(0)))
        .and(distance.lessThan(float(CORNERS_UNTIL))),
      () => {
        const nextX = int(place.x)
          .add(first.mul(int(2)).sub(int(1)))
          .toVar()
        const nextZ = int(place.z)
          .add(second.mul(int(2)).sub(int(1)))
          .toVar()
        const sideA = isHigher(res, tile, nextX, int(place.z), surface).toVar()
        const sideB = isHigher(res, tile, int(place.x), nextZ, surface).toVar()
        const across = isHigher(res, tile, nextX, nextZ, surface).toVar()
        // 0..3 as the mesher counts it for a block
        const open = select(sideA.add(sideB).greaterThan(1.5), float(0), float(3).sub(sideA).sub(sideB).sub(across))
        corners.assign(cornerShade(open, block))
      }
    )
    vDetail.assign(vec3(mix(float(1), corners, near), wall, mix(float(1), float(WATER_GRAIN), water)))
    // sides: along the wall and up
    vPlace.assign(select(isTop, vec2(float(x), float(z)), vec2(select(eastWest, float(z), float(x)), relativeY(y, block))))
    const cellId = uint(tile.x)
      .mul(uint(73856093))
      .bitXor(uint(tile.z).mul(uint(19349663)))
      .bitXor(entry.shiftRight(uint(3)).bitAnd(uint(TILE_CELLS - 1)))
    color.mulAssign(
      node(hash(cellId))
        .sub(0.5)
        .mul(2 * GRAIN.cell)
        .mul(float(1).sub(water))
        .add(1)
    )
    const lit = color.mul(sideShadingTsl(int(face), block.shadingTheme, block.cardinalLight)).mul(light)
    vColor.assign(effects.switches.colorGrading ? colorGrade(lit, effects.uniforms) : lit)
    vFogDepth.assign(fogDistanceTsl(relativePos, block.fogNear))

    const clip = node(cameraProjectionMatrix.mul(modelViewMatrix.mul(vec4(relativePos, 1)))).toVar()
    // depth is reversed: smaller is farther
    clip.z.mulAssign(DEPTH_PUSH)
    If(live.not(), () => {
      clip.assign(vec4(2, 2, 2, 1))
    })
    return clip
  })()

  material.fragmentNode = Fn(() => {
    // at the foot of a wall like where two blocks meet
    const foot = mix(cornerShade(float(1), block), float(1), clamp(node(vDetail).y, 0, 1))
    const grain = pixelNoise(vPlace.mul(16), 15, GRAIN.pixel).add(pixelNoise(vPlace.mul(4), 63, GRAIN.spot))
    const shade = node(vDetail)
      .x.mul(mix(float(1), foot, node(vDetail).z))
      .mul(node(grain).mul(node(vDetail).z).add(1))
    const out = vec4(node(vColor).mul(shade), 1).toVar()
    If(block.fogEnabled.greaterThan(0.5), () => {
      out.rgb.assign(mix(out.rgb, block.fogColor, smoothstep(block.fogNear, block.fogFar, vFogDepth)))
    })
    return out
  })()
  return material
}
