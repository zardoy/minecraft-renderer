import worldBlockProvider from 'mc-assets/dist/worldBlockProvider'
import moreBlockData from '../lib/moreBlockDataGenerated.json'
import { foliageSwayBase, foliageSwayLevel, tagFoliageUv } from '../mesher-shared/foliageSway'
import {
  buildElementRotation,
  buildRotationMatrix,
  elemFaces,
  faceLightCellOffset,
  matmul3,
  matmulmat3,
  vecadd3,
  vecsub3
} from '../mesher-shared/modelsGeometryCommon'
import { type BlockStateModelInfo, getBlockAssetsCacheKey, type MesherConfig } from '../mesher-shared/shared'
import { type Tint, tintOf, type TintTable } from '../mesher-shared/tints'
import { getSideShading } from '../mesher-shared/vertexShading'
import type { BlockProperties } from '../mesher-shared/blockTraits'
import { type BlockFacts, BlockFactsTable, completeProperties } from './blockFacts'
import { type OcclusionShape, rectOfVertices, shapeOfBoxes, shapeOfSides, type SideRect } from './occlusionShapes'
import { type CornerCells, cornerCells, sideOf, SIDES, type SideName } from './sides'
import { type Offset, step } from './snapshot'

/** Drawn by the cube shader: one tile of the atlas over a whole side of the block. */
export type FaceTile = { index: number; flipU: boolean; flipV: boolean }

/** One face of a block model with everything that is the same wherever the block is. */
export type ModelFace = {
  /** Index in `SIDES`, -1 for a slanted one. */
  side: number
  /** Not drawn when the block in front covers the whole side. */
  cullable: boolean
  /** What the block in front has to cover to hide it, when it can be hidden at all. */
  hiddenWhenCovered?: SideRect
  tile?: FaceTile
  /** x, y, z for each of the four corners, 0 to 1 in the block. */
  positions: number[]
  normal: Offset
  /** u, v for each corner, on the atlas. */
  uvs: number[]
  /** The same everywhere, or by biome name. */
  tint: Tint | TintTable
  /** Brightness by the shading of a corner, 0 (dark) to 3. */
  shades: number[]
  /** Corners are darkened by the blocks around them, and have light of their own. */
  smooth: boolean
  /** To the cell it is seen from. */
  layer: number
  /** Its corners get the same light as those of a whole block on this side, and Rust has already added that up. */
  hasSideLight: boolean
  cells: readonly CornerCells[]
}

export type CompiledModel = {
  /** Drawn with what is behind it, after everything else. */
  blend: boolean
  faces: ModelFace[]
}

export type LiquidTexture = { u: number; v: number; su: number; sv: number }

export type BlockModelsSetup = {
  version: string
  blockstatesModels: unknown
  blocksAtlas: { latest: unknown }
  config: Pick<MesherConfig, 'shadingTheme' | 'cardinalLight' | 'shaderCubeBlocks' | 'shaderCubeCutout' | 'debugModelVariant'>
}

type Provider = ReturnType<typeof worldBlockProvider>
type ModelVariant = ReturnType<Provider['getAllResolvedModels0_1']>[number][number] & { ao?: boolean }
type Element = ModelVariant['elements'][number]
type Matrix = number[][] | null

const TILE = 16
/** The cube shaders have 12 bits for the tile. */
const MAX_TILES = 4096
const NOTHING: CompiledModel = { blend: false, faces: [] }
const BLENDED_NAMES = Object.keys(moreBlockData.hasSemiTransparentTextuersRegex).map(pattern => new RegExp(pattern))

const fillsBlock = ({ from, to }: Element) => from.every(value => value === 0) && to.every(value => value === 16)

/** The first variant of every part, unless the playground asks for others. */
const chosenVariants = (parts: ModelVariant[][], wanted?: number[]) =>
  parts.flatMap((variants, part) => variants[wanted?.[part] ?? wanted?.[0] ?? 0] ?? variants[0] ?? [])

const rotationOf = (model: ModelVariant): Matrix => {
  let matrix: Matrix = null
  for (const axis of ['x', 'y', 'z'] as const) {
    if (model[axis] === undefined) continue
    const rotation = buildRotationMatrix(axis, -model[axis]!)
    matrix = matrix ? matmulmat3(matrix, rotation) : rotation
  }
  return matrix
}

const rounded = (vector: ArrayLike<number>) => [0, 1, 2].map(axis => Math.round(vector[axis]!) + 0) as unknown as Offset

/**
 * The block models of one setup (version, resource pack and options). A model is put together when its state is seen for the first time,
 * after that a mesh job only has to add positions, light and biome colours.
 */
export class BlockModels {
  readonly facts: BlockFactsTable
  readonly water?: LiquidTexture
  readonly lava?: LiquidTexture
  private readonly provider: Provider
  private readonly atlas: { width: number; height: number; tileSize: number }
  /** By state. */
  private readonly models: CompiledModel[] = []
  /** By state and what else decides: the name of a custom model, or what is around the block. */
  private readonly specialModels = new Map<string, CompiledModel>()
  private readonly shapes: Array<OcclusionShape | null> = []
  private modelInfo: Record<string, BlockStateModelInfo> = {}
  private readonly reported = new Set<string>()

  constructor(private readonly setup: BlockModelsSetup) {
    this.facts = new BlockFactsTable(setup.version)
    this.provider = worldBlockProvider(setup.blockstatesModels, setup.blocksAtlas, 'latest')
    this.atlas = setup.blocksAtlas.latest as BlockModels['atlas']
    this.water = this.provider.getTextureInfo('water_still')
    this.lava = this.provider.getTextureInfo('lava_still')
  }

  /** @param at the facts of the blocks around it, by offset */
  of(block: BlockFacts, at: (x: number, y: number, z: number) => BlockFacts): CompiledModel {
    if (!block.completedBy) return (this.models[block.state] ??= this.compile(block, block.properties))
    const { key, properties } = completeProperties(block, at)
    return this.special(`${block.state}/${key}`, () => this.compile(block, properties))
  }

  /** A model a server put on this block. The block keeps its properties, like the direction it faces. */
  custom(block: BlockFacts, name: string): CompiledModel {
    return this.special(`${block.state}:${name}`, () => this.compile(block, block.properties, name))
  }

  /** What a block hides of the ones next to it, `null` for nothing. */
  shapeOf(state: number): OcclusionShape | null {
    let shape = this.shapes[state]
    if (shape === undefined) shape = this.shapes[state] = this.makeShape(this.facts.of(state))
    return shape
  }

  /** What is known about models since the last call, for the debug screen. */
  takeModelInfo(): Record<string, BlockStateModelInfo> | undefined {
    const news = this.modelInfo
    this.modelInfo = {}
    return Object.keys(news).length > 0 ? news : undefined
  }

  private special(key: string, make: () => CompiledModel): CompiledModel {
    let model = this.specialModels.get(key)
    if (!model) this.specialModels.set(key, (model = make()))
    return model
  }

  private resolve(block: BlockFacts, properties: BlockProperties, customName?: string): ModelVariant[][] {
    const name = customName ?? block.name
    const info: BlockStateModelInfo = { cacheKey: getBlockAssetsCacheKey(block.state, customName), issues: [], modelNames: [], conditions: [] }
    try {
      return this.provider.getAllResolvedModels0_1(
        { name, properties: properties as Record<string, string | number | boolean> },
        // a custom model may not know the properties of the block it replaces
        customName !== undefined,
        info.issues,
        info.modelNames,
        info.conditions
      )
    } catch (err) {
      console.error(`No model for ${name} ${JSON.stringify(properties)}:`, err)
      info.issues.push(String(err))
      return []
    } finally {
      if (!this.reported.has(info.cacheKey)) {
        this.reported.add(info.cacheKey)
        this.modelInfo[info.cacheKey] = info
      }
    }
  }

  private makeShape(block: BlockFacts): OcclusionShape | null {
    if (block.seeThrough || block.state === 0) return null
    const variants = chosenVariants(this.resolve(block, block.properties))
    if (variants.length === 1 && variants[0]!.elements.every(element => fillsBlock(element) && !element.rotation)) {
      const matrix = rotationOf(variants[0]!)
      const names = variants[0]!.elements.flatMap(element => Object.keys(element.faces) as SideName[])
      return shapeOfSides(names.reduce((sides, name) => sides | (1 << sideOf(rounded(matmul3(matrix, elemFaces[name].dir)))), 0))
    }
    return block.boxes.length > 0 ? shapeOfBoxes(block.boxes) : null
  }

  private compile(block: BlockFacts, properties: BlockProperties, customName?: string): CompiledModel {
    if (block.onlyLiquid) return NOTHING
    const parts = this.resolve(block, properties, customName)
    if (parts.length === 0) return NOTHING
    const name = customName ?? block.name
    const blend = block.transparent && BLENDED_NAMES.some(pattern => pattern.test(name))
    const isCube = !block.transparent && parts.length === 1 && parts[0]!.every(model => model.elements.every(fillsBlock))
    const { shaderCubeBlocks, shaderCubeCutout } = this.setup.config
    const context: FaceContext = {
      name,
      properties,
      isCube,
      swayBase: foliageSwayBase(name, properties, isCube),
      // a custom model may use textures the cube shaders do not know
      tiles: shaderCubeBlocks && (isCube || shaderCubeCutout) && !blend && customName === undefined
    }
    return {
      blend,
      faces: chosenVariants(parts, this.setup.config.debugModelVariant).flatMap(model => {
        const matrix = rotationOf(model)
        const smooth = model.ao ?? !block.empty
        return model.elements.flatMap(element =>
          (Object.keys(element.faces) as SideName[]).map(side => this.compileFace(context, element, side, matrix, smooth))
        )
      })
    }
  }

  private compileFace(context: FaceContext, element: Element, name: SideName, matrix: Matrix, smooth: boolean): ModelFace {
    const { from, to } = element
    const face = element.faces[name]!
    const { dir, corners } = elemFaces[name]
    const { localMatrix, localShift } = element.rotation ? buildElementRotation(element.rotation) : { localMatrix: null, localShift: null }
    const center = [8, 8, 8]
    const shift = matrix && vecsub3(center, matmul3(matrix, center))
    const vertices: number[][] = corners.map(corner => {
      const vertex = [0, 1, 2].map(axis => (corner[axis] ? to[axis] : from[axis]))
      const inElement = vecadd3(matmul3(localMatrix, vertex), localShift)
      return vecadd3(matmul3(matrix, inElement), shift).map((value: number) => value / 16)
    })
    const normal = matmul3(matrix, dir) as Offset
    const direction = rounded(normal)
    const side = sideOf(direction)
    const layer = faceLightCellOffset(direction as [number, number, number], vertices)
    const onSide = side !== -1 && step(layer) !== 0

    const { u = 0, v = 0, su = 1, sv = 1 } = face.texture
    const angle = (((face.rotation ?? 0) + (name === 'down' ? 180 : 0)) * Math.PI) / 180
    const [cos, sin] = [Math.cos(angle), -Math.sin(angle)]
    const { shadingTheme, cardinalLight } = this.setup.config
    const shade = getSideShading(direction, shadingTheme, cardinalLight)

    return {
      side,
      cullable: context.isCube || face.cullface !== undefined,
      hiddenWhenCovered: onSide && (context.isCube || face.cullface !== undefined) ? rectOfVertices(side, vertices) : undefined,
      tile: context.tiles && !matrixTurns(matrix) && !element.rotation && !face.rotation && fillsBlock(element) ? this.tileOf(face.texture) : undefined,
      positions: vertices.flat(),
      normal,
      uvs: corners.flatMap(([, , , cornerU, cornerV], corner) => {
        const [x, y] = [cornerU! - 0.5, cornerV! - 0.5]
        const [faceU, faceV] = tagFoliageUv(x * cos - y * sin + 0.5, x * sin + y * cos + 0.5, foliageSwayLevel(context.swayBase, vertices[corner]![1]!))
        return [faceU * su + u, faceV * sv + v]
      }),
      tint: tintOf(face.tintindex, context.name, context.properties),
      shades: [0, 1, 2, 3].map(ao => shade * (shadingTheme === 'high-contrast' ? (ao + 1) / 4 : ao * 0.2 + 0.4)),
      smooth,
      layer: step(layer),
      hasSideLight: onSide && !matrixTurns(matrix),
      cells: corners.map(([x, y, z]) => cornerCells(layer, direction, rounded(matmul3(matrix, [x! * 2 - 1, y! * 2 - 1, z! * 2 - 1]))))
    }
  }

  /** Only for a texture that is exactly one tile, may be mirrored. */
  private tileOf({ u, v, su, sv }: LiquidTexture): FaceTile | undefined {
    const { width, height, tileSize } = this.atlas
    if (tileSize !== TILE) return undefined
    const near = (value: number) => Math.abs(value - Math.round(value)) < 1e-5
    const [column, row, columns, rows] = [(u * width) / TILE, (v * height) / TILE, (su * width) / TILE, (sv * height) / TILE]
    if (![column, row].every(near) || Math.abs(Math.abs(columns) - 1) > 1e-5 || Math.abs(Math.abs(rows) - 1) > 1e-5) return undefined
    const [flipU, flipV] = [columns < 0, rows < 0]
    const index = (Math.round(row) - Number(flipV)) * (width / TILE) + Math.round(column) - Number(flipU)
    return index >= 0 && index < MAX_TILES ? { index, flipU, flipV } : undefined
  }
}

type FaceContext = { name: string; properties: BlockProperties; isCube: boolean; swayBase: number; tiles: boolean }

/** Whether the model is really turned: some say `"y": 0`. */
const matrixTurns = (matrix: Matrix) => matrix?.some((row, y) => row.some((value, x) => value !== Number(x === y))) ?? false
