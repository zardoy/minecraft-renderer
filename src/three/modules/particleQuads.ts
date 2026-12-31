import * as THREE from 'three'

/**
 * Camera-facing textured squares drawn with one call. Fill it once per frame: `begin`, `add` per particle, `end`.
 * Vertices are relative to `begin`'s anchor, so they keep their precision far from 0,0.
 */
export class ParticleQuads {
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.Material>
  private readonly positions: THREE.BufferAttribute
  private readonly uvs: THREE.BufferAttribute
  private readonly colors: THREE.BufferAttribute
  private count = 0
  /** Drawn once empty, so the shader is compiled while the world loads and not in the frame of the first particle. */
  private compiled = false
  private eyeX = 0
  private eyeY = 0
  private eyeZ = 0

  constructor(
    material: THREE.Material,
    private readonly capacity: number
  ) {
    const attribute = (size: number) => new THREE.BufferAttribute(new Float32Array(capacity * 4 * size), size).setUsage(THREE.DynamicDrawUsage)
    this.positions = attribute(3)
    this.uvs = attribute(2)
    this.colors = attribute(3)
    const indices = new Uint16Array(capacity * 6)
    for (let i = 0; i < capacity; i++)
      indices.set(
        [0, 2, 1, 2, 3, 1].map(corner => i * 4 + corner),
        i * 6
      )

    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', this.positions)
    geometry.setAttribute('uv', this.uvs)
    geometry.setAttribute('color', this.colors)
    geometry.setIndex(new THREE.BufferAttribute(indices, 1))
    this.mesh = new THREE.Mesh(geometry, material)
    this.mesh.frustumCulled = false
    this.mesh.onAfterRender = () => {
      this.compiled = true
    }
  }

  /** The eye the squares turn to, relative to the anchor. */
  begin(eyeX: number, eyeY: number, eyeZ: number): void {
    this.count = 0
    this.eyeX = eyeX
    this.eyeY = eyeY
    this.eyeZ = eyeZ
  }

  /** A square of `size` around x, y, z (relative to the anchor), upright and turned to the eye. */
  add(x: number, y: number, z: number, size: number, u: number, v: number, su: number, sv: number, color: readonly number[]): void {
    if (this.count >= this.capacity) return
    const i = this.count++
    let nx = this.eyeX - x
    let ny = this.eyeY - y
    let nz = this.eyeZ - z
    const length = Math.hypot(nx, ny, nz) || 1
    nx /= length
    ny /= length
    nz /= length
    // right = up x normal, top = normal x right
    const flat = Math.hypot(nx, nz)
    const rx = flat > 1e-6 ? nz / flat : 1
    const rz = flat > 1e-6 ? -nx / flat : 0
    const half = size / 2
    const tx = ny * rz * half
    const ty = (nz * rx - nx * rz) * half
    const tz = -ny * rx * half
    const hx = rx * half
    const hz = rz * half

    const p = this.positions.array
    p[i * 12] = x - hx + tx
    p[i * 12 + 1] = y + ty
    p[i * 12 + 2] = z - hz + tz
    p[i * 12 + 3] = x + hx + tx
    p[i * 12 + 4] = y + ty
    p[i * 12 + 5] = z + hz + tz
    p[i * 12 + 6] = x - hx - tx
    p[i * 12 + 7] = y - ty
    p[i * 12 + 8] = z - hz - tz
    p[i * 12 + 9] = x + hx - tx
    p[i * 12 + 10] = y - ty
    p[i * 12 + 11] = z + hz - tz

    const uv = this.uvs.array
    uv[i * 8] = u
    uv[i * 8 + 1] = v
    uv[i * 8 + 2] = u + su
    uv[i * 8 + 3] = v
    uv[i * 8 + 4] = u
    uv[i * 8 + 5] = v + sv
    uv[i * 8 + 6] = u + su
    uv[i * 8 + 7] = v + sv

    const c = this.colors.array
    for (let corner = 0; corner < 4; corner++) {
      c[i * 12 + corner * 3] = color[0]!
      c[i * 12 + corner * 3 + 1] = color[1]!
      c[i * 12 + corner * 3 + 2] = color[2]!
    }
  }

  end(): void {
    this.mesh.visible = this.count > 0 || !this.compiled
    // an unfilled square is a single point: nothing on screen
    this.mesh.geometry.setDrawRange(0, Math.max(this.count, 1) * 6)
    if (this.count === 0) return
    for (const attribute of [this.positions, this.uvs, this.colors]) {
      attribute.clearUpdateRanges()
      attribute.addUpdateRange(0, this.count * 4 * attribute.itemSize)
      attribute.needsUpdate = true
    }
  }

  dispose(): void {
    this.mesh.geometry.dispose()
  }
}
