interface Attached {
  isWall: boolean
  rotation: number
}
/** Of its block, 0 to 1. */
interface Lit {
  blockLightNorm: number
  skyLightNorm: number
}
interface Sign extends Attached {
  isHanging: boolean
}
export type SignMeta = Sign & Lit
export type HeadMeta = Attached & Lit
export type BannerMeta = Attached & Lit

/** By position, "x,y,z". */
export interface BlockEntityMetadata {
  signs: Record<string, SignMeta>
  heads: Record<string, HeadMeta>
  banners: Record<string, BannerMeta>
}

export type BlockEntity = { kind: 'signs'; meta: Sign } | { kind: 'heads' | 'banners'; meta: Attached }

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
    return { kind: 'banners', meta: { isWall, rotation: rotation(isWall, SIGN_FACING) } }
  }
}
