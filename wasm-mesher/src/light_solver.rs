//! Block and sky light, calculated in the `ColumnStore` itself.
//!
//! - One job is one column (or the edits of one column) and runs to the end, so nobody ever sees half finished light.
//!   Light reaches at most 14 blocks sideways: a job works on the column and its 8 neighbours, nothing else can change.
//! - The result does not depend on the order in which columns load: light is the brightest value that any path from a
//!   source gives, and that is unique for a set of blocks.
//! - A section gets a new revision only when its light is different after the job, not when it was written on the way.
//!
//! Rules (vanilla 1.17+): a step costs max(1, light block of the block that is entered), sky light 15 goes down without
//! loss while the light block is 0, and no light passes between two blocks whose touching faces together cover the side.

use crate::chunk_parser_common::{BLOCK_SECTION_VOLUME, LIGHT_SECTION_BUFFER_BYTES};
use crate::column_store::{
    changed_light, channel_mut, channel_ref, set_nibble, Blocks, Channel, Column, ColumnStore, Light, SectionKey, ALL_NEIGHBOURS,
};

const FULL: u8 = 15;
/// Light "level" of places that are not loaded or have no light yet: nothing flows in or out.
const NOWHERE: u8 = 16;

// ─────────────────────────────────────────────────────────────────────────────
// Directions
// ─────────────────────────────────────────────────────────────────────────────

/// Index into the faces of a block. The opposite direction is `direction ^ 1`.
type Direction = usize;
const EAST: Direction = 0;
const WEST: Direction = 1;
const UP: Direction = 2;
const DOWN: Direction = 3;
const SOUTH: Direction = 4;
const NORTH: Direction = 5;

/// The four sides of a column, as (dx, dz).
const SIDES: [(Direction, i32, i32); 4] = [(EAST, 1, 0), (WEST, -1, 0), (SOUTH, 0, 1), (NORTH, 0, -1)];

/// Bit of a side in `Column::orphan_sides`.
const fn side_bit(direction: Direction) -> u8 {
    1 << direction
}

// ─────────────────────────────────────────────────────────────────────────────
// What a block does to light
// ─────────────────────────────────────────────────────────────────────────────

/// Bits 0-3 light it emits, 4-7 light it blocks, then 4 bits per direction: which quarters of that face are solid.
/// Quarters are z + 2y for east and west, x + 2z for up and down, x + 2y for south and north.
#[derive(Clone, Copy, PartialEq, Eq, Default)]
struct BlockLight(u32);

impl BlockLight {
    fn new(emission: u8, light_block: u8, faces: u32) -> Self {
        Self(emission.min(FULL) as u32 | (light_block.min(FULL) as u32) << 4 | faces << 8)
    }

    #[inline(always)]
    fn emission(self) -> u8 {
        self.0 as u8 & 15
    }

    #[inline(always)]
    fn light_block(self) -> u8 {
        (self.0 >> 4) as u8 & 15
    }

    #[inline(always)]
    fn face(self, direction: Direction) -> u8 {
        (self.0 >> (8 + direction * 4)) as u8 & 15
    }

    /// Whether sky light 15 passes through without loss.
    #[inline(always)]
    fn is_clear(self) -> bool {
        self.0 >> 4 == 0
    }
}

pub struct LightTables {
    states: Vec<BlockLight>,
}

impl LightTables {
    /// One entry per block state: light it emits, vanilla `getLightBlock`, and the solid quarters of its faces for blocks
    /// with `useShapeForLightOcclusion` (slabs, stairs, farmland), 0 for all others. See `LightTables` in lightTablesRuntime.ts.
    pub fn new(emission: &[u8], light_block: &[u8], faces: &[u32]) -> Self {
        let states = emission.iter().zip(light_block).zip(faces).map(|((&emission, &light_block), &faces)| BlockLight::new(emission, light_block, faces)).collect();
        Self { states }
    }

    #[inline(always)]
    fn of(&self, state: u16) -> BlockLight {
        self.states.get(state as usize).copied().unwrap_or_default()
    }

    /// Whether replacing one state with the other can change any light.
    pub fn differ(&self, a: u16, b: u16) -> bool {
        self.of(a) != self.of(b)
    }
}

/// Light that arrives in `to` when a neighbour with `level` sends it in `direction`.
#[inline(always)]
fn arriving<const SKY: bool>(level: u8, from: BlockLight, to: BlockLight, direction: Direction) -> u8 {
    if from.face(direction) | to.face(direction ^ 1) == 15 {
        return 0;
    }
    if SKY && level == FULL && direction == DOWN && to.light_block() == 0 {
        return FULL;
    }
    level.saturating_sub(to.light_block().max(1))
}

// ─────────────────────────────────────────────────────────────────────────────
// The part of the world a job can reach
// ─────────────────────────────────────────────────────────────────────────────

/// Block position in a window: x and z 0-47 (the column of the job is 16-31), y from the bottom of the world.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Pos(u32);

impl Pos {
    #[inline(always)]
    fn new(x: usize, y: usize, z: usize) -> Self {
        Self((x | z << 6 | y << 12) as u32)
    }

    #[inline(always)]
    fn x(self) -> usize {
        self.0 as usize & 63
    }

    #[inline(always)]
    fn z(self) -> usize {
        self.0 as usize >> 6 & 63
    }

    #[inline(always)]
    fn y(self) -> usize {
        self.0 as usize >> 12
    }

    #[inline(always)]
    fn column(self) -> usize {
        (self.x() >> 4) + (self.z() >> 4) * 3
    }

    #[inline(always)]
    fn section(self) -> usize {
        self.y() >> 4
    }

    #[inline(always)]
    fn cell(self) -> usize {
        (self.x() & 15) | (self.z() & 15) << 4 | (self.y() & 15) << 8
    }
}

const CENTER: usize = 4;

/// A column and its neighbours, taken out of the store for the time of a job.
struct Window {
    cx: i32,
    cz: i32,
    columns: [Option<Column>; 9],
    /// Loaded and with light: only these take part.
    lit: [bool; 9],
    /// The light of the job's own column was made by the solver, not by a server.
    center_calculated: bool,
    sections: usize,
    /// Light before the job of every section that was written: (column * sections + section, light).
    before: Vec<(usize, Channel, Light)>,
    saved: [Vec<bool>; 2],
}

impl Window {
    fn take(store: &mut ColumnStore, cx: i32, cz: i32) -> Self {
        let has_sky = store.has_sky_light();
        let mut columns: [Option<Column>; 9] = Default::default();
        for (index, column) in columns.iter_mut().enumerate() {
            *column = store.columns.remove(&(cx + index as i32 % 3 - 1, cz + index as i32 / 3 - 1));
        }
        let lit = std::array::from_fn(|index| columns[index].as_ref().is_some_and(|column| column.is_lit(has_sky)));
        let sections = store.section_count();
        let center_calculated = columns[CENTER].as_ref().is_some_and(|column| column.calculated);
        Self { cx, cz, columns, lit, center_calculated, sections, before: Vec::new(), saved: [vec![false; 9 * sections], vec![false; 9 * sections]] }
    }

    fn key(&self, index: usize, min_section: i32) -> SectionKey {
        let (column, section) = (index / self.sections, index % self.sections);
        (self.cx + column as i32 % 3 - 1, min_section + section as i32, self.cz + column as i32 / 3 - 1)
    }

    /// Puts the columns back and gives a new revision to every section that sees a changed cell.
    fn put_back(mut self, store: &mut ColumnStore, center_is_new: bool) {
        let mut changed = vec![0u32; 9 * self.sections];
        if center_is_new {
            changed[CENTER * self.sections..(CENTER + 1) * self.sections].fill(ALL_NEIGHBOURS);
        }
        for (index, channel, old) in std::mem::take(&mut self.before) {
            let section = &mut self.columns[index / self.sections].as_mut().expect("only loaded columns are written").sections[index % self.sections];
            let light = channel_mut(&mut section.data, channel);
            if let Some(light) = light {
                light.compact();
            }
            changed[index] |= changed_light(Some(&old), light.as_ref());
        }
        for (index, column) in self.columns.iter_mut().enumerate() {
            if let Some(column) = column.take() {
                store.columns.insert((self.cx + index as i32 % 3 - 1, self.cz + index as i32 / 3 - 1), column);
            }
        }
        for (index, mask) in changed.into_iter().enumerate() {
            store.touch(self.key(index, store.min_section()), mask, true);
        }
    }

    #[inline(always)]
    fn step(&self, pos: Pos, direction: Direction) -> Option<Pos> {
        let (x, y, z) = (pos.x(), pos.y(), pos.z());
        let next = match direction {
            EAST if x < 47 => Pos(pos.0 + 1),
            WEST if x > 0 => Pos(pos.0 - 1),
            UP if y + 1 < self.sections * 16 => Pos(pos.0 + (1 << 12)),
            DOWN if y > 0 => Pos(pos.0 - (1 << 12)),
            SOUTH if z < 47 => Pos(pos.0 + (1 << 6)),
            NORTH if z > 0 => Pos(pos.0 - (1 << 6)),
            _ => return None,
        };
        Some(next)
    }

    #[inline(always)]
    fn light<const SKY: bool>(&self, pos: Pos) -> u8 {
        let column = pos.column();
        if !self.lit[column] {
            return NOWHERE;
        }
        match &self.columns[column] {
            Some(column) => channel_ref(&column.sections[pos.section()].data, channel::<SKY>()).as_ref().map_or(NOWHERE, |light| light.get(pos.cell())),
            None => NOWHERE,
        }
    }

    fn set_light<const SKY: bool>(&mut self, pos: Pos, value: u8) {
        let (column, section) = (pos.column(), pos.section());
        let index = column * self.sections + section;
        let Some(light) = self.columns[column].as_mut().and_then(|column| channel_mut(&mut column.sections[section].data, channel::<SKY>()).as_mut()) else {
            return;
        };
        if !self.saved[SKY as usize][index] {
            self.saved[SKY as usize][index] = true;
            self.before.push((index, channel::<SKY>(), light.clone()));
        }
        light.set(pos.cell(), value);
    }

    #[inline(always)]
    fn state(&self, pos: Pos) -> u16 {
        self.columns[pos.column()].as_ref().map_or(0, |column| column.sections[pos.section()].data.blocks.get(pos.cell()))
    }

    /// The column of the job is there again, its neighbours have no light of unknown origin from its side any more.
    fn settle_orphans(&mut self) {
        for (side, dx, dz) in SIDES {
            if let Some(neighbour) = &mut self.columns[neighbour_index(dx, dz)] {
                neighbour.orphan_sides &= !side_bit(side ^ 1);
            }
        }
    }

    fn is_top(&self, pos: Pos) -> bool {
        pos.y() + 1 == self.sections * 16
    }
}

#[inline(always)]
const fn channel<const SKY: bool>() -> Channel {
    if SKY {
        Channel::Sky
    } else {
        Channel::Block
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// The solver
// ─────────────────────────────────────────────────────────────────────────────

pub struct LightSolver {
    tables: LightTables,
    /// Cells that may brighten their neighbours, by level. Working from bright to dark, every cell is written once.
    spreading: [Vec<Pos>; 16],
    /// Cells whose light was taken away, with the level they had.
    removed: Vec<(Pos, u8)>,
    /// Cells among them that make light themselves.
    sources: Vec<Pos>,
}

impl LightSolver {
    pub fn new(tables: LightTables) -> Self {
        Self { tables, spreading: Default::default(), removed: Vec::new(), sources: Vec::new() }
    }

    pub fn tables(&self) -> &LightTables {
        &self.tables
    }

    /// Calculates the light of a loaded column from its blocks and exchanges it with the neighbours that have light.
    /// False when the column is not loaded.
    pub fn light_column(&mut self, store: &mut ColumnStore, cx: i32, cz: i32) -> bool {
        if !store.has_column(cx, cz) {
            return false;
        }
        let has_sky = store.has_sky_light();
        let mut window = Window::take(store, cx, cz);
        for section in CENTER * window.sections..(CENTER + 1) * window.sections {
            window.saved[0][section] = true; // all of it is new, there is nothing to compare with
            window.saved[1][section] = true;
        }
        window.lit[CENTER] = true;
        window.center_calculated = true;
        // One channel after the other, they share the queues.
        self.fill_block_light(&mut window);
        self.join::<false>(&mut window);
        if has_sky {
            self.fill_sky_light(&mut window);
            self.join::<true>(&mut window);
        }
        window.settle_orphans();
        if let Some(column) = &mut window.columns[CENTER] {
            column.calculated = true;
            column.orphan_sides = 0;
            for section in &mut column.sections {
                [&mut section.data.block_light, &mut section.data.sky_light].into_iter().flatten().for_each(Light::compact);
            }
        }
        window.put_back(store, true);
        true
    }

    /// A column came with light from the server. It fits to neighbours that have theirs from there too, but where a neighbour's
    /// light was calculated the two have to exchange it.
    pub fn join_column(&mut self, store: &mut ColumnStore, cx: i32, cz: i32) {
        let calculated = SIDES.iter().any(|(_, dx, dz)| store.columns.get(&(cx + dx, cz + dz)).is_some_and(|column| column.calculated));
        if !calculated {
            return;
        }
        let mut window = Window::take(store, cx, cz);
        if window.lit[CENTER] {
            self.join::<false>(&mut window);
            if store.has_sky_light() {
                self.join::<true>(&mut window);
            }
            window.settle_orphans();
        }
        window.put_back(store, false);
    }

    fn join<const SKY: bool>(&mut self, window: &mut Window) {
        self.exchange::<SKY>(window);
        self.brighten::<SKY>(window);
        self.drop_orphans::<SKY>(window);
    }

    /// Updates the light after blocks of one column changed. The new blocks are in the store already.
    /// `cells`: x, z 0-15 and y from the bottom of the world.
    pub fn relight_cells(&mut self, store: &mut ColumnStore, cx: i32, cz: i32, cells: &[(usize, usize, usize)]) {
        let has_sky = store.has_sky_light();
        let mut window = Window::take(store, cx, cz);
        if window.lit[CENTER] {
            self.relight::<false>(&mut window, cells);
            if has_sky {
                self.relight::<true>(&mut window, cells);
            }
        }
        window.put_back(store, false);
    }

    fn relight<const SKY: bool>(&mut self, window: &mut Window, cells: &[(usize, usize, usize)]) {
        let cells = || cells.iter().map(|&(x, y, z)| Pos::new(x + 16, y, z + 16));
        for pos in cells() {
            self.remove::<SKY>(window, pos);
        }
        self.darken::<SKY>(window);
        for pos in cells() {
            for direction in 0..6 {
                if let Some(next) = window.step(pos, direction) {
                    self.spread(next, window.light::<SKY>(next));
                }
            }
        }
        self.brighten::<SKY>(window);
    }

    /// Light a cell has without any neighbour: what the block emits, or the open sky above the world.
    fn own_light<const SKY: bool>(&self, window: &Window, pos: Pos) -> u8 {
        if !SKY {
            return self.tables.of(window.state(pos)).emission();
        }
        if window.is_top(pos) {
            return arriving::<true>(FULL, BlockLight::default(), self.tables.of(window.state(pos)), DOWN);
        }
        0
    }

    #[inline(always)]
    fn spread(&mut self, pos: Pos, level: u8) {
        if (2..=FULL).contains(&level) {
            self.spreading[level as usize].push(pos);
        }
    }

    /// Spreads the queued light. A cell is only ever made brighter here.
    fn brighten<const SKY: bool>(&mut self, window: &mut Window) {
        for level in (2..=FULL).rev() {
            while let Some(pos) = self.spreading[level as usize].pop() {
                if window.light::<SKY>(pos) != level {
                    continue; // brighter by now, or taken away
                }
                let from = self.tables.of(window.state(pos));
                for direction in 0..6 {
                    let Some(next) = window.step(pos, direction) else { continue };
                    let stored = window.light::<SKY>(next);
                    let best = if SKY && level == FULL && direction == DOWN { FULL } else { level - 1 };
                    if stored >= best {
                        continue;
                    }
                    let value = arriving::<SKY>(level, from, self.tables.of(window.state(next)), direction);
                    if value > stored {
                        window.set_light::<SKY>(next, value);
                        self.spread(next, value);
                    }
                }
            }
        }
    }

    fn remove<const SKY: bool>(&mut self, window: &mut Window, pos: Pos) {
        let level = window.light::<SKY>(pos);
        if level == NOWHERE {
            return;
        }
        if level > 0 {
            window.set_light::<SKY>(pos, 0);
            self.removed.push((pos, level));
        }
        if self.own_light::<SKY>(window, pos) > 0 {
            self.sources.push(pos);
        }
    }

    /// Takes away all light that may have come from the removed cells, and queues what has to fill the gap.
    fn darken<const SKY: bool>(&mut self, window: &mut Window) {
        let mut index = 0;
        while let Some(&(pos, level)) = self.removed.get(index) {
            index += 1;
            for direction in 0..6 {
                let Some(next) = window.step(pos, direction) else { continue };
                let stored = window.light::<SKY>(next);
                if stored == 0 || stored == NOWHERE {
                    continue;
                }
                if stored < level || (SKY && direction == DOWN && level == FULL && stored == FULL) {
                    self.remove::<SKY>(window, next);
                } else {
                    self.spread(next, stored);
                }
            }
        }
        self.removed.clear();
        for pos in std::mem::take(&mut self.sources) {
            let own = self.own_light::<SKY>(window, pos);
            if own > window.light::<SKY>(pos) {
                window.set_light::<SKY>(pos, own);
            }
            self.spread(pos, own);
        }
    }

    fn is_supported<const SKY: bool>(&self, window: &Window, pos: Pos) -> bool {
        let level = window.light::<SKY>(pos);
        if self.own_light::<SKY>(window, pos) >= level {
            return true;
        }
        let to = self.tables.of(window.state(pos));
        (0..6).any(|direction| {
            window.step(pos, direction ^ 1).is_some_and(|from| {
                let stored = window.light::<SKY>(from);
                stored != NOWHERE && arriving::<SKY>(stored, self.tables.of(window.state(from)), to, direction) >= level
            })
        })
    }

    // ── a new column ──

    fn fill_block_light(&mut self, window: &mut Window) {
        let Some(column) = &mut window.columns[CENTER] else { return };
        for (index, section) in column.sections.iter_mut().enumerate() {
            let mut light = Light::Uniform(0);
            let blocks = &section.data.blocks;
            if blocks.uses(|state| self.tables.of(state).emission() > 0) {
                for cell in 0..BLOCK_SECTION_VOLUME {
                    let emission = self.tables.of(blocks.get(cell)).emission();
                    if emission > 0 {
                        light.set(cell, emission);
                        if emission > 1 {
                            self.spreading[emission as usize].push(center_pos(index, cell));
                        }
                    }
                }
            }
            section.data.block_light = Some(light);
        }
    }

    /// Full light from above down to the first block that takes some of it, everything below is dark.
    fn fill_sky_light(&mut self, window: &mut Window) {
        let height = window.sections * 16;
        // Per block column: the lowest block in full light, and the solid quarters of the bottom of the last block.
        let mut lowest = [height; 256];
        let mut open = [true; 256];
        let mut open_count = 256;
        let mut above = [0u8; 256];
        {
            let Some(column) = &mut window.columns[CENTER] else { return };
            for (index, section) in column.sections.iter_mut().enumerate().rev() {
                let bottom = index * 16;
                section.data.sky_light = Some(Light::Uniform(0));
                if open_count == 0 {
                    continue;
                }
                let blocks = &section.data.blocks;
                let clear = matches!(blocks, Blocks::Uniform(state) if self.tables.of(*state).is_clear());
                if clear && open_count == 256 && above.iter().all(|&face| face != 15) {
                    section.data.sky_light = Some(Light::Uniform(FULL));
                    lowest.fill(bottom);
                    above.fill(0);
                    continue;
                }
                let mut packed = [0u8; LIGHT_SECTION_BUFFER_BYTES];
                for y in (0..16).rev() {
                    for at in 0..256 {
                        if !open[at] {
                            continue;
                        }
                        let cell = y * 256 + at;
                        let block = self.tables.of(blocks.get(cell));
                        if block.light_block() > 0 || above[at] | block.face(UP) == 15 {
                            open[at] = false;
                            open_count -= 1;
                            continue;
                        }
                        above[at] = block.face(DOWN);
                        lowest[at] = bottom + y;
                        set_nibble(&mut packed, cell, FULL);
                    }
                }
                section.data.sky_light = Light::from_packed(&packed);
            }
        }
        // Only the edge of the lit part can light anything: its lowest block, and blocks next to a darker column.
        for at in 0..256 {
            let (x, z) = (at & 15, at >> 4);
            if lowest[at] == height {
                let top = Pos::new(x + 16, height - 1, z + 16);
                let own = self.own_light::<true>(window, top);
                if own > 0 {
                    window.set_light::<true>(top, own);
                    self.spread(top, own);
                }
                continue;
            }
            let mut end = lowest[at] + 1;
            for (inside, next) in [(x < 15, at + 1), (x > 0, at.wrapping_sub(1)), (z < 15, at + 16), (z > 0, at.wrapping_sub(16))] {
                if inside {
                    end = end.max(lowest[next]);
                }
            }
            for y in lowest[at]..end {
                self.spreading[FULL as usize].push(Pos::new(x + 16, y, z + 16));
            }
        }
    }

    /// Queues the light that the new column and its neighbours give each other.
    fn exchange<const SKY: bool>(&mut self, window: &Window) {
        for (side, dx, dz) in SIDES {
            let index = neighbour_index(dx, dz);
            let (true, Some(own), Some(other)) = (window.lit[index], &window.columns[CENTER], &window.columns[index]) else {
                continue;
            };
            if !window.center_calculated && !other.calculated {
                continue;
            }
            for section in 0..window.sections {
                let light_of = |column: &Column| channel_ref(&column.sections[section].data, channel::<SKY>()).clone();
                if let (Some(Light::Uniform(a)), Some(Light::Uniform(b))) = (light_of(own), light_of(other)) {
                    if a.abs_diff(b) <= 1 {
                        continue;
                    }
                }
                for pos in face_cells(side, section) {
                    let Some(next) = window.step(pos, side) else { continue };
                    let (a, b) = (window.light::<SKY>(pos), window.light::<SKY>(next));
                    if a > b + 1 {
                        self.spread(pos, a);
                    } else if b > a + 1 {
                        self.spread(next, b);
                    }
                }
            }
        }
    }

    /// Neighbours keep the light they got from a column that was unloaded. Now that a column is there again,
    /// whatever nothing explains any more goes away.
    fn drop_orphans<const SKY: bool>(&mut self, window: &mut Window) {
        for (side, dx, dz) in SIDES {
            let index = neighbour_index(dx, dz);
            let Some(neighbour) = &window.columns[index] else { continue };
            if !window.lit[index] || !neighbour.calculated || neighbour.orphan_sides & side_bit(side ^ 1) == 0 {
                continue;
            }
            // Corner blocks may also have light from a column on another side that is still gone.
            let waits_for = |other: Direction, dx: i32, dz: i32| neighbour.orphan_sides & side_bit(other) != 0 && !window.lit[neighbour_index(dx, dz)];
            let (low_waits, high_waits) =
                if dx != 0 { (waits_for(NORTH, dx, -1), waits_for(SOUTH, dx, 1)) } else { (waits_for(WEST, -1, dz), waits_for(EAST, 1, dz)) };
            let mut unexplained = Vec::new();
            for section in 0..window.sections {
                for own in face_cells(side, section) {
                    let along = if dx != 0 { own.z() } else { own.x() } - 16;
                    if (along == 0 && low_waits) || (along == 15 && high_waits) {
                        continue;
                    }
                    let Some(pos) = window.step(own, side) else { continue };
                    let level = window.light::<SKY>(pos);
                    // Full sky light only ever comes from above.
                    if level > 0 && !(SKY && level == FULL) && !self.is_supported::<SKY>(window, pos) {
                        unexplained.push(pos);
                    }
                }
            }
            for pos in unexplained {
                self.remove::<SKY>(window, pos);
            }
        }
        self.darken::<SKY>(window);
        self.brighten::<SKY>(window);
    }
}

fn neighbour_index(dx: i32, dz: i32) -> usize {
    (CENTER as i32 + dx + dz * 3) as usize
}

fn center_pos(section: usize, cell: usize) -> Pos {
    Pos::new((cell & 15) + 16, section * 16 + (cell >> 8), (cell >> 4 & 15) + 16)
}

/// Blocks of a section of the center column that touch the neighbour on `side`.
fn face_cells(side: Direction, section: usize) -> impl Iterator<Item = Pos> {
    (0..256).map(move |index| {
        let (along, y) = (index & 15, section * 16 + (index >> 4));
        match side {
            EAST => Pos::new(31, y, along + 16),
            WEST => Pos::new(16, y, along + 16),
            SOUTH => Pos::new(along + 16, y, 31),
            _ => Pos::new(along + 16, y, 16),
        }
    })
}

/// Marks the light that a column gave to its neighbours before it goes away. `column` was lit.
pub fn leave_orphans(store: &mut ColumnStore, cx: i32, cz: i32) {
    for (side, dx, dz) in SIDES {
        if let Some(neighbour) = store.columns.get_mut(&(cx + dx, cz + dz)) {
            neighbour.orphan_sides |= side_bit(side ^ 1);
        }
    }
}

#[cfg(test)]
#[path = "light_solver_tests.rs"]
mod tests;
