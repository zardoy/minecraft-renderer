import * as THREE from 'three'
import type { BlockEffects, BlockMaterialKind } from './blockEffects'
import type { CubeDrawSpan } from './cubeDrawSpans'
import type { GlobalBlockBuffer } from './globalBlockBuffer'
import { INDICES_PER_QUAD, type GlobalLegacyBuffer, type LegacyDrawSpan, type VisibleSectionSpan } from './globalLegacyBuffer'

type Pass<S> = {
  mesh: THREE.Mesh
  material: THREE.ShaderMaterial
  /** the same faces again, drawn as lines (matrix reveal), only while that is the look */
  lines: { mesh: THREE.Mesh; material: THREE.ShaderMaterial } | null
  /** the terrain material this one is a blended copy of (uniforms shared) */
  source: THREE.ShaderMaterial
  spans: S[]
}

/**
 * Chunk fade, the plain look: the opaque geometry of sections that are still fading in is left out of the terrain pass and drawn
 * here, after it, with alpha blending (alpha = fade progress, SECTION_FADE_SET_ALPHA). A real see-through fade over the terrain or
 * sky behind, at any resolution (an ordered dither read as a dot grid on 1x displays).
 *
 * Same trick as the sun shadow casters: a mesh sharing the global buffer's geometry (three binds its attributes, the buffer keeps
 * its own instanced draw suppressed) whose onAfterRender issues the fading sections' spans. Sections are drawn far to near and
 * write depth, so a fading section hides its own back parts like the opaque terrain would.
 */
export class SectionFadePass {
  private cube: Pass<CubeDrawSpan> | null = null
  private legacy: Pass<LegacyDrawSpan> | null = null

  constructor(
    private readonly scene: THREE.Object3D,
    private readonly blockEffects: BlockEffects
  ) {}

  /** `cubeSections` / `legacySections`: the fading sections of each buffer that passed the cull. */
  update(
    cubeBuffer: GlobalBlockBuffer | null,
    cubeSections: VisibleSectionSpan[],
    legacyBuffer: GlobalLegacyBuffer | null,
    legacySections: VisibleSectionSpan[]
  ): void {
    if (cubeBuffer && cubeSections.length > 0) {
      const pass = (this.cube = this.ensurePass<CubeDrawSpan>(this.cube, 'cube', cubeBuffer.mesh, 'cubeFade', (renderer, material, spans) =>
        cubeBuffer.drawSpans(renderer, material, spans)
      ))
      pass.spans = orderedSpans(cubeSections, key => {
        const start = cubeBuffer.getSectionDrawStart(key)
        const count = cubeBuffer.getSectionDrawCount(key)
        return start === undefined || !count ? null : { start, count }
      })
    } else if (this.cube) {
      this.cube.spans = []
    }

    if (legacyBuffer && legacySections.length > 0) {
      const pass = (this.legacy = this.ensurePass<LegacyDrawSpan>(this.legacy, 'legacy', legacyBuffer.mesh, 'legacyFade', (renderer, _material, spans) =>
        legacyBuffer.drawIndexSpans(renderer, spans)
      ))
      pass.spans = orderedSpans(legacySections, key => {
        const start = legacyBuffer.getSectionDrawStart(key)
        const count = legacyBuffer.getSectionDrawCount(key)
        return start === undefined || !count ? null : { indexStart: start * INDICES_PER_QUAD, indexCount: count * INDICES_PER_QUAD }
      })
    } else if (this.legacy) {
      this.legacy.spans = []
    }

    for (const pass of [this.cube, this.legacy]) {
      if (pass) this.setVisible(pass, pass.spans.length > 0)
    }
  }

  clear(): void {
    for (const pass of [this.cube, this.legacy]) {
      if (!pass) continue
      pass.spans = []
      this.setVisible(pass, false)
    }
  }

  dispose(): void {
    for (const pass of [this.cube, this.legacy]) {
      if (pass) this.remove(pass)
    }
    this.cube = null
    this.legacy = null
  }

  private ensurePass<S>(
    current: Pass<S> | null,
    which: 'cube' | 'legacy',
    bufferMesh: THREE.Mesh,
    kind: 'cubeFade' | 'legacyFade',
    draw: (renderer: THREE.WebGLRenderer, material: THREE.ShaderMaterial, spans: readonly S[]) => void
  ): Pass<S> {
    // the legacy buffer's mesh holds a one-entry material array
    const source = (Array.isArray(bufferMesh.material) ? bufferMesh.material[0] : bufferMesh.material) as THREE.ShaderMaterial
    let pass = current
    if (pass && pass.source !== source) {
      // the terrain material was recreated: start over from the new one
      this.remove(pass)
      pass = null
    }
    if (!pass) {
      const material = this.blendedCopy(source, kind)
      // before other blended geometry (water, glass): those are drawn over the fading terrain
      const mesh = this.addMesh(`sectionFade-${which}`, bufferMesh.geometry, material, -1)
      const created: Pass<S> = { mesh, material, lines: null, source, spans: [] }
      mesh.onAfterRender = renderer => draw(renderer, material, created.spans)
      pass = created
    }
    const shown = pass
    const wantsLines = this.blockEffects.getSectionFadeMode() === 'matrix'
    if (wantsLines && !shown.lines) {
      const material = this.blendedCopy(source, which === 'cube' ? 'cubeLines' : 'legacyLines')
      // lines hide nothing and are seen from behind too: the whole chunk shows, down to its caves
      material.depthWrite = false
      material.side = THREE.DoubleSide
      // after the blocks of both buffers
      const mesh = this.addMesh(`sectionFadeLines-${which}`, bufferMesh.geometry, material, -0.5)
      mesh.onAfterRender = renderer => draw(renderer, material, shown.spans)
      shown.lines = { mesh, material }
    } else if (!wantsLines && shown.lines) {
      this.removeMesh(shown.lines)
      shown.lines = null
    }
    // the buffer swaps its geometry when it grows
    pass.mesh.geometry = bufferMesh.geometry
    if (pass.lines) pass.lines.mesh.geometry = bufferMesh.geometry
    return pass
  }

  private blendedCopy(source: THREE.ShaderMaterial, kind: BlockMaterialKind): THREE.ShaderMaterial {
    const material = source.clone()
    // shared, not copied: every uniform the terrain material gets (origin, lightmap, shadows, fade clock) applies here too
    material.uniforms = source.uniforms
    material.transparent = true
    material.depthWrite = true
    material.depthTest = true
    // colour blends by the fade; the framebuffer alpha (bloom emission of the terrain behind) is kept
    material.blending = THREE.CustomBlending
    material.blendEquation = THREE.AddEquation
    material.blendSrc = THREE.SrcAlphaFactor
    material.blendDst = THREE.OneMinusSrcAlphaFactor
    material.blendSrcAlpha = THREE.ZeroFactor
    material.blendDstAlpha = THREE.OneFactor
    this.blockEffects.register(material, kind)
    return material
  }

  private addMesh(name: string, geometry: THREE.BufferGeometry, material: THREE.ShaderMaterial, renderOrder: number): THREE.Mesh {
    const mesh = new THREE.Mesh(geometry, material)
    mesh.name = name
    mesh.frustumCulled = false
    mesh.matrixAutoUpdate = false
    mesh.matrix.identity()
    mesh.renderOrder = renderOrder
    this.scene.add(mesh)
    return mesh
  }

  private setVisible(pass: Pass<any>, visible: boolean): void {
    pass.mesh.visible = visible
    if (pass.lines) pass.lines.mesh.visible = visible
  }

  private remove(pass: Pass<any>): void {
    this.removeMesh(pass)
    if (pass.lines) this.removeMesh(pass.lines)
  }

  private removeMesh({ mesh, material }: { mesh: THREE.Mesh; material: THREE.ShaderMaterial }): void {
    mesh.parent?.remove(mesh)
    this.blockEffects.unregister(material)
    material.dispose()
  }
}

/** One span per section, far to near (blended drawing order), skipping sections that are not drawable yet. */
function orderedSpans<S>(sections: VisibleSectionSpan[], spanOf: (key: string) => S | null): S[] {
  const sorted = [...sections].sort((a, b) => b.distSq - a.distSq)
  const spans: S[] = []
  for (const { key } of sorted) {
    const span = spanOf(key)
    if (span) spans.push(span)
  }
  return spans
}
