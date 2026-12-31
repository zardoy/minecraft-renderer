//! Everything the renderer knows about the world, and the order in which the work on it is done.
//!
//! `World` owns the blocks and the light. It gives out mesh jobs: snapshots that contain all a mesh depends on.
//!
//! - Light comes first. A section is meshed when its column and the 8 around it are loaded and lit, so it is meshed
//!   once and not again for every neighbour. Neighbours that do not come (the edge of the loaded area) are waited for
//!   only a short time.
//! - Nearest first, and blocks changed by the player before everything else.
//! - Nothing waits without a limit: `work` says when it wants to be called again.
//!
//! Time comes from the caller, in milliseconds.

use std::collections::{HashMap, VecDeque};

use crate::block_traits::{BlockTraits, INVISIBLE, WATER};
use crate::column_store::{neighbour_bit, neighbours_seeing_cell, ColumnStore, SectionData, SectionKey, ServerLight, Snapshot};
use crate::land::{Land, LandBatch};
use crate::light_solver::{leave_orphans, LightSolver, LightTables};

type ColumnKey = (i32, i32);

#[derive(Clone, Debug)]
pub struct WorldOptions {
    pub min_y: i32,
    pub height: i32,
    pub has_sky_light: bool,
    /// Off: the light is always calculated, whatever the server sends.
    pub use_server_light: bool,
    /// 1.14 to 1.17: light comes in its own packets, so a column without light waits for one.
    pub light_has_own_packets: bool,
    pub wait_for_light: f64,
    pub wait_for_neighbours: f64,
}

impl WorldOptions {
    pub fn new(min_y: i32, height: i32, has_sky_light: bool) -> Self {
        Self { min_y, height, has_sky_light, use_server_light: true, light_has_own_packets: false, wait_for_light: 2000.0, wait_for_neighbours: 300.0 }
    }
}

/// What the planning needs to know about a loaded column.
#[derive(Clone, Debug)]
struct Progress {
    lit: bool,
    loaded_neighbours: u8,
    lit_neighbours: u8,
    loaded_at: f64,
    /// When something last arrived here or in one of the 8 columns around.
    active_at: f64,
}

impl Progress {
    /// The light of the column and of everything loaded around it is there.
    fn light_is_settled(&self) -> bool {
        self.lit && self.lit_neighbours == self.loaded_neighbours
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Work {
    /// Something was done, call again.
    Done,
    /// Nothing to do before this time.
    WaitUntil(f64),
    /// Nothing to do until something changes.
    Idle,
}

/// A mesh job.
#[derive(Clone, Debug)]
pub struct Job {
    pub snapshot: Snapshot,
    pub group: Group,
}

/// Sections that changed with the same blocks have to be shown in the same frame: between them there would be a hole otherwise.
/// Id 0: does not belong to a group.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Group {
    pub id: u32,
    /// Sections in it, those without anything to draw included.
    pub size: u32,
}

/// A section without anything to draw. It needs no mesh job.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Empty {
    pub key: SectionKey,
    pub revision: u32,
    pub group: Group,
}

/// For F3 and the console: what happened since the start.
#[derive(Clone, Debug, Default)]
pub struct WorldStats {
    pub columns_lit_by_server: u32,
    pub columns_calculated: u32,
    /// Columns that waited for the server's light in vain.
    pub light_gave_up: u32,
    pub edits_relit: u32,
    pub jobs: u32,
    pub empty_sections: u32,
}

pub struct World {
    store: ColumnStore,
    /// None: there are no light tables for this version, light only comes from the server.
    solver: Option<LightSolver>,
    options: WorldOptions,
    progress: HashMap<ColumnKey, Progress>,
    /// Changed cells whose light is not updated yet: x, z 0-15 and y from the bottom of the world.
    edits: HashMap<ColumnKey, Vec<(usize, usize, usize)>>,
    /// The edits contain one that the player is waiting for.
    edits_are_urgent: bool,
    urgent: Vec<SectionKey>,
    /// Jobs of the last group that are not given out yet. Their snapshots are from the same moment.
    grouped: VecDeque<Job>,
    last_group: u32,
    /// What is left of the column that is being meshed. It is finished first, even when another one is nearer by now: a column that is
    /// only half on the screen has holes.
    started: VecDeque<SectionKey>,
    empty: Vec<Empty>,
    traits: BlockTraits,
    /// Only while the page draws land beyond the render distance.
    land: Option<Land>,
    /// The last time the caller told.
    clock: f64,
    /// Section of the camera, and how many columns around it are meshed.
    camera: SectionKey,
    distance: i32,
    /// Sections below this one are not meshed.
    pub lowest_section: i32,
    pub stats: WorldStats,
}

impl World {
    pub fn new(options: WorldOptions, light_tables: Option<LightTables>, traits: BlockTraits) -> Self {
        Self {
            store: ColumnStore::new(options.min_y, options.height, options.has_sky_light),
            solver: light_tables.map(LightSolver::new),
            options,
            progress: HashMap::new(),
            edits: HashMap::new(),
            edits_are_urgent: false,
            urgent: Vec::new(),
            grouped: VecDeque::new(),
            last_group: 0,
            started: VecDeque::new(),
            empty: Vec::new(),
            traits,
            land: None,
            clock: 0.0,
            camera: (0, 0, 0),
            distance: i32::MAX,
            lowest_section: i32::MIN,
            stats: WorldStats::default(),
        }
    }

    pub fn store(&self) -> &ColumnStore {
        &self.store
    }

    // ── what happens in the world ──

    /// `sections` without light. Loads the column or replaces it.
    pub fn load_column(&mut self, key: ColumnKey, mut sections: Vec<SectionData>, light: Option<ServerLight>, now: f64) {
        sections.resize_with(self.store.section_count(), SectionData::air);
        let was_lit = self.is_lit(key);
        let had_server_light = was_lit && !self.store.is_calculated(key.0, key.1);
        let light = self.usable(light);
        let lit = light.is_some();
        if let Some(mut light) = light {
            light.complete();
            light.move_into(&mut sections);
        } else if had_server_light {
            // sent again without light: what the server said before still counts
            self.store.keep_light(key.0, key.1, &mut sections);
        }
        if was_lit {
            leave_orphans(&mut self.store, key.0, key.1);
        }
        self.edits.remove(&key);
        let water_before = self.store.has_column(key.0, key.1).then(|| self.water_below_sections(key));
        self.store.set_column(key.0, key.1, sections);
        if let Some(before) = water_before {
            let after = self.water_below_sections(key);
            for (index, _) in before.chunks(256).zip(after.chunks(256)).enumerate().filter(|(_, (before, after))| before != after) {
                let around = (-1..=1).flat_map(|dx| (-1..=1).map(move |dz| neighbour_bit(dx, 0, dz))).sum();
                self.store.touch((key.0, self.store.min_section() + index as i32, key.1), around, true);
            }
        }
        self.set_loaded(key, now);
        self.set_lit(key, lit || had_server_light);
        self.join(key, lit);
        self.note_activity(key, now);
        self.clock = now;
        self.note_new_light(key);
    }

    pub fn unload_column(&mut self, key: ColumnKey) {
        if !self.progress.contains_key(&key) {
            return;
        }
        if let Some(land) = &mut self.land {
            land.leaving(&self.store, key, &self.traits);
        }
        if self.is_lit(key) {
            leave_orphans(&mut self.store, key.0, key.1);
        }
        self.set_lit(key, false);
        self.progress.remove(&key);
        for other in around(key) {
            if let Some(progress) = self.progress.get_mut(&other) {
                progress.loaded_neighbours -= 1;
            }
        }
        self.edits.remove(&key);
        self.store.remove_column(key.0, key.1);
    }

    /// `urgent`: the player did it and looks at it. Returns the state that was there, `None` when the place is not loaded.
    pub fn set_block(&mut self, x: i32, y: i32, z: i32, state: u16, urgent: bool) -> Option<u16> {
        self.watch_touched(urgent);
        let above = (x.div_euclid(16), y.div_euclid(16) + 1, z.div_euclid(16));
        let water_before = self.water_below(x, above.1, z);
        let old = self.store.set_block(x, y, z, state);
        if self.water_below(x, above.1, z) != water_before {
            // the depth of the water up there
            self.store.touch(above, neighbours_seeing_cell(x.rem_euclid(16) as usize, 8, z.rem_euclid(16) as usize), true);
        }
        self.take_touched();
        let old = old?;
        let key = (x.div_euclid(16), z.div_euclid(16));
        if let Some(land) = self.land.as_mut().filter(|_| old != state) {
            land.changed(key, self.clock);
        }
        let changes_light = self.solver.as_ref().is_some_and(|solver| solver.tables().differ(old, state));
        if changes_light && self.is_lit(key) {
            let cell = (x.rem_euclid(16) as usize, (y - self.options.min_y) as usize, z.rem_euclid(16) as usize);
            self.edits.entry(key).or_default().push(cell);
            self.edits_are_urgent |= urgent;
        }
        Some(old)
    }

    /// Camera position in blocks, and the render distance in chunks: further away nothing is meshed.
    pub fn set_camera(&mut self, x: f64, y: f64, z: f64, distance: i32) {
        self.camera = ((x / 16.0).floor() as i32, (y / 16.0).floor() as i32, (z / 16.0).floor() as i32);
        self.distance = distance;
    }

    // ── what has to be done ──

    /// One piece of work: light first, then the land for far away. Call it until it is not `Done`, and take jobs in between.
    pub fn work(&mut self, now: f64) -> Work {
        self.clock = now;
        if self.relight_edits() {
            return Work::Done;
        }
        let mut wait = f64::INFINITY;
        let mut next: Option<(i64, ColumnKey)> = None;
        for (&key, progress) in &self.progress {
            let distance = self.distance_to(key);
            // the light of the first columns beyond the edge is needed for the last ones inside
            if !self.in_reach(key, 1) {
                continue;
            }
            if progress.lit {
                if progress.loaded_neighbours < 8 && self.store.has_dirty(key.0, key.1) && self.in_reach(key, 0) {
                    let at = progress.active_at + self.options.wait_for_neighbours;
                    if at > now {
                        wait = wait.min(at);
                    }
                }
                continue;
            }
            let may_come = self.options.light_has_own_packets && self.options.use_server_light;
            let at = progress.loaded_at + if may_come { self.options.wait_for_light } else { 0.0 };
            if at > now {
                wait = wait.min(at);
            } else if next.is_none_or(|best| (distance, key) < best) {
                next = Some((distance, key));
            }
        }
        if let Some((_, key)) = next {
            self.calculate(key);
            return Work::Done;
        }
        if let Some(land) = &mut self.land {
            if land.work(&self.store, now, &self.traits) {
                return Work::Done;
            }
            wait = wait.min(land.next_at().unwrap_or(f64::INFINITY));
        }
        if wait.is_finite() {
            Work::WaitUntil(wait)
        } else {
            Work::Idle
        }
    }

    /// The next section to mesh, `None` when nothing can be meshed now. It counts as done from here on: when it changes
    /// again it comes back with a higher revision.
    pub fn next_job(&mut self, now: f64) -> Option<Job> {
        // light first, also for the player's changes: otherwise their sections are meshed twice
        self.relight_edits();
        if self.grouped.is_empty() {
            self.group_urgent();
        }
        self.grouped.pop_front().or_else(|| self.next_nearest(now).map(|snapshot| Job { snapshot, group: Group::default() }))
    }

    /// Everything the player waits for and that can be meshed now becomes one group.
    fn group_urgent(&mut self) {
        // Light that is calculated here is only moments away. A light packet may take long, then the player does not wait for it.
        let light_may_be_late = self.options.light_has_own_packets && self.options.use_server_light;
        let progress = &self.progress;
        let has_to_wait = |key: &SectionKey| {
            progress.get(&(key.0, key.2)).is_some_and(|progress| !(progress.light_is_settled() || (progress.lit && light_may_be_late)))
        };
        let (later, now): (Vec<_>, Vec<_>) = std::mem::take(&mut self.urgent).into_iter().partition(has_to_wait);
        self.urgent = later;
        let first_empty = self.empty.len();
        let snapshots: Vec<_> = now.into_iter().filter_map(|key| self.take(key)).collect();
        let size = snapshots.len() + self.empty.len() - first_empty;
        let mut group = Group::default();
        if size > 1 {
            self.last_group += 1;
            group = Group { id: self.last_group, size: size as u32 };
        }
        self.empty[first_empty..].iter_mut().for_each(|empty| empty.group = group);
        self.grouped.extend(snapshots.into_iter().map(|snapshot| Job { snapshot, group }));
    }

    fn next_nearest(&mut self, now: f64) -> Option<Snapshot> {
        loop {
            while let Some(key) = self.started.pop_front() {
                let is_ready = self.progress.get(&(key.0, key.2)).is_some_and(Progress::light_is_settled);
                if let Some(snapshot) = is_ready.then(|| self.take(key)).flatten() {
                    return Some(snapshot);
                }
            }
            let (cx, cz) = self
                .progress
                .iter()
                .filter(|(&key, progress)| {
                    progress.light_is_settled()
                        && (progress.loaded_neighbours == 8 || progress.active_at + self.options.wait_for_neighbours <= now)
                        && self.in_reach(key, 0)
                        && self.store.has_dirty(key.0, key.1)
                })
                .map(|(&key, _)| (self.distance_to(key), key))
                .min()?
                .1;
            // from the camera up and down
            let camera_y = self.camera.1;
            let mut sections = self.store.dirty_in_column(cx, cz);
            sections.sort_unstable_by_key(|&sy| ((sy - camera_y).abs(), sy));
            self.started.extend(sections.into_iter().map(|sy| (cx, sy, cz)));
        }
    }

    /// The sections that turned out to have nothing to draw since the last call.
    pub fn take_empty(&mut self) -> Vec<Empty> {
        std::mem::take(&mut self.empty)
    }

    fn take(&mut self, key: SectionKey) -> Option<Snapshot> {
        if !self.store.take_dirty(key) || key.1 < self.lowest_section {
            return None;
        }
        let something_to_draw = self.store.blocks(key).is_some_and(|blocks| blocks.uses(|state| !self.is_invisible(state)));
        if !something_to_draw {
            self.empty.push(Empty { key, revision: self.store.revision(key).unwrap_or(0), group: Group::default() });
            self.stats.empty_sections += 1;
            return None;
        }
        self.stats.jobs += 1;
        let mut snapshot = self.store.snapshot(key)?;
        self.store.add_water_below(&mut snapshot, |state| self.traits.has(state, WATER));
        Some(snapshot)
    }

    fn water_below(&self, x: i32, sy: i32, z: i32) -> u8 {
        self.store.water_below(x, sy, z, |state| self.traits.has(state, WATER))
    }

    /// Of a column: 256 for each section, from the bottom.
    fn water_below_sections(&self, (cx, cz): ColumnKey) -> Vec<u8> {
        let sections = self.store.min_section()..self.store.min_section() + self.store.section_count() as i32;
        sections.flat_map(|sy| (0..256).map(move |index| self.water_below(cx * 16 + index % 16, sy, cz * 16 + index / 16))).collect()
    }

    fn is_invisible(&self, state: u16) -> bool {
        self.traits.has(state, INVISIBLE)
    }

    /// The mesh of this section was lost, or all of them are out of date (`None`).
    pub fn mesh_again(&mut self, key: Option<SectionKey>) {
        match key {
            Some(key) => self.store.mark_dirty(key),
            None => self.store.mark_all_dirty(),
        }
    }

    /// See `ColumnStore::heightmap`.
    pub fn heightmap(&self, key: ColumnKey) -> Option<Vec<i16>> {
        self.store.heightmap(key.0, key.1, |state| !self.is_invisible(state))
    }

    // ── the land beyond the render distance ──

    /// On: keeps what every chunk looks like from far away, those that are loaded now included. Off: forgets all of it.
    pub fn set_land(&mut self, on: bool) {
        if on == self.land.is_some() {
            return;
        }
        self.land = on.then(|| {
            let mut land = Land::default();
            self.progress.keys().for_each(|&key| land.arrived(key, self.clock));
            land
        });
    }

    /// A chunk that the server sent although it is beyond the render distance: only what it looks like from far away is kept. The
    /// blocks of a loaded one are newer.
    pub fn see_column(&mut self, key: ColumnKey, mut sections: Vec<SectionData>, light: Option<ServerLight>) {
        if self.land.is_none() || self.progress.contains_key(&key) {
            return;
        }
        let mut store = ColumnStore::new(self.options.min_y, self.options.height, self.options.has_sky_light);
        sections.resize_with(store.section_count(), SectionData::air);
        if let Some(mut light) = self.usable(light) {
            light.complete();
            light.move_into(&mut sections);
        }
        store.set_column(key.0, key.1, sections);
        if let Some(land) = &mut self.land {
            land.look(&store, key, &self.traits);
        }
    }

    /// The page wants the land of these chunks. Returns the ones that are not known.
    pub fn request_land(&mut self, keys: impl IntoIterator<Item = ColumnKey>) -> Vec<ColumnKey> {
        self.land.as_mut().map_or_else(Vec::new, |land| land.request(keys))
    }


    /// Land that the page has not got yet, nearest first.
    pub fn take_land(&mut self, limit: usize) -> Option<LandBatch> {
        let mut land = self.land.take()?;
        land.trim(|key| self.distance_to(key));
        let batch = land.take_batch(limit, |key| self.distance_to(key));
        self.land = Some(land);
        batch
    }

    pub fn land(&self) -> Option<&Land> {
        self.land.as_ref()
    }

    // ── light ──

    fn usable(&self, light: Option<ServerLight>) -> Option<ServerLight> {
        light.filter(|light| self.options.use_server_light && !light.is_empty())
    }

    fn relight_edits(&mut self) -> bool {
        if self.edits.is_empty() {
            return false;
        }
        let mut edits: Vec<_> = std::mem::take(&mut self.edits).into_iter().collect();
        edits.sort_unstable();
        let urgent = std::mem::take(&mut self.edits_are_urgent);
        self.watch_touched(urgent);
        for (key, mut cells) in edits {
            cells.sort_unstable();
            cells.dedup();
            self.stats.edits_relit += cells.len() as u32;
            if let Some(solver) = &mut self.solver {
                solver.relight_cells(&mut self.store, key.0, key.1, &cells);
                if let Some(land) = &mut self.land {
                    around(key).filter(|other| self.progress.contains_key(other)).for_each(|other| land.changed(other, self.clock));
                }
            }
        }
        self.take_touched();
        true
    }

    fn calculate(&mut self, key: ColumnKey) {
        if self.options.light_has_own_packets && self.options.use_server_light {
            self.stats.light_gave_up += 1;
        }
        match &mut self.solver {
            Some(solver) => {
                solver.light_column(&mut self.store, key.0, key.1);
                self.stats.columns_calculated += 1;
            }
            None => {
                // Nobody knows: as bright as outside.
                self.store.set_uniform_light(key.0, key.1, 0, 15);
            }
        }
        self.set_lit(key, true);
        self.note_new_light(key);
    }

    /// It also reaches into the columns around.
    fn note_new_light(&mut self, key: ColumnKey) {
        let Some(land) = &mut self.land else { return };
        land.arrived(key, self.clock);
        around(key).filter(|other| self.progress.contains_key(other)).for_each(|other| land.changed(other, self.clock));
    }

    /// `new_light`: the column has light from the server that its neighbours have not seen.
    fn join(&mut self, key: ColumnKey, new_light: bool) {
        if !new_light {
            return;
        }
        self.stats.columns_lit_by_server += 1;
        if let Some(solver) = &mut self.solver {
            solver.join_column(&mut self.store, key.0, key.1);
        }
    }

    // ── bookkeeping ──

    fn is_lit(&self, key: ColumnKey) -> bool {
        self.progress.get(&key).is_some_and(|progress| progress.lit)
    }

    fn set_loaded(&mut self, key: ColumnKey, now: f64) {
        if let Some(progress) = self.progress.get_mut(&key) {
            progress.loaded_at = now;
            return;
        }
        let mut own = Progress { lit: false, loaded_neighbours: 0, lit_neighbours: 0, loaded_at: now, active_at: now };
        for other in around(key) {
            if let Some(progress) = self.progress.get_mut(&other) {
                progress.loaded_neighbours += 1;
                own.loaded_neighbours += 1;
                own.lit_neighbours += progress.lit as u8;
            }
        }
        self.progress.insert(key, own);
    }

    fn set_lit(&mut self, key: ColumnKey, lit: bool) {
        let Some(progress) = self.progress.get_mut(&key) else { return };
        if std::mem::replace(&mut progress.lit, lit) == lit {
            return;
        }
        for other in around(key) {
            if let Some(progress) = self.progress.get_mut(&other) {
                progress.lit_neighbours = if lit { progress.lit_neighbours + 1 } else { progress.lit_neighbours - 1 };
            }
        }
    }

    fn note_activity(&mut self, key: ColumnKey, now: f64) {
        for other in around(key).chain([key]) {
            if let Some(progress) = self.progress.get_mut(&other) {
                progress.active_at = now;
            }
        }
    }

    fn distance_to(&self, key: ColumnKey) -> i64 {
        let (dx, dz) = ((key.0 - self.camera.0) as i64, (key.1 - self.camera.2) as i64);
        dx * dx + dz * dz
    }

    fn in_reach(&self, key: ColumnKey, extra: i32) -> bool {
        let distance = self.distance.saturating_add(extra) as u32;
        key.0.abs_diff(self.camera.0) <= distance && key.1.abs_diff(self.camera.2) <= distance
    }

    fn watch_touched(&mut self, urgent: bool) {
        self.store.touched = urgent.then(Vec::new);
    }

    fn take_touched(&mut self) {
        for key in self.store.touched.take().into_iter().flatten() {
            if !self.urgent.contains(&key) {
                self.urgent.push(key);
            }
        }
    }
}

fn around((cx, cz): ColumnKey) -> impl Iterator<Item = ColumnKey> {
    (0..9).filter(|&index| index != 4).map(move |index| (cx + index % 3 - 1, cz + index / 3 - 1))
}

#[cfg(test)]
#[path = "world_tests.rs"]
mod tests;
