//! A column copied straight out of prismarine-chunk (`packColumn.ts`): all versions, one format.
//!
//! prismarine-chunk already keeps blocks, biomes and light in packed arrays, so the page only copies them one after the other into
//! one `Uint32Array`, and the work of reading them is done here:
//!
//! - blocks: a container of 4096 values per section, from the bottom of the world
//! - biomes: `0` and a container of 64 values per section, or `1` and 256 words, one per block column (before 1.15)
//! - block light, then sky light: a channel per section, then the sky light of the section above the world
//!
//! Container: `0` and the value, or a header and its data. Header: bits per value, `SPANS` if values go across the borders of the
//! 64-bit words, palette length in the upper half (0: no palette). Then the number of data words, the palette, the data (low word
//! first). Channel: `UNKNOWN`, one value 0-15, or `PACKED` and 512 words.

use crate::column_store::{BIOME_SECTION_VOLUME, BLOCK_SECTION_VOLUME, LIGHT_SECTION_BUFFER_BYTES};
use crate::column_store::{Biomes, Blocks, Light, SectionData, ServerLight, BIOME_COLUMNS};

const SPANS: u32 = 1 << 8;
const PACKED: u32 = 1 << 8;
const UNKNOWN: u32 = u32::MAX;

struct Reader<'a> {
    words: &'a [u32],
}

impl<'a> Reader<'a> {
    fn take(&mut self, count: usize) -> Result<&'a [u32], String> {
        if count > self.words.len() {
            return Err(format!("the copied column ends too early: {count} more words expected, {} left", self.words.len()));
        }
        let (taken, rest) = self.words.split_at(count);
        self.words = rest;
        Ok(taken)
    }

    fn word(&mut self) -> Result<u32, String> {
        self.take(1).map(|words| words[0])
    }

    fn container<const N: usize>(&mut self) -> Result<Container<N>, String> {
        let header = self.word()?;
        if header == 0 {
            return self.word().map(|value| Container::Single(value as u16));
        }
        let bits = (header & 0xff) as usize;
        if bits > 16 {
            return Err(format!("{bits} bits per value"));
        }
        let data_words = self.word()? as usize;
        let palette = self.take((header >> 16) as usize)?;
        let data = self.take(data_words)?;
        let spans = header & SPANS != 0;
        let needed = if spans { (N * bits).div_ceil(32) } else { N.div_ceil(64 / bits) * 2 };
        if data.len() < needed {
            return Err(format!("{N} values of {bits} bits need {needed} words, got {}", data.len()));
        }
        let mask = (1u32 << bits) - 1;
        let mut values = [0u16; N];
        for (index, value) in values.iter_mut().enumerate() {
            let raw = if spans {
                let bit = index * bits;
                let pair = data[bit >> 5] as u64 | (data.get((bit >> 5) + 1).copied().unwrap_or(0) as u64) << 32;
                (pair >> (bit & 31)) as u32 & mask
            } else {
                let (long, bit) = (index / (64 / bits), index % (64 / bits) * bits);
                let pair = data[long * 2] as u64 | (data[long * 2 + 1] as u64) << 32;
                (pair >> bit) as u32 & mask
            };
            *value = if palette.is_empty() { raw as u16 } else { palette.get(raw as usize).copied().unwrap_or(0) as u16 };
        }
        Ok(Container::Values(values))
    }

    fn channel(&mut self) -> Result<Option<Light>, String> {
        match self.word()? {
            UNKNOWN => Ok(None),
            PACKED => {
                let bytes: Vec<u8> = self.take(LIGHT_SECTION_BUFFER_BYTES / 4)?.iter().flat_map(|word| word.to_le_bytes()).collect();
                Ok(Light::from_packed(&bytes))
            }
            value if value < 16 => Ok(Some(Light::Uniform(value as u8))),
            other => Err(format!("{other} is no light")),
        }
    }
}

enum Container<const N: usize> {
    Single(u16),
    Values([u16; N]),
}

/// The sections come without light, it is in the second part. `None`: the column had no light at all.
pub fn parse_column(words: &[u32], section_count: usize) -> Result<(Vec<SectionData>, Option<ServerLight>), String> {
    let mut reader = Reader { words };
    let mut sections = Vec::with_capacity(section_count);
    for _ in 0..section_count {
        let blocks = match reader.container::<BLOCK_SECTION_VOLUME>()? {
            Container::Single(state) => Blocks::Uniform(state),
            Container::Values(states) => Blocks::from_states(&states),
        };
        sections.push(SectionData { blocks, ..SectionData::air() });
    }
    if reader.word()? == 1 {
        let mut columns = [0u16; BIOME_COLUMNS];
        for (biome, &word) in columns.iter_mut().zip(reader.take(BIOME_COLUMNS)?) {
            *biome = word as u16;
        }
        let biomes = Biomes::from_columns(columns);
        sections.iter_mut().for_each(|section| section.biomes = biomes.clone());
    } else {
        for section in &mut sections {
            section.biomes = match reader.container::<BIOME_SECTION_VOLUME>()? {
                Container::Single(biome) => Biomes::Uniform(biome),
                Container::Values(cells) => Biomes::from_cells(&cells),
            };
        }
    }
    let mut channel = || (0..section_count).map(|_| reader.channel()).collect::<Result<Vec<_>, _>>();
    let (block, sky) = (channel()?, channel()?);
    let light = ServerLight { block, sky, sky_above: reader.channel()? };
    if !reader.words.is_empty() {
        return Err(format!("{} words too many in the copied column", reader.words.len()));
    }
    Ok((sections, (!light.is_empty()).then_some(light)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The values themselves are compared with prismarine-chunk in packColumn.test.ts.
    #[test]
    fn a_broken_copy_is_an_error_and_not_a_strange_world() {
        let good = [0, 5, 0, 0, 1, 7, UNKNOWN, 15];
        let (sections, light) = parse_column(&good, 1).unwrap();
        assert_eq!((sections[0].blocks.get(9), sections[0].biomes.get(1 + 3 * 16 + 2 * 256)), (5, 1));
        assert_eq!(light.unwrap().sky_above.unwrap().get(0), 15);
        let without_light = [0, 5, 0, 0, 1, UNKNOWN, UNKNOWN, UNKNOWN];
        assert!(parse_column(&without_light, 1).unwrap().1.is_none());
        for (words, reason) in [
            (&good[..7], "ends too early"),
            (&[&good[..], &[1]].concat()[..], "too many"),
            (&[4 | 1 << 16, 2, 0, 0, 0][..], "4096 values of 4 bits need 512 words, got 2"),
            (&[17, 0][..], "17 bits per value"),
            (&[0, 5, 0, 0, 1, 16][..], "16 is no light"),
        ] {
            let error = parse_column(words, 1).err().unwrap();
            assert!(error.contains(reason), "{error}");
        }
    }
}
