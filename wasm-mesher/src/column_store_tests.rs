//! The store against the simplest possible world: one array entry per block, nothing shared, nothing packed.

use super::*;

/// xorshift, so a failing seed can be run again.
struct Random(u64);

impl Random {
    fn next(&mut self, below: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % below as u64) as usize
    }

    /// Edges are where the interesting neighbours are.
    fn local(&mut self) -> usize {
        match self.next(4) {
            0 => 0,
            1 => 15,
            _ => self.next(16),
        }
    }
}

impl Biomes {
    /// Local coordinates, 0-15.
    pub(crate) fn at(&self, x: usize, y: usize, z: usize) -> u16 {
        match self {
            Self::Uniform(biome) => *biome,
            Self::Cells(cells) => cells[x / 4 + z / 4 * 4 + y / 4 * 16],
            Self::Columns(columns) => columns[x + z * 16],
        }
    }
}

impl ColumnStore {
    fn block(&self, x: i32, y: i32, z: i32) -> Option<u16> {
        self.blocks(section_of(x, y, z)).map(|blocks| blocks.get(cell_index(x, y, z)))
    }

    pub(crate) fn dirty_sections(&self) -> Vec<SectionKey> {
        let in_column = |&(cx, cz): &(i32, i32)| self.dirty_in_column(cx, cz).into_iter().map(move |sy| (cx, sy, cz));
        self.columns.keys().flat_map(in_column).collect()
    }
}

#[derive(Clone)]
struct PlainSection {
    states: Vec<u16>,
    biomes: Vec<u16>,
    block: Option<Vec<u8>>,
    sky: Option<Vec<u8>>,
}

type PlainWorld = HashMap<SectionKey, PlainSection>;

const MIN_SECTION: i32 = -1;
const SECTIONS: usize = 3;

fn store() -> ColumnStore {
    ColumnStore::new(MIN_SECTION * 16, SECTIONS as i32 * 16, true)
}

fn random_states(random: &mut Random) -> Vec<u16> {
    let kinds = [1, 1, 2, 12, 60, 400][random.next(6)];
    if kinds == 1 {
        return vec![random.next(3) as u16; BLOCK_SECTION_VOLUME];
    }
    (0..BLOCK_SECTION_VOLUME).map(|_| random.next(kinds) as u16).collect()
}

fn random_light(random: &mut Random) -> Option<Vec<u8>> {
    match random.next(4) {
        0 => None,
        1 => Some(vec![random.next(16) as u8; BLOCK_SECTION_VOLUME]),
        _ => Some((0..BLOCK_SECTION_VOLUME).map(|_| random.next(16) as u8).collect()),
    }
}

fn random_section(random: &mut Random) -> PlainSection {
    PlainSection {
        states: random_states(random),
        biomes: match random.next(3) {
            0 => vec![7],
            1 => (0..BIOME_SECTION_VOLUME).map(|_| random.next(70) as u16).collect(),
            _ => (0..256).map(|_| random.next(70) as u16).collect(),
        },
        block: random_light(random),
        sky: random_light(random),
    }
}

fn pack(light: &[u8]) -> Light {
    let packed: Vec<u8> = light.chunks_exact(2).map(|pair| pair[0] | (pair[1] << 4)).collect();
    Light::from_packed(&packed).unwrap()
}

fn data_of(plain: &PlainSection) -> SectionData {
    SectionData {
        blocks: Blocks::from_states(&plain.states),
        biomes: match plain.biomes.len() {
            1 => Biomes::Uniform(plain.biomes[0]),
            64 => Biomes::from_cells(&plain.biomes),
            _ => Biomes::from_columns(std::array::from_fn(|index| plain.biomes[index])),
        },
        block_light: plain.block.as_deref().map(pack),
        sky_light: plain.sky.as_deref().map(pack),
    }
}

/// What `snapshot` has to return, cell by cell.
fn plain_snapshot(world: &PlainWorld, key: SectionKey, revision: u32) -> Option<Snapshot> {
    let center = world.get(&key)?;
    let mut out = Snapshot {
        key,
        revision,
        states: Vec::new(),
        light: Vec::new(),
        biomes: center.biomes.clone(),
        missing_columns: 0,
        missing_block_light: 0,
        missing_sky_light: 0,
    };
    for y in -1..=16 {
        for z in -1..=16 {
            for x in -1..=16 {
                let at = (key.0 + i32::div_euclid(x, 16), key.1 + i32::div_euclid(y, 16), key.2 + i32::div_euclid(z, 16));
                let bit = neighbour_bit(at.0 - key.0, at.1 - key.1, at.2 - key.2);
                let index = cell_index(x, y, z);
                let section = world.get(&at);
                if !world.contains_key(&(at.0, MIN_SECTION, at.2)) {
                    out.missing_columns |= bit;
                }
                if section.is_some_and(|section| section.block.is_none()) {
                    out.missing_block_light |= bit;
                }
                if section.is_some_and(|section| section.sky.is_none()) {
                    out.missing_sky_light |= bit;
                }
                out.states.push(section.map_or(0, |section| section.states[index]));
                let block = section.and_then(|section| section.block.as_ref()).map_or(0, |light| light[index]);
                let sky = section.and_then(|section| section.sky.as_ref()).map_or(15, |light| light[index]);
                out.light.push(block | (sky << 4));
            }
        }
    }
    Some(out)
}

#[test]
fn blocks_keep_every_state_in_every_representation() {
    let mut random = Random(11);
    for kinds in [1usize, 2, 16, 17, 256, 257, 4000] {
        let mut states: Vec<u16> = (0..BLOCK_SECTION_VOLUME).map(|index| (index % kinds) as u16 * 3).collect();
        let mut blocks = Blocks::from_states(&states);
        let expected = match kinds {
            1 => matches!(blocks, Blocks::Uniform(_)),
            2..=16 => matches!(blocks, Blocks::Nibbles { .. }),
            17..=256 => matches!(blocks, Blocks::Bytes { .. }),
            _ => matches!(blocks, Blocks::Wide(_)),
        };
        assert!(expected, "{kinds} states are stored in the wrong way");
        // Enough new states to push it through all representations above the first one.
        for step in 0..600 {
            let (index, state) = (random.next(BLOCK_SECTION_VOLUME), if step % 3 == 0 { 20_000 + step as u16 } else { random.next(kinds) as u16 * 3 });
            assert_eq!(blocks.set(index, state), states[index]);
            states[index] = state;
        }
        assert_eq!(&blocks.unpack()[..], &states[..]);
        assert!((0..BLOCK_SECTION_VOLUME).all(|index| blocks.get(index) == states[index]));
    }
}

#[test]
fn a_full_palette_forgets_states_that_are_gone() {
    let states: Vec<u16> = (0..BLOCK_SECTION_VOLUME).map(|index| if index < 15 { index as u16 + 1 } else { 0 }).collect();
    let mut blocks = Blocks::from_states(&states);
    for state in 100..1000 {
        blocks.set(0, state); // always replaces the one before
    }
    assert!(matches!(blocks, Blocks::Nibbles { .. }), "one changing block must not make the section grow");
}

#[test]
fn biomes_keep_the_resolution_of_every_version() {
    let mut random = Random(5);
    let cells: Vec<u16> = (0..64).map(|_| random.next(60) as u16).collect();
    let columns: [u16; 256] = std::array::from_fn(|_| random.next(60) as u16);
    let (per_cell, per_column) = (Biomes::from_cells(&cells), Biomes::from_columns(columns));
    for index in 0..BLOCK_SECTION_VOLUME {
        let (x, y, z) = (index & 15, index >> 8, index >> 4 & 15);
        assert_eq!(per_cell.at(x, y, z), cells[x / 4 + z / 4 * 4 + y / 4 * 16]);
        assert_eq!(per_column.at(x, y, z), columns[x + z * 16]);
    }
    for (biomes, entries) in [(per_cell, 64), (per_column, 256), (Biomes::from_cells(&[9; 64]), 1), (Biomes::from_columns([9; 256]), 1)] {
        assert_eq!(biomes.to_vec().len(), entries);
    }
}

#[test]
fn heightmap_and_light_of_a_section_say_what_the_cells_say() {
    let mut random = Random(11);
    let mut store = ColumnStore::new(-16, 48, true);
    let is_drawn = |state: u16| state % 3 != 0;
    for round in 0..30 {
        let sections: Vec<SectionData> = (0..3).map(|_| data_of(&random_section(&mut random))).collect();
        store.set_column(0, 0, sections);
        let heights = store.heightmap(0, 0, is_drawn).unwrap();
        for (column, &height) in heights.iter().enumerate() {
            let highest = (-16..32).rev().find(|&y| is_drawn(store.block(column as i32 & 15, y, column as i32 >> 4).unwrap()));
            assert_eq!(height, highest.map_or(NO_BLOCK, |y| y as i16), "round {round}, block column {column}");
        }
        for sy in -1..2 {
            let light = store.section_light((0, sy, 0));
            let at = |index: usize, channel| store.light(index as i32 & 15, sy * 16 + (index as i32 >> 8), index as i32 >> 4 & 15, channel);
            for index in 0..BLOCK_SECTION_VOLUME {
                let expected = at(index, Channel::Block).zip(at(index, Channel::Sky)).map(|(block, sky)| block | sky << 4);
                assert_eq!(light.as_ref().map(|light| light[if light.len() == 1 { 0 } else { index }]), expected);
            }
        }
    }
    assert!(store.heightmap(1, 0, is_drawn).is_none() && store.section_light((0, 2, 0)).is_none());
}

#[test]
fn light_stays_small_while_uniform() {
    let mut light = pack(&vec![15; BLOCK_SECTION_VOLUME]);
    assert!(matches!(light, Light::Uniform(15)));
    assert_eq!(light.set(5, 3), 15);
    assert_eq!((light.get(4), light.get(5), light.get(6)), (15, 3, 15));
    light.compact();
    assert!(matches!(light, Light::Packed(_)));
    light.set(5, 15);
    light.compact();
    assert!(matches!(light, Light::Uniform(15)));
    assert!(Light::from_packed(&[0; 100]).is_none());
}

/// The rule the whole renderer relies on: a section gets a new revision when, and only when, its snapshot changed.
#[test]
fn revisions_follow_the_snapshots_exactly() {
    for seed in 1..=6u64 {
        let mut random = Random(seed * 7919);
        let (mut store, mut world) = (store(), PlainWorld::new());
        let mut before: HashMap<SectionKey, Snapshot> = HashMap::new();
        for step in 0..70 {
            let (cx, cz) = (random.next(3) as i32 - 1, random.next(3) as i32 - 1);
            let key = (cx, MIN_SECTION + random.next(SECTIONS) as i32, cz);
            let (x, y, z) = (cx * 16 + random.local() as i32, key.1 * 16 + random.local() as i32, cz * 16 + random.local() as i32);
            let index = cell_index(x, y, z);
            let action = if step < 9 { 0 } else { random.next(10) };
            match action {
                // load, or send again with some sections changed
                0 | 1 => {
                    let loaded = world.contains_key(&(cx, MIN_SECTION, cz));
                    let mut sections = Vec::new();
                    for index in 0..SECTIONS as i32 {
                        let key = (cx, MIN_SECTION + index, cz);
                        if !loaded || random.next(3) == 0 {
                            world.insert(key, random_section(&mut random));
                        }
                        sections.push(data_of(&world[&key]));
                    }
                    store.set_column(cx, cz, sections);
                }
                2 => {
                    let loaded = world.contains_key(&(cx, MIN_SECTION, cz));
                    world.retain(|key, _| key.0 != cx || key.2 != cz);
                    assert_eq!(store.remove_column(cx, cz), loaded);
                }
                3..=5 => {
                    let light = random_light(&mut random);
                    let channel = if random.next(2) == 0 { Channel::Block } else { Channel::Sky };
                    let packed = light.as_deref().map(pack);
                    if let Some(section) = world.get_mut(&key) {
                        *(if channel == Channel::Block { &mut section.block } else { &mut section.sky }) = light;
                    }
                    assert_eq!(store.set_section_light(key, channel, packed), world.contains_key(&key));
                }
                _ => {
                    let state = random.next(500) as u16;
                    let old = world.get_mut(&key).map(|section| std::mem::replace(&mut section.states[index], state));
                    assert_eq!(store.set_block(x, y, z, state), old);
                }
            }
            let mut after = HashMap::new();
            for cx in -1..=1 {
                for cz in -1..=1 {
                    for sy in MIN_SECTION..MIN_SECTION + SECTIONS as i32 {
                        let key = (cx, sy, cz);
                        let revision = store.revision(key).unwrap_or(0);
                        let expected = plain_snapshot(&world, key, revision);
                        let snapshot = store.snapshot(key);
                        assert!(snapshot == expected, "seed {seed} step {step} action {action}: snapshot of {key:?} is wrong");
                        let Some(snapshot) = snapshot else {
                            assert!(!store.take_dirty(key), "an unloaded section is on the dirty list");
                            continue;
                        };
                        let same = before.get(&key).is_some_and(|old: &Snapshot| {
                            Snapshot { revision: snapshot.revision, ..old.clone() } == snapshot
                        });
                        let same_revision = before.get(&key).is_some_and(|old| old.revision == snapshot.revision);
                        assert_eq!(same, same_revision, "seed {seed} step {step} action {action}: revision of {key:?}");
                        // a neighbour that went away changes the snapshot, but asks for no new mesh
                        assert_eq!(store.take_dirty(key), !same && action != 2, "seed {seed} step {step} action {action}: dirty list for {key:?}");
                        after.insert(key, snapshot);
                    }
                }
            }
            before = after;
        }
    }
}

#[test]
fn places_that_are_not_loaded_are_not_guessed() {
    let mut store = store();
    store.set_column(0, 0, vec![SectionData::air()]);
    assert_eq!(store.block(0, -16, 0), Some(0));
    assert_eq!(store.block(16, 0, 0), None);
    assert_eq!(store.block(0, 32, 0), None, "above the world");
    assert_eq!(store.set_block(16, 0, 0, 5), None);
    assert_eq!(store.light(0, 0, 0, Channel::Sky), None, "loaded, but the light is not known");
    let snapshot = store.snapshot((0, 0, 0)).unwrap();
    assert_eq!(snapshot.missing_sky_light, (-1..=1).map(|dy| neighbour_bit(0, dy, 0)).sum::<u32>());
    assert_eq!(snapshot.missing_columns.count_ones(), 24);
    assert!(store.snapshot((1, 0, 0)).is_none());
}

#[test]
fn an_edit_in_the_corner_reaches_eight_sections() {
    let mut store = store();
    for (cx, cz) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
        store.set_column(cx, cz, Vec::new());
    }
    let all = store.dirty_sections();
    assert_eq!(all.len(), 4 * SECTIONS);
    for key in all {
        store.take_dirty(key);
    }
    store.set_block(7, 7, 7, 1);
    assert_eq!(store.dirty_sections(), [(0, 0, 0)]);
    store.set_block(15, 15, 15, 1);
    assert_eq!(store.dirty_count(), 8);
    store.set_block(15, 15, 15, 1);
    assert_eq!(store.dirty_count(), 8);
}
