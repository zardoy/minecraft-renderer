import { Vec3 } from 'vec3'
import { getBlockMeta } from '../wasm-mesher/bridge/convertChunk'
import { createGeometryIndexArray } from '../wasm-mesher/bridge/geometryIndices'
import { renderWasmOutputToGeometry, type WasmGeometryOutput } from '../wasm-mesher/bridge/render-from-wasm'
import type { ExportedSection } from '../mesher-shared/exportedGeometryTypes'
import { type BlockEntityMetadataTarget, collectBlockEntityMetadata } from '../mesher-shared/blockEntityMetadata'
import { setBlockStatesData } from '../mesher-shared/models'
import type { BlockStateModelInfo, CustomBlockModels, MesherConfig, MesherGeometryBucketData, MesherGeometryOutput } from '../mesher-shared/shared'
import { SHADER_CUBES_FORMAT_VERSION } from '../mesher-shared/shaderCubeFormat'
import { SnapshotWorld, type MeshSnapshot } from '../mesher-shared/snapshotWorld'
import { packVisibilitySet } from '../mesher-shared/visibilitySet'
import { VisGraph } from '../mesher-shared/visGraph'
import type { MeshSetup } from './messages'

type Wasm = Pick<typeof import('../wasm-mesher/runtime-build/wasm_mesher.js'), 'meshSnapshot'>

const bucketOf = (geometry: ExportedSection['geometry']): MesherGeometryBucketData => ({
  positions: new Float32Array(geometry.positions),
  normals: new Float32Array(geometry.normals),
  colors: new Float32Array(geometry.colors),
  skyLights: new Float32Array(geometry.skyLights),
  blockLights: new Float32Array(geometry.blockLights),
  uvs: new Float32Array(geometry.uvs),
  indices: createGeometryIndexArray(geometry.indices)
})

/**
 * Turns a snapshot into the geometry of its section. The result depends on the snapshot, the setup and the custom models, and on nothing
 * that was meshed before.
 */
export class SectionMesher {
  private readonly world: SnapshotWorld
  private readonly config: MesherConfig
  private readonly version: string

  constructor(
    private readonly wasm: Wasm,
    setup: Pick<MeshSetup, 'version' | 'blockstatesModels' | 'blocksAtlas' | 'config'>
  ) {
    this.version = setup.version
    this.config = { ...setup.config, version: setup.version }
    setBlockStatesData(setup.blockstatesModels, setup.blocksAtlas, setup.config.outputFormat === 'webgpu')
    // the model of a state is looked up once per setup
    ;(globalThis as any).__wasmBlockModelCache = new Map()
    this.world = new SnapshotWorld(setup.version)
    this.world.config = this.config
  }

  mesh(snapshot: MeshSnapshot, customModels?: Array<[string, CustomBlockModels]>): MesherGeometryOutput {
    this.world.snapshot = snapshot
    this.world.customBlockModels = new Map(customModels)
    const { sx, sy, sz } = snapshot
    const [x, y, z] = [sx * 16, sy * 16, sz * 16]
    const meta = getBlockMeta(this.version)
    const faces = this.wasm.meshSnapshot(
      sx,
      sy,
      sz,
      snapshot.states,
      snapshot.light,
      meta.invisibleBlocks,
      meta.transparentBlocks,
      meta.noAoBlocks,
      meta.cullIdenticalBlocks,
      meta.occludingBlocks,
      this.config.enableLighting !== false,
      this.config.smoothLighting !== false
    ) as WasmGeometryOutput
    const exported = renderWasmOutputToGeometry(faces, this.version, `${x},${y},${z}`, { x: x + 8, y: y + 8, z: z + 8 }, this.world, {
      sectionHeight: 16,
      shaderCubes: this.config.shaderCubeBlocks === true,
      shaderCubeCutout: this.config.shaderCubeCutout === true
    })
    const { blendGeometry, shaderCubes } = exported
    return {
      sectionYNumber: (y - this.config.worldMinY) >> 4,
      chunkKey: `${x},${z}`,
      sectionStartX: x,
      sectionEndX: x + 16,
      sectionStartY: y,
      sectionEndY: y + 16,
      sectionStartZ: z,
      sectionEndZ: z + 16,
      sx: x + 8,
      sy: y + 8,
      sz: z + 8,
      ...bucketOf(exported.geometry),
      indicesCount: exported.geometry.indices.length,
      using32Array: exported.geometry.positions.length / 3 > 65_536,
      tiles: {},
      hadErrors: false,
      blocksCount: faces.blocks.length,
      ...this.blockEntitiesAndVisibility(x, y, z),
      ...(shaderCubes?.count
        ? { shaderCubes: { words: new Uint32Array(shaderCubes.words), count: shaderCubes.count, formatVersion: SHADER_CUBES_FORMAT_VERSION } }
        : undefined),
      ...(blendGeometry?.indices.length ? { blend: bucketOf(blendGeometry) } : undefined)
    }
  }

  /** What is known about block models since the last call (the block info of the debug screen). */
  takeModelInfo(): Record<string, BlockStateModelInfo> | undefined {
    const { blockStateModelInfo, sentBlockStateModels } = this.world
    const news = [...blockStateModelInfo].filter(([key]) => !sentBlockStateModels.has(key))
    if (news.length === 0) return undefined
    for (const [key] of news) sentBlockStateModels.add(key)
    return Object.fromEntries(news)
  }

  private blockEntitiesAndVisibility(x: number, y: number, z: number): BlockEntityMetadataTarget & { visibilitySet: number } {
    const target: BlockEntityMetadataTarget = { signs: {}, heads: {}, banners: {} }
    const { occludingLookup } = getBlockMeta(this.version)
    const { states } = this.world.snapshot
    const graph = new VisGraph()
    const at = new Vec3(0, 0, 0)
    for (let index = 0; index < 4096; index++) {
      const [dx, dy, dz] = [index & 15, index >> 8, (index >> 4) & 15]
      const state = states[dx + 1 + (dz + 1) * 18 + (dy + 1) * 324]!
      if (state === 0) continue
      if (occludingLookup[state]) graph.setOpaque(dx, dy, dz)
      ;[at.x, at.y, at.z] = [x + dx, y + dy, z + dz]
      const block = this.world.getBlock(at)
      if (block) collectBlockEntityMetadata(block, at.x, at.y, at.z, target, this.config, this.world)
    }
    return { ...target, visibilitySet: packVisibilitySet(graph.resolve()) }
  }
}

/** The memory of these arrays goes to the page instead of being copied. */
export const transferablesOf = (geometry: MesherGeometryOutput): ArrayBuffer[] => {
  const buffers = new Set<ArrayBuffer>()
  for (const part of [geometry, geometry.blend, geometry.shaderCubes]) {
    for (const value of Object.values(part ?? {})) if (ArrayBuffer.isView(value)) buffers.add(value.buffer as ArrayBuffer)
  }
  return [...buffers]
}
