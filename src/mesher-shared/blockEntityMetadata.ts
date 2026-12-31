export interface SignMeta {
  isWall: boolean
  isHanging: boolean
  rotation: number
}
export interface HeadMeta {
  isWall: boolean
  rotation: number
}
export interface BannerMeta {
  isWall: boolean
  /** The base colour comes from it. */
  blockName: string
  rotation: number
  blockLightNorm: number
  skyLightNorm: number
}

/** By position, "x,y,z". */
export interface BlockEntityMetadata {
  signs: Record<string, SignMeta>
  heads: Record<string, HeadMeta>
  banners: Record<string, BannerMeta>
}

export type BlockEntity =
  | { kind: 'signs'; meta: SignMeta }
  | { kind: 'heads'; meta: HeadMeta }
  | { kind: 'banners'; meta: Omit<BannerMeta, 'blockLightNorm' | 'skyLightNorm'> }

type Properties = Readonly<Record<string, unknown>>

const SIGN_FACING: Record<string, number> = { south: 0, west: 1, north: 2, east: 3 }
const HEAD_FACING: Record<string, number> = { north: 0, east: 1, south: 2, west: 3 }

/** What the page has to know to draw the part of this block that is not in the geometry of the section. */
export const blockEntityOf = (name: string, properties: Properties): BlockEntity | undefined => {
  const rotation = (isWall: boolean, facings: Record<string, number>) => (isWall ? facings[String(properties.facing)]! : Number(properties.rotation ?? 0))
  if (name === 'sign' || name.includes('_sign')) {
    const isWall = name.endsWith('wall_sign') || name.endsWith('wall_hanging_sign')
    return { kind: 'signs', meta: { isWall, isHanging: name.endsWith('hanging_sign'), rotation: rotation(isWall, SIGN_FACING) } }
  }
  if (name === 'player_head' || name === 'player_wall_head') {
    const isWall = name === 'player_wall_head'
    return { kind: 'heads', meta: { isWall, rotation: rotation(isWall, HEAD_FACING) } }
  }
  if (name.includes('_banner')) {
    const isWall = name.endsWith('_wall_banner')
    return { kind: 'banners', meta: { isWall, blockName: name, rotation: rotation(isWall, SIGN_FACING) } }
  }
}
