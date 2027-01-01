import * as THREE from 'three'
import type { AtlasPlace } from './pictureAtlas'

export type Rgb = readonly [number, number, number]
export type Point = readonly [x: number, y: number, z: number]

/** Flat pieces of the atlas in the world. */
export class QuadList {
  /** 4 corners each, 3 numbers per corner. */
  readonly positions: number[] = []
  /** 4 corners each, 2 numbers per corner, in pixels of the atlas. */
  readonly uvs: number[] = []
  /** One per quad, without the light of the block. */
  readonly colors: number[] = []
  /** One per quad: it is as bright in the dark. */
  readonly glows: boolean[] = []

  constructor(private readonly matrix: THREE.Matrix4) {}

  get count(): number {
    return this.glows.length
  }

  /** Seen from where the corners go counterclockwise: top left, bottom left, bottom right, top right. `uv`: the same corners. */
  add(corners: readonly [Point, Point, Point, Point], uv: readonly number[], [r, g, b]: Rgb, glows = false): void {
    for (const corner of corners) {
      const { x, y, z } = scratch.set(...corner).applyMatrix4(this.matrix)
      this.positions.push(x, y, z)
    }
    this.uvs.push(...uv)
    this.colors.push(r, g, b)
    this.glows.push(glows)
  }

  /** The same corners seen from the other side, where the picture is mirrored. */
  addBehind([a, b, c, d]: readonly [Point, Point, Point, Point], uv: readonly number[], color: Rgb): void {
    this.add([d, c, b, a], [uv[6]!, uv[7]!, uv[4]!, uv[5]!, uv[2]!, uv[3]!, uv[0]!, uv[1]!], color)
  }
}

export const uvOf = ({ x, y, width, height }: AtlasPlace): number[] => [x, y, x, y + height, x + width, y + height, x + width, y]

const scratch = new THREE.Vector3()
