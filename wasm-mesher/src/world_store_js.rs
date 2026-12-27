//! The `World` and the snapshot mesher for JavaScript.
//!
//! The world worker keeps one `WasmWorld`. A snapshot leaves it as plain typed arrays, so it can be transferred
//! to any mesh worker, which turns it into geometry with `meshSnapshot` and keeps nothing.

use wasm_bindgen::prelude::*;

use crate::chunk_parser_common::BLOCK_SECTION_VOLUME;
use crate::column_store::{Biomes, Blocks, Channel, Light, SectionData, ServerLight, Snapshot, SNAPSHOT_VOLUME};
use crate::light_solver::LightTables;
use crate::mesher::{generate_from_snapshot, BlockLists};
use crate::parser_v16_v17::{parse_chunk_sections_v16_v17_sections, parse_update_light_v17_sections};
use crate::parser_v18plus::{parse_map_chunk_v18plus_sections, McVersionFlags};
use crate::world::{Work, World, WorldOptions};

fn error(message: impl std::fmt::Display) -> JsError {
    JsError::new(&message.to_string())
}

/// The only copy of the world in the renderer: blocks, light and biomes, and what has to be meshed next.
#[wasm_bindgen]
pub struct WasmWorld {
    world: World,
}

/// One mesh job. The arrays are copies, reading a property twice copies twice.
#[wasm_bindgen]
pub struct WorldSnapshot {
    snapshot: Snapshot,
}

#[wasm_bindgen]
impl WorldSnapshot {
    /// Section coordinates (blocks / 16).
    #[wasm_bindgen(getter)]
    pub fn sx(&self) -> i32 {
        self.snapshot.key.0
    }

    #[wasm_bindgen(getter)]
    pub fn sy(&self) -> i32 {
        self.snapshot.key.1
    }

    #[wasm_bindgen(getter)]
    pub fn sz(&self) -> i32 {
        self.snapshot.key.2
    }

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
impl WasmWorld {
    /// `emission`, `light_block`, `faces`: the light tables of the version (lightTablesRuntime.ts), empty when there are none: then
    /// light only comes from the server. `invisible_states`: block states that are never drawn, like air.
    /// `use_server_light`: off means all light is calculated here.
    /// `light_has_own_packets`: 1.14 to 1.17, a column without light waits for its light packet.
    #[wasm_bindgen(constructor)]
    pub fn new(
        world_min_y: i32,
        world_height: i32,
        has_sky_light: bool,
        use_server_light: bool,
        light_has_own_packets: bool,
        emission: &[u8],
        light_block: &[u8],
        faces: &[u32],
        invisible_states: &[u16],
    ) -> Result<WasmWorld, JsError> {
        if world_min_y % 16 != 0 || world_height % 16 != 0 || world_height <= 0 {
            return Err(error(format!("world from {world_min_y}, {world_height} high: only whole sections are possible")));
        }
        if emission.len() != light_block.len() || emission.len() != faces.len() {
            return Err(error(format!("light tables of different length: {}, {}, {}", emission.len(), light_block.len(), faces.len())));
        }
        let options = WorldOptions { use_server_light, light_has_own_packets, ..WorldOptions::new(world_min_y, world_height, has_sky_light) };
        let tables = (!emission.is_empty()).then(|| LightTables::new(emission, light_block, faces));
        Ok(Self { world: World::new(options, tables, invisible_states) })
    }

    /// 1.18+: the raw `map_chunk` packet, light included. Returns the chunk coordinates.
    #[wasm_bindgen(js_name = loadMapChunkV18Plus)]
    pub fn load_map_chunk_v18plus(&mut self, packet: &[u8], protocol: i32, block_bits: u8, biome_bits: u8, now: f64) -> Result<Vec<i32>, JsError> {
        let flags = McVersionFlags::for_protocol(protocol);
        let sections = self.world.store().section_count();
        let chunk = parse_map_chunk_v18plus_sections(packet, sections, block_bits, biome_bits, flags).map_err(error)?;
        self.world.load_column((chunk.x, chunk.z), chunk.sections, Some(chunk.light), now);
        Ok(vec![chunk.x, chunk.z])
    }

    /// 1.16 and 1.17: the section data of `map_chunk`. The light comes with `lightPacketV17`, before or after it.
    #[wasm_bindgen(js_name = loadSectionsV16V17)]
    pub fn load_sections_v16_v17(
        &mut self,
        cx: i32,
        cz: i32,
        chunk_data: &[u8],
        bit_map: &[u32],
        block_bits: u8,
        biomes: Option<Vec<i32>>,
        now: f64,
    ) -> Result<(), JsError> {
        let count = self.world.store().section_count();
        let sections = parse_chunk_sections_v16_v17_sections(chunk_data, bit_map, count, block_bits, biomes.as_deref(), 1).map_err(error)?;
        self.world.load_column((cx, cz), sections, None, now);
        Ok(())
    }

    /// 1.16 and 1.17: the raw `update_light` packet. The column does not have to be there yet.
    #[wasm_bindgen(js_name = lightPacketV17)]
    pub fn light_packet_v17(&mut self, packet: &[u8], now: f64) -> Result<(), JsError> {
        let packet = parse_update_light_v17_sections(packet, self.world.store().section_count()).map_err(error)?;
        self.world.server_light((packet.x, packet.z), packet.light, now);
        Ok(())
    }

    /// All other sources: one entry per block, x + z * 16 + y * 256 from the bottom of the world.
    /// Empty light arrays: the light is not known.
    #[wasm_bindgen(js_name = loadColumn)]
    pub fn load_column(&mut self, cx: i32, cz: i32, states: &[u16], biomes: &[u8], block_light: &[u8], sky_light: &[u8], now: f64) -> Result<(), JsError> {
        let blocks = self.world.store().section_count() * BLOCK_SECTION_VOLUME;
        let light_fits = |light: &[u8]| light.is_empty() || light.len() == blocks;
        if states.len() != blocks || biomes.len() != blocks || !light_fits(block_light) || !light_fits(sky_light) {
            return Err(error(format!("column {cx},{cz}: {blocks} blocks expected, got {} and {} biomes", states.len(), biomes.len())));
        }
        let light_of = |light: &[u8]| -> Vec<Option<Light>> {
            let pack = |cells: &[u8]| cells.chunks_exact(2).map(|pair| (pair[0] & 15) | (pair[1] << 4)).collect::<Vec<u8>>();
            light.chunks_exact(BLOCK_SECTION_VOLUME).map(|cells| Light::from_packed(&pack(cells))).collect()
        };
        let mut sections: Vec<SectionData> = Vec::with_capacity(self.world.store().section_count());
        for start in (0..blocks).step_by(BLOCK_SECTION_VOLUME) {
            let mut section_biomes = Biomes::from_blocks(&biomes[start..start + BLOCK_SECTION_VOLUME]);
            if let Some(below) = sections.last().filter(|below| below.biomes == section_biomes) {
                section_biomes = below.biomes.clone(); // shares the memory
            }
            sections.push(SectionData {
                blocks: Blocks::from_states(&states[start..start + BLOCK_SECTION_VOLUME]),
                biomes: section_biomes,
                block_light: None,
                sky_light: None,
            });
        }
        let known = !block_light.is_empty() || !sky_light.is_empty();
        let missing = || vec![None; self.world.store().section_count()];
        let or_missing = |light: &[u8]| if light.is_empty() { missing() } else { light_of(light) };
        let light = known.then(|| ServerLight { block: or_missing(block_light), sky: or_missing(sky_light), sky_above: None });
        self.world.load_column((cx, cz), sections, light, now);
        Ok(())
    }

    #[wasm_bindgen(js_name = unloadColumn)]
    pub fn unload_column(&mut self, cx: i32, cz: i32) {
        self.world.unload_column((cx, cz));
    }

    /// The state that was there, -1 when the place is not loaded. `urgent`: the player is waiting for it.
    #[wasm_bindgen(js_name = setBlock)]
    pub fn set_block(&mut self, x: i32, y: i32, z: i32, state: u16, urgent: bool) -> i32 {
        self.world.set_block(x, y, z, state, urgent).map_or(-1, i32::from)
    }

    /// Camera position in blocks and render distance in chunks.
    #[wasm_bindgen(js_name = setCamera)]
    pub fn set_camera(&mut self, x: f64, y: f64, z: f64, distance: i32) {
        self.world.set_camera(x, y, z, distance);
    }

    /// One piece of light work. 0: call again, more than 0: call again after this many milliseconds, -1: nothing left to do.
    pub fn work(&mut self, now: f64) -> f64 {
        match self.world.work(now) {
            Work::Done => 0.0,
            Work::WaitUntil(time) => (time - now).max(1.0),
            Work::Idle => -1.0,
        }
    }

    /// The next section to mesh.
    #[wasm_bindgen(js_name = nextJob)]
    pub fn next_job(&mut self, now: f64) -> Option<WorldSnapshot> {
        self.world.next_job(now).map(|snapshot| WorldSnapshot { snapshot })
    }

    /// Sections without anything to draw since the last call: sx, sy, sz, revision, sx, ...
    #[wasm_bindgen(js_name = takeEmpty)]
    pub fn take_empty(&mut self) -> Vec<i32> {
        self.world.take_empty().into_iter().flat_map(|((sx, sy, sz), revision)| [sx, sy, sz, revision as i32]).collect()
    }

    /// Section coordinates (blocks / 16). Undefined when the section is not loaded.
    pub fn snapshot(&self, sx: i32, sy: i32, sz: i32) -> Option<WorldSnapshot> {
        self.world.store().snapshot((sx, sy, sz)).map(|snapshot| WorldSnapshot { snapshot })
    }

    /// 0 when the section is not loaded.
    pub fn revision(&self, sx: i32, sy: i32, sz: i32) -> u32 {
        self.world.store().revision((sx, sy, sz)).unwrap_or(0)
    }

    /// Block light in the low half, sky light in the high half, -1 where it is not known.
    pub fn light(&self, x: i32, y: i32, z: i32) -> i32 {
        let light = |channel| self.world.store().light(x, y, z, channel);
        match (light(Channel::Block), light(Channel::Sky)) {
            (Some(block), sky) => block as i32 | (sky.unwrap_or(0) as i32) << 4,
            _ => -1,
        }
    }

    #[wasm_bindgen(getter, js_name = memoryBytes)]
    pub fn memory_bytes(&self) -> usize {
        self.world.store().memory_bytes()
    }

    /// For F3: loaded columns, lit by the server, calculated, waited for the server's light in vain, changed blocks relit,
    /// mesh jobs given out, sections without anything to draw, sections waiting for a job.
    pub fn stats(&self) -> Vec<u32> {
        let (stats, store) = (&self.world.stats, self.world.store());
        let (lit, gave_up) = (stats.columns_lit_by_server, stats.light_gave_up);
        vec![store.column_count() as u32, lit, stats.columns_calculated, gave_up, stats.edits_relit, stats.jobs, stats.empty_sections, store.dirty_count() as u32]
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
