//! First half of meshing: the visible faces of a section, with the shading and light of their corners.
//!
//! The second half (`sectionMesher.ts`) knows the block models and makes triangles of it.

use crate::column_store::SNAPSHOT_SIZE;

// Traits of a block state, one byte with these bits: see `BlockTrait` in `blockTraits.ts`.
const INVISIBLE: u8 = 1;
const TRANSPARENT: u8 = 2;
const SHADES_CORNERS: u8 = 4;
const JOINS_ITS_LIKE: u8 = 8;
const OCCLUDING: u8 = 16;

/// What meshing needs to know about each block state.
pub struct BlockTraits(Box<[u8; 1 << 16]>);

impl BlockTraits {
    /// `None` when there is not one byte for each of the 65536 states.
    pub fn new(traits: Vec<u8>) -> Option<Self> {
        traits.into_boxed_slice().try_into().ok().map(Self)
    }

    fn has(&self, state: u16, traits: u8) -> bool {
        self.0[state as usize] & traits != 0
    }

    /// Whether `state` hides the face of `block` it touches.
    fn hides_face(&self, block: u16, state: u16) -> bool {
        (self.has(state, OCCLUDING) && !self.has(block, TRANSPARENT)) || (state == block && self.has(block, JOINS_ITS_LIKE))
    }
}

/// The light of the cell in front of a face, or the average around each corner of it.
#[derive(Clone, Copy, PartialEq)]
pub enum FaceLight {
    /// Full sky light everywhere.
    Off,
    Flat,
    Smooth,
}

type Offset = [i32; 3];

struct Face {
    direction: Offset,
    /// Of the block, in the order of the vertices.
    corners: [Offset; 4],
}

/// Up, down, east, west, south, north.
const FACES: [Face; 6] = [
    Face { direction: [0, 1, 0], corners: [[0, 1, 1], [1, 1, 1], [0, 1, 0], [1, 1, 0]] },
    Face { direction: [0, -1, 0], corners: [[1, 0, 1], [0, 0, 1], [1, 0, 0], [0, 0, 0]] },
    Face { direction: [1, 0, 0], corners: [[1, 1, 1], [1, 0, 1], [1, 1, 0], [1, 0, 0]] },
    Face { direction: [-1, 0, 0], corners: [[0, 1, 0], [0, 0, 0], [0, 1, 1], [0, 0, 1]] },
    Face { direction: [0, 0, 1], corners: [[0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]] },
    Face { direction: [0, 0, -1], corners: [[1, 0, 0], [0, 0, 0], [1, 1, 0], [0, 1, 0]] },
];

const fn step([x, y, z]: Offset) -> isize {
    x as isize + (z as isize + y as isize * SNAPSHOT_SIZE as isize) * SNAPSHOT_SIZE as isize
}

/// The cells in front of a face that meet in one of its corners, as steps in a snapshot: beside the face in both directions, and diagonal.
struct Corner {
    sides: [isize; 2],
    diagonal: isize,
}

const fn corner_of(face: &Face, corner: Offset) -> Corner {
    let mut sides = [0; 2];
    let mut found = 0;
    let mut axis = 0;
    while axis < 3 {
        if face.direction[axis] == 0 {
            let mut side = face.direction;
            side[axis] = corner[axis] * 2 - 1;
            sides[found] = step(side);
            found += 1;
        }
        axis += 1;
    }
    Corner { sides, diagonal: sides[0] + sides[1] - step(face.direction) }
}

const fn corners_of(face: &Face) -> [Corner; 4] {
    let [a, b, c, d] = face.corners;
    [corner_of(face, a), corner_of(face, b), corner_of(face, c), corner_of(face, d)]
}

const CORNERS: [[Corner; 4]; 6] =
    [corners_of(&FACES[0]), corners_of(&FACES[1]), corners_of(&FACES[2]), corners_of(&FACES[3]), corners_of(&FACES[4]), corners_of(&FACES[5])];

/// All light is drawn 2 levels brighter than it is, so that nothing is black.
fn brightened(light: u8) -> u8 {
    (light + 2).min(15)
}

/// First bit of the visible faces in the first word of a block, the cell is below.
const VISIBLE_SHIFT: u32 = 13;

/// `states` and `light` as in a `Snapshot`, the result depends on nothing but the arguments.
///
/// For every block with something to see: its cell in the snapshot and a bit per visible face (from `VISIBLE_SHIFT`), then three words for
/// each of these faces, in the order of `FACES`. A word has 8 bits per corner (but 2 for the shading):
/// - shading, 0 (dark) to 3
/// - block light, 0 to 60: the sum of the four cells around the corner
/// - sky light, the same
pub fn visible_faces(states: &[u16], light: &[u8], traits: &BlockTraits, face_light: FaceLight) -> Vec<u32> {
    let mut words = Vec::new();
    for y in 0..16 {
        for z in 0..16 {
            for x in 0..16 {
                let cell = step([x + 1, y + 1, z + 1]);
                if !traits.has(states[cell as usize], INVISIBLE) {
                    add_block(&mut words, states, light, traits, face_light, cell);
                }
            }
        }
    }
    words
}

fn add_block(words: &mut Vec<u32>, states: &[u16], light: &[u8], traits: &BlockTraits, face_light: FaceLight, cell: isize) {
    let state = states[cell as usize];
    let darkens = |cell: isize| traits.has(states[cell as usize], SHADES_CORNERS);
    let start = words.len();
    words.push(cell as u32);
    for (index, (face, corners)) in FACES.iter().zip(&CORNERS).enumerate() {
        let front = cell + step(face.direction);
        if traits.hides_face(state, states[front as usize]) {
            continue;
        }
        words[start] |= 1 << (VISIBLE_SHIFT + index as u32);
        let shading = corners.each_ref().map(|corner| match corner.sides.map(|side| darkens(cell + side)) {
            [true, true] => 0,
            sides => 3 - sides.into_iter().chain([darkens(cell + corner.diagonal)]).map(u8::from).sum::<u8>(),
        });
        words.push(shading.iter().rev().fold(0, |word, &corner| word << 2 | u32::from(corner)));
        let light_of = |shift: u8| {
            let at = |cell: isize| brightened(light[cell as usize] >> shift & 15);
            corners.each_ref().map(|corner| at(front) + at(cell + corner.sides[0]) + at(cell + corner.sides[1]) + at(cell + corner.diagonal))
        };
        let flat = |shift: u8| [brightened(light[front as usize] >> shift & 15) * 4; 4];
        let [block, sky] = match face_light {
            FaceLight::Off => [[0; 4], [60; 4]],
            FaceLight::Flat => [flat(0), flat(4)],
            FaceLight::Smooth => [light_of(0), light_of(4)],
        };
        words.extend([u32::from_le_bytes(block), u32::from_le_bytes(sky)]);
    }
    if words.len() == start + 1 {
        words.pop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::column_store::SNAPSHOT_VOLUME;

    const STONE: u16 = 1;
    const GLASS: u16 = 2;
    const LEAVES: u16 = 3;
    const BARRIER: u16 = 4;
    const GLOWSTONE: u16 = 5;

    fn traits() -> BlockTraits {
        let mut traits = vec![0; 1 << 16];
        traits[0] = INVISIBLE | TRANSPARENT;
        traits[STONE as usize] = OCCLUDING | SHADES_CORNERS;
        traits[GLASS as usize] = TRANSPARENT | JOINS_ITS_LIKE;
        traits[LEAVES as usize] = TRANSPARENT;
        traits[BARRIER as usize] = INVISIBLE;
        traits[GLOWSTONE as usize] = OCCLUDING;
        BlockTraits::new(traits).unwrap()
    }

    fn index(x: i32, y: i32, z: i32) -> usize {
        step([x + 1, y + 1, z + 1]) as usize
    }

    const OPEN_SKY: [u8; SNAPSHOT_VOLUME] = [15 << 4; SNAPSHOT_VOLUME];

    /// Coordinates in the section, -1 and 16 are its neighbours.
    fn states(blocks: &[([i32; 3], u16)]) -> [u16; SNAPSHOT_VOLUME] {
        let mut states = [0; SNAPSHOT_VOLUME];
        for &([x, y, z], state) in blocks {
            states[index(x, y, z)] = state;
        }
        states
    }

    /// One entry per corner in the lists.
    #[derive(Debug, PartialEq)]
    struct Face {
        shading: [u32; 4],
        block_light: [u8; 4],
        sky_light: [u8; 4],
    }

    struct Block {
        position: [i32; 3],
        visible: u8,
        faces: Vec<Face>,
    }

    fn mesh_with(states: &[u16], light: &[u8], face_light: FaceLight) -> Vec<Block> {
        let mut words = visible_faces(states, light, &traits(), face_light).into_iter();
        let mut blocks = Vec::new();
        while let Some(first) = words.next() {
            let cell = (first & 0x1fff) as i32;
            let visible = (first >> VISIBLE_SHIFT) as u8;
            let faces = (0..visible.count_ones()).map(|_| {
                let [shading, block, sky] = [(); 3].map(|()| words.next().unwrap());
                Face { shading: [0, 2, 4, 6].map(|shift| shading >> shift & 3), block_light: block.to_le_bytes(), sky_light: sky.to_le_bytes() }
            });
            blocks.push(Block { position: [cell % 18 - 1, cell / 324 - 1, cell / 18 % 18 - 1], visible, faces: faces.collect() });
        }
        blocks
    }

    fn mesh(blocks: &[([i32; 3], u16)]) -> Vec<Block> {
        mesh_with(&states(blocks), &OPEN_SKY, FaceLight::Smooth)
    }

    /// Of the only block that is drawn.
    fn mask(blocks: &[([i32; 3], u16)]) -> u8 {
        let faces = mesh(blocks);
        assert_eq!(faces.len(), 1);
        faces[0].visible
    }

    const UP: u8 = 1;
    const EAST: u8 = 4;
    const ALL: u8 = 63;

    #[test]
    fn a_lone_block_shows_all_faces() {
        let blocks = mesh(&[([1, 2, 3], STONE)]);
        assert_eq!(blocks.len(), 1);
        assert_eq!((blocks[0].position, blocks[0].visible, blocks[0].faces.len()), ([1, 2, 3], ALL, 6));
        // darkness counts as 2
        let bright = Face { shading: [3; 4], block_light: [8; 4], sky_light: [60; 4] };
        assert!(blocks[0].faces.iter().all(|face| *face == bright), "{:?}", blocks[0].faces);
    }

    #[test]
    fn faces_are_hidden_by_what_nobody_can_look_through() {
        // the neighbour is outside of the section and not drawn itself
        let beside = |block, neighbour| mask(&[([15, 5, 5], block), ([16, 5, 5], neighbour)]);
        assert_eq!(beside(STONE, STONE), ALL - EAST);
        assert_eq!(beside(STONE, GLASS), ALL);
        assert_eq!(beside(STONE, LEAVES), ALL);
        assert_eq!(beside(STONE, BARRIER), ALL);
        assert_eq!(beside(GLASS, GLASS), ALL - EAST);
        assert_eq!(beside(LEAVES, LEAVES), ALL);
        assert_eq!(beside(GLASS, LEAVES), ALL);
        assert_eq!(beside(GLASS, STONE), ALL);
    }

    #[test]
    fn invisible_and_enclosed_blocks_are_left_out() {
        assert!(mesh(&[([5, 5, 5], BARRIER)]).is_empty());
        let around = FACES.map(|face| (face.direction.map(|offset| offset + 5), STONE));
        let faces = mesh(&[&around[..], &[([5, 5, 5], STONE)]].concat());
        assert_eq!(faces.len(), 6);
        assert!(faces.iter().all(|block| block.position != [5, 5, 5]));
    }

    #[test]
    fn corners_are_darkened_by_the_blocks_they_touch() {
        // corners of the upper face: south west, south east, north west, north east
        let up = |above: &[([i32; 3], u16)]| {
            let blocks = mesh(&[&[([5, 0, 5], STONE)], above].concat());
            let block = blocks.iter().find(|block| block.position == [5, 0, 5]).unwrap();
            assert_eq!(block.visible & UP, UP);
            block.faces[0].shading
        };
        let (west, south, south_west) = ([4, 1, 5], [5, 1, 6], [4, 1, 6]);
        assert_eq!(up(&[(west, STONE)]), [2, 3, 2, 3]);
        assert_eq!(up(&[(south, STONE)]), [2, 2, 3, 3]);
        assert_eq!(up(&[(south_west, STONE)]), [2, 3, 3, 3]);
        assert_eq!(up(&[(west, STONE), (south_west, STONE)]), [1, 3, 2, 3]);
        // both sides: as dark as it gets, whatever is behind them
        assert_eq!(up(&[(west, STONE), (south, STONE)]), [0, 2, 2, 3]);
        assert_eq!(up(&[(west, GLOWSTONE), (south, GLASS)]), [3; 4]);
    }

    #[test]
    fn light_comes_from_the_cells_in_front_of_the_face() {
        let mut light = OPEN_SKY;
        for ([x, y, z], value) in [([5, 1, 5], 9), ([4, 1, 5], 5), ([5, 1, 6], 1), ([4, 1, 6], 14 << 4 | 14)] {
            light[index(x, y, z)] = value;
        }
        let up = |face_light| {
            let blocks = mesh_with(&states(&[([5, 0, 5], STONE)]), &light, face_light);
            (blocks[0].faces[0].block_light, blocks[0].faces[0].sky_light)
        };
        assert_eq!(up(FaceLight::Off), ([0; 4], [60; 4]));
        assert_eq!(up(FaceLight::Flat), ([44; 4], [8; 4]));
        // south west: 11 + 7 + 3 + 15 of block light, the others miss some of the four cells
        assert_eq!(up(FaceLight::Smooth), ([36, 18, 22, 17], [21, 34, 34, 47]));
    }
}
