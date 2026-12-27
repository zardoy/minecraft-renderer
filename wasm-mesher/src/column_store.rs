//! The renderer's only copy of the world: blocks, light and biomes of every loaded column.
//!
//! - Sections are stored compactly: one value while a section is uniform, then a palette with 4 or 8 bits
//!   per block, then plain u16. Light is one value or 4 bits per block.
//! - Light that is not known yet is `None`, never a number. A snapshot says which of its parts are missing.
//! - A mesh depends on a section plus one block around it (18³). `Section::revision` goes up exactly when
//!   something in those 18³ cells may have changed, and the section is put on the dirty list.
//!   Geometry carries the revision it was built from, the newest one wins.
//!
//! Cell order everywhere: x + z * 16 + y * 256, snapshots the same with 18.

use std::collections::HashMap;
use std::rc::Rc;

use crate::chunk::BlockView;
use crate::chunk_parser_common::{Container, BIOME_SECTION_VOLUME, BLOCK_SECTION_VOLUME, LIGHT_SECTION_BUFFER_BYTES};

pub const SNAPSHOT_SIZE: usize = 18;
pub const SNAPSHOT_VOLUME: usize = SNAPSHOT_SIZE * SNAPSHOT_SIZE * SNAPSHOT_SIZE;
const FULL_SKY: u8 = 15;
/// In a heightmap: no block at all.
pub const NO_BLOCK: i16 = i16::MIN;

/// Section coordinates (world coordinates / 16).
pub type SectionKey = (i32, i32, i32);

// ─────────────────────────────────────────────────────────────────────────────
// Blocks
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
pub enum Blocks {
    Uniform(u16),
    /// Up to 16 states, two blocks per byte.
    Nibbles { palette: Vec<u16>, cells: Box<[u8; BLOCK_SECTION_VOLUME / 2]> },
    /// Up to 256 states.
    Bytes { palette: Vec<u16>, cells: Box<[u8; BLOCK_SECTION_VOLUME]> },
    Wide(Box<[u16; BLOCK_SECTION_VOLUME]>),
}

impl Blocks {
    pub fn from_states(states: &[u16]) -> Self {
        assert_eq!(states.len(), BLOCK_SECTION_VOLUME, "a section has 4096 blocks");
        let mut palette: Vec<u16> = Vec::new();
        let mut cells = Box::new([0u8; BLOCK_SECTION_VOLUME]);
        let mut last = (states[0], 0u8);
        palette.push(states[0]);
        for (cell, &state) in cells.iter_mut().zip(states) {
            if state != last.0 {
                let index = match palette.iter().position(|&known| known == state) {
                    Some(index) => index,
                    None if palette.len() == 256 => return Self::Wide(boxed(states)),
                    None => {
                        palette.push(state);
                        palette.len() - 1
                    }
                };
                last = (state, index as u8);
            }
            *cell = last.1;
        }
        Self::from_indices(palette, cells)
    }

    /// From a palette container of a packet. Palette entries that no block uses are dropped.
    pub fn from_container(container: &Container) -> Self {
        if let Container::Single(state) = container {
            return Self::Uniform(*state as u16);
        }
        let mut states = [0u16; BLOCK_SECTION_VOLUME];
        for (index, state) in states.iter_mut().enumerate() {
            *state = container.get(index) as u16;
        }
        Self::from_states(&states)
    }

    fn from_indices(palette: Vec<u16>, cells: Box<[u8; BLOCK_SECTION_VOLUME]>) -> Self {
        match palette.len() {
            1 => Self::Uniform(palette[0]),
            2..=16 => {
                let mut packed = Box::new([0u8; BLOCK_SECTION_VOLUME / 2]);
                for (byte, pair) in packed.iter_mut().zip(cells.chunks_exact(2)) {
                    *byte = pair[0] | (pair[1] << 4);
                }
                Self::Nibbles { palette, cells: packed }
            }
            _ => Self::Bytes { palette, cells },
        }
    }

    /// Whether a block with this property may be in the section. A palette can still list states that were replaced since.
    pub fn uses(&self, mut property: impl FnMut(u16) -> bool) -> bool {
        match self {
            Self::Uniform(state) => property(*state),
            Self::Nibbles { palette, .. } | Self::Bytes { palette, .. } => palette.iter().any(|&state| property(state)),
            Self::Wide(states) => states.iter().any(|&state| property(state)),
        }
    }

    #[inline]
    pub fn get(&self, index: usize) -> u16 {
        match self {
            Self::Uniform(state) => *state,
            Self::Nibbles { palette, cells } => palette[nibble(&cells[..], index) as usize],
            Self::Bytes { palette, cells } => palette[cells[index] as usize],
            Self::Wide(states) => states[index],
        }
    }

    /// Returns the state that was there.
    pub fn set(&mut self, index: usize, state: u16) -> u16 {
        let old = self.get(index);
        if old == state {
            return old;
        }
        if let Self::Uniform(value) = *self {
            *self = Self::Nibbles { palette: vec![value], cells: Box::new([0; BLOCK_SECTION_VOLUME / 2]) };
        }
        if self.needs_more_room(state) {
            // Repacking also drops states that no block uses any more.
            let mut states = self.unpack();
            states[index] = state;
            *self = Self::from_states(&states[..]);
            return old;
        }
        match self {
            Self::Uniform(_) => unreachable!("replaced above"),
            Self::Nibbles { palette, cells } => set_nibble(&mut cells[..], index, palette_index(palette, state)),
            Self::Bytes { palette, cells } => cells[index] = palette_index(palette, state),
            Self::Wide(states) => states[index] = state,
        }
        old
    }

    fn needs_more_room(&self, state: u16) -> bool {
        match self {
            Self::Nibbles { palette, .. } => palette.len() == 16 && !palette.contains(&state),
            Self::Bytes { palette, .. } => palette.len() == 256 && !palette.contains(&state),
            Self::Uniform(_) | Self::Wide(_) => false,
        }
    }

    pub fn unpack(&self) -> Box<[u16; BLOCK_SECTION_VOLUME]> {
        let mut out = Box::new([0u16; BLOCK_SECTION_VOLUME]);
        match self {
            Self::Uniform(state) => out.fill(*state),
            Self::Nibbles { palette, cells } => {
                for (pair, byte) in out.chunks_exact_mut(2).zip(cells.iter()) {
                    pair[0] = palette[(byte & 15) as usize];
                    pair[1] = palette[(byte >> 4) as usize];
                }
            }
            Self::Bytes { palette, cells } => {
                for (state, &index) in out.iter_mut().zip(cells.iter()) {
                    *state = palette[index as usize];
                }
            }
            Self::Wide(states) => out.copy_from_slice(&states[..]),
        }
        out
    }

    fn heap_bytes(&self) -> usize {
        match self {
            Self::Uniform(_) => 0,
            Self::Nibbles { palette, .. } => palette.capacity() * 2 + BLOCK_SECTION_VOLUME / 2,
            Self::Bytes { palette, .. } => palette.capacity() * 2 + BLOCK_SECTION_VOLUME,
            Self::Wide(_) => BLOCK_SECTION_VOLUME * 2,
        }
    }
}

/// Index of `state` in the palette, added when new. The caller checked that there is room.
fn palette_index(palette: &mut Vec<u16>, state: u16) -> u8 {
    match palette.iter().position(|&known| known == state) {
        Some(index) => index as u8,
        None => {
            palette.push(state);
            (palette.len() - 1) as u8
        }
    }
}

fn boxed(states: &[u16]) -> Box<[u16; BLOCK_SECTION_VOLUME]> {
    let mut out = Box::new([0u16; BLOCK_SECTION_VOLUME]);
    out.copy_from_slice(states);
    out
}

// ─────────────────────────────────────────────────────────────────────────────
// Light
// ─────────────────────────────────────────────────────────────────────────────

/// One light channel of a section, 0-15 per block. Packed like the protocol: the even block is the low half.
#[derive(Clone, Debug)]
pub enum Light {
    Uniform(u8),
    Packed(Box<[u8; LIGHT_SECTION_BUFFER_BYTES]>),
}

impl Light {
    /// The same layer (x + z * 16, packed) on all 16 heights.
    fn from_layer(layer: [u8; LIGHT_LAYER_BYTES]) -> Self {
        let mut cells = Box::new([0u8; LIGHT_SECTION_BUFFER_BYTES]);
        cells.chunks_exact_mut(LIGHT_LAYER_BYTES).for_each(|out| out.copy_from_slice(&layer));
        let mut light = Self::Packed(cells);
        light.compact();
        light
    }

    fn lowest_layer(&self) -> [u8; LIGHT_LAYER_BYTES] {
        match self {
            Self::Uniform(value) => [value | (value << 4); LIGHT_LAYER_BYTES],
            Self::Packed(cells) => std::array::from_fn(|index| cells[index]),
        }
    }

    /// `None` when the length is wrong.
    pub fn from_packed(packed: &[u8]) -> Option<Self> {
        if packed.len() != LIGHT_SECTION_BUFFER_BYTES {
            return None;
        }
        let first = packed[0];
        if first & 15 == first >> 4 && packed.iter().all(|&byte| byte == first) {
            return Some(Self::Uniform(first & 15));
        }
        let mut cells = Box::new([0u8; LIGHT_SECTION_BUFFER_BYTES]);
        cells.copy_from_slice(packed);
        Some(Self::Packed(cells))
    }

    #[inline]
    pub fn get(&self, index: usize) -> u8 {
        match self {
            Self::Uniform(value) => *value,
            Self::Packed(cells) => nibble(&cells[..], index),
        }
    }

    /// Returns the value that was there.
    pub fn set(&mut self, index: usize, value: u8) -> u8 {
        let value = value & 15;
        let old = self.get(index);
        if old == value {
            return old;
        }
        if let Self::Uniform(all) = *self {
            *self = Self::Packed(Box::new([all | (all << 4); LIGHT_SECTION_BUFFER_BYTES]));
        }
        if let Self::Packed(cells) = self {
            set_nibble(&mut cells[..], index, value);
        }
        old
    }

    /// Back to one value if all cells became equal. Not done in `set`, it reads the whole section.
    pub fn compact(&mut self) {
        if let Self::Packed(cells) = self {
            if let Some(uniform @ Self::Uniform(_)) = Self::from_packed(&cells[..]) {
                *self = uniform;
            }
        }
    }

    fn heap_bytes(&self) -> usize {
        match self {
            Self::Uniform(_) => 0,
            Self::Packed(_) => LIGHT_SECTION_BUFFER_BYTES,
        }
    }
}

const LIGHT_LAYER_BYTES: usize = LIGHT_SECTION_BUFFER_BYTES / 16;

/// Light of a column as a server sends it, from the bottom of the world. `None`: the packet says nothing about the section.
#[derive(Clone, Debug, Default)]
pub struct ServerLight {
    pub block: Vec<Option<Light>>,
    pub sky: Vec<Option<Light>>,
    /// The section above the world, needed to complete the sky light below it.
    pub sky_above: Option<Light>,
}

impl ServerLight {
    /// Some servers send the packet without any light in it.
    pub fn is_empty(&self) -> bool {
        self.block.iter().chain(&self.sky).all(Option::is_none)
    }

    pub fn move_into(self, sections: &mut [SectionData]) {
        for (section, (block, sky)) in sections.iter_mut().zip(self.block.into_iter().zip(self.sky)) {
            section.block_light = block;
            section.sky_light = sky;
        }
    }

    /// Fills in what the server left out, like the vanilla client: no block light, and for sky light the lowest layer of the next
    /// section above that has light, or full light if there is none.
    pub fn complete(&mut self) {
        for section in &mut self.block {
            section.get_or_insert(Light::Uniform(0));
        }
        let mut above = self.sky_above.as_ref().map(Light::lowest_layer);
        for section in self.sky.iter_mut().rev() {
            match section {
                Some(light) => above = Some(light.lowest_layer()),
                None => *section = Some(above.map_or(Light::Uniform(FULL_SKY), Light::from_layer)),
            }
        }
    }
}

#[inline]
fn nibble(cells: &[u8], index: usize) -> u8 {
    (cells[index >> 1] >> ((index & 1) * 4)) & 15
}

#[inline]
pub(crate) fn set_nibble(cells: &mut [u8], index: usize, value: u8) {
    let shift = (index & 1) * 4;
    let byte = &mut cells[index >> 1];
    *byte = (*byte & !(15 << shift)) | (value << shift);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Channel {
    Block,
    Sky,
}

// ─────────────────────────────────────────────────────────────────────────────
// Biomes
// ─────────────────────────────────────────────────────────────────────────────

pub(crate) const BIOME_COLUMNS: usize = 16 * 16;

/// Biomes of a section. Every constructor picks the first form that fits, so equal biomes compare equal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Biomes {
    Uniform(u16),
    /// 1.15+: one per 4³ blocks, order x + z * 4 + y * 16.
    Cells(Box<[u16; BIOME_SECTION_VOLUME]>),
    /// Before 1.15: one per block column, order x + z * 16. The sections of a chunk share it.
    Columns(Rc<[u16; BIOME_COLUMNS]>),
}

impl Biomes {
    pub fn from_cells(cells: &[u16]) -> Self {
        assert_eq!(cells.len(), BIOME_SECTION_VOLUME, "a section has 64 biome cells");
        if cells.iter().all(|&biome| biome == cells[0]) {
            return Self::Uniform(cells[0]);
        }
        let mut out = Box::new([0u16; BIOME_SECTION_VOLUME]);
        out.copy_from_slice(cells);
        Self::Cells(out)
    }

    pub fn from_container(container: &Container) -> Self {
        let mut cells = [0u16; BIOME_SECTION_VOLUME];
        for (index, biome) in cells.iter_mut().enumerate() {
            *biome = container.get(index) as u16;
        }
        Self::from_cells(&cells)
    }

    pub fn from_columns(columns: [u16; BIOME_COLUMNS]) -> Self {
        if columns.iter().all(|&biome| biome == columns[0]) {
            return Self::Uniform(columns[0]);
        }
        Self::Columns(Rc::new(columns))
    }

    /// Local coordinates, 0-15.
    #[inline]
    pub fn at(&self, x: usize, y: usize, z: usize) -> u16 {
        match self {
            Self::Uniform(biome) => *biome,
            Self::Cells(cells) => cells[biome_cell(x, y, z)],
            Self::Columns(columns) => columns[x + z * 16],
        }
    }

    /// For a snapshot: 1, 64 or 256 entries, the length says which form it is.
    fn to_vec(&self) -> Vec<u16> {
        match self {
            Self::Uniform(biome) => vec![*biome],
            Self::Cells(cells) => cells.to_vec(),
            Self::Columns(columns) => columns.to_vec(),
        }
    }

    fn heap_bytes(&self) -> usize {
        match self {
            Self::Uniform(_) => 0,
            Self::Cells(_) => BIOME_SECTION_VOLUME * 2,
            Self::Columns(columns) => BIOME_COLUMNS * 2 / Rc::strong_count(columns),
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sections and columns
// ─────────────────────────────────────────────────────────────────────────────

/// What a section is made of when it arrives.
#[derive(Clone, Debug)]
pub struct SectionData {
    pub blocks: Blocks,
    pub biomes: Biomes,
    /// `None`: not known yet.
    pub block_light: Option<Light>,
    pub sky_light: Option<Light>,
}

impl SectionData {
    pub fn air() -> Self {
        Self { blocks: Blocks::Uniform(0), biomes: Biomes::Uniform(0), block_light: None, sky_light: None }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Section {
    pub(crate) data: SectionData,
    pub(crate) revision: u32,
    /// Changed since its last mesh job.
    pub(crate) dirty: bool,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Column {
    /// From the bottom of the world, always all of them.
    pub(crate) sections: Vec<Section>,
    pub(crate) dirty_count: usize,
    /// The light solver made this light. Light from a server is never questioned, it only changes with the blocks.
    pub(crate) calculated: bool,
    /// Sides (see `light_solver`) on which a column with light was unloaded: this column still has the light it got from there.
    pub(crate) orphan_sides: u8,
}

impl Column {
    /// All light is known.
    pub(crate) fn is_lit(&self, has_sky_light: bool) -> bool {
        self.sections.iter().all(|section| section.data.block_light.is_some() && (!has_sky_light || section.data.sky_light.is_some()))
    }
}

/// What a mesh job needs: a section and one block around it. Geometry is a pure function of this.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub key: SectionKey,
    pub revision: u32,
    /// 18³ block states, order x + z * 18 + y * 324, starting one block before the section.
    pub states: Vec<u16>,
    /// The same cells, block light in the low half, sky light in the high half.
    pub light: Vec<u8>,
    /// Biomes of the section itself (the mesher does not blend them): 1 entry for all, 64 per 4³ blocks (x + z * 4 + y * 16)
    /// or 256 per block column (x + z * 16).
    pub biomes: Vec<u16>,
    /// Bit per neighbour (see `neighbour_bit`) whose column is not loaded: its cells are air.
    pub missing_columns: u32,
    /// Bit per neighbour that is loaded but has no light yet, per channel. Its cells hold the default.
    pub missing_block_light: u32,
    pub missing_sky_light: u32,
}

/// Reads a snapshot in world coordinates.
pub struct SnapshotView<'a> {
    snapshot: &'a Snapshot,
    first: [i32; 3],
}

impl<'a> SnapshotView<'a> {
    pub fn new(snapshot: &'a Snapshot) -> Self {
        let (sx, sy, sz) = snapshot.key;
        Self { snapshot, first: [sx * 16 - 1, sy * 16 - 1, sz * 16 - 1] }
    }

    #[inline(always)]
    fn index(&self, x: i32, y: i32, z: i32) -> usize {
        let (x, y, z) = ((x - self.first[0]) as usize, (y - self.first[1]) as usize, (z - self.first[2]) as usize);
        debug_assert!(x < SNAPSHOT_SIZE && y < SNAPSHOT_SIZE && z < SNAPSHOT_SIZE, "a mesh job reads outside of its snapshot");
        x + z * SNAPSHOT_SIZE + y * SNAPSHOT_SIZE * SNAPSHOT_SIZE
    }
}

impl BlockView for SnapshotView<'_> {
    #[inline(always)]
    fn get_block_state(&self, x: i32, y: i32, z: i32) -> u16 {
        self.snapshot.states[self.index(x, y, z)]
    }

    #[inline(always)]
    fn get_block_light(&self, x: i32, y: i32, z: i32) -> u8 {
        self.snapshot.light[self.index(x, y, z)] & 15
    }

    #[inline(always)]
    fn get_sky_light(&self, x: i32, y: i32, z: i32) -> u8 {
        self.snapshot.light[self.index(x, y, z)] >> 4
    }
}

/// Bit of a neighbouring section in the masks, offsets -1..=1. Same order as the light engine.
#[inline]
pub const fn neighbour_bit(dx: i32, dy: i32, dz: i32) -> u32 {
    1 << ((dx + 1) * 9 + (dy + 1) * 3 + dz + 1)
}

pub(crate) const ALL_NEIGHBOURS: u32 = (1 << 27) - 1;

/// Which sections see this cell in their 18³: the own one and those it touches.
#[inline]
fn neighbours_seeing_cell(x: usize, y: usize, z: usize) -> u32 {
    let side = |v: usize| if v == 0 { -1 } else if v == 15 { 1 } else { 0 };
    let (sx, sy, sz) = (side(x), side(y), side(z));
    let mut mask = 0;
    for dx in [0, sx] {
        for dy in [0, sy] {
            for dz in [0, sz] {
                mask |= neighbour_bit(dx, dy, dz);
            }
        }
    }
    mask
}

pub struct ColumnStore {
    /// Lowest section, world min y / 16.
    min_section: i32,
    section_count: usize,
    has_sky_light: bool,
    pub(crate) columns: HashMap<(i32, i32), Column>,
    next_revision: u32,
    /// While set, every section that gets a new revision is also put into this list.
    pub(crate) touched: Option<Vec<SectionKey>>,
}

impl ColumnStore {
    pub fn new(world_min_y: i32, world_height: i32, has_sky_light: bool) -> Self {
        assert!(world_min_y % 16 == 0 && world_height % 16 == 0 && world_height > 0, "world height comes in whole sections");
        Self {
            min_section: world_min_y.div_euclid(16),
            section_count: (world_height / 16) as usize,
            has_sky_light,
            columns: HashMap::new(),
            next_revision: 1,
            touched: None,
        }
    }

    pub fn min_section(&self) -> i32 {
        self.min_section
    }

    pub fn section_count(&self) -> usize {
        self.section_count
    }

    pub fn has_sky_light(&self) -> bool {
        self.has_sky_light
    }

    pub fn column_count(&self) -> usize {
        self.columns.len()
    }

    pub fn has_column(&self, cx: i32, cz: i32) -> bool {
        self.columns.contains_key(&(cx, cz))
    }

    fn in_height(&self, sy: i32) -> bool {
        sy >= self.min_section && sy < self.min_section + self.section_count as i32
    }

    fn section(&self, (sx, sy, sz): SectionKey) -> Option<&Section> {
        if !self.in_height(sy) {
            return None;
        }
        self.columns.get(&(sx, sz)).map(|column| &column.sections[(sy - self.min_section) as usize])
    }

    fn section_mut(&mut self, (sx, sy, sz): SectionKey) -> Option<&mut Section> {
        if !self.in_height(sy) {
            return None;
        }
        let index = (sy - self.min_section) as usize;
        self.columns.get_mut(&(sx, sz)).map(|column| &mut column.sections[index])
    }

    pub fn revision(&self, key: SectionKey) -> Option<u32> {
        self.section(key).map(|section| section.revision)
    }

    // ── changes ──

    /// Loads a column, or replaces a loaded one. `sections` from the bottom, missing ones on top are air.
    /// A column that is sent again only touches the sections whose surroundings really changed.
    pub fn set_column(&mut self, cx: i32, cz: i32, mut sections: Vec<SectionData>) {
        sections.resize_with(self.section_count, SectionData::air);
        let old = self.columns.remove(&(cx, cz));
        let changed: Vec<u32> = match &old {
            Some(old) => old.sections.iter().zip(&sections).map(|(old, new)| changed_neighbours(&old.data, new)).collect(),
            None => vec![ALL_NEIGHBOURS; self.section_count],
        };
        let orphan_sides = old.as_ref().map_or(0, |old| old.orphan_sides);
        let dirty_count = old.as_ref().map_or(0, |old| old.dirty_count);
        let states = old.map(|old| old.sections.iter().map(|section| (section.revision, section.dirty)).collect::<Vec<_>>());
        let sections = sections
            .into_iter()
            .enumerate()
            .map(|(index, data)| {
                let (revision, dirty) = states.as_ref().map_or((0, false), |list| list[index]);
                Section { data, revision, dirty }
            })
            .collect();
        self.columns.insert((cx, cz), Column { sections, dirty_count, calculated: false, orphan_sides });
        for (index, mask) in changed.into_iter().enumerate() {
            self.touch((cx, self.min_section + index as i32, cz), mask, true);
        }
    }

    /// Fills light that is missing in `sections` from the loaded column: before 1.18 blocks and light come in different packets.
    pub fn keep_light(&self, cx: i32, cz: i32, sections: &mut [SectionData]) {
        for (section, old) in sections.iter_mut().zip(self.columns.get(&(cx, cz)).into_iter().flat_map(|column| &column.sections)) {
            section.block_light = section.block_light.take().or_else(|| old.data.block_light.clone());
            section.sky_light = section.sky_light.take().or_else(|| old.data.sky_light.clone());
        }
    }

    /// The neighbours are not put on the dirty list: what they show was made with this column and is better than a new mesh without it.
    pub fn remove_column(&mut self, cx: i32, cz: i32) -> bool {
        if self.columns.remove(&(cx, cz)).is_none() {
            return false;
        }
        for index in 0..self.section_count {
            self.touch((cx, self.min_section + index as i32, cz), ALL_NEIGHBOURS, false);
        }
        true
    }

    /// Returns the state that was there, `None` when the place is not loaded.
    pub fn set_block(&mut self, x: i32, y: i32, z: i32, state: u16) -> Option<u16> {
        let key = section_of(x, y, z);
        let old = self.section_mut(key)?.data.blocks.set(cell_index(x, y, z), state);
        if old != state {
            self.touch(key, neighbours_seeing_cell(local(x), local(y), local(z)), true);
        }
        Some(old)
    }

    /// Light from the server. Sections it says nothing about keep theirs.
    pub fn set_server_light(&mut self, cx: i32, cz: i32, light: ServerLight) {
        for (channel, sections) in [(Channel::Block, light.block), (Channel::Sky, light.sky)] {
            for (index, section) in sections.into_iter().enumerate() {
                if section.is_some() {
                    self.set_section_light((cx, self.min_section + index as i32, cz), channel, section);
                }
            }
        }
        if let Some(column) = self.columns.get_mut(&(cx, cz)) {
            column.calculated = false;
        }
    }

    /// Changes one cell of light that is already known. Returns the value that was there.
    pub fn set_light(&mut self, x: i32, y: i32, z: i32, channel: Channel, value: u8) -> Option<u8> {
        let key = section_of(x, y, z);
        let old = channel_mut(&mut self.section_mut(key)?.data, channel).as_mut()?.set(cell_index(x, y, z), value);
        if old != value & 15 {
            self.touch(key, neighbours_seeing_cell(local(x), local(y), local(z)), true);
        }
        Some(old)
    }

    /// Replaces a channel of a section, `None` makes it unknown again. False when the section is not loaded.
    pub fn set_section_light(&mut self, key: SectionKey, channel: Channel, light: Option<Light>) -> bool {
        let Some(section) = self.section_mut(key) else {
            return false;
        };
        let current = channel_mut(&mut section.data, channel);
        let changed = changed_light(current.as_ref(), light.as_ref());
        *current = light;
        self.touch(key, changed, true);
        true
    }

    /// New revision for the neighbours of `key` in `mask` that are loaded, and onto the dirty list with them.
    pub(crate) fn touch(&mut self, (sx, sy, sz): SectionKey, mask: u32, dirty: bool) {
        if mask == 0 {
            return;
        }
        for dx in -1..=1 {
            for dz in -1..=1 {
                if mask & (neighbour_bit(dx, -1, dz) | neighbour_bit(dx, 0, dz) | neighbour_bit(dx, 1, dz)) == 0 {
                    continue;
                }
                let Some(column) = self.columns.get_mut(&(sx + dx, sz + dz)) else { continue };
                for dy in (-1..=1).filter(|&dy| mask & neighbour_bit(dx, dy, dz) != 0) {
                    let Some(section) = usize::try_from(sy + dy - self.min_section).ok().and_then(|index| column.sections.get_mut(index)) else {
                        continue;
                    };
                    section.revision = self.next_revision;
                    self.next_revision += 1;
                    if dirty && !section.dirty {
                        section.dirty = true;
                        column.dirty_count += 1;
                    }
                    if let Some(touched) = &mut self.touched {
                        touched.push((sx + dx, sy + dy, sz + dz));
                    }
                }
            }
        }
    }

    // ── reading ──

    pub fn block(&self, x: i32, y: i32, z: i32) -> Option<u16> {
        self.section(section_of(x, y, z)).map(|section| section.data.blocks.get(cell_index(x, y, z)))
    }

    /// `None`: not loaded, or loaded without light so far.
    pub fn light(&self, x: i32, y: i32, z: i32, channel: Channel) -> Option<u8> {
        let section = self.section(section_of(x, y, z))?;
        channel_ref(&section.data, channel).as_ref().map(|light| light.get(cell_index(x, y, z)))
    }

    pub fn biome(&self, x: i32, y: i32, z: i32) -> Option<u16> {
        self.section(section_of(x, y, z)).map(|section| section.data.biomes.at(local(x), local(y), local(z)))
    }

    pub fn blocks(&self, key: SectionKey) -> Option<&Blocks> {
        self.section(key).map(|section| &section.data.blocks)
    }

    /// The light of the column was made by the solver, not by a server.
    pub fn is_calculated(&self, cx: i32, cz: i32) -> bool {
        self.columns.get(&(cx, cz)).is_some_and(|column| column.calculated)
    }

    pub fn has_dirty(&self, cx: i32, cz: i32) -> bool {
        self.columns.get(&(cx, cz)).is_some_and(|column| column.dirty_count > 0)
    }

    /// Section y of the changed sections of a column.
    pub fn dirty_in_column(&self, cx: i32, cz: i32) -> Vec<i32> {
        let sections = self.columns.get(&(cx, cz)).into_iter().flat_map(|column| column.sections.iter().enumerate());
        sections.filter(|(_, section)| section.dirty).map(|(index, _)| self.min_section + index as i32).collect()
    }

    pub fn dirty_count(&self) -> usize {
        self.columns.values().map(|column| column.dirty_count).sum()
    }

    /// Takes a section off the dirty list. The caller picks the order (distance, player edits first).
    pub fn take_dirty(&mut self, (sx, sy, sz): SectionKey) -> bool {
        let Some(column) = self.columns.get_mut(&(sx, sz)) else {
            return false;
        };
        let Some(section) = usize::try_from(sy - self.min_section).ok().and_then(|index| column.sections.get_mut(index)) else {
            return false;
        };
        let dirty = std::mem::take(&mut section.dirty);
        column.dirty_count -= dirty as usize;
        dirty
    }

    pub fn dirty_sections(&self) -> impl Iterator<Item = SectionKey> + '_ {
        self.columns.keys().flat_map(|&(cx, cz)| self.dirty_in_column(cx, cz).into_iter().map(move |sy| (cx, sy, cz)))
    }

    /// Everything a mesh job needs, `None` when the section is not loaded.
    ///
    /// Outside of what is loaded there is air. Unknown sky light reads as 15 and unknown block light as 0,
    /// and the masks say where, so the caller can wait for the light instead of drawing the guess.
    pub fn snapshot(&self, key: SectionKey) -> Option<Snapshot> {
        let center = self.section(key)?;
        let no_sky = if self.has_sky_light { FULL_SKY } else { 0 };
        let mut snapshot = Snapshot {
            key,
            revision: center.revision,
            states: vec![0; SNAPSHOT_VOLUME],
            light: vec![no_sky << 4; SNAPSHOT_VOLUME],
            biomes: center.data.biomes.to_vec(),
            missing_columns: 0,
            missing_block_light: 0,
            missing_sky_light: 0,
        };
        for dx in -1..=1 {
            for dz in -1..=1 {
                let column = self.columns.get(&(key.0 + dx, key.2 + dz));
                for dy in -1..=1 {
                    let bit = neighbour_bit(dx, dy, dz);
                    let Some(column) = column else {
                        snapshot.missing_columns |= bit;
                        continue;
                    };
                    let sy = key.1 + dy;
                    if !self.in_height(sy) {
                        continue; // above and below the world: air in full sky light
                    }
                    let data = &column.sections[(sy - self.min_section) as usize].data;
                    copy_blocks(&mut snapshot.states, dx, dy, dz, &data.blocks);
                    copy_light(&mut snapshot.light, dx, dy, dz, data, no_sky);
                    if data.block_light.is_none() {
                        snapshot.missing_block_light |= bit;
                    }
                    if self.has_sky_light && data.sky_light.is_none() {
                        snapshot.missing_sky_light |= bit;
                    }
                }
            }
        }
        Some(snapshot)
    }

    /// World y of the highest block of every block column that `is_drawn`, x + z * 16. `NO_BLOCK` where there is none.
    pub fn heightmap(&self, cx: i32, cz: i32, is_drawn: impl Fn(u16) -> bool) -> Option<Vec<i16>> {
        let column = self.columns.get(&(cx, cz))?;
        let mut heights = vec![NO_BLOCK; 16 * 16];
        let mut open = heights.len();
        for (index, section) in column.sections.iter().enumerate().rev() {
            if open == 0 {
                break;
            }
            let blocks = &section.data.blocks;
            if !blocks.uses(&is_drawn) {
                continue;
            }
            let bottom = (self.min_section + index as i32) * 16;
            for y in (0..16).rev() {
                for (column, height) in heights.iter_mut().enumerate().filter(|(_, height)| **height == NO_BLOCK) {
                    if is_drawn(blocks.get(column + y * 256)) {
                        *height = (bottom + y as i32) as i16;
                        open -= 1;
                    }
                }
            }
        }
        Some(heights)
    }

    /// Light of every block of a section, block light in the low half. One entry when it is the same everywhere.
    /// `None` when it is not loaded or not lit yet.
    pub fn section_light(&self, key: SectionKey) -> Option<Vec<u8>> {
        let data = &self.section(key)?.data;
        let block = data.block_light.as_ref()?;
        let sky = if self.has_sky_light { data.sky_light.as_ref()? } else { &Light::Uniform(0) };
        if let (Light::Uniform(block), Light::Uniform(sky)) = (block, sky) {
            return Some(vec![block | (sky << 4)]);
        }
        Some((0..BLOCK_SECTION_VOLUME).map(|index| block.get(index) | (sky.get(index) << 4)).collect())
    }

    /// The section has to be meshed again although no block changed. It gets a new revision, so that its new mesh wins over an old one
    /// that is still on its way.
    pub fn mark_dirty(&mut self, key: SectionKey) {
        self.touch(key, neighbour_bit(0, 0, 0), true);
    }

    /// The same for all sections: the block models changed.
    pub fn mark_all_dirty(&mut self) {
        for column in self.columns.values_mut() {
            column.dirty_count = column.sections.len();
            for section in &mut column.sections {
                section.dirty = true;
                section.revision = self.next_revision;
                self.next_revision += 1;
            }
        }
    }

    /// Makes light that became uniform small again. Cheap enough to call when nothing else is to do.
    pub fn compact_column(&mut self, cx: i32, cz: i32) {
        for section in self.columns.get_mut(&(cx, cz)).into_iter().flat_map(|column| &mut column.sections) {
            for light in [&mut section.data.block_light, &mut section.data.sky_light].into_iter().flatten() {
                light.compact();
            }
        }
    }

    /// Bytes held by the loaded columns, for the memory report.
    pub fn memory_bytes(&self) -> usize {
        self.columns
            .values()
            .flat_map(|column| &column.sections)
            .map(|section| {
                let data = &section.data;
                std::mem::size_of::<Section>()
                    + data.blocks.heap_bytes()
                    + data.biomes.heap_bytes()
                    + data.block_light.as_ref().map_or(0, Light::heap_bytes)
                    + data.sky_light.as_ref().map_or(0, Light::heap_bytes)
            })
            .sum()
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

#[inline]
fn local(v: i32) -> usize {
    v.rem_euclid(16) as usize
}

#[inline]
fn section_of(x: i32, y: i32, z: i32) -> SectionKey {
    (x.div_euclid(16), y.div_euclid(16), z.div_euclid(16))
}

#[inline]
fn cell_index(x: i32, y: i32, z: i32) -> usize {
    local(x) + local(z) * 16 + local(y) * 256
}

#[inline]
fn biome_cell(x: usize, y: usize, z: usize) -> usize {
    (x >> 2) | (z >> 2) << 2 | (y >> 2) << 4
}

pub(crate) fn channel_ref(data: &SectionData, channel: Channel) -> &Option<Light> {
    match channel {
        Channel::Block => &data.block_light,
        Channel::Sky => &data.sky_light,
    }
}

pub(crate) fn channel_mut(data: &mut SectionData, channel: Channel) -> &mut Option<Light> {
    match channel {
        Channel::Block => &mut data.block_light,
        Channel::Sky => &mut data.sky_light,
    }
}

/// Neighbours that see a cell for which `differs` is true.
fn neighbours_of_cells(differs: impl Fn(usize) -> bool) -> u32 {
    let mut mask = 0;
    for index in 0..BLOCK_SECTION_VOLUME {
        if differs(index) {
            mask |= neighbours_seeing_cell(index & 15, index >> 8, (index >> 4) & 15);
        }
    }
    mask
}

fn changed_blocks(old: &Blocks, new: &Blocks) -> u32 {
    match (old, new) {
        (Blocks::Uniform(old), Blocks::Uniform(new)) => if old == new { 0 } else { ALL_NEIGHBOURS },
        _ => neighbours_of_cells(|index| old.get(index) != new.get(index)),
    }
}

pub(crate) fn changed_light(old: Option<&Light>, new: Option<&Light>) -> u32 {
    match (old, new) {
        (None, None) => 0,
        (None, Some(_)) | (Some(_), None) => ALL_NEIGHBOURS,
        (Some(Light::Uniform(old)), Some(Light::Uniform(new))) => if old == new { 0 } else { ALL_NEIGHBOURS },
        (Some(Light::Packed(old)), Some(Light::Packed(new))) => {
            let mut mask = 0;
            for (byte, (old, new)) in old.iter().zip(new.iter()).enumerate().filter(|(_, (old, new))| old != new) {
                for half in (0..2).filter(|half| (old ^ new) >> (half * 4) & 15 != 0) {
                    let index = byte * 2 + half;
                    mask |= neighbours_seeing_cell(index & 15, index >> 8, (index >> 4) & 15);
                }
            }
            mask
        }
        (Some(old), Some(new)) => neighbours_of_cells(|index| old.get(index) != new.get(index)),
    }
}

fn changed_neighbours(old: &SectionData, new: &SectionData) -> u32 {
    let biomes = if old.biomes == new.biomes {
        0
    } else {
        neighbour_bit(0, 0, 0) // only the section itself reads its biomes
    };
    biomes
        | changed_blocks(&old.blocks, &new.blocks)
        | changed_light(old.block_light.as_ref(), new.block_light.as_ref())
        | changed_light(old.sky_light.as_ref(), new.sky_light.as_ref())
}

/// The part of an axis that a neighbour covers: first cell in the snapshot, first cell in the section, length.
#[inline]
const fn part(offset: i32) -> (usize, usize, usize) {
    match offset {
        -1 => (0, 15, 1),
        0 => (1, 0, 16),
        _ => (17, 0, 1),
    }
}

/// Calls `row(first snapshot index, first section index, length)` for every row along x of a neighbour's part.
#[inline]
fn for_each_row(dx: i32, dy: i32, dz: i32, mut row: impl FnMut(usize, usize, usize)) {
    let ((tx, fx, nx), (ty, fy, ny), (tz, fz, nz)) = (part(dx), part(dy), part(dz));
    for y in 0..ny {
        for z in 0..nz {
            let to = tx + (tz + z) * SNAPSHOT_SIZE + (ty + y) * SNAPSHOT_SIZE * SNAPSHOT_SIZE;
            row(to, fx + (fz + z) * 16 + (fy + y) * 256, nx);
        }
    }
}

fn fill_part<T: Copy>(out: &mut [T], dx: i32, dy: i32, dz: i32, value: T) {
    for_each_row(dx, dy, dz, |to, _, length| out[to..to + length].fill(value));
}

fn copy_blocks(out: &mut [u16], dx: i32, dy: i32, dz: i32, blocks: &Blocks) {
    if let Blocks::Uniform(state) = blocks {
        if *state != 0 {
            fill_part(out, dx, dy, dz, *state);
        }
        return;
    }
    for_each_row(dx, dy, dz, |to, from, length| {
        for (offset, state) in out[to..to + length].iter_mut().enumerate() {
            *state = blocks.get(from + offset);
        }
    });
}

fn copy_light(out: &mut [u8], dx: i32, dy: i32, dz: i32, data: &SectionData, no_sky: u8) {
    let (missing_block, missing_sky) = (Light::Uniform(0), Light::Uniform(no_sky));
    let block = data.block_light.as_ref().unwrap_or(&missing_block);
    let sky = data.sky_light.as_ref().unwrap_or(&missing_sky);
    if let (Light::Uniform(block), Light::Uniform(sky)) = (block, sky) {
        fill_part(out, dx, dy, dz, block | (sky << 4));
        return;
    }
    for_each_row(dx, dy, dz, |to, from, length| {
        for (offset, value) in out[to..to + length].iter_mut().enumerate() {
            *value = block.get(from + offset) | (sky.get(from + offset) << 4);
        }
    });
}

#[cfg(test)]
#[path = "column_store_tests.rs"]
mod tests;
