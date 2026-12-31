import MinecraftData from 'minecraft-data'
import { type Color, NO_TINT, type Tint, type TintTable, waterTint } from '../mesher-shared/tints'
import { brightened } from '../mesher-shared/vertexShading'
import type { BlockModels, LiquidTexture, ModelFace } from './blockModels'
import { type LandJob, type MeshSetup, NO_LAND } from './messages'
import { SIDES } from './sides'

/** Block columns of a chunk, and its words: two per column for the ground, then two for the crowns of trees. See `farLandCells.ts`. */
const CELLS = 256
const LAYER_WORDS = CELLS * 2
export const LAND_WORDS = LAYER_WORDS * 2

type Look = { color: Color; tint: Tint | TintTable; isWater: boolean; hasSoil?: boolean }

/** What has dirt below it where the land goes down; everything else (sand, stone, terracotta) is taken to go on as it is. */
const ON_SOIL = /^(grass_block|podzol|mycelium|dirt|coarse_dirt|rooted_dirt|dirt_path|farmland|moss_block|pale_moss_block|snow|snow_block)$/

/** The only snow blocks there lie on icebergs. */
const HAS_NO_SOIL = /frozen_ocean$/

const [UP, DOWN] = ['up', 'down'].map(side => SIDES.findIndex(({ name }) => name === side))
const UNKNOWN: Color = [120, 120, 120]

/**
 * Average colour (r, g, b, 0) of every tile, 0 to 255. Averaged as light, like the mipmaps of the blocks, so that a block does not change
 * its colour where the far land begins. What is see-through does not count: the look of leaves is that of the leaves.
 */
export const averageTiles = (pixels: Uint8Array | Uint8ClampedArray, width: number, height: number, tileSize: number): Uint8Array => {
  const [columns, rows] = [Math.floor(width / tileSize), Math.floor(height / tileSize)]
  const out = new Uint8Array(columns * rows * 4)
  for (let tile = 0; tile < columns * rows; tile++) {
    const start = (Math.floor(tile / columns) * width + (tile % columns)) * tileSize
    const sum = [0, 0, 0]
    let weight = 0
    for (let y = 0; y < tileSize; y++) {
      for (let at = (start + y * width) * 4, end = at + tileSize * 4; at < end; at += 4) {
        const alpha = pixels[at + 3]!
        weight += alpha
        for (let channel = 0; channel < 3; channel++) sum[channel]! += pixels[at + channel]! ** 2 * alpha
      }
    }
    if (weight > 0) for (let channel = 0; channel < 3; channel++) out[tile * 4 + channel] = Math.round(Math.sqrt(sum[channel]! / weight))
  }
  return out
}

/** Colour and light, word 0 of a cell. */
const paintedWord = ({ color, tint }: Look, biome: string, light: number): number => {
  const by = (typeof tint === 'function' ? tint(biome) : tint).color
  const [r, g, b] = [0, 1, 2].map(channel => Math.min(255, Math.round(color[channel]! * by[channel]!))) as [number, number, number]
  return r | (g << 8) | (b << 16) | (brightened(light & 15) << 24) | (brightened(light >> 4) << 28)
}

/** Turns the highest blocks of a chunk into coloured cells. */
export class LandColors {
  private readonly looks: Look[] = []
  private readonly trunks: Look[] = []
  private readonly biomes: Record<number, { name: string }>
  private readonly atlas: { width: number; height: number; tileSize: number }

  constructor(
    setup: Pick<MeshSetup, 'version' | 'blocksAtlas'>,
    private readonly models: BlockModels,
    private readonly tileColors: Uint8Array
  ) {
    this.biomes = MinecraftData(setup.version).biomes
    this.atlas = setup.blocksAtlas.latest as LandColors['atlas']
  }

  paint(land: Omit<LandJob, 'type' | 'world' | 'setup'>): Uint32Array {
    const { chunks, states, biomes, tops, light, crownStates, crownTops, crownLows, crownLight } = land
    const cells = new Uint32Array((chunks.length / 2) * LAND_WORDS)
    for (let cell = 0; cell < states.length; cell++) {
      const at = Math.floor(cell / CELLS) * LAND_WORDS + (cell % CELLS) * 2
      const [top, crownTop] = [tops[cell]!, crownTops[cell]!]
      const biome = this.biomes[biomes[cell]!]?.name ?? 'plains'
      const [state, crownState] = [states[cell]!, crownStates[cell]!]
      const hasCrown = crownTop !== NO_LAND
      if (top !== NO_LAND) {
        const isTrunk = hasCrown && top === crownLows[cell]
        const look = isTrunk ? (this.trunks[state] ??= this.lookOf(state, true)) : (this.looks[state] ??= this.lookOf(state))
        cells[at] = paintedWord(look, biome, light[cell]!)
        cells[at + 1] = (top + 4096) | (look.isWater ? 1 << 13 : 0) | (look.hasSoil && !HAS_NO_SOIL.test(biome) ? 1 << 14 : 0)
      }
      if (hasCrown) {
        cells[at + LAYER_WORDS] = paintedWord((this.looks[crownState] ??= this.lookOf(crownState)), biome, crownLight[cell]!)
        cells[at + LAYER_WORDS + 1] = (crownTop + 4096) | ((crownTop - crownLows[cell]!) << 16)
      }
    }
    return cells
  }

  /** `asTrunk`: only the sides of it can be seen. */
  private lookOf(state: number, asTrunk = false): Look {
    const block = this.models.facts.of(state)
    if (block.liquid === 'water' && (block.onlyLiquid || block.empty)) return { color: this.colorAt(this.models.water), tint: waterTint, isWater: true }
    if (block.liquid === 'lava') return { color: this.colorAt(this.models.lava), tint: NO_TINT, isWater: false }
    // the air state: nothing around it that could change its looks
    const air = this.models.facts.of(0)
    const { faces } = this.models.of(block, () => air)
    const face = (asTrunk && faces.find(({ side }) => side !== UP && side !== DOWN)) || topFace(faces)
    return face
      ? { color: this.colorOf(face), tint: face.tint, isWater: false, hasSoil: !asTrunk && ON_SOIL.test(block.name) }
      : { color: UNKNOWN, tint: NO_TINT, isWater: false }
  }

  private colorOf({ uvs }: ModelFace): Color {
    const middle = (first: number) => (uvs[first]! + uvs[first + 2]! + uvs[first + 4]! + uvs[first + 6]!) / 4
    return this.colorAt({ u: middle(0), v: middle(1), su: 0, sv: 0 })
  }

  private colorAt(texture: LiquidTexture | undefined): Color {
    if (!texture) return UNKNOWN
    const { width, height, tileSize } = this.atlas
    const [x, y] = [(texture.u + texture.su / 2) * width, (texture.v + texture.sv / 2) * height]
    const at = (Math.floor(y / tileSize) * Math.floor(width / tileSize) + Math.floor(x / tileSize)) * 4
    return at + 2 < this.tileColors.length ? [this.tileColors[at]!, this.tileColors[at + 1]!, this.tileColors[at + 2]!] : UNKNOWN
  }
}

/** The largest one that looks up, or any when there is none. */
const topFace = (faces: ModelFace[]): ModelFace | undefined => {
  const areaOf = ({ positions }: ModelFace) => {
    const extent = (axis: number) => {
      const values = [0, 3, 6, 9].map(corner => positions[corner + axis]!)
      return Math.max(...values) - Math.min(...values)
    }
    return extent(0) * extent(2)
  }
  const up = faces.filter(({ side }) => side === UP)
  let best = up[0]
  for (const face of up) if (areaOf(face) > areaOf(best!)) best = face
  return best ?? faces[0]
}
