//! The whole life of a world at random, and the promises of world.rs one by one.

use super::*;
use crate::block_traits::{COVER, CROWN, LOOK_THROUGH, WATER as WATER_TRAIT};
use crate::column_store::BLOCK_SECTION_VOLUME;
use crate::column_store::{Blocks, Channel, Light};
use std::collections::BTreeMap;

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
const LEAVES: u16 = 3;
const FLOWER: u16 = 4;
const WATER: u16 = 5;
const STATES: usize = 6;
/// Has no light table entry and is not among the random blocks.
const CARPET: u16 = 6;
/// Hangs above the ground. Not among the random blocks either.
const MOSS: u16 = 7;
const SECTIONS: usize = 3;
const HEIGHT: usize = SECTIONS * 16;

fn tables() -> LightTables {
    LightTables::new(&[0, 0, 14, 0, 0, 0], &[0, 15, 0, 1, 0, 1], &[0; STATES])
}

/// Of the block states of these tests. `never_drawn`: like air.
fn traits(never_drawn: &[u16]) -> BlockTraits {
    let mut table = vec![0; 1 << 16];
    table[FLOWER as usize] = LOOK_THROUGH;
    table[CARPET as usize] = COVER;
    table[MOSS as usize] = CROWN;
    table[WATER as usize] = WATER_TRAIT;
    never_drawn.iter().for_each(|&state| table[state as usize] = INVISIBLE | LOOK_THROUGH);
    BlockTraits::new(table).unwrap()
}

fn world(options: impl FnOnce(&mut WorldOptions)) -> World {
    let mut all = WorldOptions::new(0, HEIGHT as i32, true);
    options(&mut all);
    World::new(all, Some(tables()), traits(&[AIR]))
}

fn sections_of(blocks: &[u16]) -> Vec<SectionData> {
    blocks
        .chunks_exact(BLOCK_SECTION_VOLUME)
        .map(|states| SectionData { blocks: Blocks::from_states(states), ..SectionData::air() })
        .collect()
}

/// Ground with holes, some plants and lamps, air above. Every second time a lake on it.
fn random_blocks(random: &mut Random) -> Vec<u16> {
    let ground = 4 + random.next(24);
    let lake = (ground + random.next(2) * random.next(24)).min(40);
    (0..HEIGHT * 256)
        .map(|index| match index / 256 {
            y if y < ground => if random.next(6) == 0 { AIR } else { STONE },
            y if y < lake => if random.next(60) == 0 { STONE } else { WATER },
            y if y < ground + 3 && random.next(30) == 0 => 1 + random.next(STATES - 1) as u16,
            _ => AIR,
        })
        .collect()
}

/// Index of a place in the world in the arrays of a snapshot.
fn cell_in(snapshot: &Snapshot, x: i32, y: i32, z: i32) -> usize {
    let (sx, sy, sz) = snapshot.key;
    let local = |world: i32, section: i32| usize::try_from(world - section * 16 + 1).unwrap();
    local(x, sx) + local(z, sz) * 18 + local(y, sy) * 324
}

/// The page: keeps the newest result per section and forgets unloaded columns.
#[derive(Default)]
struct Screen {
    shown: BTreeMap<SectionKey, (u32, Option<Snapshot>)>,
}

impl Screen {
    fn show(&mut self, world: &World, key: SectionKey, revision: u32, snapshot: Option<Snapshot>) {
        if world.store().has_column(key.0, key.2) && self.shown.get(&key).is_none_or(|(old, _)| *old < revision) {
            self.shown.insert(key, (revision, snapshot));
        }
    }

    fn show_empty(&mut self, world: &mut World) {
        for empty in world.take_empty() {
            self.show(world, empty.key, empty.revision, None);
        }
    }
}

/// Works until nothing is left, time passes as asked for. Returns the number of mesh jobs.
fn finish(world: &mut World, screen: &mut Screen, now: &mut f64) -> usize {
    let mut jobs = 0;
    for _ in 0..1_000_000 {
        if let Some(Job { snapshot: job, .. }) = world.next_job(*now) {
            jobs += 1;
            screen.show(world, job.key, job.revision, Some(job));
            continue;
        }
        screen.show_empty(world);
        match world.work(*now) {
            Work::Done => {}
            Work::WaitUntil(time) => {
                assert!(time > *now, "asked to wait for the past");
                *now = time;
            }
            Work::Idle => return jobs,
        }
    }
    panic!("the work never ends");
}

/// Whatever happened: in the end the screen shows exactly what the final world gives when it is loaded from nothing.
#[test]
fn the_screen_only_depends_on_the_final_world() {
    std::thread::scope(|scope| {
        for seed in 1..=16 {
            scope.spawn(move || random_life(seed));
        }
    });
}

fn random_life(seed: u64) {
    let mut random = Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    let mut world = world(|_| {});
    let (mut screen, mut now) = (Screen::default(), 0.0);
    let mut blocks: BTreeMap<ColumnKey, Vec<u16>> = BTreeMap::new();
    let mut running: Vec<Snapshot> = Vec::new();
    let size = 4;
    for step in 0..900 {
        now += random.next(120) as f64;
        if step == 500 {
            // from here on only blocks change: a new column would hide that an edit forgot a section
            for key in (0..size as i32).flat_map(|x| (0..size as i32).map(move |z| (x, z))) {
                if !blocks.contains_key(&key) {
                    let column = random_blocks(&mut random);
                    world.load_column(key, sections_of(&column), None, now);
                    blocks.insert(key, column);
                }
            }
        }
        let key = (random.next(size) as i32, random.next(size) as i32);
        match if step < 500 { random.next(16) } else { 4 + random.next(12) } {
            0..=2 => {
                let column = random_blocks(&mut random);
                world.load_column(key, sections_of(&column), None, now);
                blocks.insert(key, column);
            }
            3 => {
                world.unload_column(key);
                blocks.remove(&key);
                screen.shown.retain(|section, _| (section.0, section.2) != key);
            }
            4..=6 => {
                for _ in 0..1 + random.next(4) {
                    let (x, y, z) = (random.next(16), random.next(HEIGHT), random.next(16));
                    let state = random.next(STATES) as u16;
                    let old = world.set_block(key.0 * 16 + x as i32, y as i32, key.1 * 16 + z as i32, state, random.next(2) == 0);
                    let expected = blocks.get_mut(&key).map(|column| std::mem::replace(&mut column[x + z * 16 + y * 256], state));
                    assert_eq!(old, expected);
                }
            }
            7 => world.set_camera(random.next(64) as f64, random.next(HEIGHT) as f64, random.next(64) as f64, 1 + random.next(4) as i32),
            8..=10 => {
                for _ in 0..random.next(6) {
                    world.work(now);
                }
            }
            11..=13 => {
                if let Some(Job { snapshot: job, .. }) = world.next_job(now) {
                    assert_eq!((job.missing_block_light, job.missing_sky_light), (0, 0), "seed {seed}: meshed before the light was there");
                    running.push(job);
                }
                screen.show_empty(&mut world);
            }
            // the workers finish in any order
            _ => {
                if !running.is_empty() {
                    let job = running.swap_remove(random.next(running.len()));
                    screen.show(&world, job.key, job.revision, Some(job));
                }
            }
        }
    }
    world.set_camera(0.0, 0.0, 0.0, 99);
    finish(&mut world, &mut screen, &mut now);
    for job in running {
        screen.show(&world, job.key, job.revision, Some(job)); // too late, all of these are old by now
    }

    let mut fresh = self::world(|_| {});
    for (&key, column) in blocks.iter().rev() {
        fresh.load_column(key, sections_of(column), None, 0.0);
    }
    let mut expected = Screen::default();
    finish(&mut fresh, &mut expected, &mut 0.0);
    assert_eq!(screen.shown.len(), size * size * SECTIONS);
    for (key, (_, snapshot)) in &expected.shown {
        let shown = screen.shown[key].1.clone().map(|shown| Snapshot { revision: 0, ..shown });
        assert!(shown == snapshot.clone().map(|snapshot| Snapshot { revision: 0, ..snapshot }), "seed {seed}: {key:?} shows something else");
    }
}

fn load_square(world: &mut World, size: i32, now: f64) {
    let mut random = Random(77);
    for x in 0..size {
        for z in 0..size {
            world.load_column((x, z), sections_of(&random_blocks(&mut random)), None, now);
        }
    }
}

#[test]
fn a_new_area_is_meshed_once() {
    let mut world = world(|_| {});
    load_square(&mut world, 5, 0.0);
    let (mut screen, mut now) = (Screen::default(), 0.0);
    while world.work(now) == Work::Done {}
    while let Some(Job { snapshot: job, .. }) = world.next_job(now) {
        assert_eq!(job.missing_columns, 0, "the edge of the area has to wait");
    }
    finish(&mut world, &mut screen, &mut now);
    assert_eq!(now, 300.0, "the edge waited for its neighbours, but not longer than allowed");
    assert_eq!((world.stats.jobs + world.stats.empty_sections) as usize, 5 * 5 * SECTIONS);
}

#[test]
fn near_the_camera_first_and_only_in_reach() {
    let mut world = world(|_| {});
    load_square(&mut world, 9, 0.0);
    world.set_camera(70.0, 20.0, 70.0, 2); // column 4,4
    while world.work(1000.0) == Work::Done {}
    let mut last = 0;
    let mut columns = Vec::new();
    while let Some(Job { snapshot: job, .. }) = world.next_job(1000.0) {
        let distance = (job.key.0 - 4).pow(2) + (job.key.2 - 4).pow(2);
        assert!(distance >= last, "{:?} comes too late", job.key);
        last = distance;
        columns.push((job.key.0, job.key.2));
    }
    columns.dedup();
    assert_eq!((columns.len(), columns[0]), (25, (4, 4)));
    assert_eq!(world.stats.columns_calculated, 49, "one more ring is lit, the rest can wait");
}

#[test]
fn a_column_is_finished_before_the_next_one_starts() {
    let mut world = world(|_| {});
    load_square(&mut world, 5, 0.0);
    while world.work(1000.0) == Work::Done {}
    let mut random = Random(5);
    let mut columns = Vec::new();
    while let Some(Job { snapshot: job, .. }) = world.next_job(1000.0) {
        columns.push((job.key.0, job.key.2));
        world.set_camera(random.next(80) as f64, 20.0, random.next(80) as f64, 9);
    }
    let jobs = columns.len();
    columns.dedup();
    assert!(jobs > columns.len(), "some have more than one section");
    assert_eq!(columns.len(), 25, "the camera moved and a half finished column had to wait");
}

#[test]
fn nothing_is_meshed_below_the_lowest_section() {
    let mut world = world(|_| {});
    world.lowest_section = 1;
    world.load_column((0, 0), sections_of(&vec![STONE; HEIGHT * 256]), None, 0.0);
    let (mut screen, mut now) = (Screen::default(), 0.0);
    finish(&mut world, &mut screen, &mut now);
    world.set_block(1, 15, 1, AIR, true);
    finish(&mut world, &mut screen, &mut now);
    assert_eq!(screen.shown.into_keys().collect::<Vec<_>>(), [(0, 1, 0), (0, 2, 0)]);
}

#[test]
fn a_block_of_the_player_comes_before_everything_else_with_its_light() {
    let mut world = world(|_| {});
    let mut now = 0.0;
    load_square(&mut world, 3, now);
    finish(&mut world, &mut Screen::default(), &mut now);
    let mut random = Random(5);
    for x in 0..3 {
        world.load_column((x, 3), sections_of(&random_blocks(&mut random)), None, now);
    }
    world.set_camera(24.0, 0.0, 56.0, 99);
    while world.work(now + 1000.0) == Work::Done {}
    let y = 40;
    assert_eq!(world.set_block(3, y, 3, TORCH, true), Some(AIR));
    assert_eq!(world.set_block(3, y, 40, FLOWER, false), Some(AIR));
    let job = world.next_job(now + 1000.0).unwrap().snapshot;
    assert_eq!(job.key, (0, 2, 0));
    let light = |x| job.light[cell_in(&job, x, y, 3)] & 15;
    assert_eq!((job.states[cell_in(&job, 3, y, 3)], light(3), light(5)), (TORCH, 14, 12));
}

/// All jobs and empty sections of the next group, in the order they are given out.
fn next_group(world: &mut World) -> (Group, Vec<Snapshot>, Vec<Empty>) {
    let first = world.next_job(0.0).expect("no job");
    let (group, mut jobs, mut empty) = (first.group, vec![first.snapshot], world.take_empty());
    while jobs.len() + empty.len() < group.size as usize {
        let job = world.next_job(0.0).expect("the group is not complete");
        assert_eq!(job.group, group);
        jobs.push(job.snapshot);
        empty.append(&mut world.take_empty());
    }
    assert!(empty.iter().all(|empty| empty.group == group));
    (group, jobs, empty)
}

/// Shown one after the other there would be holes between the sections for some frames.
#[test]
fn sections_that_changed_together_are_one_group() {
    let mut world = world(|_| {});
    for key in (0..3).flat_map(|x| (0..3).map(move |z| (x, z))) {
        let mut blocks = vec![AIR; HEIGHT * 256];
        blocks[..16 * 256].fill(STONE);
        world.load_column(key, sections_of(&blocks), None, 0.0);
    }
    finish(&mut world, &mut Screen::default(), &mut 0.0);
    // the only block above the ground: the sections up there become empty again
    world.set_block(16, 16, 16, STONE, true);
    let (first, jobs, empty) = next_group(&mut world);
    assert!(jobs.len() >= 5 && first.size as usize == jobs.len() + empty.len());
    world.set_block(16, 16, 16, AIR, true);
    let job = world.next_job(0.0).unwrap();
    // changed again while the group is on its way: the rest of it still shows the first change
    world.set_block(17, 15, 17, AIR, true);
    let mut jobs = vec![job.snapshot];
    let mut empty = world.take_empty();
    while jobs.len() + empty.len() < job.group.size as usize {
        let next = world.next_job(0.0).unwrap();
        assert_eq!(next.group, job.group);
        jobs.push(next.snapshot);
        empty.append(&mut world.take_empty());
    }
    assert_ne!(job.group.id, first.id);
    assert!(jobs.iter().any(|job| job.key == (1, 1, 1)), "the section that lost its last block belongs to the group");
    let sees_block = |job: &&Snapshot| job.key.1 == 0 && (0..=1).contains(&job.key.0) && (0..=1).contains(&job.key.2);
    assert_eq!(jobs.iter().filter(sees_block).count(), 4);
    for job in jobs.iter().filter(sees_block) {
        assert_eq!(job.states[cell_in(job, 16, 15, 16)], STONE);
    }
    let (second, later, _) = next_group(&mut world);
    assert_ne!(second.id, job.group.id);
    let changed = later.iter().find(|job| job.key == (1, 0, 1)).unwrap();
    assert_eq!(changed.states[cell_in(changed, 17, 15, 17)], AIR);
}

#[test]
fn different_kinds_of_air_need_no_job() {
    let mut world = World::new(WorldOptions::new(0, HEIGHT as i32, true), Some(tables()), traits(&[AIR, FLOWER]));
    let blocks: Vec<u16> = (0..HEIGHT * 256).map(|index| if index % 7 == 0 { FLOWER } else { AIR }).collect();
    world.load_column((0, 0), sections_of(&blocks), None, 0.0);
    assert_eq!(finish(&mut world, &mut Screen::default(), &mut 0.0), 0);
    assert_eq!(world.stats.empty_sections as usize, SECTIONS);
}

#[test]
fn a_lost_mesh_and_new_models_give_new_jobs() {
    let mut world = world(|_| {});
    load_square(&mut world, 2, 0.0);
    let mut now = 0.0;
    finish(&mut world, &mut Screen::default(), &mut now);
    let revision = world.store().revision((1, 0, 1)).unwrap();
    world.mesh_again(Some((1, 0, 1)));
    world.mesh_again(Some((1, 0, 1)));
    world.mesh_again(Some((7, 0, 7)));
    let job = world.next_job(now).unwrap().snapshot;
    assert!(job.key == (1, 0, 1) && job.revision > revision, "the new mesh has to win over the old one");
    assert!(world.next_job(now).is_none());
    world.mesh_again(None);
    assert!(world.store().revision((0, 0, 0)).unwrap() > job.revision);
    let before = world.stats.jobs + world.stats.empty_sections;
    finish(&mut world, &mut Screen::default(), &mut now);
    assert_eq!((world.stats.jobs + world.stats.empty_sections - before) as usize, 4 * SECTIONS);
}

fn server_light(block: u8, sky: u8) -> ServerLight {
    ServerLight { block: vec![Some(Light::Uniform(block)); SECTIONS], sky: vec![Some(Light::Uniform(sky)); SECTIONS], sky_above: None }
}

/// Before 1.18 the light has its own packet. The page sends the whole column again when it is there.
#[test]
fn light_may_come_later_than_the_blocks_or_never() {
    let mut world = world(|options| options.light_has_own_packets = true);
    let stone = || sections_of(&vec![STONE; HEIGHT * 256]);
    world.load_column((0, 0), stone(), Some(server_light(3, 4)), 0.0);
    world.load_column((1, 0), stone(), None, 0.0);
    world.load_column((2, 0), stone(), None, 0.0);
    let light = |world: &World, x: i32| (world.store().light(x, 5, 5, Channel::Block), world.store().light(x, 5, 5, Channel::Sky));
    assert_eq!((light(&world, 5), light(&world, 21)), ((Some(3), Some(4)), (None, None)));
    world.load_column((1, 0), stone(), Some(server_light(5, 6)), 10.0);
    assert_eq!(light(&world, 21), (Some(5), Some(6)));
    let Work::WaitUntil(time) = world.work(20.0) else { panic!("the last column has to wait for its light") };
    assert!(time <= 2000.0);
    assert_eq!(world.stats.light_gave_up, 0);
    while world.work(2000.0) == Work::Done {}
    assert_eq!((light(&world, 37), world.stats.light_gave_up), ((Some(0), Some(0)), 1));
    // late, but better than ours
    world.load_column((2, 0), stone(), Some(server_light(7, 8)), 2100.0);
    assert_eq!(light(&world, 37), (Some(7), Some(8)));
    // only the blocks once more: what the server said about the light still counts
    world.load_column((2, 0), stone(), None, 2200.0);
    while world.work(9000.0) == Work::Done {}
    assert_eq!((light(&world, 37), world.stats.light_gave_up), ((Some(7), Some(8)), 1));
}

#[test]
fn sky_light_that_was_left_out_comes_from_above() {
    let layered: Vec<u8> = (0..2048).map(|index| if index < 128 { 0x31 } else { 0xff }).collect();
    let mut light = ServerLight { block: vec![None; 4], sky: vec![None, Light::from_packed(&layered), None, None], sky_above: Some(Light::Uniform(9)) };
    light.complete();
    let at = |section: usize, cell: usize| light.sky[section].as_ref().unwrap().get(cell);
    assert_eq!((at(3, 0), at(2, 4000)), (9, 9), "from the section above the world");
    assert_eq!((at(0, 0), at(0, 1), at(0, 15 * 256)), (1, 3, 1), "the lowest layer of the section above, on every height");
    assert_eq!(light.block[2].as_ref().unwrap().get(7), 0);
    light = ServerLight { block: vec![None; 2], sky: vec![None; 2], sky_above: None };
    assert!(light.is_empty());
    light.complete();
    assert_eq!(light.sky[0].as_ref().unwrap().get(0), 15);
}

/// Some columns with light from the server, others without: the light has to cross the border in both directions.
#[test]
fn server_light_and_calculated_light_meet() {
    let mut dark = vec![STONE; HEIGHT * 256];
    for x in 0..16 {
        dark[x + 5 * 16 + 5 * 256] = AIR; // a tunnel along x through both
    }
    let mut lamp = dark.clone();
    lamp[14 + 5 * 16 + 5 * 256] = TORCH;
    for server_first in [true, false] {
        let mut world = world(|_| {});
        let from_server = |world: &mut World| world.load_column((1, 0), sections_of(&dark), Some(server_light(0, 0)), 0.0);
        if server_first {
            from_server(&mut world);
        }
        world.load_column((0, 0), sections_of(&lamp), None, 0.0);
        while world.work(0.0) == Work::Done {}
        if !server_first {
            from_server(&mut world);
        }
        let light: Vec<_> = (13..18).map(|x| world.store().light(x, 5, 5, Channel::Block).unwrap()).collect();
        assert_eq!(light, [13, 14, 13, 12, 11], "server first: {server_first}");
    }
}

#[test]
fn without_light_tables_the_world_is_bright_and_not_black() {
    let mut world = World::new(WorldOptions::new(0, HEIGHT as i32, true), None, traits(&[AIR]));
    load_square(&mut world, 2, 0.0);
    assert!(finish(&mut world, &mut Screen::default(), &mut 0.0) > 0);
    assert_eq!((world.store().light(1, 1, 1, Channel::Sky), world.store().light(1, 1, 1, Channel::Block)), (Some(15), Some(0)));
}

#[test]
fn leaves_only_dim_the_light() {
    let mut world = world(|_| {});
    let mut blocks = vec![AIR; HEIGHT * 256];
    blocks[20 * 256..21 * 256].fill(LEAVES);
    world.load_column((0, 0), sections_of(&blocks), None, 0.0);
    while world.work(0.0) == Work::Done {}
    let sky: Vec<_> = (18..22).map(|y| world.store().light(8, y, 8, Channel::Sky).unwrap()).collect();
    assert_eq!(sky, [12, 13, 14, 15]);
}

// ── the land beyond the render distance ──

/// The page: the newest land of every chunk it was sent, as (state, top, light) per block column.
type SeenLand = BTreeMap<ColumnKey, Vec<(u16, i16, u8)>>;

fn receive_land(world: &mut World, seen: &mut SeenLand) {
    while let Some(batch) = world.take_land(3) {
        assert!(!batch.chunks.is_empty() && batch.chunks.len() <= 6);
        for (index, key) in batch.chunks.chunks(2).enumerate() {
            let cells = (index * 256..(index + 1) * 256).map(|cell| (batch.states[cell], batch.tops[cell], batch.light[cell])).collect();
            seen.insert((key[0], key[1]), cells);
        }
    }
}

/// The same found the slow way. `light`: of a place above a block.
fn land_of(blocks: &[u16], light: impl Fn(usize, usize, usize) -> u8) -> Vec<(u16, i16, u8)> {
    (0..256)
        .map(|cell| {
            let highest = (0..HEIGHT).rev().find(|y| ![AIR, FLOWER].contains(&blocks[cell + y * 256]));
            let Some(y) = highest else { return (AIR, i16::MIN, 0) };
            let state = blocks[cell + y * 256];
            let top = if state == CARPET { y } else { y + 1 };
            (state, top as i16, light(cell & 15, top, cell >> 4))
        })
        .collect()
}

#[test]
fn land_is_what_was_seen_last_of_every_chunk() {
    for seed in 1..=8u64 {
        let mut random = Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let mut world = world(|_| {});
        let (mut seen, mut gone, mut now) = (SeenLand::new(), SeenLand::new(), 0.0);
        let mut blocks: BTreeMap<ColumnKey, Vec<u16>> = BTreeMap::new();
        for step in 0..400 {
            now += random.next(200) as f64;
            if step == 30 {
                world.set_land(true); // the chunks that are there already count too
            }
            let key = (random.next(4) as i32, random.next(4) as i32);
            match random.next(8) {
                0..=1 => {
                    let column = random_blocks(&mut random);
                    world.load_column(key, sections_of(&column), None, now);
                    blocks.insert(key, column);
                    gone.remove(&key);
                }
                2 => {
                    world.unload_column(key);
                    if let Some(column) = blocks.remove(&key).filter(|_| step >= 30) {
                        gone.insert(key, land_of(&column, |_, _, _| 0));
                    }
                }
                3..=5 => {
                    let (x, y, z) = (random.next(16), random.next(HEIGHT), random.next(16));
                    let state = random.next(STATES) as u16;
                    if world.set_block(key.0 * 16 + x as i32, y as i32, key.1 * 16 + z as i32, state, false).is_some() {
                        blocks.get_mut(&key).unwrap()[x + z * 16 + y * 256] = state;
                    }
                }
                6 => {
                    world.work(now);
                }
                _ => receive_land(&mut world, &mut seen),
            }
        }
        finish(&mut world, &mut Screen::default(), &mut now);
        receive_land(&mut world, &mut seen);
        for (key, column) in &blocks {
            let light = |x: usize, y: usize, z: usize| {
                let at = |channel| world.store().light(key.0 * 16 + x as i32, y as i32, key.1 * 16 + z as i32, channel);
                at(Channel::Block).unwrap_or(0) | (at(Channel::Sky).unwrap_or(15) << 4)
            };
            assert!(seen[key] == land_of(column, light), "seed {seed}: {key:?} looks different");
        }
        let without_light = |land: &[(u16, i16, u8)]| land.iter().map(|&(state, top, _)| (state, top)).collect::<Vec<_>>();
        for (key, land) in &gone {
            assert!(without_light(&seen[key]) == without_light(land), "seed {seed}: {key:?} is not what it was when it was unloaded");
        }
        assert_eq!(seen.len(), blocks.len() + gone.len());
    }
}

#[test]
fn land_has_covers_without_height_and_nothing_where_there_is_no_block() {
    let mut world = world(|_| {});
    world.set_land(true);
    let mut blocks = vec![AIR; HEIGHT * 256];
    blocks[..3].fill(STONE);
    (blocks[256 + 1], blocks[256 + 2]) = (CARPET, FLOWER);
    world.load_column((-1, 2), sections_of(&blocks), None, 0.0);
    finish(&mut world, &mut Screen::default(), &mut 0.0);
    let mut seen = SeenLand::new();
    receive_land(&mut world, &mut seen);
    assert_eq!(seen[&(-1, 2)][..4], [(STONE, 1, 0xf0), (CARPET, 1, 0xf0), (STONE, 1, 0xf0), (AIR, i16::MIN, 0)]);
}

#[test]
fn land_has_the_crowns_of_trees_apart_from_what_is_below_them() {
    let mut world = world(|_| {});
    world.set_land(true);
    let mut blocks = vec![AIR; HEIGHT * 256];
    blocks[..256 * 2].fill(STONE);
    // leaves with a carpet on them, and the trunk next to it
    (blocks[256 * 5], blocks[256 * 6], blocks[256 * 7]) = (MOSS, MOSS, CARPET);
    (2..6).for_each(|y| blocks[256 * y + 1] = STONE);
    blocks[256 * 6 + 1] = MOSS;
    world.load_column((0, 0), sections_of(&blocks), None, 0.0);
    finish(&mut world, &mut Screen::default(), &mut 0.0);
    let batch = world.take_land(1).unwrap();
    assert_eq!((&batch.states[..3], &batch.tops[..3]), (&[STONE; 3][..], &[2, 6, 2][..]));
    assert_eq!(batch.crown_states[..3], [CARPET, MOSS, AIR]);
    assert_eq!((&batch.crown_tops[..3], &batch.crown_lows[..3]), (&[7, 7, i16::MIN][..], &[5, 6, i16::MIN][..]));
    assert_eq!(batch.crown_light[..3], [0xf0, 0xf0, 0]);
}

#[test]
fn land_is_sent_again_only_when_it_is_asked_for_or_different() {
    let mut world = world(|_| {});
    world.set_land(true);
    load_square(&mut world, 4, 0.0);
    let (mut screen, mut now) = (Screen::default(), 0.0);
    finish(&mut world, &mut screen, &mut now);
    receive_land(&mut world, &mut SeenLand::new());
    world.unload_column((0, 0));

    // below the ground: from above nothing is different
    world.set_block(20, 0, 20, AIR, false);
    finish(&mut world, &mut screen, &mut now);
    assert_eq!(world.take_land(9), None);

    world.set_camera(60.0, 0.0, 60.0, 2);
    world.request_land([(0, 0), (9, 9), (3, 3), (2, 3)]);
    assert_eq!(world.take_land(2).unwrap().chunks, [3, 3, 2, 3]);
    assert_eq!(world.take_land(2).unwrap().chunks, [0, 0]);

    world.set_land(false);
    world.request_land([(0, 0)]);
    assert_eq!((world.take_land(9), world.land().is_none()), (None, true));
}

#[test]
fn a_chunk_beyond_the_render_distance_is_only_looked_at() {
    let mut world = world(|_| {});
    let mut blocks = vec![AIR; HEIGHT * 256];
    blocks[..256 * 3].fill(STONE);
    blocks[256 * 6] = MOSS;
    let mut light = ServerLight { block: vec![None; HEIGHT / 16], sky: vec![None; HEIGHT / 16], sky_above: Some(Light::Uniform(15)) };
    light.block[0] = Some(Light::Uniform(7));
    world.see_column((0, 0), sections_of(&blocks), Some(light.clone()));
    world.set_land(true);
    assert_eq!(world.request_land([(0, 0)]), [(0, 0)], "land was off");

    world.see_column((0, 0), sections_of(&blocks), Some(light));
    world.see_column((1, 0), sections_of(&blocks), None);
    let batch = world.take_land(9).unwrap();
    assert_eq!((&batch.chunks[..], batch.tops[0], batch.crown_tops[0]), (&[0, 0, 1, 0][..], 3, 7));
    // with the light of the server, and without any: a bit darker below the tree
    assert_eq!((&batch.light[..2], &batch.light[256..258]), (&[0xf7, 0xf7][..], &[0xc0, 0xf0][..]));
    assert_eq!((world.store().column_count(), world.next_job(0.0).is_none()), (0, true), "nothing is loaded");

    // a loaded one is newer
    let flat: Vec<u16> = (0..HEIGHT * 256).map(|cell| if cell < 256 { STONE } else { AIR }).collect();
    world.load_column((0, 0), sections_of(&flat), None, 0.0);
    world.see_column((0, 0), sections_of(&blocks), None);
    finish(&mut world, &mut Screen::default(), &mut 0.0);
    assert_eq!(world.take_land(9).unwrap().tops[..2], [1, 1]);
}

/// Of the block column in the middle of the section.
fn water_below_job(world: &mut World, key: SectionKey, now: f64) -> Option<u8> {
    while world.work(now) == Work::Done {}
    let mut found = None;
    while let Some(Job { snapshot, .. }) = world.next_job(now) {
        if snapshot.key == key {
            found = Some(snapshot.water_below.get(9 + 9 * 18).copied().unwrap_or(0));
        }
    }
    found
}

#[test]
fn a_snapshot_knows_how_deep_its_water_is() {
    // water from 1 to 20: the surface is in the second section
    let lake = |bottom: usize| -> Vec<u16> {
        (0..HEIGHT * 256).map(|index| if index / 256 < bottom { STONE } else if index / 256 <= 20 { WATER } else { AIR }).collect()
    };
    let mut world = world(|_| {});
    world.load_column((0, 0), sections_of(&lake(1)), None, 0.0);
    assert_eq!(water_below_job(&mut world, (0, 1, 0), 1000.0), Some(14), "not counted further than it can be seen");

    // the bottom comes up, none of it touches the section with the surface
    assert_eq!(world.set_block(8, 9, 8, STONE, true), Some(WATER));
    assert_eq!(water_below_job(&mut world, (0, 1, 0), 1000.0), Some(5));
    // under the new bottom it does not matter
    world.set_block(8, 5, 8, STONE, true);
    assert_eq!(water_below_job(&mut world, (0, 1, 0), 1000.0), None);
    world.set_block(8, 9, 8, WATER, true);
    assert_eq!(water_below_job(&mut world, (0, 1, 0), 1000.0), Some(9));

    // sent again, only the depth is different
    world.load_column((0, 0), sections_of(&lake(12)), None, 1000.0);
    assert_eq!(water_below_job(&mut world, (0, 1, 0), 2000.0), Some(3));
    // no surface in reach: nothing to know
    world.load_column((0, 0), sections_of(&vec![WATER; HEIGHT * 256]), None, 2000.0);
    assert_eq!(water_below_job(&mut world, (0, 1, 0), 3000.0), Some(0));
}
