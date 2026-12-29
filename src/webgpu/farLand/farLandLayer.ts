/**
 * Land beyond the render distance, as coloured columns. Off by default (`farLandDistance`), and never in the Nether: there the top of
 * a column is the bedrock roof.
 *
 * The land itself comes from a `FarLandSource`; nothing here keeps a copy of it (the cells live on the GPU, `FarLandTiles` knows which
 * are there). This class connects the source with the world renderer: it hides far chunks whose real blocks are on screen, and tells
 * how far fog and sky have to reach.
 */

import type { WorldRendererWebGPU } from '../worldRendererWebGPU'
import type { FarLandGPU } from './farLandGPU'
import { MAX_REACH } from './farLandTiles'

export interface FarLandSource {
  /**
   * The far land has no cells of these chunks (cx, cz pairs, nearest first): answer with `FarLandLayer.addColumn`, now or later. Chunks
   * that are not known need no answer, they are added once they are. A chunk is asked for again after it was out of range.
   */
  request(chunks: Int32Array): void
  /** So much is still on its way that asking for more would only make a long queue, in which the nearest land is not the first any more. */
  isBusy?(): boolean
}

type FarLandWorld = Pick<
  WorldRendererWebGPU,
  | 'documentRenderer'
  | 'worldRendererConfig'
  | 'cameraWorldPos'
  | 'renderUpdateEmitter'
  | 'onWorldSwitched'
  | 'worldMinYRender'
  | 'worldMaxYRender'
  | 'getSectionHeight'
  | 'skyboxRenderer'
>

/** Asked for per frame: about 0.3 ms to pack and upload, and all 13,000 chunks are there after 3-4 s. */
const COLUMNS_PER_FRAME = 64
/** While land is arriving the tiles are picked again at most this often. */
const ARRIVAL_PICK_MS = 100
/** Time constants of the fog moving out and in. */
const FOG_OUT_SECONDS = 1.5
const FOG_IN_SECONDS = 0.4

export class FarLandLayer {
  private source: FarLandSource | undefined
  private gpu: FarLandGPU | undefined
  /** Real chunks ("x,z" in blocks) that have all their sections on the screen, but some may still fade in. */
  private readonly arriving = new Set<string>()
  /** Real chunks without a hole. */
  private readonly shown = new Set<string>()
  /** Something disappeared or appeared: pick the tiles in this frame, not at the next `ARRIVAL_PICK_MS`. */
  private urgent = false
  private lastPick = 0
  private fogReach = 0

  constructor(private readonly world: FarLandWorld) {
    world.renderUpdateEmitter.on('chunkFinished', key => {
      if (!this.shown.has(key)) this.arriving.add(key)
    })
    world.onWorldSwitched.push(() => this.clear())
  }

  /** Where the land comes from; without a source there is none. */
  setSource(source: FarLandSource | undefined): void {
    this.source = source
    this.clear()
  }

  /** The cells of a chunk (format: `farLandCells.ts`), the first time or because it changed. The array is not kept. */
  addColumn(cx: number, cz: number, cells: Uint32Array): void {
    this.gpu?.tiles.addColumn(cx, cz, cells)
  }

  /** This chunk is not known any more. */
  removeColumn(cx: number, cz: number): void {
    this.gpu?.tiles.removeColumn(cx, cz)
  }

  /** All land is gone (another world); what is known of the new one is asked for. */
  clear(): void {
    this.gpu?.tiles.clear()
    this.fogReach = 0
  }

  /** The blocks of a real chunk are gone. */
  realChunkRemoved(x: number, z: number): void {
    const key = `${x},${z}`
    this.arriving.delete(key)
    if (this.shown.delete(key)) this.cover(key, false)
  }

  /** All real blocks are gone. */
  realChunksCleared(): void {
    this.arriving.clear()
    for (const key of this.shown) this.cover(key, false)
    this.shown.clear()
  }

  /** The renderer is going away. The source may still answer: nothing happens then. */
  dispose(): void {
    this.source = undefined
    this.gpu = undefined
    this.world.documentRenderer.setFarLand(false)
  }

  private cover(key: string, covered: boolean): void {
    if (!this.gpu) return
    const [x, z] = key.split(',').map(Number) as [number, number]
    this.gpu.tiles.setCovered(Math.floor(x / 16), Math.floor(z / 16), covered)
    this.urgent = true
  }

  /** Once per frame before it is drawn, also while far land is off. */
  update(now: number, deltaSeconds: number): void {
    const { worldRendererConfig: config, documentRenderer, cameraWorldPos: camera, skyboxRenderer } = this.world
    const reach = this.source && config.cardinalLight !== 'nether' ? Math.min(config.farLandDistance * 16, MAX_REACH) : 0
    if (reach > 0 !== !!this.gpu) {
      this.gpu = documentRenderer.setFarLand(reach > 0)
      this.fogReach = 0
      this.urgent = true
      for (const key of this.shown) this.cover(key, true)
    }
    for (const key of this.arriving) {
      if (this.isFadingIn(key, now)) continue
      this.arriving.delete(key)
      this.shown.add(key)
      this.cover(key, true)
    }
    if (!this.gpu) {
      skyboxRenderer.landDistance = 0
      return
    }

    const { tiles, uniforms } = this.gpu
    uniforms.worldMinY.value = this.world.worldMinYRender
    const { version } = tiles
    if (tiles.moveTo(camera.x, camera.z, reach)) this.urgent = true
    if (this.source && !this.source.isBusy?.()) {
      const wanted = tiles.takeWanted(COLUMNS_PER_FRAME)
      if (wanted.length > 0) this.source.request(wanted)
    }
    if (tiles.outdated && (this.urgent || now - this.lastPick >= ARRIVAL_PICK_MS)) tiles.select()
    if (tiles.version !== version) {
      this.lastPick = now
      this.urgent = false
    }

    // only as far as the land is complete: where it ends has to be in the fog
    const target = tiles.completeUntil
    const seconds = target > this.fogReach ? FOG_OUT_SECONDS : FOG_IN_SECONDS
    this.fogReach += (target - this.fogReach) * (1 - Math.exp(-deltaSeconds / seconds))
    skyboxRenderer.landDistance = this.fogReach
  }

  private isFadingIn(key: string, now: number): boolean {
    const { documentRenderer, worldMinYRender, worldMaxYRender } = this.world
    const { fade } = documentRenderer
    const [x, z] = key.split(',')
    const done = fade.now(now) - fade.durationSec
    for (let y = worldMinYRender; y < worldMaxYRender; y += this.world.getSectionHeight()) {
      if (fade.startOf(`${x},${y},${z}`) > done) return true
    }
    return false
  }
}
