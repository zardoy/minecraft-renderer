import * as THREE from 'three'
import { Vec3 } from 'vec3'
import type { WorldRendererThree } from '../../webgl/worldRendererThree'
import { loadThreeJsTextureFromUrl } from '../threeJsUtils'
import destroyStage0 from '../../assets/destroy_stage_0.png'
import destroyStage1 from '../../assets/destroy_stage_1.png'
import destroyStage2 from '../../assets/destroy_stage_2.png'
import destroyStage3 from '../../assets/destroy_stage_3.png'
import destroyStage4 from '../../assets/destroy_stage_4.png'
import destroyStage5 from '../../assets/destroy_stage_5.png'
import destroyStage6 from '../../assets/destroy_stage_6.png'
import destroyStage7 from '../../assets/destroy_stage_7.png'
import destroyStage8 from '../../assets/destroy_stage_8.png'
import destroyStage9 from '../../assets/destroy_stage_9.png'
import { BlockShape, BlocksShapes } from '../../playerState/types'
import { cursorLinesWebGL, type CursorLines } from './cursorLines'

/** What the outline and the cracks need from a world renderer; both backends provide it. */
export type CursorBlockHost = Pick<WorldRendererThree, 'sceneOrigin' | 'onReactivePlayerStateUpdated' | 'playerStateReactive' | 'worldRendererConfig'> & {
  renderer: { getPixelRatio(): number }
}

/** Slightly over the block, so its faces do not cut the lines. */
const OUTLINE_SCALE = 1.0001
const BREAK_SCALE = 1.001

const DESTROY_STAGES = [
  destroyStage0,
  destroyStage1,
  destroyStage2,
  destroyStage3,
  destroyStage4,
  destroyStage5,
  destroyStage6,
  destroyStage7,
  destroyStage8,
  destroyStage9
]

export class CursorBlock {
  _cursorLinesHidden = false
  get cursorLinesHidden() {
    return this._cursorLinesHidden
  }
  set cursorLinesHidden(value: boolean) {
    this._cursorLinesHidden = value
    this.outline.visible = this.highlighted !== null && !value
  }

  private lineMaterial!: THREE.Material
  /** One box per shape of the block looked at; boxes are kept and reused, all share `boxEdges`. */
  private readonly outline = new THREE.Group()
  private readonly boxEdges: THREE.EdgesGeometry
  private readonly lineGeometry: THREE.BufferGeometry
  private highlighted: { blockPos: Vec3; shapePositions: BlocksShapes | undefined } | null = null
  private prevColor: string | undefined
  private readonly unsubscribe: () => void
  blockBreakMesh: THREE.Mesh
  breakTextures: THREE.Texture[] = []

  constructor(
    public readonly worldRenderer: CursorBlockHost,
    private readonly lines: CursorLines = cursorLinesWebGL
  ) {
    for (const [i, image] of DESTROY_STAGES.entries()) {
      void loadThreeJsTextureFromUrl(image!).then(texture => {
        texture.magFilter = THREE.NearestFilter
        texture.minFilter = THREE.NearestFilter
        this.breakTextures[i] = texture
      })
    }

    const breakMaterial = new THREE.MeshBasicMaterial({
      transparent: true,
      blending: THREE.MultiplyBlending,
      premultipliedAlpha: true,
      alphaTest: 0.5
    })
    this.blockBreakMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), breakMaterial)
    this.blockBreakMesh.visible = false
    this.blockBreakMesh.renderOrder = 999
    this.blockBreakMesh.name = 'blockBreakMesh'
    this.worldRenderer.sceneOrigin.addAndTrack(this.blockBreakMesh)

    const box = new THREE.BoxGeometry(1, 1, 1)
    this.boxEdges = new THREE.EdgesGeometry(box)
    box.dispose()
    this.lineGeometry = this.lines.createGeometry(this.boxEdges)
    this.outline.name = 'blockOutline'
    this.outline.visible = false
    this.worldRenderer.sceneOrigin.addAndTrack(this.outline)

    // initial call included: creates the material
    this.unsubscribe = this.worldRenderer.onReactivePlayerStateUpdated('gameMode', () => {
      this.updateLineMaterial()
    })
  }

  private get lineColor(): number {
    switch (this.worldRenderer.worldRendererConfig.highlightBlockColor) {
      case 'blue':
        return 0x40_80_ff
      case 'classic':
        return 0x00_00_00
      default:
        return this.worldRenderer.playerStateReactive.gameMode === 'creative' ? 0x40_80_ff : 0x00_00_00
    }
  }

  updateLineMaterial() {
    const pixelRatio = this.worldRenderer.renderer.getPixelRatio()
    this.lineMaterial?.dispose()
    this.lineMaterial = this.lines.createMaterial(this.lineColor, Math.max(pixelRatio * 0.7, 1) * 2)
    for (const child of this.outline.children) (child as THREE.Mesh).material = this.lineMaterial
    this.prevColor = this.worldRenderer.worldRendererConfig.highlightBlockColor
  }

  updateBreakAnimation(blockPosition: { x: number; y: number; z: number } | undefined, stage: number | null, mergedShape?: BlockShape) {
    this.hideBreakAnimation()
    if (stage === null || !blockPosition || !mergedShape) return

    const { position, width, height, depth } = mergedShape
    this.blockBreakMesh.scale.set(width * BREAK_SCALE, height * BREAK_SCALE, depth * BREAK_SCALE)
    this.blockBreakMesh.position.set(blockPosition.x + position.x, blockPosition.y + position.y, blockPosition.z + position.z)
    this.blockBreakMesh.visible = true
    const material = this.blockBreakMesh.material as THREE.MeshBasicMaterial
    material.map = this.breakTextures[stage] ?? this.breakTextures.at(-1) ?? null
    material.needsUpdate = true
  }

  hideBreakAnimation() {
    this.blockBreakMesh.visible = false
  }

  setHighlightCursorBlock(blockPos: Vec3 | null, shapePositions?: BlocksShapes): void {
    const previous = this.highlighted
    if (blockPos && previous && blockPos.equals(previous.blockPos) && sameArray(shapePositions ?? [], previous.shapePositions ?? [])) return
    if (!blockPos) {
      this.highlighted = null
      this.outline.visible = false
      return
    }

    const shapes = shapePositions ?? []
    for (const [i, { position, width, height, depth }] of shapes.entries()) {
      let box = this.outline.children[i]
      if (!box) {
        box = this.lines.createMesh(this.lineGeometry, this.lineMaterial)
        this.outline.add(box)
      }
      box.position.set(position.x, position.y, position.z)
      box.scale.set(OUTLINE_SCALE * width, OUTLINE_SCALE * height, OUTLINE_SCALE * depth)
    }
    for (const [i, box] of this.outline.children.entries()) box.visible = i < shapes.length
    this.outline.position.set(blockPos.x, blockPos.y, blockPos.z)
    this.outline.visible = !this.cursorLinesHidden
    this.highlighted = { blockPos, shapePositions }
  }

  render() {
    if (this.prevColor !== this.worldRenderer.worldRendererConfig.highlightBlockColor) this.updateLineMaterial()
  }

  dispose() {
    this.unsubscribe()
    this.worldRenderer.sceneOrigin.removeAndUntrack(this.outline)
    this.worldRenderer.sceneOrigin.removeAndUntrack(this.blockBreakMesh)
    this.lineMaterial.dispose()
    this.lineGeometry.dispose()
    this.boxEdges.dispose()
    this.blockBreakMesh.geometry.dispose()
    ;(this.blockBreakMesh.material as THREE.Material).dispose()
    for (const texture of this.breakTextures) texture?.dispose()
  }
}

const sameArray = (a: any[], b: any[]) => {
  if (a.length !== b.length) return false
  for (const [i, element] of a.entries()) {
    if (element !== b[i]) return false
  }
  return true
}
