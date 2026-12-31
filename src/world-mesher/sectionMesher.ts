import MinecraftData from 'minecraft-data'
import type { BlockEntityMetadata } from '../mesher-shared/blockEntityMetadata'
import { getBlockTraits, BlockTrait } from '../mesher-shared/blockTraits'
import type { BlockStateModelInfo, CustomBlockModels, MesherConfig, MesherGeometryOutput } from '../mesher-shared/shared'
import { SHADER_CUBES_FORMAT_VERSION } from '../mesher-shared/shaderCubeFormat'
import { packVisibilitySet } from '../mesher-shared/visibilitySet'
import { brightened } from '../mesher-shared/vertexShading'
import { VisGraph } from '../mesher-shared/visGraph'
import type { BlockFacts } from './blockFacts'
import { BlockModels, type CompiledModel, type ModelFace } from './blockModels'
import { CubeFaces } from './cubeFaces'
import { addLiquid, type LiquidSurroundings } from './liquidFaces'
import type { MeshSetup } from './messages'
import { isCovered, oppositeSide } from './occlusionShapes'
import { QuadBuffer, QuadOrder } from './quadBuffer'
import { SIDES } from './sides'
import { biomeAt, cellAt, type MeshSnapshot, neighbourBit, SNAPSHOT_SIZE, step, waterDepthAt } from './snapshot'

type Wasm = Pick<typeof import('../wasm-mesher/runtime-build/wasm_mesher.js'), 'WasmMesher'>

const CELLS = SNAPSHOT_SIZE ** 3
/** Words per visible face in what comes from Rust, see `visible_faces` in `faces.rs`. */
const WORDS_PER_SIDE = 3

const cellPosition = (cell: number): [x: number, y: number, z: number] => {
  const inLayer = cell % (SNAPSHOT_SIZE * SNAPSHOT_SIZE)
  return [(inLayer % SNAPSHOT_SIZE) - 1, Math.floor(cell / (SNAPSHOT_SIZE * SNAPSHOT_SIZE)) - 1, Math.floor(inLayer / SNAPSHOT_SIZE) - 1]
}

/** What Rust found out about the block that is being drawn. */
type VisibleSides = {
  /** Bit per side. */
  mask: number
  /** In the words, of the first visible side. */
  first: number
}

/**
 * Turns a snapshot into the geometry of its section. The result depends on the snapshot, the setup and the custom models, and on nothing
 * that was meshed before.
 */
export class SectionMesher {
  readonly models: BlockModels
  private readonly config: MesherConfig
  private readonly faceFinder: InstanceType<Wasm['WasmMesher']>
  private readonly traits: Uint8Array
  private readonly biomes: Record<number, { name: string }>
  private readonly solid = new QuadBuffer()
  private readonly blended = new QuadBuffer()
  private readonly water = new QuadBuffer(128)
  private readonly cubes = new CubeFaces()
  private snapshot!: MeshSnapshot
  private words!: Uint32Array

  constructor(wasm: Wasm, setup: Pick<MeshSetup, 'version' | 'blockstatesModels' | 'blocksAtlas' | 'config'>) {
    this.config = setup.config
    this.models = new BlockModels(setup)
    this.traits = getBlockTraits(setup.version)
    this.faceFinder = new wasm.WasmMesher(this.traits)
    this.biomes = MinecraftData(setup.version).biomes
  }

  /** @param customModels of the chunk the section is in, by block position */
  mesh(snapshot: MeshSnapshot, customModels?: CustomBlockModels): MesherGeometryOutput {
    const { sx, sy, sz, states, light } = snapshot
    if (states.length !== CELLS || light.length !== CELLS) throw new Error(`Snapshot of section ${sx},${sy},${sz} has a wrong size`)
    this.snapshot = snapshot
    this.words = this.faceFinder.faces(states, light, this.config.enableLighting, this.config.smoothLighting)
    this.solid.count = this.blended.count = this.water.count = 0
    this.cubes.begin(sx, sy, sz)

    const blocksCount = this.addBlocks(customModels)

    // first the water, so that glass in front of it is drawn over it
    const blended = this.water.count + this.blended.count > 0 ? QuadBuffer.join([this.water, this.blended]) : undefined
    return {
      ...QuadBuffer.join([this.solid]),
      sx: sx * 16 + 8,
      sy: sy * 16 + 8,
      sz: sz * 16 + 8,
      blocksCount,
      ...this.blockEntitiesAndVisibility(customModels),
      ...(this.cubes.count > 0
        ? { shaderCubes: { words: this.cubes.take(), count: this.cubes.count, formatVersion: SHADER_CUBES_FORMAT_VERSION } }
        : undefined),
      ...(blended && { blend: { ...blended, ...(this.water.count > 0 && { waterDepths: this.water.depths.slice(0, this.water.count * 4) }) } })
    }
  }

  /** What is known about block models since the last call (the block info of the debug screen). */
  takeModelInfo(): Record<string, BlockStateModelInfo> | undefined {
    return this.models.takeModelInfo()
  }

  /** @returns how many blocks can be seen */
  private addBlocks(customModels?: CustomBlockModels): number {
    const { words, snapshot, models } = this
    const { sx, sy, sz } = snapshot
    const surroundings = this.liquidSurroundings()
    let blocks = 0
    for (let at = 0; at < words.length; blocks++) {
      const cell = words[at]! & 0x1f_ff
      const sides: VisibleSides = { mask: words[at]! >>> 13, first: at + 1 }
      for (let mask = sides.mask; mask !== 0; mask &= mask - 1) at += WORDS_PER_SIDE
      at++

      const block = models.facts.of(snapshot.states[cell]!)
      const position = cellPosition(cell)
      const [x, y, z] = position
      if (block.liquid) {
        // nothing can be seen through lava, drawn with the water its faces would not hide each other
        const [out, texture] = block.liquid === 'water' ? [this.water, models.water] : [this.solid, models.lava]
        if (texture) addLiquid(out, position, cell, texture, this.biomeName(x, y, z), surroundings)
      }
      if (block.onlyLiquid) continue
      const customName = customModels?.[`${sx * 16 + x},${sy * 16 + y},${sz * 16 + z}`]
      const model = customName ? models.custom(block, customName) : models.of(block, (dx, dy, dz) => this.factsAt(cell + step([dx, dy, dz])))
      this.addModel(model, position, cell, sides)
    }
    return blocks
  }

  private addModel({ faces, blend }: CompiledModel, [x, y, z]: readonly [number, number, number], cell: number, sides: VisibleSides) {
    const { states } = this.snapshot
    const out = blend ? this.blended : this.solid
    let biome: string | undefined
    for (const face of faces) {
      const { side } = face
      const isVisible = side !== -1 && (sides.mask & (1 << side)) !== 0
      if (face.cullable && side !== -1 && !isVisible) continue
      if (face.hiddenWhenCovered) {
        const shape = this.models.shapeOf(states[cell + SIDES[side]!.front]!)
        if (shape && isCovered(face.hiddenWhenCovered, shape, oppositeSide(side))) continue
      }
      const tint = typeof face.tint === 'function' ? face.tint((biome ??= this.biomeName(x, y, z))) : face.tint
      const words = isVisible && face.hasSideLight ? sides.first + bitsBelow(sides.mask, side) * WORDS_PER_SIDE : -1
      if (face.tile && words !== -1) {
        this.addTile(face, x | (y << 4) | (z << 8), tint.index, cell, words)
      } else {
        this.addQuad(out, face, x - 8, y - 8, z - 8, tint.color, cell, words)
      }
    }
  }

  private addTile(face: ModelFace, position: number, tint: number, cell: number, words: number) {
    if (face.smooth) {
      this.cubes.add(position, face.side, face.tile!, tint, this.words[words]!, this.words[words + 1]!, this.words[words + 2]!)
    } else {
      const everywhere = (light: number) => light * 0x04_04_04_04
      this.cubes.add(position, face.side, face.tile!, tint, -1, everywhere(this.blockLight(cell + face.layer)), everywhere(this.skyLight(cell + face.layer)))
    }
  }

  /** @param words where the shading and light of this side start, -1: they have to be looked up */
  private addQuad(out: QuadBuffer, face: ModelFace, x: number, y: number, z: number, color: readonly number[], cell: number, words: number) {
    const { positions, uvs, smooth, shades } = face
    const quad = out.add()
    let aoOfCut = 0
    for (let corner = 0; corner < 4; corner++) {
      let shading = 3
      let blockLight: number
      let skyLight: number
      if (!smooth) {
        blockLight = this.blockLight(cell + face.layer) * 4
        skyLight = this.skyLight(cell + face.layer) * 4
      } else if (words === -1) {
        const [side, otherSide, diagonal] = face.cells[corner]!
        shading = this.shadingOf(cell + side, cell + otherSide, cell + diagonal)
        const cells = this.config.smoothLighting ? [face.layer, side, otherSide, diagonal] : [face.layer, face.layer, face.layer, face.layer]
        blockLight = skyLight = 0
        for (const offset of cells) {
          blockLight += this.blockLight(cell + offset)
          skyLight += this.skyLight(cell + offset)
        }
      } else {
        shading = (this.words[words]! >> (corner * 2)) & 3
        blockLight = (this.words[words + 1]! >> (corner * 8)) & 0xff
        skyLight = (this.words[words + 2]! >> (corner * 8)) & 0xff
      }
      const [px, py, pz] = [positions[corner * 3]!, positions[corner * 3 + 1]!, positions[corner * 3 + 2]!]
      out.setCorner(quad + corner, px + x, py + y, pz + z, uvs[corner * 2]!, uvs[corner * 2 + 1]!, blockLight / 60, skyLight / 60)
      const shade = shades[shading]!
      out.setNormalAndColor(quad + corner, face.normal, color[0]! * shade, color[1]! * shade, color[2]! * shade)
      aoOfCut += corner === 0 || corner === 3 ? shading : -shading
    }
    out.setOrder(quad, smooth && aoOfCut >= 0 ? QuadOrder.otherDiagonal : QuadOrder.normal)
  }

  /** 0 (dark) to 3 */
  private shadingOf(side: number, otherSide: number, diagonal: number): number {
    const { states } = this.snapshot
    const shades = (cell: number) => (this.traits[states[cell]!]! & BlockTrait.shadesCorners ? 1 : 0)
    const [a, b] = [shades(side), shades(otherSide)]
    return a && b ? 0 : 3 - a - b - shades(diagonal)
  }

  private factsAt(cell: number): BlockFacts {
    return this.models.facts.of(this.snapshot.states[cell]!)
  }

  private blockLight(cell: number): number {
    return this.config.enableLighting ? brightened(this.snapshot.light[cell]! & 15) : 0
  }

  private skyLight(cell: number): number {
    return this.config.enableLighting ? brightened(this.snapshot.light[cell]! >> 4) : 15
  }

  private biomeName(x: number, y: number, z: number): string {
    const id = biomeAt(this.snapshot, x, y, z)
    return (this.biomes[id] ?? this.biomes[1] ?? this.biomes[0])?.name ?? 'plains'
  }

  private liquidSurroundings(): LiquidSurroundings {
    const { snapshot } = this
    const { missingColumns } = snapshot
    const depths: number[] = []
    const outside = (value: number) => (value < 0 ? -1 : value > 15 ? 1 : 0)
    return {
      factsAt: cell => this.factsAt(cell),
      isLoaded(cell) {
        if (missingColumns === 0) return true
        const [x, y, z] = cellPosition(cell)
        return (missingColumns & neighbourBit(outside(x), outside(y), outside(z))) === 0
      },
      waterDepth: cell => (depths[cell] ??= waterDepthAt(cell, snapshot, at => this.factsAt(at).liquid === 'water')),
      blockLight: cell => this.blockLight(cell),
      skyLight: cell => this.skyLight(cell),
      smoothLighting: this.config.smoothLighting
    }
  }

  private blockEntitiesAndVisibility(customModels?: CustomBlockModels): BlockEntityMetadata & { visibilitySet: number } {
    const { sx, sy, sz, states } = this.snapshot
    const found: BlockEntityMetadata = { signs: {}, heads: {}, banners: {} }
    const graph = new VisGraph()
    for (let y = 0; y < 16; y++) {
      for (let z = 0; z < 16; z++) {
        for (let x = 0; x < 16; x++) {
          const cell = cellAt(x, y, z)
          const state = states[cell]!
          if (state === 0) continue
          if (this.traits[state]! & BlockTrait.occluding) graph.setOpaque(x, y, z)
          const { blockEntity } = this.models.facts.of(state)
          if (!blockEntity || (blockEntity.kind !== 'heads' && this.config.disableBlockEntityTextures)) continue
          const key = `${sx * 16 + x},${sy * 16 + y},${sz * 16 + z}`
          // the custom model is all there is to see
          if (customModels?.[key]) continue
          if (blockEntity.kind === 'signs') found.signs[key] = blockEntity.meta
          else if (blockEntity.kind === 'heads') found.heads[key] = blockEntity.meta
          else found.banners[key] = { ...blockEntity.meta, blockLightNorm: this.blockLight(cell) / 15, skyLightNorm: this.skyLight(cell) / 15 }
        }
      }
    }
    return { ...found, visibilitySet: packVisibilitySet(graph.resolve()) }
  }
}

/** How many of the bits before `bit` are set. */
const bitsBelow = (mask: number, bit: number) => {
  let count = 0
  for (let rest = mask & ((1 << bit) - 1); rest !== 0; rest &= rest - 1) count++
  return count
}

/** The memory of these arrays goes to the page instead of being copied. */
export const transferablesOf = (geometry: MesherGeometryOutput): ArrayBuffer[] => {
  const buffers = new Set<ArrayBuffer>()
  for (const part of [geometry, geometry.blend, geometry.shaderCubes]) {
    for (const value of Object.values(part ?? {})) if (ArrayBuffer.isView(value)) buffers.add(value.buffer as ArrayBuffer)
  }
  return [...buffers]
}
