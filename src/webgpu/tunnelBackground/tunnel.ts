/**
 * The tunnel as a pure function of seed and position: which blocks are air, and what the others are made of.
 * No state, no DOM: the worker builds geometry from it, the player collides with it.
 *
 * It runs along +z, its center line curves in x and y, and every ZONE blocks another pattern begins.
 */

export const ZONE = 640
/** The last blocks of a zone turn into the next one. */
const BLEND = 48
/** No air further than this from the center line, on either axis. */
export const MAX_RADIUS = 24

export const TEX = {
  concrete: 0,
  wool: 1,
  quartz: 2,
  amethyst: 3,
  prismarine: 4,
  deepslate: 5,
  glazed: 6,
  purpur: 7,
  lantern: 8,
  glowstone: 9,
  froglight: 10,
  calcite: 11,
  chiseled: 12,
  obsidian: 13,
  powder: 14,
  iron: 15
}
/** Material: r | g << 8 | b << 16 | texture << 24 | emissive << 29 */
export const EMISSIVE = 1 << 29

export type Zone = { index: number; pattern: Pattern; hue: number; lit: boolean; seed: number }
type Field = (dx: number, dy: number, x: number, y: number) => number
type Pattern = {
  name: string
  lit: boolean
  /** Prepares one layer of blocks: the result is > 0 where there is air. `local` is z from the start of the zone. */
  layer(zone: Zone, z: number, local: number): Field
  material(zone: Zone, dx: number, dy: number, x: number, y: number, z: number, local: number): number
  /** Way through the obstacles, as an offset from the center line. */
  guide?(zone: Zone, local: number): [number, number]
}

export type LightMode = 'auto' | 'off' | 'on'
export type TunnelOptions = {
  seed: number
  light: LightMode
  /** Only these patterns, by their index in PATTERNS; without it all of them. */ patterns?: number[]
}

export function hash(a: number, b = 0, c = 0, d = 0): number {
  let h = Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca77) ^ Math.imul(c | 0, 0xc2b2ae3d) ^ Math.imul(d | 0, 0x27d4eb2f)
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d)
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39)
  return (h ^ (h >>> 15)) >>> 0
}
const rand = (a: number, b = 0, c = 0, d = 0) => hash(a, b, c, d) / 4294967296
const mod = (a: number, n: number) => a - Math.floor(a / n) * n
const smooth = (t: number) => t * t * (3 - 2 * t)

export function hsv(h: number, s: number, v: number): [number, number, number] {
  const f = (n: number) => {
    const k = mod(n + h * 6, 6)
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1))
  }
  return [f(5), f(3), f(1)]
}
function mat(tex: number, h: number, s: number, v: number, emissive = false): number {
  const [r, g, b] = hsv(h, s, v)
  return Math.round(r * 255) | (Math.round(g * 255) << 8) | (Math.round(b * 255) << 16) | (tex << 24) | (emissive ? EMISSIVE : 0)
}

function noise3(x: number, y: number, z: number, seed: number): number {
  const x0 = Math.floor(x),
    y0 = Math.floor(y),
    z0 = Math.floor(z)
  const u = smooth(x - x0),
    v = smooth(y - y0),
    w = smooth(z - z0)
  let sum = 0
  for (let i = 0; i < 8; i++) {
    const cx = i & 1,
      cy = (i >> 1) & 1,
      cz = i >> 2
    sum += rand(x0 + cx, y0 + cy, z0 + cz, seed) * (cx ? u : 1 - u) * (cy ? v : 1 - v) * (cz ? w : 1 - w)
  }
  return sum
}

const TAU = Math.PI * 2
const PLATE_GAP = 96
const plateHole = (zone: Zone, k: number): [number, number] => {
  const a = rand(zone.seed, k) * TAU
  return [Math.cos(a) * 7.5, Math.sin(a) * 7.5]
}
/** Index of the plate that has the layer `local`, or -1. The first one leaves room to look around. */
const plateAt = (local: number) =>
  local >= PLATE_GAP / 2 && local < ZONE - BLEND && mod(local - PLATE_GAP / 2, PLATE_GAP) < 3 ? Math.floor((local - PLATE_GAP / 2) / PLATE_GAP) : -1

export const PATTERNS: Pattern[] = [
  {
    name: 'rainbow rings',
    lit: false,
    layer: (_, z) => {
      const r = mod(z, 16) < 2 ? 11.6 : 13.4
      return (dx, dy) => r - Math.sqrt(dx * dx + dy * dy)
    },
    material: (zone, _dx, _dy, _x, _y, z) => (mod(z, 16) < 2 ? mat(TEX.quartz, 0, 0, 1) : mat(TEX.wool, zone.hue + Math.floor(z / 8) / 14, 0.8, 1))
  },
  {
    name: 'neon corners',
    lit: true,
    layer: (zone, _, local) => {
      const a = zone.hue * TAU + local * 0.016,
        c = Math.cos(a),
        s = Math.sin(a)
      return (dx, dy) => 11.5 - Math.max(Math.abs(dx * c + dy * s), Math.abs(dy * c - dx * s))
    },
    material: (zone, dx, dy, _x, _y, z, local) => {
      const a = zone.hue * TAU + local * 0.016,
        c = Math.cos(a),
        s = Math.sin(a)
      const corner = Math.min(Math.abs(dx * c + dy * s), Math.abs(dy * c - dx * s))
      if (corner > 9.6 && mod(z, 12) < 8) return mat(TEX.lantern, zone.hue + Math.floor(z / 12) / 24, 0.85, 1, true)
      return mat(TEX.deepslate, zone.hue, 0.15, mod(z, 12) < 1 ? 0.9 : 0.55)
    }
  },
  {
    name: 'patchwork',
    lit: false,
    layer: (zone, z) => {
      const cz = z >> 2
      return (dx, dy, x, y) => {
        const m = 13 - Math.max(Math.abs(dx), Math.abs(dy))
        return m > 3 || m < 0 ? m : m - (hash(x >> 2, y >> 2, cz, zone.seed) & 3 ? 0 : 2.5)
      }
    },
    material: (zone, _dx, _dy, x, y, z) => {
      const h = hash(x >> 2, y >> 2, z >> 2, zone.seed + 1)
      return mat(h & 64 ? TEX.glazed : TEX.concrete, zone.hue + ((h & 7) - 3.5) * 0.045, h & 32 ? 0.35 : 0.85, 1)
    }
  },
  {
    name: 'crystal cave',
    lit: true,
    layer: (zone, z) => (dx, dy, x, y) => {
      const r = Math.sqrt(dx * dx + dy * dy)
      return r < 8 ? 1 : r > 20 ? -1 : 8.5 + 12 * noise3(x / 7, y / 7, z / 7, zone.seed) - r
    },
    material: (zone, _dx, _dy, x, y, z) => {
      const hue = zone.hue + noise3(x / 24, y / 24, z / 24, zone.seed + 7) * 0.7
      if (hash(x >> 1, y >> 1, z >> 1, zone.seed) % 29 === 0) return mat(TEX.froglight, hue, 0.75, 1, true)
      return mat(TEX.amethyst, hue, 0.45, 0.95)
    }
  },
  {
    name: 'dropper plates',
    lit: false,
    layer: (zone, _, local) => {
      const k = plateAt(local)
      if (k < 0) return (dx, dy) => 16 - Math.sqrt(dx * dx + dy * dy)
      const [hx, hy] = plateHole(zone, k)
      return (dx, dy) => 6.8 - Math.hypot(dx - hx, dy - hy)
    },
    material: (zone, dx, dy, _x, _y, z, local) => {
      const k = plateAt(local)
      if (k < 0 || dx * dx + dy * dy > 256) {
        return mat(TEX.powder, zone.hue + 0.5 + Math.sin(local / 60) * 0.08, 0.6, mod(z, 8) < 4 ? 1 : 0.85)
      }
      const [hx, hy] = plateHole(zone, k)
      const ring = Math.hypot(dx - hx, dy - hy)
      return ring < 8.2 ? mat(TEX.glowstone, 0.13, 0.35, 1, true) : mat(TEX.concrete, zone.hue + (Math.floor(ring / 2) & 1) * 0.06, 0.85, 1)
    },
    guide: (zone, local) => {
      const p = Math.max(0, Math.min((ZONE - BLEND) / PLATE_GAP - 1, (local - PLATE_GAP / 2 - 1) / PLATE_GAP))
      const k = Math.floor(p),
        a = plateHole(zone, k),
        b = plateHole(zone, k + 1),
        // straight through the plate, sideways only between two of them
        t = smooth(Math.max(0, Math.min(1, (p - k - 0.12) / 0.7)))
      const start = smooth(Math.min(1, local / (PLATE_GAP / 2 - 12)))
      return [(a[0] + (b[0] - a[0]) * t) * start, (a[1] + (b[1] - a[1]) * t) * start]
    }
  },
  {
    name: 'twisted star',
    lit: false,
    layer: (_, _z, local) => (dx, dy) => {
      const r = Math.sqrt(dx * dx + dy * dy)
      return r < 8 ? 1 : 13 + 4 * Math.cos(5 * Math.atan2(dy, dx) + local * 0.05) - r
    },
    material: (zone, dx, dy, _x, _y, z, local) => {
      const a = Math.atan2(dy, dx) + local * 0.01
      return mat(mod(z, 32) < 2 ? TEX.chiseled : TEX.calcite, zone.hue + Math.floor((a / TAU) * 20) / 20 + local / 900, 0.75, 1)
    }
  },
  {
    name: 'light beams',
    lit: true,
    layer: (zone, _, local) => {
      const k = Math.floor(local / 32),
        beam = mod(local, 32) < 2,
        h = hash(zone.seed, k),
        at = (h & 2 ? 1 : -1) * (5.5 + ((h >>> 4) % 5))
      return (dx, dy) => {
        const wall = 14.5 - Math.sqrt(dx * dx + dy * dy)
        return beam ? Math.min(wall, Math.abs((h & 1 ? dx : dy) - at) - 1) : wall
      }
    },
    material: (zone, dx, dy, x, y, z, local) => {
      const r = Math.hypot(dx, dy),
        k = Math.floor(local / 32)
      if (mod(local, 32) < 2 && r < 14.5) return mat(TEX.lantern, zone.hue + k * 0.13, 0.8, 1, true)
      // lamps in the wall between the beams, in the color of the next one
      if (mod(local, 32) >= 16 && mod(local, 32) < 18 && hash(x >> 1, y >> 1, zone.seed) % 3 === 0)
        return mat(TEX.froglight, zone.hue + (k + 1) * 0.13, 0.8, 1, true)
      return mat(mod(z, 10) < 2 ? TEX.iron : TEX.prismarine, zone.hue + 0.5, 0.25, 0.8)
    }
  }
]

type Layer = { z: number; cx: number; cy: number; zone: Zone; next: Zone; t: number; a: Field; b?: Field }

export class Tunnel {
  readonly opts: TunnelOptions
  private readonly zones = new Map<number, Zone>()
  private readonly layers: Layer[] = []
  private readonly phase: number[]

  constructor(opts: TunnelOptions) {
    this.opts = opts
    this.phase = [0, 1, 2, 3].map(i => rand(opts.seed, i, 99) * TAU)
  }

  centerX(z: number): number {
    return 46 * Math.sin(z / 190 + this.phase[0]!) + 20 * Math.sin(z / 83 + this.phase[1]!)
  }

  centerY(z: number): number {
    return 38 * Math.sin(z / 230 + this.phase[2]!) + 17 * Math.sin(z / 97 + this.phase[3]!)
  }

  zone(index: number): Zone {
    let zone = this.zones.get(index)
    if (!zone) {
      const { seed, light } = this.opts
      const pattern = PATTERNS[this.patternOf(index)]!
      zone = { index, pattern, hue: rand(seed, index, 1), lit: light === 'auto' ? pattern.lit : light === 'on', seed: hash(seed, index, 2) }
      if (this.zones.size > 64) this.zones.clear()
      this.zones.set(index, zone)
    }
    return zone
  }

  /** Every pattern once per round, in an order of its own; the first round keeps the order of the list. */
  private patternOf(index: number): number {
    const order = this.opts.patterns?.slice() ?? PATTERNS.map((_, i) => i)
    const n = order.length,
      round = Math.floor(index / n)
    if (round !== 0) order.sort((a, b) => hash(this.opts.seed, round, a) - hash(this.opts.seed, round, b))
    return order[mod(index, n)]!
  }

  /** 0 at the start of the blend into the next zone, 1 at its end. */
  private blend(z: number): number {
    return smooth(Math.max(0, (mod(z, ZONE) - (ZONE - BLEND)) / BLEND))
  }

  private layer(z: number): Layer {
    const slot = z & 63
    const cached = this.layers[slot]
    if (cached?.z === z) return cached
    const index = Math.floor(z / ZONE),
      zone = this.zone(index),
      next = this.zone(index + 1),
      local = z - index * ZONE,
      t = this.blend(z)
    return (this.layers[slot] = {
      z,
      zone,
      next,
      t,
      cx: this.centerX(z),
      cy: this.centerY(z),
      a: zone.pattern.layer(zone, z, local),
      b: t > 0 ? next.pattern.layer(next, z, local - ZONE) : undefined
    })
  }

  private static air(l: Layer, x: number, y: number): boolean {
    const dx = x + 0.5 - l.cx,
      dy = y + 0.5 - l.cy
    if (Math.abs(dx) > MAX_RADIUS || Math.abs(dy) > MAX_RADIUS) return false
    const a = l.a(dx, dy, x, y)
    return (l.b ? a * (1 - l.t) + l.b(dx, dy, x, y) * l.t : a) > 0
  }

  isAir(x: number, y: number, z: number): boolean {
    return Tunnel.air(this.layer(z), x, y)
  }

  /** Marks the air of one layer in `out`, a 64x64 torus: cell (y & 63) << 6 | (x & 63). Everything else is set to 0. */
  fillLayer(z: number, out: Uint8Array, base: number): void {
    out.fill(0, base, base + 4096)
    const l = this.layer(z)
    const x0 = Math.floor(l.cx - MAX_RADIUS),
      y0 = Math.floor(l.cy - MAX_RADIUS),
      n = MAX_RADIUS * 2 + 1
    for (let y = y0; y < y0 + n; y++) {
      const row = base | ((y & 63) << 6)
      for (let x = x0; x < x0 + n; x++) if (Tunnel.air(l, x, y)) out[row | (x & 63)] = 1
    }
  }

  material(x: number, y: number, z: number): number {
    const l = this.layer(z)
    const zone = l.t > 0 && rand(x, y, z, 5) < l.t ? l.next : l.zone
    return zone.pattern.material(zone, x + 0.5 - l.cx, y + 0.5 - l.cy, x, y, z, z - zone.index * ZONE)
  }

  /** How much the light of the lamps counts at z: 0 = everything is fully bright, 1 = lamps only. */
  lit(z: number): number {
    const l = this.layer(Math.floor(z))
    return (l.zone.lit ? 1 - l.t : 0) + (l.next.lit ? l.t : 0)
  }

  /** The best place to be at z. */
  guide(z: number): [number, number] {
    const { zone, t } = this.layer(Math.floor(z))
    const [gx, gy] = zone.pattern.guide?.(zone, z - zone.index * ZONE) ?? [0, 0]
    return [this.centerX(z) + gx * (1 - t), this.centerY(z) + gy * (1 - t)]
  }

  fog(z: number): [number, number, number] {
    const l = this.layer(Math.floor(z))
    const color = (zone: Zone) => (zone.lit ? hsv(zone.hue + 0.05, 0.7, 0.07) : hsv(zone.hue + 0.55, 0.35, 0.95))
    const a = color(l.zone),
      b = color(l.next)
    return [0, 1, 2].map(i => a[i]! * (1 - l.t) + b[i]! * l.t) as [number, number, number]
  }
}
