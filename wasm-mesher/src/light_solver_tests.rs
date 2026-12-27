//! The solver against the plainest one possible: every block looks at its neighbours until nothing changes any more.

use super::*;
use crate::column_store::{Biomes, SectionData};

struct Random(u64);

impl Random {
    fn next(&mut self, below: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % below as u64) as usize
    }
}

const AIR: u16 = 0;
const STONE: u16 = 1;
const TORCH: u16 = 2;
const WATER: u16 = 3;
const SLAB_BOTTOM: u16 = 4;
const SLAB_TOP: u16 = 5;
const STAIRS: u16 = 6;
const GLOWSTONE: u16 = 7;
const TINTED: u16 = 8;
const CANDLE: u16 = 9;
const STATES: usize = 10;

fn tables() -> LightTables {
    //                 air stone torch water bottom top   stairs glow tinted candle
    let emission = [0u8, 0, 14, 0, 0, 0, 0, 15, 0, 3];
    let light_block = [0u8, 15, 0, 1, 0, 0, 0, 15, 15, 0];
    let faces = [0, 0, 0, 0, faces(0x0f), faces(0xf0), faces(0x3f), 0, 0, 0];
    LightTables::new(&emission, &light_block, &faces)
}

/// Solid quarters of the faces of a block from its solid eighths, bit x + 2z + 4y.
fn faces(octants: u32) -> u32 {
    let mut faces = 0;
    for bit in 0..24 {
        let (direction, a, b) = (bit / 4, bit & 1, bit >> 1 & 1);
        let far = 1 - (direction & 1);
        let octant = [far + 2 * a + 4 * b, a + 2 * b + 4 * far, a + 2 * far + 4 * b][direction as usize / 2];
        faces |= (octants >> octant & 1) << bit;
    }
    faces
}

const MIN_SECTION: i32 = -1;
const SECTIONS: usize = 2;
const HEIGHT: usize = SECTIONS * 16;

/// Blocks of a column, x + z * 16 + y * 256 from the bottom.
type Blocks16 = Vec<u16>;
type PlainWorld = std::collections::BTreeMap<(i32, i32), Blocks16>;

fn sections_of(blocks: &[u16]) -> Vec<SectionData> {
    blocks
        .chunks_exact(BLOCK_SECTION_VOLUME)
        .map(|states| SectionData { blocks: Blocks::from_states(states), biomes: Biomes::Uniform(0), block_light: None, sky_light: None })
        .collect()
}

fn store() -> ColumnStore {
    ColumnStore::new(MIN_SECTION * 16, HEIGHT as i32, true)
}

fn random_blocks(random: &mut Random) -> Blocks16 {
    let mut blocks = vec![AIR; HEIGHT * 256];
    let ground = 4 + random.next(20);
    for (index, block) in blocks.iter_mut().enumerate() {
        if index / 256 < ground {
            *block = if random.next(3) == 0 { AIR } else { STONE };
        } else if random.next(40) == 0 {
            *block = random.next(STATES) as u16;
        }
    }
    // caves, roofs and lamps: where light really has to find its way
    for _ in 0..random.next(5) {
        let (y, state) = (random.next(HEIGHT), random.next(STATES) as u16);
        blocks[y * 256..(y + 1) * 256].fill(state);
        blocks[y * 256 + random.next(256)] = AIR;
    }
    for _ in 0..random.next(6) {
        let at = random.next(blocks.len());
        blocks[at] = [TORCH, GLOWSTONE, CANDLE][random.next(3)];
    }
    blocks
}

/// All light of a world, by repeating the rule until nothing changes. Slow and obviously right.
fn plain_light<const SKY: bool>(world: &PlainWorld, tables: &LightTables) -> std::collections::BTreeMap<(i32, i32), Vec<u8>> {
    let mut light: std::collections::BTreeMap<_, _> = world.keys().map(|&key| (key, vec![0u8; HEIGHT * 256])).collect();
    loop {
        let mut changed = false;
        for (&(cx, cz), blocks) in world {
            for index in 0..blocks.len() {
                let (x, y, z) = ((index & 15) as i32, (index >> 8) as i32, (index >> 4 & 15) as i32);
                let to = tables.of(blocks[index]);
                let mut best = if SKY { 0 } else { to.emission() };
                for direction in 0..6 {
                    // the neighbour that sends light in this direction
                    let (dx, dy, dz) = [(1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1)][direction];
                    let (nx, ny, nz) = (x - dx, y - dy, z - dz);
                    if ny == HEIGHT as i32 {
                        if SKY {
                            best = best.max(arriving::<true>(FULL, BlockLight::default(), to, direction));
                        }
                        continue;
                    }
                    let key = (cx + nx.div_euclid(16), cz + nz.div_euclid(16));
                    if ny < 0 || !world.contains_key(&key) {
                        continue;
                    }
                    let from = (nx.rem_euclid(16) + nz.rem_euclid(16) * 16 + ny * 256) as usize;
                    best = best.max(arriving::<SKY>(light[&key][from], tables.of(world[&key][from]), to, direction));
                }
                let cell = &mut light.get_mut(&(cx, cz)).unwrap()[index];
                if best > *cell {
                    *cell = best;
                    changed = true;
                }
            }
        }
        if !changed {
            return light;
        }
    }
}

fn assert_light(store: &ColumnStore, world: &PlainWorld, tables: &LightTables, what: &str) {
    let expected = [(Channel::Block, plain_light::<false>(world, tables)), (Channel::Sky, plain_light::<true>(world, tables))];
    for (channel, light) in expected {
        for (&(cx, cz), cells) in &light {
            for (index, &value) in cells.iter().enumerate() {
                let (x, y, z) = (cx * 16 + (index & 15) as i32, MIN_SECTION * 16 + (index >> 8) as i32, cz * 16 + (index >> 4 & 15) as i32);
                assert_eq!(store.light(x, y, z, channel), Some(value), "{what}: {channel:?} light at {x} {y} {z}, block {}", world[&(cx, cz)][index]);
            }
        }
    }
}

/// Random loads, unloads and edits. Whenever every column around the unloaded places is back, the light is exactly
/// what the final blocks give, whatever happened before.
#[test]
fn light_only_depends_on_the_blocks_not_on_the_order() {
    std::thread::scope(|scope| {
        for seed in 1..=12 {
            scope.spawn(move || random_loads_and_edits(seed));
        }
    });
}

fn random_loads_and_edits(seed: u64) {
    let tables = tables();
    {
        let mut random = Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let (mut store, mut solver) = (store(), LightSolver::new(self::tables()));
        let mut world = PlainWorld::new();
        for step in 0..60 {
            let key = (random.next(3) as i32 - 1, random.next(3) as i32 - 1);
            match random.next(5) {
                0 | 1 => {
                    let blocks = random_blocks(&mut random);
                    if world.contains_key(&key) {
                        leave_orphans(&mut store, key.0, key.1);
                    }
                    store.set_column(key.0, key.1, sections_of(&blocks));
                    solver.light_column(&mut store, key.0, key.1);
                    world.insert(key, blocks);
                }
                2 if world.contains_key(&key) => {
                    leave_orphans(&mut store, key.0, key.1);
                    store.remove_column(key.0, key.1);
                    world.remove(&key);
                }
                _ => {
                    let Some(blocks) = world.get_mut(&key) else { continue };
                    let mut cells = Vec::new();
                    for _ in 0..1 + random.next(6) {
                        let (x, y, z) = (random.next(16), random.next(HEIGHT), random.next(16));
                        let state = random.next(STATES) as u16;
                        blocks[x + z * 16 + y * 256] = state;
                        store.set_block(key.0 * 16 + x as i32, MIN_SECTION * 16 + y as i32, key.1 * 16 + z as i32, state);
                        cells.push((x, y, z));
                    }
                    solver.relight_cells(&mut store, key.0, key.1, &cells);
                }
            }
            if step % 20 == 19 {
                // bring back what is missing: from here on nothing of the past may be left
                for x in -1..=1 {
                    for z in -1..=1 {
                        if !world.contains_key(&(x, z)) {
                            let blocks = random_blocks(&mut random);
                            store.set_column(x, z, sections_of(&blocks));
                            solver.light_column(&mut store, x, z);
                            world.insert((x, z), blocks);
                        }
                    }
                }
                assert_light(&store, &world, &tables, &format!("seed {seed}, step {step}"));
            }
        }
    }
}

/// A section gets a new revision exactly when its 18³ of light or blocks is different.
#[test]
fn an_edit_that_changes_no_light_only_touches_the_sections_that_see_the_block() {
    let (mut store, mut solver) = (store(), LightSolver::new(tables()));
    let mut blocks = vec![AIR; HEIGHT * 256];
    blocks[..256 * 8].fill(STONE);
    for x in -1..=1 {
        for z in -1..=1 {
            store.set_column(x, z, sections_of(&blocks));
            solver.light_column(&mut store, x, z);
        }
    }
    let take = |store: &mut ColumnStore| {
        let mut dirty: Vec<_> = store.dirty_sections().collect();
        dirty.sort_unstable();
        dirty.iter().for_each(|&key| assert!(store.take_dirty(key)));
        dirty
    };
    take(&mut store);
    // deep in the stone: no light before, none after
    store.set_block(8, -14, 8, AIR);
    solver.relight_cells(&mut store, 0, 0, &[(8, 2, 8)]);
    assert_eq!(take(&mut store), [(0, -1, 0)]);
    // a block on the ground in full sun: its shadow is 14 instead of 15 at most, nothing reaches another column
    store.set_block(8, -8, 8, STONE);
    solver.relight_cells(&mut store, 0, 0, &[(8, 8, 8)]);
    assert_eq!(take(&mut store), [(0, -1, 0)]);
    // a torch in the middle reaches the neighbours that it touches, not the corners behind them
    store.set_block(8, -8, 8, TORCH);
    solver.relight_cells(&mut store, 0, 0, &[(8, 8, 8)]);
    let lit = take(&mut store);
    assert!(lit.contains(&(1, -1, 0)) && lit.contains(&(0, 0, 0)) && !lit.contains(&(1, -1, 1)), "{lit:?}");
}

#[test]
fn faces_of_slabs_and_stairs() {
    let (bottom, top, stairs) = (BlockLight::new(0, 0, faces(0x0f)), BlockLight::new(0, 0, faces(0xf0)), BlockLight::new(0, 0, faces(0x3f)));
    assert_eq!((bottom.face(DOWN), bottom.face(UP), top.face(UP), top.face(DOWN)), (15, 0, 15, 0));
    assert_eq!(bottom.face(EAST) | top.face(WEST), 15, "a bottom and a top slab close the gap together");
    assert_ne!(bottom.face(EAST) | bottom.face(WEST), 15);
    assert_eq!(stairs.face(NORTH), 15, "the high side of stairs facing north");
    assert_eq!((stairs.face(DOWN), stairs.face(SOUTH)), (15, 0b0011));
    assert!(!bottom.is_clear() && BlockLight::new(14, 0, 0).is_clear());
}
