//! The land as it is seen from far above: for every block column its highest block, how high that is and how bright.
//!
//! Beyond the render distance the renderer draws coloured columns of it instead of blocks. About 1 KB per chunk, so what
//! was seen once is kept when the chunk is unloaded. Block states and biomes are kept, not colours: those depend on the
//! resource pack, the mesh workers know them.

use std::collections::{HashMap, HashSet};

use crate::block_traits::{BlockTraits, FromAbove};
use crate::column_store::{Channel, ColumnStore, NO_BLOCK};

type ColumnKey = (i32, i32);

/// Block columns of a chunk.
pub const LAND_CELLS: usize = 16 * 16;
/// About 21 MB. The land that can be drawn at once is 13,000 chunks.
const MAX_CHUNKS: usize = 20_000;
/// Changed blocks are looked at again after this time, so that a farm or a machine does not cost anything.
const SETTLE_MS: f64 = 1000.0;

/// The highest blocks of a chunk, x + z * 16.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChunkLand {
    /// State and biome. 256 cells never have more than 256 of them.
    palette: Vec<(u16, u16)>,
    cells: [u8; LAND_CELLS],
    /// World y above the block, `NO_BLOCK` where there is none.
    tops: [i16; LAND_CELLS],
    /// Above the block: block light in the low half, sky light in the high half.
    light: [u8; LAND_CELLS],
}

impl ChunkLand {
    /// `None` when the chunk is not loaded.
    pub fn of(store: &ColumnStore, (cx, cz): ColumnKey, traits: &BlockTraits) -> Option<Self> {
        let heights = store.heightmap(cx, cz, |state| traits.from_above(state) != FromAbove::Nothing)?;
        let mut land = Self { palette: Vec::new(), cells: [0; LAND_CELLS], tops: [NO_BLOCK; LAND_CELLS], light: [0; LAND_CELLS] };
        for (cell, &height) in heights.iter().enumerate().filter(|(_, &height)| height != NO_BLOCK) {
            let (x, y, z) = (cx * 16 + (cell & 15) as i32, height as i32, cz * 16 + (cell >> 4) as i32);
            let (state, biome) = (store.block(x, y, z)?, store.biome(x, y, z)?);
            land.cells[cell] = land.index_of((state, biome));
            let top = if traits.from_above(state) == FromAbove::Cover { y } else { y + 1 };
            land.tops[cell] = top as i16;
            // what is not known yet, or above the world, is as bright as outside
            let sky = store.light(x, top, z, Channel::Sky).unwrap_or(if store.has_sky_light() { 15 } else { 0 });
            land.light[cell] = store.light(x, top, z, Channel::Block).unwrap_or(0) | (sky << 4);
        }
        Some(land)
    }

    fn index_of(&mut self, entry: (u16, u16)) -> u8 {
        let known = self.palette.iter().position(|&other| other == entry);
        known.unwrap_or_else(|| {
            self.palette.push(entry);
            self.palette.len() - 1
        }) as u8
    }

    fn memory_bytes(&self) -> usize {
        std::mem::size_of::<Self>() + self.palette.capacity() * std::mem::size_of::<(u16, u16)>()
    }
}

/// The land of some chunks for a mesh worker, one after the other, `LAND_CELLS` entries each.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LandBatch {
    /// cx, cz, cx, ...
    pub chunks: Vec<i32>,
    pub states: Vec<u16>,
    pub biomes: Vec<u16>,
    pub tops: Vec<i16>,
    pub light: Vec<u8>,
}

impl LandBatch {
    fn add(&mut self, key: ColumnKey, land: &ChunkLand) {
        self.chunks.extend([key.0, key.1]);
        for (&cell, &top) in land.cells.iter().zip(&land.tops) {
            let (state, biome) = if top == NO_BLOCK { (0, 0) } else { land.palette[cell as usize] };
            self.states.push(state);
            self.biomes.push(biome);
        }
        self.tops.extend(land.tops);
        self.light.extend(land.light);
    }
}

/// All land that was seen in this world, and what the page has not got yet.
#[derive(Default)]
pub struct Land {
    known: HashMap<ColumnKey, ChunkLand>,
    /// Loaded chunks that have to be looked at (again), and when.
    due: HashMap<ColumnKey, f64>,
    /// Known chunks to send.
    to_send: HashSet<ColumnKey>,
}

impl Land {
    /// The chunk arrived.
    pub fn arrived(&mut self, key: ColumnKey, now: f64) {
        self.due.insert(key, now);
    }

    /// Something in a chunk is different. One that changes all the time still gets its turn.
    pub fn changed(&mut self, key: ColumnKey, now: f64) {
        self.due.entry(key).or_insert(now + SETTLE_MS);
    }

    /// The chunk is about to be unloaded: the last look at it.
    pub fn leaving(&mut self, store: &ColumnStore, key: ColumnKey, traits: &BlockTraits) {
        if self.due.remove(&key).is_some() {
            self.look(store, key, traits);
        }
    }

    /// Looks at one chunk. False when there is none whose time has come.
    pub fn work(&mut self, store: &ColumnStore, now: f64, traits: &BlockTraits) -> bool {
        let Some(key) = self.due.iter().find(|(_, &at)| at <= now).map(|(&key, _)| key) else {
            return false;
        };
        self.due.remove(&key);
        self.look(store, key, traits);
        true
    }

    /// When the next chunk has to be looked at.
    pub fn next_at(&self) -> Option<f64> {
        self.due.values().copied().min_by(f64::total_cmp)
    }

    fn look(&mut self, store: &ColumnStore, key: ColumnKey, traits: &BlockTraits) {
        let Some(land) = ChunkLand::of(store, key, traits) else { return };
        if self.known.get(&key) == Some(&land) {
            return;
        }
        self.known.insert(key, land);
        self.to_send.insert(key);
    }

    /// The page wants these. Returns the ones that are not known; they are sent as soon as they are.
    pub fn request(&mut self, keys: impl IntoIterator<Item = ColumnKey>) -> Vec<ColumnKey> {
        let (known, unknown): (Vec<_>, Vec<_>) = keys.into_iter().partition(|&key| self.knows(key));
        self.to_send.extend(known);
        unknown
    }

    pub fn knows(&self, key: ColumnKey) -> bool {
        self.known.contains_key(&key)
    }

    /// Up to `limit` chunks that the page has not got, nearest first.
    pub fn take_batch(&mut self, limit: usize, distance: impl Fn(ColumnKey) -> i64) -> Option<LandBatch> {
        if self.to_send.is_empty() {
            return None;
        }
        let mut keys: Vec<_> = self.to_send.iter().copied().collect();
        if keys.len() > limit {
            keys.select_nth_unstable_by_key(limit, |&key| (distance(key), key));
            keys.truncate(limit);
        }
        keys.sort_unstable_by_key(|&key| (distance(key), key));
        let mut batch = LandBatch::default();
        for key in keys {
            self.to_send.remove(&key);
            if let Some(land) = self.known.get(&key) {
                batch.add(key, land);
            }
        }
        Some(batch)
    }

    /// Too much is known: the farthest eighth is forgotten.
    pub fn trim(&mut self, distance: impl Fn(ColumnKey) -> i64) {
        self.trim_to(MAX_CHUNKS, distance);
    }

    fn trim_to(&mut self, max: usize, distance: impl Fn(ColumnKey) -> i64) {
        if self.known.len() <= max {
            return;
        }
        let keep = max - max / 8;
        let mut keys: Vec<_> = self.known.keys().copied().collect();
        keys.select_nth_unstable_by_key(keep, |&key| (distance(key), key));
        for key in &keys[keep..] {
            self.known.remove(key);
            self.to_send.remove(key);
        }
    }

    pub fn chunk_count(&self) -> usize {
        self.known.len()
    }

    pub fn memory_bytes(&self) -> usize {
        self.known.values().map(ChunkLand::memory_bytes).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_farthest_land_is_forgotten_when_there_is_too_much() {
        let mut land = Land::default();
        for cx in 0..81 {
            land.known.insert((cx, 0), ChunkLand { palette: vec![(1, 1)], cells: [0; LAND_CELLS], tops: [64; LAND_CELLS], light: [0xf0; LAND_CELLS] });
        }
        assert_eq!(land.request((0..82).map(|cx| (cx, 0))), [(81, 0)]);
        let distance = |(cx, _): ColumnKey| (cx as i64 - 40).pow(2);
        land.trim_to(81, distance);
        assert_eq!(land.chunk_count(), 81);
        land.trim_to(80, distance);
        assert_eq!(land.chunk_count(), 70);
        let batch = land.take_batch(100, distance).unwrap();
        assert_eq!((batch.chunks.len(), batch.states.len()), (70 * 2, 70 * LAND_CELLS));
        assert!(batch.chunks.chunks(2).all(|key| (key[0] - 40).abs() <= 35));
    }
}
