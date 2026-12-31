//! The `World` and the snapshot mesher for JavaScript.
//!
//! The world worker keeps one `WasmWorld`. A snapshot leaves it as plain typed arrays, so it can be transferred
//! to any mesh worker, which finds the visible faces in it with `WasmMesher` and keeps nothing.

use wasm_bindgen::prelude::*;

use crate::column_dump::parse_column;
use crate::block_traits::BlockTraits;
use crate::column_store::{Channel, SectionData, ServerLight, Snapshot, SNAPSHOT_VOLUME};
use crate::faces::{visible_faces, FaceLight};
use crate::land::LandBatch;
use crate::light_solver::LightTables;
use crate::world::{Group, Job, Work, World, WorldOptions};

fn error(message: impl std::fmt::Display) -> JsError {
    JsError::new(&message.to_string())
}

fn block_traits(traits: Vec<u8>) -> Result<BlockTraits, JsError> {
    BlockTraits::new(traits).ok_or_else(|| error("there have to be the traits of 65536 block states"))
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
    group: Group,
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

    /// Sections with the same group have to be shown in the same frame. 0: no group.
    #[wasm_bindgen(getter)]
    pub fn group(&self) -> u32 {
        self.group.id
    }

    #[wasm_bindgen(getter, js_name = groupSize)]
    pub fn group_size(&self) -> u32 {
        self.group.size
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

    /// 18² entries or none, see `Snapshot::water_below`.
    #[wasm_bindgen(getter, js_name = waterBelow)]
    pub fn water_below(&self) -> Vec<u8> {
        self.snapshot.water_below.clone()
    }

    #[wasm_bindgen(getter, js_name = missingColumns)]
    pub fn missing_columns(&self) -> u32 {
        self.snapshot.missing_columns
    }
}

/// What some chunks look like from far away, 256 entries for each of them, x + z * 16. See `ChunkLand`.
#[wasm_bindgen]
pub struct WasmLandBatch {
    batch: LandBatch,
}

/// Each array can be taken once.
#[wasm_bindgen]
impl WasmLandBatch {
    /// cx, cz, cx, ...
    #[wasm_bindgen(js_name = takeChunks)]
    pub fn take_chunks(&mut self) -> Vec<i32> {
        std::mem::take(&mut self.batch.chunks)
    }

    #[wasm_bindgen(js_name = takeStates)]
    pub fn take_states(&mut self) -> Vec<u16> {
        std::mem::take(&mut self.batch.states)
    }

    #[wasm_bindgen(js_name = takeBiomes)]
    pub fn take_biomes(&mut self) -> Vec<u16> {
        std::mem::take(&mut self.batch.biomes)
    }

    #[wasm_bindgen(js_name = takeCrownStates)]
    pub fn take_crown_states(&mut self) -> Vec<u16> {
        std::mem::take(&mut self.batch.crown_states)
    }

    #[wasm_bindgen(js_name = takeCrownTops)]
    pub fn take_crown_tops(&mut self) -> Vec<i16> {
        std::mem::take(&mut self.batch.crown_tops)
    }

    #[wasm_bindgen(js_name = takeCrownLows)]
    pub fn take_crown_lows(&mut self) -> Vec<i16> {
        std::mem::take(&mut self.batch.crown_lows)
    }

    #[wasm_bindgen(js_name = takeCrownLight)]
    pub fn take_crown_light(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.batch.crown_light)
    }

    /// World y above the highest block, -32768 where there is none.
    #[wasm_bindgen(js_name = takeTops)]
    pub fn take_tops(&mut self) -> Vec<i16> {
        std::mem::take(&mut self.batch.tops)
    }

    /// Block light in the low half, sky light in the high half.
    #[wasm_bindgen(js_name = takeLight)]
    pub fn take_light(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.batch.light)
    }
}

#[wasm_bindgen]
impl WasmWorld {
    /// `emission`, `light_block`, `faces`: the light tables of the version (lightTablesRuntime.ts), empty when there are none: then
    /// light only comes from the server. `traits`: of every block state, see `getBlockTraits`.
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
        traits: Vec<u8>,
    ) -> Result<WasmWorld, JsError> {
        if world_min_y % 16 != 0 || world_height % 16 != 0 || world_height <= 0 {
            return Err(error(format!("world from {world_min_y}, {world_height} high: only whole sections are possible")));
        }
        if emission.len() != light_block.len() || emission.len() != faces.len() {
            return Err(error(format!("light tables of different length: {}, {}, {}", emission.len(), light_block.len(), faces.len())));
        }
        let options = WorldOptions { use_server_light, light_has_own_packets, ..WorldOptions::new(world_min_y, world_height, has_sky_light) };
        let tables = (!emission.is_empty()).then(|| LightTables::new(emission, light_block, faces));
        Ok(Self { world: World::new(options, tables, block_traits(traits)?) })
    }

    /// A column of any version, made by `packColumn`, see column_dump.rs.
    #[wasm_bindgen(js_name = loadColumn)]
    pub fn load_column(&mut self, cx: i32, cz: i32, words: &[u32], now: f64) -> Result<(), JsError> {
        let (sections, light) = self.parse(cx, cz, words)?;
        self.world.load_column((cx, cz), sections, light, now);
        Ok(())
    }

    /// The same for a chunk beyond the render distance: only what it looks like from far away is kept.
    #[wasm_bindgen(js_name = seeColumn)]
    pub fn see_column(&mut self, cx: i32, cz: i32, words: &[u32]) -> Result<(), JsError> {
        let (sections, light) = self.parse(cx, cz, words)?;
        self.world.see_column((cx, cz), sections, light);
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

    /// Section y (blocks / 16) below which nothing is meshed.
    #[wasm_bindgen(js_name = setLowestSection)]
    pub fn set_lowest_section(&mut self, sy: i32) {
        self.world.lowest_section = sy;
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
        self.world.next_job(now).map(|Job { snapshot, group }| WorldSnapshot { snapshot, group })
    }

    /// Sections without anything to draw since the last call: sx, sy, sz, revision, group, group size, sx, ...
    #[wasm_bindgen(js_name = takeEmpty)]
    pub fn take_empty(&mut self) -> Vec<i32> {
        let six = |empty: crate::world::Empty| {
            let (sx, sy, sz) = empty.key;
            [sx, sy, sz, empty.revision as i32, empty.group.id as i32, empty.group.size as i32]
        };
        self.world.take_empty().into_iter().flat_map(six).collect()
    }

    /// The mesh of the section was lost, it gets a new job.
    #[wasm_bindgen(js_name = meshAgain)]
    pub fn mesh_again(&mut self, sx: i32, sy: i32, sz: i32) {
        self.world.mesh_again(Some((sx, sy, sz)));
    }

    /// Other block models or mesher settings: all sections get a new job.
    #[wasm_bindgen(js_name = meshAllAgain)]
    pub fn mesh_all_again(&mut self) {
        self.world.mesh_again(None);
    }

    /// On: keeps what every chunk looks like from far away, also after it was unloaded. Off: forgets it.
    #[wasm_bindgen(js_name = setLand)]
    pub fn set_land(&mut self, on: bool) {
        self.world.set_land(on);
    }

    /// The page wants the land of these chunks (cx, cz, cx, ...). Returns the ones that are not known.
    #[wasm_bindgen(js_name = requestLand)]
    pub fn request_land(&mut self, chunks: &[i32]) -> Vec<i32> {
        let unknown = self.world.request_land(chunks.chunks_exact(2).map(|key| (key[0], key[1])));
        unknown.into_iter().flat_map(|(cx, cz)| [cx, cz]).collect()
    }

    #[wasm_bindgen(js_name = knowsLand)]
    pub fn knows_land(&self, cx: i32, cz: i32) -> bool {
        self.world.land().is_some_and(|land| land.knows((cx, cz)))
    }

    /// Land of up to `limit` chunks that is new or was asked for, nearest first.
    #[wasm_bindgen(js_name = takeLand)]
    pub fn take_land(&mut self, limit: usize) -> Option<WasmLandBatch> {
        self.world.take_land(limit).map(|batch| WasmLandBatch { batch })
    }

    /// World y of the highest visible block per block column, x + z * 16, -32768 where there is none.
    pub fn heightmap(&self, cx: i32, cz: i32) -> Option<Vec<i16>> {
        self.world.heightmap((cx, cz))
    }

    /// 4096 blocks, x + z * 16 + y * 256.
    #[wasm_bindgen(js_name = sectionStates)]
    pub fn section_states(&self, sx: i32, sy: i32, sz: i32) -> Option<Vec<u16>> {
        self.world.store().blocks((sx, sy, sz)).map(|blocks| blocks.unpack().to_vec())
    }

    /// The same order, block light in the low half, sky light in the high half. One entry when all are equal.
    #[wasm_bindgen(js_name = sectionLight)]
    pub fn section_light(&self, sx: i32, sy: i32, sz: i32) -> Option<Vec<u8>> {
        self.world.store().section_light((sx, sy, sz))
    }

    /// Section coordinates (blocks / 16). Undefined when the section is not loaded.
    pub fn snapshot(&self, sx: i32, sy: i32, sz: i32) -> Option<WorldSnapshot> {
        self.world.store().snapshot((sx, sy, sz)).map(|snapshot| WorldSnapshot { snapshot, group: Group::default() })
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
        self.world.store().memory_bytes() + self.world.land().map_or(0, |land| land.memory_bytes())
    }

    /// For F3: loaded columns, lit by the server, calculated, waited for the server's light in vain, changed blocks relit,
    /// mesh jobs given out, sections without anything to draw, sections waiting for a job, chunks of known land.
    pub fn stats(&self) -> Vec<u32> {
        let (stats, store) = (&self.world.stats, self.world.store());
        let land = self.world.land().map_or(0, |land| land.chunk_count());
        let (lit, gave_up) = (stats.columns_lit_by_server, stats.light_gave_up);
        vec![store.column_count() as u32, lit, stats.columns_calculated, gave_up, stats.edits_relit, stats.jobs, stats.empty_sections, store.dirty_count() as u32, land as u32]
    }
}

impl WasmWorld {
    fn parse(&self, cx: i32, cz: i32, words: &[u32]) -> Result<(Vec<SectionData>, Option<ServerLight>), JsError> {
        parse_column(words, self.world.store().section_count()).map_err(|reason| error(format!("column {cx},{cz}: {reason}")))
    }
}

/// Makes the visible faces of snapshots. Knows the block states of one version and keeps nothing of the world.
#[wasm_bindgen]
pub struct WasmMesher {
    traits: BlockTraits,
}

#[wasm_bindgen]
impl WasmMesher {
    /// The traits of every block state, see `getBlockTraits`.
    #[wasm_bindgen(constructor)]
    pub fn new(traits: Vec<u8>) -> Result<Self, JsError> {
        Ok(Self { traits: block_traits(traits)? })
    }

    /// See `visible_faces`. `states` and `light` of a snapshot.
    pub fn faces(&self, states: &[u16], light: &[u8], lighting: bool, smooth: bool) -> Result<Vec<u32>, JsError> {
        if states.len() != SNAPSHOT_VOLUME || light.len() != SNAPSHOT_VOLUME {
            return Err(error(format!("a snapshot has {SNAPSHOT_VOLUME} blocks, got {} and {} of light", states.len(), light.len())));
        }
        let face_light = match (lighting, smooth) {
            (false, _) => FaceLight::Off,
            (true, false) => FaceLight::Flat,
            (true, true) => FaceLight::Smooth,
        };
        Ok(visible_faces(states, light, &self.traits, face_light))
    }
}
