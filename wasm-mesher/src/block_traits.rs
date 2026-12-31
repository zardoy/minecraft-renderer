//! What has to be known about each block state. The table is made by `blockTraits.ts`.

// One byte per state with these bits, see `BlockTrait` in `blockTraits.ts`.
pub const INVISIBLE: u8 = 1;
pub const TRANSPARENT: u8 = 2;
pub const SHADES_CORNERS: u8 = 4;
pub const JOINS_ITS_LIKE: u8 = 8;
pub const OCCLUDING: u8 = 16;
pub const WATER: u8 = 32;
pub const LOOK_THROUGH: u8 = 64;
pub const COVER: u8 = 128;
pub const CROWN: u8 = LOOK_THROUGH | COVER;

/// What a block is for somebody who looks down from far away.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FromAbove {
    /// Air, plants, torches: what is below counts.
    Nothing,
    Block,
    /// A layer of snow or a carpet: gives the colour, but no height.
    Cover,
    /// Leaves and the caps of huge mushrooms: there can be a gap between them and the ground.
    Crown,
}

pub struct BlockTraits(Box<[u8; 1 << 16]>);

impl BlockTraits {
    /// `None` when there is not one byte for each of the 65536 states.
    pub fn new(traits: Vec<u8>) -> Option<Self> {
        traits.into_boxed_slice().try_into().ok().map(Self)
    }

    pub fn has(&self, state: u16, traits: u8) -> bool {
        self.0[state as usize] & traits != 0
    }

    /// Whether `state` hides the face of `block` it touches.
    pub fn hides_face(&self, block: u16, state: u16) -> bool {
        (self.has(state, OCCLUDING) && !self.has(block, TRANSPARENT)) || (state == block && self.has(block, JOINS_ITS_LIKE))
    }

    pub fn from_above(&self, state: u16) -> FromAbove {
        match self.0[state as usize] & CROWN {
            LOOK_THROUGH => FromAbove::Nothing,
            COVER => FromAbove::Cover,
            CROWN => FromAbove::Crown,
            _ => FromAbove::Block,
        }
    }
}
