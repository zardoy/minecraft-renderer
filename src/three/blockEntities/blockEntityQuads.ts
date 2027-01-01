import type { ChatMessage } from 'prismarine-chat'
import * as THREE from 'three'
import type { BannerMeta, HeadMeta, SignMeta } from '../../mesher-shared/blockEntityMetadata'
import type { Letters } from './letters'
import type { AtlasPlace, PictureAtlas } from './pictureAtlas'
import { type Point, QuadList, type Rgb, uvOf } from './quadList'
import { type SignSide, layOutLine, rgbOf, signColors, signSides, textParts } from './signText'

// Each takes the place of its block in the section and gives the quads there.

/**
 * How far (blocks) the sign text floats in front of the board's face. It has to be clear of the depth noise between the text and the
 * block shaders (both write the logarithmic depth, and the values differ by a position dependent amount): with 0.0001 the text was
 * hidden by its own board at about a third of the player positions (measured over 60 random positions near a sign: 19 with hidden
 * text, up to all 6 signs at once; 0 with 0.0011). 0.004 is about 1/16 of a texel: not visible, even at grazing angles.
 */
const DEPTH_GAP = 0.004
const WHITE: Rgb = [1, 1, 1]

const scratchEuler = new THREE.Euler()
const ONE = new THREE.Vector3(1, 1, 1)

/** From the block's own space, turned around its middle line, to the section. */
function placeOf(at: THREE.Vector3, { rotation, isWall }: { rotation: number; isWall: boolean }): THREE.Matrix4 {
  const angle = -THREE.MathUtils.degToRad(rotation * (isWall ? 90 : 45 / 2))
  return new THREE.Matrix4().compose(new THREE.Vector3(at.x + 0.5, at.y, at.z + 0.5), new THREE.Quaternion().setFromEuler(scratchEuler.set(0, angle, 0)), ONE)
}

const rectangle = (left: number, bottom: number, right: number, top: number, z: number): [Point, Point, Point, Point] => [
  [left, top, z],
  [left, bottom, z],
  [right, bottom, z],
  [right, top, z]
]

/** A pixel of the font on a sign. */
const TEXT_PIXEL = 0.01
const LINE_HEIGHT = 10
const LINE_PIXEL = 0.8

export type TextTools = { letters: Letters; atlas: PictureAtlas; Chat: typeof ChatMessage }

/** Nothing for a sign without text. */
export function signQuads(at: THREE.Vector3, meta: SignMeta, data: any, tools: TextTools): QuadList | undefined {
  const { isWall, isHanging } = meta
  const quads = new QuadList(placeOf(at, meta))
  const { front, back } = signSides(data)
  const thickness = (isHanging ? 2 : 1.5) / 16
  // wall signs stand a bit in front of their wall
  const middle = isWall && !isHanging ? -0.5 + thickness / 2 + 0.25 / 16 : 0
  const height = isHanging ? 5 / 16 : isWall ? 8.333 / 16 : 13.333 / 16
  const surface = { height, pixel: TEXT_PIXEL * (isHanging ? 1.3 : 1), firstLine: isHanging ? 21.875 : 23.125 }
  if (front) addText(quads, front, { ...surface, z: middle + thickness / 2 + DEPTH_GAP, direction: 1 }, tools)
  if (back && (!isWall || isHanging)) addText(quads, back, { ...surface, z: middle - thickness / 2 - DEPTH_GAP, direction: -1 }, tools)
  return quads.count > 0 ? quads : undefined
}

/** `direction`: 1 is read from +z, -1 from behind. `firstLine`: of the text above the middle, in pixels of the font. */
type TextSurface = { height: number; pixel: number; firstLine: number; z: number; direction: 1 | -1 }

function addText(quads: QuadList, side: SignSide, surface: TextSurface, { letters, atlas, Chat }: TextTools): void {
  const colors = signColors(side)
  const { height, pixel, z, direction } = surface
  const point = (x: number, y: number, lift: number): Point => [x * pixel * direction, height + y * pixel, z + lift * direction]

  for (const [index, line] of side.lines.slice(0, 4).entries()) {
    const base = surface.firstLine - LINE_HEIGHT * (index + 1)
    for (const item of layOutLine(textParts(line, Chat), colors.text, text => letters.get(text))) {
      let corners: (dx: number, dy: number, lift: number) => [Point, Point, Point, Point]
      let uv: number[]
      let color = rgbOf(item.color)
      if ('line' in item) {
        const place = blankPlace(atlas)
        if (!place) continue
        uv = uvOf(place)
        const top = base + (item.line === 'under' ? -1 : 3.5)
        corners = (dx, dy, lift) => [
          point(item.x + dx, top + dy, lift),
          point(item.x + dx, top - LINE_PIXEL + dy, lift),
          point(item.x + item.width + dx, top - LINE_PIXEL + dy, lift),
          point(item.x + item.width + dx, top + dy, lift)
        ]
      } else {
        const letter = item.letter!
        uv = uvOf(letter.place!)
        if (letter.isColored) color = WHITE
        const left = item.x + letter.left
        const slant = (y: number) => (item.isItalic ? (y - 3.5) / 4 : 0)
        const [top, bottom] = [letter.top, letter.top - letter.height]
        corners = (dx, dy, lift) => [
          point(left + slant(top) + dx, base + top + dy, lift),
          point(left + slant(bottom) + dx, base + bottom + dy, lift),
          point(left + letter.width + slant(bottom) + dx, base + bottom + dy, lift),
          point(left + letter.width + slant(top) + dx, base + top + dy, lift)
        ]
      }
      if (colors.outline) {
        const outline = rgbOf(colors.outline)
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (dx || dy) quads.add(corners(dx, dy, 0), uv, outline, true)
      }
      quads.add(corners(0, 0, colors.outline ? DEPTH_GAP / 2 : 0), uv, color, side.isGlowing)
    }
  }
}

const BLANK = { width: 2, height: 2, pixels: new Uint8Array(16).fill(255) }
const blankPlace = (atlas: PictureAtlas) => atlas.get('blank') ?? atlas.add('blank', BLANK)

/** Where the block models have the cloth: the pattern has to be in front of it, further back it is not seen. */
const WALL_CLOTH = { bottom: -13.33333 / 16, top: 13.33333 / 16, front: 0.5 - 13.91667 / 16, back: 0.5 - 14.58333 / 16 }
const STANDING_CLOTH = { bottom: 2.66667 / 16, top: 29.33333 / 16, front: 0.5 - 6.66667 / 16, back: 0.5 - 7.33333 / 16 }

/** `place`: of the cloth's picture. */
export function bannerQuads(at: THREE.Vector3, meta: BannerMeta, place: AtlasPlace): QuadList {
  const quads = new QuadList(placeOf(at, meta))
  const cloth = meta.isWall ? WALL_CLOTH : STANDING_CLOTH
  const halfWidth = 6.66667 / 16
  const inFront = rectangle(-halfWidth, cloth.bottom, halfWidth, cloth.top, cloth.front + DEPTH_GAP)
  quads.add(inFront, uvOf(place), WHITE)
  if (!meta.isWall) {
    const [topLeft, bottomLeft, bottomRight, topRight] = rectangle(-halfWidth, cloth.bottom, halfWidth, cloth.top, cloth.back - DEPTH_GAP)
    quads.add([topRight, bottomRight, bottomLeft, topLeft], uvOf(place), WHITE)
  }
  return quads
}

/** Sides of a cube from -1 to 1: where they are in a skin (in heads), and their corners from the top left of the picture on. */
const HEAD_SIDES: Array<{ u: number; v: number; normal: Point; corners: [Point, Point, Point, Point] }> = [
  {
    u: 1,
    v: 0,
    normal: [0, 1, 0],
    corners: [
      [-1, 1, 1],
      [-1, 1, -1],
      [1, 1, -1],
      [1, 1, 1]
    ]
  },
  {
    u: 2,
    v: 0,
    normal: [0, -1, 0],
    corners: [
      [1, -1, 1],
      [1, -1, -1],
      [-1, -1, -1],
      [-1, -1, 1]
    ]
  },
  {
    u: 0,
    v: 1,
    normal: [1, 0, 0],
    corners: [
      [1, 1, 1],
      [1, -1, 1],
      [1, -1, -1],
      [1, 1, -1]
    ]
  },
  {
    u: 2,
    v: 1,
    normal: [-1, 0, 0],
    corners: [
      [-1, 1, -1],
      [-1, -1, -1],
      [-1, -1, 1],
      [-1, 1, 1]
    ]
  },
  {
    u: 1,
    v: 1,
    normal: [0, 0, -1],
    corners: [
      [1, 1, -1],
      [1, -1, -1],
      [-1, -1, -1],
      [-1, 1, -1]
    ]
  },
  {
    u: 3,
    v: 1,
    normal: [0, 0, 1],
    corners: [
      [-1, 1, 1],
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, 1]
    ]
  }
]
const HEAD_HALF = 0.25
const HAT_HALF = 0.26
/** Like the light of the scene, which entities have. */
const SUN = new THREE.Vector3(1, 1, 0.5).normalize()
const AMBIENT = 0.8

/** `place`: of the upper quarter of the skin, where the head and the layer over it are. */
export function headQuads(at: THREE.Vector3, meta: HeadMeta, place: AtlasPlace): QuadList {
  const matrix = placeOf(at, meta)
  const quads = new QuadList(matrix)
  const [y, z] = meta.isWall ? [0.495, 0.25] : [0.245, 0]
  const side = place.width / 8
  const normal = new THREE.Vector3()
  for (const layer of [0, 1]) {
    const half = layer ? HAT_HALF : HEAD_HALF
    for (const face of HEAD_SIDES) {
      const light = Math.min(
        AMBIENT +
          0.5 *
            Math.max(
              normal
                .set(...face.normal)
                .transformDirection(matrix)
                .dot(SUN),
              0
            ),
        1
      )
      const corners = face.corners.map(([cx, cy, cz]) => [cx * half, y + cy * half, z + cz * half] as Point) as [Point, Point, Point, Point]
      const uv = uvOf({ x: place.x + (face.u + layer * 4) * side, y: place.y + face.v * side, width: side, height: side })
      const color: Rgb = [light, light, light]
      // the pictures of the top and the bottom are mirrored; the inside of the hat is seen through its holes
      const isMirrored = face.v === 0
      if (layer || !isMirrored) quads.add(corners, uv, color)
      if (layer || isMirrored) quads.addBehind(corners, uv, color)
    }
  }
  return quads
}
