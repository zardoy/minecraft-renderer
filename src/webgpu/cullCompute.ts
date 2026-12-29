/**
 * GPU-driven section culling and the draw arguments it produces.
 *
 * Per frame and per geometry stream (cubes, quads, blended quads):
 *
 *   1. **cull**: one workgroup per section slot. Lane 0 drops sections Smart Cull found out of sight,
 *      frustum-tests the section's 16^3 box in camera-relative space, drops what is behind nearer blocks (`DepthCull`), keeps the
 *      direction runs that can face the camera, and reserves room in the visible list with one `atomicAdd`. The workgroup then writes
 *      the kept item indices.
 *   2. **finalize**: one workgroup. Turns the visible count into the draw's instance count, fills
 *      the rest of the last draw chunk with a sentinel the vertex shader drops, and resets the
 *      counter for the next frame. The CPU never writes the draw arguments after creation.
 *
 * The draw is one `drawIndexedIndirect` over a shared index buffer of `DRAW_CHUNK_QUADS` quads
 * ([0,1,2, 2,1,3] per quad); each instance is one chunk of the visible list. Large instances keep
 * vertex waves full (tiny 4-6 vertex instances waste most of a wave on many GPUs), and the index
 * buffer lets the GPU reuse the 4 corner vertices of a quad instead of shading 6.
 */

import * as THREE from 'three/webgpu'
import {
  Fn,
  If,
  Loop,
  uint,
  int,
  float,
  vec3,
  vec2,
  vec4,
  ivec2,
  abs,
  floor,
  log2,
  clamp,
  max,
  min,
  Break,
  uniform,
  atomicAdd,
  atomicLoad,
  atomicStore,
  workgroupBarrier,
  workgroupId,
  localId
} from 'three/tsl'

import { SECTION_META_STRIDE, RUN_COUNTS_OFFSET, FACE_DIRECTIONS } from './globalBlockBufferGPU'
import { storageTyped, workgroupArrayTyped, node } from './shaders/tslCompat'
import type { SectionFadeGPU } from './sectionFadeGPU'
import { createGpuAttribute, type GpuStorageHost } from './gpuStorage'
import { PYRAMID_LENGTH, PYRAMID_SIZE, type DepthPyramid } from './depthPyramid'
import { OCCLUSION_GRID_SIZE, OCCLUSION_MASK_WORDS, OCCLUSION_MAX_HEIGHT } from '../lib/occlusionGrid'

const CULL_WORKGROUP_SIZE = 64
const FINALIZE_WORKGROUP_SIZE = 256

/** Quads per draw instance (65536 corner vertices, indices 0..65535). */
export const DRAW_CHUNK_QUADS = 16_384
export const DRAW_CHUNK_INDICES = DRAW_CHUNK_QUADS * 6

/** Visible-list entry past the frame's count (tail of the last chunk); the vertex shader drops it. */
export const VISIBLE_SENTINEL = 0xff_ff_ff_ff

/**
 * Draw args buffer (u32):
 *   0..4  drawIndexedIndirect: indexCount, instanceCount, firstIndex, baseVertex, firstInstance
 *   5     visible counter, accumulated by the cull pass, reset by finalize
 *   6     last frame's visible count (stats)
 *   7     items of sections the depth test left out last frame, all directions (`DepthCull`)
 */
export const ARGS_LENGTH = 8
const ARG_INSTANCE_COUNT = 1
export const ARG_COUNTER = 5
export const ARG_LAST_VISIBLE = 6
export const ARG_HIDDEN = 7

export function createDrawArgs(): THREE.IndirectStorageBufferAttribute {
  const args = new Uint32Array(ARGS_LENGTH)
  args[0] = DRAW_CHUNK_INDICES
  return new THREE.IndirectStorageBufferAttribute(args, 1)
}

/** The visible list for a stream of `capacity` items, with room for the sentinel tail; for two draws (`FadeCull`) with room for two. */
export function createVisibleList(host: GpuStorageHost, capacity: number, draws = 1): THREE.StorageBufferAttribute {
  const size = (Math.max(1, Math.ceil(capacity / DRAW_CHUNK_QUADS)) + draws - 1) * DRAW_CHUNK_QUADS
  return createGpuAttribute(host, size, 1).attribute
}

/** Where the item with this index in a draw is in the visible list. */
export const listPlace = (visible: THREE.StorageBufferAttribute, index: any, fromEnd = false): any =>
  fromEnd ? node(uint(visible.count - 1)).sub(index) : index

/**
 * Shared index buffer: DRAW_CHUNK_QUADS quads of [0,1,2, 2,1,3].
 *
 * 32-bit on purpose. three.js widens 16-bit index buffers to 32-bit on WebGPU and rewrites 0xFFFF
 * to the 32-bit primitive-restart value, so the last corner of every chunk (index 65535) became
 * 0xFFFFFFFF: the second triangle of the quad in the last slot of each full chunk was dropped
 * (Safari, a one-frame hole) or stretched to the sentinel position (Chrome, a thin line to the top
 * right). As a Uint32Array three uploads it unchanged.
 */
export function createChunkIndex(): THREE.BufferAttribute {
  const indices = new Uint32Array(DRAW_CHUNK_INDICES)
  for (let q = 0; q < DRAW_CHUNK_QUADS; q++) {
    const v = q * 4
    const i = q * 6
    indices[i] = v
    indices[i + 1] = v + 1
    indices[i + 2] = v + 2
    indices[i + 3] = v + 2
    indices[i + 4] = v + 1
    indices[i + 5] = v + 3
  }
  return new THREE.BufferAttribute(indices, 1)
}

/**
 * Whether any face of a direction in a section can face the camera: an UP face at height h does iff
 * the camera is above h, so the UP run survives iff the section's lowest point is below the camera.
 * `camera` is its place in the space of the box, whose origin is the player's eye: up to 4 blocks
 * away in third person. Conservative at section granularity (a section around the camera keeps all six).
 * Order matches faceId: UP, DOWN, EAST, WEST, SOUTH, NORTH.
 */
export const DIRECTION_VISIBLE: ReadonlyArray<(boxMin: any, boxMax: any, camera: any) => any> = [
  (boxMin, _boxMax, camera) => boxMin.y.lessThan(camera.y),
  (_boxMin, boxMax, camera) => boxMax.y.greaterThan(camera.y),
  (boxMin, _boxMax, camera) => boxMin.x.lessThan(camera.x),
  (_boxMin, boxMax, camera) => boxMax.x.greaterThan(camera.x),
  (boxMin, _boxMax, camera) => boxMin.z.lessThan(camera.z),
  (_boxMin, boxMax, camera) => boxMax.z.greaterThan(camera.z)
]

export type CullUniforms = ReturnType<typeof createCullUniforms>

export function createCullUniforms() {
  return {
    // vec3 + int() at use sites: section indices are exact in float32 at any renderable range
    sectionOriginRel: uniform(new THREE.Vector3(0, 0, 0)),
    originDelta: uniform(new THREE.Vector3(0, 0, 0)),
    cameraOriginFrac: uniform(new THREE.Vector3(0, 0, 0)),
    /** Camera relative to the scene origin (the eye): third person distance, view bobbing. */
    cameraOffset: uniform(new THREE.Vector3(0, 0, 0)),
    /** 0 = keep every section (debug / parity checks). */
    frustumCullEnabled: uniform(1),
    /** 0 = keep every direction run. */
    faceDirectionCullEnabled: uniform(1),
    /** 1 = drop the sections with a hidden bit (Smart Cull). */
    occlusionCullEnabled: uniform(0),
    /** Section y of bit 0 in the hidden masks. */
    occlusionMinY: uniform(0),
    /** From the space of the section boxes to clip space, for `DepthCull`. */
    toClip: uniform(new THREE.Matrix4())
  }
}

export type CullResources = {
  sectionMeta: THREE.StorageBufferAttribute
  visible: THREE.StorageBufferAttribute
  args: THREE.IndirectStorageBufferAttribute
  /** 6 planes as vec4(nx, ny, nz, d), camera-relative. */
  frustumPlanes: THREE.StorageBufferAttribute
  /** `OcclusionGrid.hidden`. */
  occlusion: THREE.StorageBufferAttribute
}

/**
 * See-through faces have to be drawn far to near, and `atomicAdd` hands out places in whatever order the GPU gets to the sections.
 * So their cull runs twice: `count` adds each section's items to the bucket of its distance, `createBucketStarts` turns the counts
 * into places (far first), `write` fills them.
 *
 * The distance is counted in sections, along the grid (|dx| + |dy| + |dz| from the camera's section). Every section border a line of
 * sight crosses adds one to it, so of two sections where one covers the other, the covered one always has the larger distance: the
 * order is exact, and sections in the same bucket may go in any order.
 */
export type SortedCull = { buckets: THREE.StorageBufferAttribute; phase: 'count' | 'write' }

/** Farther sections share the last bucket (render distance 40 with a full world height still fits). */
export const DISTANCE_BUCKETS = 128

/** Counts of all buckets, then their places in the visible list. */
export const createDistanceBuckets = (): THREE.StorageBufferAttribute => new THREE.StorageBufferAttribute(new Uint32Array(DISTANCE_BUCKETS * 2), 1)

/** Places of the buckets, farthest first; also clears the counts for the next frame. One workgroup. */
export function createBucketStarts(buckets: THREE.StorageBufferAttribute) {
  const buf = storageTyped(buckets, 'uint', DISTANCE_BUCKETS * 2).toAtomic()
  return Fn(() => {
    const next = uint(0).toVar()
    Loop({ start: uint(0), end: uint(DISTANCE_BUCKETS), type: 'uint', condition: '<' }, ({ i }: { i: any }) => {
      const bucket = uint(DISTANCE_BUCKETS - 1)
        .sub(i)
        .toVar()
      const count = node(atomicLoad(buf.element(bucket))).toVar()
      atomicStore(buf.element(bucket.add(uint(DISTANCE_BUCKETS))), next)
      atomicStore(buf.element(bucket), uint(0))
      next.addAssign(count)
    })
  })().computeKernel([1, 1, 1])
}

/**
 * Leaves out sections that are completely behind nearer blocks. The world is drawn in two steps, so that nothing is ever missing:
 *
 *   1. `known`: the sections that were in sight in the last frame, a good guess for this one.
 *   2. The depth pyramid is made from what that drew. `rest` tests every section against it, remembers the result for the next frame
 *      (`seen`), and draws those in sight that step 1 did not.
 *
 * `all` is for a stream that hides nothing itself and is drawn once, in step 2 (see-through faces).
 */
export type DepthCull = {
  pyramid: DepthPyramid
  phase: 'known' | 'rest' | 'all'
  /** One u32 per section slot, not for `all`. A slot that got another section only costs one frame of a wrong guess. */
  seen?: THREE.StorageBufferAttribute
  /** Blocks by which the faces of a section may stick out of it. */
  margin: number
}

export const createSeenSections = (sections: number): THREE.StorageBufferAttribute => new THREE.StorageBufferAttribute(new Uint32Array(sections), 1)

/** Up to this many pyramid values per side are looked at. More finds more hidden sections: with 2 it was 44% of the faces, 4: 59%, 8: 63%. */
const PYRAMID_SPAN = 8

/** 1 if nothing in the box can be in front of what the pyramid saw. */
export function behindPyramid(pyramid: DepthPyramid, toClip: any, boxMin: any, boxMax: any): any {
  const values = storageTyped(pyramid.values, 'float', PYRAMID_LENGTH).toReadOnly()
  const lo = vec2(2).toVar()
  const hi = vec2(-2).toVar()
  const nearest = float(0).toVar()
  const hidden = uint(1).toVar()
  for (let corner = 0; corner < 8; corner++) {
    const at = vec4(corner & 1 ? boxMax.x : boxMin.x, corner & 2 ? boxMax.y : boxMin.y, corner & 4 ? boxMax.z : boxMin.z, 1)
    const clip = node(toClip).mul(at).toVar()
    // reaches to the camera or behind it
    If(clip.w.lessThan(float(0.06)), () => {
      hidden.assign(uint(0))
    })
    const p = clip.xyz.div(node(max)(clip.w, float(0.06))).toVar()
    lo.assign(node(min)(lo, p.xy))
    hi.assign(node(max)(hi, p.xy))
    nearest.assign(node(max)(nearest, p.z))
  }

  If(hidden.equal(uint(1)), () => {
    const scale = uniform(pyramid.scale)
    const last = node(uniform(pyramid.dims)).sub(1)
    const texel = (x: any, y: any) => node(ivec2)(node(clamp)(floor(vec2(x.mul(0.5).add(0.5), y.mul(-0.5).add(0.5)).mul(scale)), vec2(0), last))
    const from = node(texel(lo.x, hi.y)).toVar()
    const to = node(texel(hi.x, lo.y)).toVar()
    const span = float(node(max)(to.x.sub(from.x), to.y.sub(from.y))).toVar()
    // the level where the rectangle is at most PYRAMID_SPAN steps wide
    const level = uint(node(max)(floor(log2(node(max)(span, 1).div(PYRAMID_SPAN))).add(1), 0)).toVar()
    const start = uint(4 ** Math.log2(PYRAMID_SIZE * 2))
      .sub(node(uint(1)).shiftLeft(uint(Math.log2(PYRAMID_SIZE * 2) * 2).sub(level.mul(2))))
      .div(uint(3))
      .toVar()
    const x0 = uint(from.x).shiftRight(level).toVar()
    const x1 = uint(to.x).shiftRight(level).toVar()
    const y0 = uint(from.y).shiftRight(level).toVar()
    const y1 = uint(to.y).shiftRight(level).toVar()
    Loop({ start: y0, end: y1, type: 'uint', condition: '<=', name: 'py' } as any, ({ py }: any) => {
      const row = start.add(py.mul(node(uint(PYRAMID_SIZE)).shiftRight(level))).toVar()
      Loop({ start: x0, end: x1, type: 'uint', condition: '<=', name: 'px' } as any, ({ px }: any) => {
        If(values.element(row.add(px)).lessThanEqual(nearest), () => {
          hidden.assign(uint(0))
          Break()
        })
      })
      If(hidden.equal(uint(0)), () => {
        Break()
      })
    })
  })
  return hidden
}

/**
 * Sections that are still fading in. The opaque draws leave them out; the draw that blends them in takes only them and fills the same
 * visible list from its end: a section is in one of the two, so both always fit.
 */
export type FadeCull = { times: SectionFadeGPU; only: boolean }

export type CullOptions = { sorted?: SortedCull; depth?: DepthCull; fade?: FadeCull }

/** Cull node: one workgroup per section slot. */
export function createSectionCull(res: CullResources, u: CullUniforms, { sorted, depth, fade }: CullOptions = {}) {
  const metaBuf = storageTyped(res.sectionMeta, 'int', res.sectionMeta.count * SECTION_META_STRIDE).toReadOnly()
  const visibleBuf = storageTyped(res.visible, 'uint', res.visible.count)
  const argsBuf = storageTyped(res.args, 'uint', ARGS_LENGTH).toAtomic()
  const planesBuf = storageTyped(res.frustumPlanes, 'vec4', 6).toReadOnly()
  const occlusionBuf = storageTyped(res.occlusion, 'uint', res.occlusion.count).toReadOnly()

  const seenBuf = depth?.seen && storageTyped(depth.seen, 'uint', depth.seen.count)
  if (depth?.phase === 'known') seenBuf.toReadOnly()
  const bucketsBuf = sorted && storageTyped(sorted.buckets, 'uint', DISTANCE_BUCKETS * 2).toAtomic()

  // per direction run: where it goes in the visible list, how many, where it starts in the stream
  const runBase = workgroupArrayTyped('uint', FACE_DIRECTIONS)
  const runCount = workgroupArrayTyped('uint', FACE_DIRECTIONS)
  const runSource = workgroupArrayTyped('uint', FACE_DIRECTIONS)

  return Fn(() => {
    const section = workgroupId.x.toVar()
    const lane = localId.x.toVar()
    const m = int(section).mul(int(SECTION_META_STRIDE)).toVar()

    If(lane.equal(uint(0)), () => {
      for (let d = 0; d < FACE_DIRECTIONS; d++) runCount.element(uint(d)).assign(uint(0))

      const itemCount = uint(metaBuf.element(m.add(int(4)))).toVar()
      If(itemCount.greaterThan(uint(0)), () => {
        const itemStart = uint(metaBuf.element(m.add(int(3)))).toVar()

        // section box in the camera-relative space the vertex shaders build
        const boxMin = vec3(
          float(metaBuf.element(m).sub(int(u.sectionOriginRel.x)).mul(int(16))),
          float(
            metaBuf
              .element(m.add(int(1)))
              .sub(int(u.sectionOriginRel.y))
              .mul(int(16))
          ),
          float(
            metaBuf
              .element(m.add(int(2)))
              .sub(int(u.sectionOriginRel.z))
              .mul(int(16))
          )
        )
          .add(u.originDelta)
          .sub(u.cameraOriginFrac)
          .toVar()
        const boxMax = boxMin.add(vec3(16)).toVar()

        const inside = uint(1).toVar()
        If(u.occlusionCullEnabled.greaterThan(float(0.5)), () => {
          const wrap = int(OCCLUSION_GRID_SIZE - 1)
          const column = metaBuf
            .element(m.add(int(2)))
            .bitAnd(wrap)
            .mul(int(OCCLUSION_GRID_SIZE))
            .add(metaBuf.element(m).bitAnd(wrap))
          const y = metaBuf
            .element(m.add(int(1)))
            .sub(int(u.occlusionMinY))
            .toVar()
          If(y.greaterThanEqual(int(0)).and(y.lessThan(int(OCCLUSION_MAX_HEIGHT))), () => {
            const word = occlusionBuf.element(column.mul(int(OCCLUSION_MASK_WORDS)).add(y.shiftRight(int(5))))
            const hidden = word.shiftRight(uint(y.bitAnd(int(31)))).bitAnd(uint(1))
            If(hidden.equal(uint(1)), () => {
              inside.assign(uint(0))
            })
          })
        })
        If(u.frustumCullEnabled.greaterThan(float(0.5)), () => {
          for (let p = 0; p < 6; p++) {
            const plane = planesBuf.element(uint(p)).toVar()
            // the box corner furthest along the plane normal
            const far = vec3(
              plane.x.greaterThanEqual(float(0)).select(boxMax.x, boxMin.x),
              plane.y.greaterThanEqual(float(0)).select(boxMax.y, boxMin.y),
              plane.z.greaterThanEqual(float(0)).select(boxMax.z, boxMin.z)
            )
            If(plane.xyz.dot(far).add(plane.w).lessThan(float(0)), () => {
              inside.assign(uint(0))
            })
          }
        })

        if (fade) {
          If(inside.equal(uint(1)), () => {
            const section = { x: metaBuf.element(m), y: metaBuf.element(m.add(int(1))), z: metaBuf.element(m.add(int(2))) }
            const there = node(fade.times.visibility(section, boxMin.xz.add(8)))
            // one that has not started yet is not drawn at all
            If(fade.only ? there.greaterThanEqual(float(1)).or(there.lessThanEqual(float(0))) : there.lessThan(float(1)), () => {
              inside.assign(uint(0))
            })
          })
        }
        if (depth?.phase === 'known') {
          If(seenBuf.element(section).equal(uint(0)), () => {
            inside.assign(uint(0))
          })
        } else if (depth) {
          If(inside.equal(uint(1)), () => {
            const margin = vec3(depth.margin)
            const inSight = uint(1)
              .sub(behindPyramid(depth.pyramid, u.toClip, boxMin.sub(margin).toVar(), boxMax.add(margin).toVar()))
              .toVar()
            if (seenBuf) {
              // drawn by step 1 already?
              const seen = node(seenBuf.element(section)).toVar()
              If(inSight.add(seen).equal(uint(0)), () => {
                atomicAdd(argsBuf.element(uint(ARG_HIDDEN)), itemCount)
              })
              inside.assign(inSight.mul(uint(1).sub(seen)))
              seenBuf.element(section).assign(inSight)
            } else {
              inside.assign(inSight)
            }
          })
        }

        const allDirections = fade?.only
          ? u.faceDirectionCullEnabled.lessThan(float(0.5)).or(fade.times.bothSides.greaterThan(float(0.5)))
          : u.faceDirectionCullEnabled.lessThan(float(0.5))
        If(inside.equal(uint(1)), () => {
          const total = uint(0).toVar()
          const offset = uint(0).toVar()
          for (let d = 0; d < FACE_DIRECTIONS; d++) {
            const n = uint(metaBuf.element(m.add(int(RUN_COUNTS_OFFSET + d)))).toVar()
            If(DIRECTION_VISIBLE[d]!(boxMin, boxMax, u.cameraOffset).or(allDirections), () => {
              runCount.element(uint(d)).assign(n)
              runSource.element(uint(d)).assign(itemStart.add(offset))
              runBase.element(uint(d)).assign(total)
              total.addAssign(n)
            })
            offset.addAssign(n)
          }
          // a stream without direction runs (quads): one run of everything
          If(offset.equal(uint(0)), () => {
            runCount.element(uint(0)).assign(itemCount)
            runSource.element(uint(0)).assign(itemStart)
            runBase.element(uint(0)).assign(uint(0))
            total.assign(itemCount)
          })

          if (sorted) {
            const gridDistance = (axis: 'x' | 'y' | 'z', index: number) => {
              // the camera's own section: in third person it can be another one than the player's
              const cameraSection = node(floor(node(u.cameraOriginFrac[axis]).add(u.cameraOffset[axis]).div(16)))
              return node(
                abs(
                  metaBuf
                    .element(m.add(int(index)))
                    .sub(int(u.sectionOriginRel[axis]))
                    .sub(int(cameraSection))
                )
              )
            }
            const distance = gridDistance('x', 0).add(gridDistance('y', 1)).add(gridDistance('z', 2))
            const bucket = uint(node(min)(distance, int(DISTANCE_BUCKETS - 1))).toVar()
            if (sorted.phase === 'count') {
              atomicAdd(bucketsBuf.element(bucket), total)
              for (let d = 0; d < FACE_DIRECTIONS; d++) runCount.element(uint(d)).assign(uint(0))
              return
            }
            atomicAdd(argsBuf.element(uint(ARG_COUNTER)), total)
            const base = node(atomicAdd(bucketsBuf.element(bucket.add(uint(DISTANCE_BUCKETS))), total)).toVar()
            for (let d = 0; d < FACE_DIRECTIONS; d++) node(runBase.element(uint(d))).addAssign(base)
            return
          }
          const base = node(atomicAdd(argsBuf.element(uint(ARG_COUNTER)), total)).toVar()
          for (let d = 0; d < FACE_DIRECTIONS; d++) node(runBase.element(uint(d))).addAssign(base)
        })
      })
    })

    workgroupBarrier()

    for (let d = 0; d < FACE_DIRECTIONS; d++) {
      const n = node(runCount.element(uint(d))).toVar()
      If(n.greaterThan(uint(0)), () => {
        const base = node(runBase.element(uint(d))).toVar()
        const source = node(runSource.element(uint(d))).toVar()
        Loop({ start: lane, end: n, type: 'uint', condition: '<', update: CULL_WORKGROUP_SIZE }, ({ i }: { i: any }) => {
          visibleBuf.element(listPlace(res.visible, base.add(i), fade?.only)).assign(source.add(i))
        })
      })
    }
  })().computeKernel([CULL_WORKGROUP_SIZE, 1, 1])
}

/**
 * Finalize node, one workgroup, after the cull. The second step of a frame (`DepthCull`) uses
 * the same list and arguments again and adds to the first one's visible count.
 */
export function createCullFinalize(res: Pick<CullResources, 'visible' | 'args'>, { secondStep = false, fromEnd = false } = {}) {
  const visibleBuf = storageTyped(res.visible, 'uint', res.visible.count)
  const argsBuf = storageTyped(res.args, 'uint', ARGS_LENGTH).toAtomic()
  const shared = workgroupArrayTyped('uint', 2)

  return Fn(() => {
    const lane = localId.x.toVar()
    If(lane.equal(uint(0)), () => {
      const count = node(atomicLoad(argsBuf.element(uint(ARG_COUNTER)))).toVar()
      const chunks = count
        .add(uint(DRAW_CHUNK_QUADS - 1))
        .div(uint(DRAW_CHUNK_QUADS))
        .toVar()
      atomicStore(argsBuf.element(uint(ARG_INSTANCE_COUNT)), chunks)
      if (secondStep) {
        atomicAdd(argsBuf.element(uint(ARG_LAST_VISIBLE)), count)
      } else {
        atomicStore(argsBuf.element(uint(ARG_LAST_VISIBLE)), count)
        atomicStore(argsBuf.element(uint(ARG_HIDDEN)), uint(0))
      }
      atomicStore(argsBuf.element(uint(ARG_COUNTER)), uint(0))
      shared.element(uint(0)).assign(count)
      shared.element(uint(1)).assign(chunks.mul(uint(DRAW_CHUNK_QUADS)))
    })
    workgroupBarrier()
    const count = node(shared.element(uint(0))).toVar()
    const end = node(shared.element(uint(1))).toVar()
    Loop({ start: count.add(lane), end, type: 'uint', condition: '<', update: FINALIZE_WORKGROUP_SIZE }, ({ i }: { i: any }) => {
      visibleBuf.element(listPlace(res.visible, i, fromEnd)).assign(uint(VISIBLE_SENTINEL))
    })
  })().computeKernel([FINALIZE_WORKGROUP_SIZE, 1, 1])
}

/** Extracts the 6 camera-relative frustum planes into the storage buffer. */
const _frustum = new THREE.Frustum()
const _viewProj = new THREE.Matrix4()

export function updateFrustumPlanes(planes: THREE.StorageBufferAttribute, camera: THREE.Camera, reversedDepth = false): void {
  setFrustumPlanes(planes, _viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem, reversedDepth)
}

/** The same from any matrix to clip space. */
export function setFrustumPlanes(
  planes: THREE.StorageBufferAttribute,
  toClip: THREE.Matrix4,
  coordinateSystem: THREE.CoordinateSystem,
  reversedDepth: boolean
): void {
  _frustum.setFromProjectionMatrix(toClip, coordinateSystem, reversedDepth)
  const arr = planes.array as Float32Array
  for (const [i, p] of _frustum.planes.entries()) {
    arr[i * 4] = p.normal.x
    arr[i * 4 + 1] = p.normal.y
    arr[i * 4 + 2] = p.normal.z
    arr[i * 4 + 3] = p.constant
  }
  planes.needsUpdate = true
}
