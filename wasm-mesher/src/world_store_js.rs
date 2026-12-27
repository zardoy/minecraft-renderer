//! The `ColumnStore` and the snapshot mesher for JavaScript.
//!
//! The world worker keeps one `WorldStore`. A snapshot leaves it as plain typed arrays, so it can be transferred
//! to any mesh worker, which turns it into geometry with `meshSnapshot` and keeps nothing.

use wasm_bindgen::prelude::*;

use crate::chunk_parser_common::BLOCK_SECTION_VOLUME;
use crate::column_store::{Biomes, Blocks, Channel, ColumnStore, Light, SectionData, Snapshot, SNAPSHOT_VOLUME};
use crate::mesher::{generate_from_snapshot, BlockLists};
use crate::parser_v16_v17::{parse_chunk_sections_v16_v17_sections, parse_update_light_v17_sections};
use crate::parser_v18plus::{parse_map_chunk_v18plus_sections, McVersionFlags};

fn error(message: impl std::fmt::Display) -> JsError {
    JsError::new(&message.to_string())
}

#[wasm_bindgen]
pub struct WorldStore {
    store: ColumnStore,
}

/// One mesh job. The arrays are copies, reading a property twice copies twice.
#[wasm_bindgen]
pub struct WorldSnapshot {
    snapshot: Snapshot,
}

#[wasm_bindgen]
impl WorldSnapshot {
    #[wasm_bindgen(getter)]
    pub fn revision(&self) -> u32 {
        self.snapshot.revision
    }

    /// 18³ block states, x + z * 18 + y * 324, starting one block before the section.
    #[wasm_bindgen(getter)]
    pub fn states(&self) -> Vec<u16> {
        self.snapshot.states.clone()
    }

    /// The same cells: block light in the low half, sky light in the high half.
    #[wasm_bindgen(getter)]
    pub fn light(&self) -> Vec<u8> {
        self.snapshot.light.clone()
    }

    /// 1, 64 or 256 entries, see `Snapshot::biomes`.
    #[wasm_bindgen(getter)]
    pub fn biomes(&self) -> Vec<u16> {
        self.snapshot.biomes.clone()
    }

    #[wasm_bindgen(getter, js_name = missingColumns)]
    pub fn missing_columns(&self) -> u32 {
        self.snapshot.missing_columns
    }

    #[wasm_bindgen(getter, js_name = missingBlockLight)]
    pub fn missing_block_light(&self) -> u32 {
        self.snapshot.missing_block_light
    }

    #[wasm_bindgen(getter, js_name = missingSkyLight)]
    pub fn missing_sky_light(&self) -> u32 {
        self.snapshot.missing_sky_light
    }
}

#[wasm_bindgen]
impl WorldStore {
    #[wasm_bindgen(constructor)]
    pub fn new(world_min_y: i32, world_height: i32, has_sky_light: bool) -> Result<WorldStore, JsError> {
        if world_min_y % 16 != 0 || world_height % 16 != 0 || world_height <= 0 {
            return Err(error(format!("world from {world_min_y}, {world_height} high: only whole sections are possible")));
        }
        Ok(Self { store: ColumnStore::new(world_min_y, world_height, has_sky_light) })
    }

    /// 1.18+: the raw `map_chunk` packet, light included. Returns the chunk coordinates.
    #[wasm_bindgen(js_name = loadMapChunkV18Plus)]
    pub fn load_map_chunk_v18plus(&mut self, packet: &[u8], protocol: i32, block_bits: u8, biome_bits: u8) -> Result<Vec<i32>, JsError> {
        let flags = McVersionFlags::for_protocol(protocol);
        let chunk = parse_map_chunk_v18plus_sections(packet, self.store.section_count(), block_bits, biome_bits, flags).map_err(error)?;
        self.store.set_column(chunk.x, chunk.z, chunk.sections);
        Ok(vec![chunk.x, chunk.z])
    }

    /// 1.16 and 1.17: the section data of `map_chunk`. Light that is already known for the column is kept.
    #[wasm_bindgen(js_name = loadSectionsV16V17)]
    pub fn load_sections_v16_v17(&mut self, cx: i32, cz: i32, chunk_data: &[u8], bit_map: &[u32], block_bits: u8, biomes: Option<Vec<i32>>) -> Result<(), JsError> {
        let mut sections =
            parse_chunk_sections_v16_v17_sections(chunk_data, bit_map, self.store.section_count(), block_bits, biomes.as_deref(), 1).map_err(error)?;
        self.store.keep_light(cx, cz, &mut sections);
        self.store.set_column(cx, cz, sections);
        Ok(())
    }

    /// 1.16 and 1.17: the raw `update_light` packet. False when the column is not loaded, the caller has to keep the packet then.
    #[wasm_bindgen(js_name = updateLightV17)]
    pub fn update_light_v17(&mut self, packet: &[u8]) -> Result<bool, JsError> {
        let light = parse_update_light_v17_sections(packet, self.store.section_count()).map_err(error)?;
        if !self.store.has_column(light.x, light.z) {
            return Ok(false);
        }
        for (channel, sections) in [(Channel::Block, light.block_light), (Channel::Sky, light.sky_light)] {
            for (index, section) in sections.into_iter().enumerate() {
                if section.is_some() {
                    self.store.set_section_light((light.x, self.store.min_section() + index as i32, light.z), channel, section);
                }
            }
        }
        Ok(true)
    }

    /// All other sources: one entry per block, x + z * 16 + y * 256 from the bottom of the world.
    /// Empty light arrays: the light is not known.
    #[wasm_bindgen(js_name = loadColumn)]
    pub fn load_column(&mut self, cx: i32, cz: i32, states: &[u16], biomes: &[u8], block_light: &[u8], sky_light: &[u8]) -> Result<(), JsError> {
        let blocks = self.store.section_count() * BLOCK_SECTION_VOLUME;
        let light_fits = |light: &[u8]| light.is_empty() || light.len() == blocks;
        if states.len() != blocks || biomes.len() != blocks || !light_fits(block_light) || !light_fits(sky_light) {
            return Err(error(format!("column {cx},{cz}: {blocks} blocks expected, got {} and {} biomes", states.len(), biomes.len())));
        }
        let light_of = |light: &[u8], start: usize| {
            light.get(start..start + BLOCK_SECTION_VOLUME).and_then(|cells| {
                let packed: Vec<u8> = cells.chunks_exact(2).map(|pair| (pair[0] & 15) | (pair[1] << 4)).collect();
                Light::from_packed(&packed)
            })
        };
        let mut sections: Vec<SectionData> = Vec::with_capacity(self.store.section_count());
        for start in (0..blocks).step_by(BLOCK_SECTION_VOLUME) {
            let mut section_biomes = Biomes::from_blocks(&biomes[start..start + BLOCK_SECTION_VOLUME]);
            if let Some(below) = sections.last().filter(|below| below.biomes == section_biomes) {
                section_biomes = below.biomes.clone(); // shares the memory
            }
            sections.push(SectionData {
                blocks: Blocks::from_states(&states[start..start + BLOCK_SECTION_VOLUME]),
                biomes: section_biomes,
                block_light: light_of(block_light, start),
                sky_light: light_of(sky_light, start),
            });
        }
        self.store.set_column(cx, cz, sections);
        Ok(())
    }

    #[wasm_bindgen(js_name = unloadColumn)]
    pub fn unload_column(&mut self, cx: i32, cz: i32) -> bool {
        self.store.remove_column(cx, cz)
    }

    /// The state that was there, -1 when the place is not loaded.
    #[wasm_bindgen(js_name = setBlock)]
    pub fn set_block(&mut self, x: i32, y: i32, z: i32, state: u16) -> i32 {
        self.store.set_block(x, y, z, state).map_or(-1, i32::from)
    }

    /// Section coordinates (blocks / 16). Undefined when the section is not loaded.
    pub fn snapshot(&self, sx: i32, sy: i32, sz: i32) -> Option<WorldSnapshot> {
        self.store.snapshot((sx, sy, sz)).map(|snapshot| WorldSnapshot { snapshot })
    }

    /// 0 when the section is not loaded.
    pub fn revision(&self, sx: i32, sy: i32, sz: i32) -> u32 {
        self.store.revision((sx, sy, sz)).unwrap_or(0)
    }

    /// Sections whose surroundings changed since they were taken with `takeDirty`: sx, sy, sz, sx, ...
    #[wasm_bindgen(js_name = dirtySections)]
    pub fn dirty_sections(&self) -> Vec<i32> {
        self.store.dirty_sections().flat_map(|(sx, sy, sz)| [sx, sy, sz]).collect()
    }

    #[wasm_bindgen(js_name = takeDirty)]
    pub fn take_dirty(&mut self, sx: i32, sy: i32, sz: i32) -> bool {
        self.store.take_dirty((sx, sy, sz))
    }

    #[wasm_bindgen(getter, js_name = memoryBytes)]
    pub fn memory_bytes(&self) -> usize {
        self.store.memory_bytes()
    }
}

/// Faces of a section from a snapshot, the same result type as `generate_geometry`.
#[wasm_bindgen(js_name = meshSnapshot)]
pub fn mesh_snapshot(
    sx: i32,
    sy: i32,
    sz: i32,
    states: Vec<u16>,
    light: Vec<u8>,
    invisible_blocks: &[u16],
    transparent_blocks: &[u16],
    no_ao_blocks: &[u16],
    cull_identical_blocks: &[u16],
    occluding_blocks: &[u16],
    enable_lighting: bool,
    smooth_lighting: bool,
) -> Result<JsValue, JsError> {
    if states.len() != SNAPSHOT_VOLUME || light.len() != SNAPSHOT_VOLUME {
        return Err(error(format!("a snapshot has {SNAPSHOT_VOLUME} blocks, got {} and {} of light", states.len(), light.len())));
    }
    let snapshot = Snapshot { key: (sx, sy, sz), revision: 0, states, light, biomes: Vec::new(), missing_columns: 0, missing_block_light: 0, missing_sky_light: 0 };
    let lists = BlockLists {
        invisible: invisible_blocks,
        transparent: transparent_blocks,
        no_ao: no_ao_blocks,
        cull_identical: cull_identical_blocks,
        occluding: occluding_blocks,
    };
    serde_wasm_bindgen::to_value(&generate_from_snapshot(&snapshot, lists, enable_lighting, smooth_lighting)).map_err(error)
}
