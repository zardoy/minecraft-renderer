import MinecraftData from 'minecraft-data'
import { defaultStateEmission, type LightBlockData } from './tables/lightTablesRuntime'

/**
 * Light from what somebody holds. It is not in the world's light: the block shaders and the light of the entities add it, so it moves
 * smoothly and nothing has to be meshed again. It goes through walls, but from where the light is their other side cannot be seen.
 */

/** More at once cannot be told apart, and the shaders look at each of them for every corner. */
export const MAX_HELD_LIGHTS = 4
/** Of the lights of others, in blocks from the eye. */
const REACH = 48
/** Hands are about this much above the feet. */
const HAND_HEIGHT = 1.2

/** `level`: 1 to 15, like that of a block. */
export type HeldLight = { x: number; y: number; z: number; level: number }

/** Items that are not the item of a block that shines. */
const ITEM_LEVELS: Record<string, number> = {
  lava_bucket: 15,
  blaze_rod: 10,
  blaze_powder: 8,
  glowstone_dust: 8,
  glow_berries: 10,
  nether_star: 8
}

type Item = { name?: string } | null | undefined

/** How bright items are, by name: like their blocks right after they were placed. */
export class ItemLight {
  private readonly levels = new Map<string, number>()

  constructor(private readonly version: string) {}

  of(item: Item): number {
    const name = item?.name
    if (!name) return 0
    let level = this.levels.get(name)
    if (level === undefined) {
      const block = MinecraftData(this.version).blocksByName[name] as LightBlockData | undefined
      level = ITEM_LEVELS[name] ?? (block ? defaultStateEmission(this.version, block) : 0)
      this.levels.set(name, level)
    }
    return level
  }

  brightestOf(...items: Item[]): number {
    return Math.max(0, ...items.map(item => this.of(item)))
  }
}

/** Light of `lights` at a place, 0 to 1, as it is drawn: like that of blocks (`brightened`) it is 2 levels brighter than it is. */
export const heldLightAt = (lights: readonly HeldLight[], x: number, y: number, z: number): number => {
  let most = 0
  for (const light of lights) {
    const left = light.level - Math.hypot(light.x - x, light.y - y, light.z - z)
    if (left > 0) most = Math.max(most, Math.min(left + 2, 15) / 15)
  }
  return most
}

export type Holder = { position: { x: number; y: number; z: number } | undefined; items: readonly Item[] }

/** @param eye of the player @param ownLevel what the player holds @param others by any order, positions of their feet */
export const collectHeldLights = (
  eye: { x: number; y: number; z: number },
  ownLevel: number,
  others: Iterable<Holder>,
  itemLight: Pick<ItemLight, 'brightestOf'>
): HeldLight[] => {
  const lights: Array<HeldLight & { distance: number }> = []
  for (const { position, items } of others) {
    const level = itemLight.brightestOf(...items)
    if (level === 0 || !position) continue
    const [x, y, z] = [position.x, position.y + HAND_HEIGHT, position.z]
    const distance = Math.hypot(x - eye.x, y - eye.y, z - eye.z)
    if (distance < REACH) lights.push({ x, y, z, level, distance })
  }
  lights.sort((a, b) => a.distance - b.distance)
  if (ownLevel > 0) lights.unshift({ x: eye.x, y: eye.y, z: eye.z, level: ownLevel, distance: 0 })
  return lights.slice(0, MAX_HELD_LIGHTS).map(({ x, y, z, level }) => ({ x, y, z, level }))
}
