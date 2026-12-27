// Common Minecraft chunk-packet parsing primitives.
//
// Shared between the legacy 1.18+ dump parser (`dump_parser.rs`) and future
// per-version `map_chunk` packet parsers (`parser_v18plus.rs`, `parser_v16_v17.rs`, ...).
//
// What lives here:
//   - PacketReader: byte/u8/i16/u32/varint cursor over &[u8]
//   - Palette container model used since 1.13: Single / Indirect / Direct
//   - BitArray "no span" decoder (per-long values do NOT span 64-bit boundaries,
//     used by chunk sections since 1.16 and by light nibble arrays)
//   - Light helpers:
//       * unpack_light_section: 2048-byte nibble buffer -> 4096-element u8 array
//       * assemble_light_full_column: combine present/empty masks + concatenated
//         section buffers into a full-column light array (num_sections * 4096)
//       * parse_light_field / mask_to_bits: legacy helpers used by chunk fixture tooling
//         path (kept here so the dump_parser only owns dump-specific code)
//
// What deliberately does NOT live here yet:
//   - VarLong reader (no current consumer)
//   - BitArray "spanning" decoder (1.13–1.15 chunk sections need this, will be
//     added when we port the 1.13–1.15 parser)
//   - NBT skipper (will be added with the 1.18+ packet parser, since map_chunk
//     contains heightmaps NBT we need to skip past)

use std::io;

use crate::column_store::Light;

pub const BLOCK_SECTION_VOLUME: usize = 16 * 16 * 16; // 4096 blocks per section
pub const BIOME_SECTION_VOLUME: usize = 4 * 4 * 4; //   64 biomes per section (4×4×4)
pub const MAX_BITS_PER_BLOCK: u8 = 8;
pub const MAX_BITS_PER_BIOME: u8 = 3;
pub const LIGHT_SECTION_BUFFER_BYTES: usize = 2048;
pub const LIGHT_BPV: u8 = 4;

// ─────────────────────────────────────────────────────────────────────────────
// PacketReader
// ─────────────────────────────────────────────────────────────────────────────

pub struct PacketReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> PacketReader<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }
    pub fn position(&self) -> usize { self.pos }
    pub fn remaining(&self) -> usize { self.buf.len() - self.pos }

    pub fn read_u8(&mut self) -> io::Result<u8> {
        if self.pos >= self.buf.len() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "u8"));
        }
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }

    pub fn read_i16_be(&mut self) -> io::Result<i16> {
        if self.pos + 2 > self.buf.len() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "i16"));
        }
        let v = i16::from_be_bytes([self.buf[self.pos], self.buf[self.pos + 1]]);
        self.pos += 2;
        Ok(v)
    }

    pub fn read_u32_be(&mut self) -> io::Result<u32> {
        if self.pos + 4 > self.buf.len() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "u32"));
        }
        let v = u32::from_be_bytes([
            self.buf[self.pos],
            self.buf[self.pos + 1],
            self.buf[self.pos + 2],
            self.buf[self.pos + 3],
        ]);
        self.pos += 4;
        Ok(v)
    }

    pub fn read_i32_be(&mut self) -> io::Result<i32> {
        Ok(self.read_u32_be()? as i32)
    }

    pub fn read_i64_be(&mut self) -> io::Result<i64> {
        if self.pos + 8 > self.buf.len() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "i64"));
        }
        let mut b = [0u8; 8];
        b.copy_from_slice(&self.buf[self.pos..self.pos + 8]);
        self.pos += 8;
        Ok(i64::from_be_bytes(b))
    }

    pub fn read_u16_be(&mut self) -> io::Result<u16> {
        if self.pos + 2 > self.buf.len() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "u16"));
        }
        let v = u16::from_be_bytes([self.buf[self.pos], self.buf[self.pos + 1]]);
        self.pos += 2;
        Ok(v)
    }

    pub fn read_f32_be(&mut self) -> io::Result<f32> {
        Ok(f32::from_bits(self.read_u32_be()?))
    }

    pub fn read_f64_be(&mut self) -> io::Result<f64> {
        Ok(f64::from_bits(self.read_i64_be()? as u64))
    }

    pub fn read_bytes(&mut self, n: usize) -> io::Result<&'a [u8]> {
        if self.pos + n > self.buf.len() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "bytes"));
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }

    pub fn skip(&mut self, n: usize) -> io::Result<()> {
        if self.pos + n > self.buf.len() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "skip"));
        }
        self.pos += n;
        Ok(())
    }

    /// VarInt per wiki.vg: up to 5 bytes, low 7 bits payload, high bit = continuation.
    /// Returns i32 to match prismarine-protocol semantics.
    pub fn read_varint(&mut self) -> io::Result<i32> {
        let mut result: u32 = 0;
        let mut num_read = 0;
        loop {
            let read = self.read_u8()?;
            let value = (read & 0x7f) as u32;
            result |= value << (7 * num_read);
            num_read += 1;
            if num_read > 5 {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "varint too big"));
            }
            if read & 0x80 == 0 { break; }
        }
        Ok(result as i32)
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// BitArray (no-span variant) — used by section palettes since 1.16 and by light
// ─────────────────────────────────────────────────────────────────────────────

/// Read `longs` 64-bit values into a Vec<u32> laid out as [low0, high0, low1, high1, ...].
/// The wire format is big-endian (high u32 first, then low u32) — matches BitArray's
/// writeBuffer in protodef.
pub fn read_bit_array_longs_no_span(reader: &mut PacketReader, longs: usize) -> io::Result<Vec<u32>> {
    let mut data = vec![0u32; longs * 2];
    let mut i = 0;
    while i < longs * 2 {
        let high = reader.read_u32_be()?;
        let low = reader.read_u32_be()?;
        data[i + 1] = high;
        data[i] = low;
        i += 2;
    }
    Ok(data)
}

/// BitArray-NoSpan get: values do not cross 64-bit boundaries but may cross the
/// internal 32-bit half within a long.
#[inline]
pub fn bit_array_no_span_get(
    data: &[u32],
    bits_per_value: u8,
    values_per_long: usize,
    value_mask: u32,
    index: usize,
) -> u32 {
    let start_long_index = index / values_per_long;
    let index_in_long = (index - start_long_index * values_per_long) * bits_per_value as usize;
    if index_in_long >= 32 {
        let index_in_start_long = index_in_long - 32;
        let start_long = data[start_long_index * 2 + 1];
        return (start_long >> index_in_start_long) & value_mask;
    }
    let index_in_start_long = index_in_long;
    let start_long = data[start_long_index * 2];
    let mut result = start_long >> index_in_start_long;
    let end_bit_offset = index_in_start_long + bits_per_value as usize;
    if end_bit_offset > 32 {
        let end_long = data[start_long_index * 2 + 1];
        let shift = 32 - index_in_start_long;
        if shift < 32 {
            result |= end_long << shift;
        }
    }
    result & value_mask
}

// ─────────────────────────────────────────────────────────────────────────────
// Palette container (1.13+ section encoding)
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug)]
pub enum Container {
    Single(u32),
    Indirect { palette: Vec<u32>, data: Vec<u32>, bits_per_value: u8 },
    Direct { data: Vec<u32>, bits_per_value: u8 },
}

impl Container {
    pub fn get(&self, index: usize) -> u32 {
        match self {
            Container::Single(v) => *v,
            Container::Indirect { palette, data, bits_per_value } => {
                let bpv = *bits_per_value;
                let vpl = (64 / bpv as usize).max(1);
                let mask = (1u32 << bpv) - 1;
                let pi = bit_array_no_span_get(data, bpv, vpl, mask, index) as usize;
                palette.get(pi).copied().unwrap_or(0)
            }
            Container::Direct { data, bits_per_value } => {
                let bpv = *bits_per_value;
                let vpl = (64 / bpv as usize).max(1);
                let mask = if bpv >= 32 { u32::MAX } else { (1u32 << bpv) - 1 };
                bit_array_no_span_get(data, bpv, vpl, mask, index)
            }
        }
    }
}

/// Parse a single palette container.
///
/// Layout (1.18 dump and 1.18+ map_chunk section):
///   bits_per_value: u8
///   - 0  → Single: value (VarInt) + size (u8 = 0)
///   - ≤max_bits_local → Indirect: palette_len(VarInt) + palette[](VarInt) + longs(VarInt) + data
///   - >max_bits_local → Direct: longs(VarInt) + data, encoded with `global_bits` bpv
pub fn parse_container(
    reader: &mut PacketReader,
    max_bits_local: u8,
    global_bits: u8,
) -> io::Result<Container> {
    let bits_per_value = reader.read_u8()?;
    if bits_per_value == 0 {
        let value = reader.read_varint()? as u32;
        let _size_prefix = reader.read_u8()?; // always 0 for non-1.21.5+
        return Ok(Container::Single(value));
    }
    if bits_per_value > max_bits_local {
        let longs = reader.read_varint()? as usize;
        let data = read_bit_array_longs_no_span(reader, longs)?;
        return Ok(Container::Direct { data, bits_per_value: global_bits });
    }
    let palette_len = reader.read_varint()? as usize;
    let mut palette = Vec::with_capacity(palette_len);
    for _ in 0..palette_len {
        palette.push(reader.read_varint()? as u32);
    }
    let longs = reader.read_varint()? as usize;
    let data = read_bit_array_longs_no_span(reader, longs)?;
    Ok(Container::Indirect { palette, data, bits_per_value })
}

/// How a map_chunk palette container is stored, after vanilla's
/// `PalettedContainer` and `Strategy` (createForBlockStates / createForBiomes).
#[derive(Debug, Clone, Copy)]
pub struct WireContainer {
    /// Entries in the container: 4096 blocks or 64 biomes.
    pub capacity: usize,
    /// Most bits per value that still use a palette: 8 for blocks, 3 for biomes.
    pub max_palette_bits: u8,
    /// Fewest bits a palette is stored with: blocks keep 1–4 bits as 4
    /// (`Strategy.FOUR_BITS_LINEAR`), biomes keep 1–3 as sent.
    pub min_palette_bits: u8,
    /// Bits of the global palette, ceillog2 of the registry size
    /// (`globalPaletteBitsInMemory`). A direct container is stored with them,
    /// whatever bits the wire names.
    pub global_bits: u8,
    /// 1.21.5+ (protocol 770+): the data array carries no length.
    pub unprefixed: bool,
}

impl WireContainer {
    pub fn blocks(global_bits: u8, unprefixed: bool) -> Self {
        Self { capacity: BLOCK_SECTION_VOLUME, max_palette_bits: MAX_BITS_PER_BLOCK, min_palette_bits: 4, global_bits, unprefixed }
    }

    pub fn biomes(global_bits: u8, unprefixed: bool) -> Self {
        Self { capacity: BIOME_SECTION_VOLUME, max_palette_bits: MAX_BITS_PER_BIOME, min_palette_bits: 1, global_bits, unprefixed }
    }
}

/// Parse a map_chunk palette container the way vanilla's `PalettedContainer.read`
/// does: the bits on the wire pick a `Strategy` configuration, and that
/// configuration's bits in memory decode the data array. Without a length
/// prefix (1.21.5+) they also size it: `SimpleBitStorage` holds
/// ceil(capacity / (64 / bits)) longs.
pub fn parse_wire_container(reader: &mut PacketReader, layout: WireContainer) -> io::Result<Container> {
    let wire_bits = reader.read_u8()?;
    if wire_bits == 0 {
        let value = reader.read_varint()? as u32;
        if !layout.unprefixed {
            let _size_prefix = reader.read_varint()?; // the empty data array
        }
        return Ok(Container::Single(value));
    }
    let palette = if wire_bits > layout.max_palette_bits {
        None
    } else {
        let palette_len = reader.read_varint()? as usize;
        let mut palette = Vec::with_capacity(palette_len);
        for _ in 0..palette_len {
            palette.push(reader.read_varint()? as u32);
        }
        Some(palette)
    };
    let storage_bits = match palette {
        Some(_) => wire_bits.max(layout.min_palette_bits),
        None => layout.global_bits,
    };
    if storage_bits == 0 || storage_bits > 32 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("palette container stored with {} bits", storage_bits)));
    }
    let longs = if layout.unprefixed {
        layout.capacity.div_ceil(64 / storage_bits as usize)
    } else {
        reader.read_varint()? as usize
    };
    let data = read_bit_array_longs_no_span(reader, longs)?;
    Ok(match palette {
        Some(palette) => Container::Indirect { palette, data, bits_per_value: storage_bits },
        None => Container::Direct { data, bits_per_value: storage_bits },
    })
}

// ─────────────────────────────────────────────────────────────────────────────
// Light helpers
// ─────────────────────────────────────────────────────────────────────────────

/// Test bit `i` of a "longs" mask laid out as [low0, high0, low1, high1, ...].
/// Matches the mineflayer/protodef BitSet representation after the per-long flip.
#[inline]
pub fn mask_bit_get(mask: &[u32], i: usize) -> bool {
    let long_idx = i >> 6;
    let bit_in_long = i & 63;
    let pair = long_idx * 2;
    if pair + 1 >= mask.len() { return false; }
    let val = if bit_in_long < 32 { mask[pair] } else { mask[pair + 1] };
    let bit = bit_in_long & 31;
    ((val >> bit) & 1) == 1
}

/// Assemble a full-column (`num_sections * 4096` bytes) light array from per-section
/// 2048-byte buffers, indexed by `mask`.
///
/// Light protocol detail: mask bit `i` corresponds to chunk section `i - 1` because
/// the network protocol includes one border section above the world AND one below.
/// So mask bit 1 = our section 0, ..., bit (num_sections) = section (num_sections - 1).
/// Border sections (bit 0 and bit num_sections+1) are present in the network packet
/// but irrelevant for in-world rendering.
///
/// `sections_concat` is the concatenation of all *present* light sections (each 2048
/// bytes), in mask-bit order. Empty sections (in `empty_mask`) are skipped in
/// `sections_concat` but their light values are 0.
///
/// Sections not present in `mask` AND not in `empty_mask` get `default_value` (e.g. 15
/// for skylight, matching prismarine-chunk's getSkyLight default).
pub fn assemble_light_full_column(
    sections_concat: &[u8],
    mask: &[u32],
    empty_mask: &[u32],
    num_sections: usize,
    default_value: u8,
    long_encoded: bool,
) -> io::Result<Vec<u8>> {
    let total = num_sections * BLOCK_SECTION_VOLUME;
    let mut out = vec![default_value; total];
    let mut data_cursor = 0usize;

    let total_bits = num_sections + 2; // border below + sections + border above
    for mask_bit in 0..total_bits {
        let is_present = mask_bit_get(mask, mask_bit);
        let is_empty = mask_bit_get(empty_mask, mask_bit);
        if !is_present && !is_empty { continue; }

        let section_idx_in_chunk: i32 = mask_bit as i32 - 1;
        let in_chunk = section_idx_in_chunk >= 0 && (section_idx_in_chunk as usize) < num_sections;

        if is_empty {
            if in_chunk {
                let s = section_idx_in_chunk as usize;
                let base = s * 16 * 256;
                for y in 0..16 { for z in 0..16 { for x in 0..16 {
                    out[base + y * 256 + z * 16 + x] = 0;
                }}}
            }
            continue;
        }

        if data_cursor + LIGHT_SECTION_BUFFER_BYTES > sections_concat.len() {
            return Err(io::Error::new(io::ErrorKind::InvalidData,
                format!("light data underflow at mask_bit={} cursor={} len={}",
                    mask_bit, data_cursor, sections_concat.len())));
        }
        let section = &sections_concat[data_cursor..data_cursor + LIGHT_SECTION_BUFFER_BYTES];
        data_cursor += LIGHT_SECTION_BUFFER_BYTES;

        if !in_chunk { continue; }
        let s = section_idx_in_chunk as usize;
        let base = s * 16 * 256;
        unpack_light_section_into(section, &mut out[base..base + BLOCK_SECTION_VOLUME], long_encoded);
    }
    Ok(out)
}

/// One light channel as it is in a packet: masks and one 2048 byte array per set bit.
/// The arrays are vanilla `DataLayer`s: byte i holds blocks 2i (low nibble) and 2i + 1, they are not long encoded.
pub struct LightField {
    pub mask: Vec<i64>,
    pub empty_mask: Vec<i64>,
    pub arrays: Vec<Vec<u8>>,
}

impl LightField {
    /// One byte per block. Sections the server left out are 0 (as in prismarine-chunk `loadParsedLight`).
    pub fn expand(&self, num_sections: usize) -> io::Result<Vec<u8>> {
        build_full_column_light(&self.arrays, &self.mask, &self.empty_mask, num_sections, 0, false)
    }

    /// One byte per block, with the sections below and above the world.
    pub fn expand_with_padding(&self, num_sections: usize) -> io::Result<AssembledLightWithPadding> {
        build_light_with_padding(&self.arrays, &self.mask, &self.empty_mask, num_sections, false)
    }

    /// Per section from the bottom, `None` where the server sent nothing. The second value is the section above the world.
    pub fn sections(&self, num_sections: usize) -> io::Result<(Vec<Option<Light>>, Option<Light>)> {
        let (mask, empty_mask) = (i64_mask_to_u32_pairs(&self.mask), i64_mask_to_u32_pairs(&self.empty_mask));
        let mut arrays = self.arrays.iter();
        let mut out = vec![None; num_sections];
        let mut above = None;
        // Bit 0 is the section below the world, the last one the section above it.
        for bit in 0..num_sections + 2 {
            let light = if mask_bit_get(&empty_mask, bit) {
                Some(Light::Uniform(0))
            } else if mask_bit_get(&mask, bit) {
                let light = arrays.next().and_then(|packed| Light::from_packed(packed));
                Some(light.ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, format!("light array {bit} is missing or not {LIGHT_SECTION_BUFFER_BYTES} bytes long"))
                })?)
            } else {
                None
            };
            if (1..=num_sections).contains(&bit) {
                out[bit - 1] = light;
            } else if bit > num_sections {
                above = light;
            }
        }
        Ok((out, above))
    }
}

/// One unpacked 16³ light section plus optional ±1 padding sections.
/// Omitted (no data bit, no empty bit) world bytes stay 0 and are not authoritative —
/// callers must keep the masks to distinguish absence from a real zero.
#[derive(Debug)]
pub struct AssembledLightWithPadding {
    pub world: Vec<u8>,
    pub below: Option<Vec<u8>>,
    pub above: Option<Vec<u8>>,
}

/// Assemble `update_light` arrays without baking a display default into omitted sections.
pub fn assemble_light_with_padding(
    sections_concat: &[u8],
    mask: &[u32],
    empty_mask: &[u32],
    num_sections: usize,
    long_encoded: bool,
) -> io::Result<AssembledLightWithPadding> {
    let mut world = vec![0u8; num_sections * BLOCK_SECTION_VOLUME];
    let mut below = None;
    let mut above = None;
    let mut data_cursor = 0usize;
    let total_bits = num_sections + 2;

    for mask_bit in 0..total_bits {
        let is_present = mask_bit_get(mask, mask_bit);
        let is_empty = mask_bit_get(empty_mask, mask_bit);
        if !is_present && !is_empty {
            continue;
        }

        let unpacked = if is_empty {
            vec![0u8; BLOCK_SECTION_VOLUME]
        } else {
            if data_cursor + LIGHT_SECTION_BUFFER_BYTES > sections_concat.len() {
                return Err(io::Error::new(io::ErrorKind::InvalidData,
                    format!("light data underflow at mask_bit={} cursor={} len={}",
                        mask_bit, data_cursor, sections_concat.len())));
            }
            let section = &sections_concat[data_cursor..data_cursor + LIGHT_SECTION_BUFFER_BYTES];
            data_cursor += LIGHT_SECTION_BUFFER_BYTES;
            let mut dest = vec![0u8; BLOCK_SECTION_VOLUME];
            unpack_light_section_into(section, &mut dest, long_encoded);
            dest
        };

        if mask_bit == 0 {
            below = Some(unpacked);
            continue;
        }
        if mask_bit == num_sections + 1 {
            above = Some(unpacked);
            continue;
        }
        let s = mask_bit - 1;
        let base = s * BLOCK_SECTION_VOLUME;
        world[base..base + BLOCK_SECTION_VOLUME].copy_from_slice(&unpacked);
    }

    Ok(AssembledLightWithPadding { world, below, above })
}

/// BitArrayNoSpan stores 16 nibbles per i64. prismarine-chunk light dumps write
/// those longs as 8 big-endian bytes, so within each 8-byte run, byte offset 0
/// holds nibble positions 14-15 and byte offset 7 holds positions 0-1
/// (long_encoded = true). Packets from a server (1.17 update_light, 1.18+
/// map_chunk) carry vanilla DataLayer bytes in natural order: byte i holds
/// blocks 2i (low nibble) and 2i+1 (high nibble) directly (long_encoded = false).
/// Mismatching this produces X-mirrored light bands inside every Z-row, seen as
/// very dark shadows under trees and on slopes.
fn unpack_light_section_into(section: &[u8], dest: &mut [u8], long_encoded: bool) {
    for byte_idx in 0..LIGHT_SECTION_BUFFER_BYTES {
        let byte = section[byte_idx];
        let v0 = byte & 0x0F;
        let v1 = (byte >> 4) & 0x0F;
        let block0 = if long_encoded {
            let long_idx = byte_idx >> 3;
            let off_in_long = byte_idx & 0x7;
            let pair_pos = 7 - off_in_long;
            long_idx * 16 + pair_pos * 2
        } else {
            byte_idx * 2
        };
        let block1 = block0 + 1;
        for (block_local, value) in [(block0, v0), (block1, v1)] {
            let y_in = block_local >> 8;
            let z = (block_local >> 4) & 0xF;
            let x = block_local & 0xF;
            dest[y_in * 256 + z * 16 + x] = value;
        }
    }
}

/// Unpack a single light section (2048 bytes = BitArrayNoSpan bpv=4 capacity=4096).
pub fn unpack_light_section(buffer: &[u8]) -> io::Result<Vec<u8>> {
    if buffer.len() != LIGHT_SECTION_BUFFER_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!(
            "light buffer size {} != {}", buffer.len(), LIGHT_SECTION_BUFFER_BYTES
        )));
    }
    let mut data = vec![0u32; 512];
    let mut reader = PacketReader::new(buffer);
    let mut i = 0;
    while i < 512 {
        let high = reader.read_u32_be()?;
        let low = reader.read_u32_be()?;
        data[i + 1] = high;
        data[i] = low;
        i += 2;
    }
    let mut out = vec![0u8; BLOCK_SECTION_VOLUME];
    for j in 0..BLOCK_SECTION_VOLUME {
        out[j] = bit_array_no_span_get(&data, LIGHT_BPV, 16, 0x0f, j) as u8;
    }
    Ok(out)
}

/// Unfold a long-array mask into per-bit Vec<u8> (1 byte per bit).
/// `long_arr`: each element is [high, low] (matches dumpLight().skyLightMask format).
pub fn mask_to_bits(long_arr: &[[i32; 2]], capacity: usize) -> Vec<u8> {
    let mut out = vec![0u8; capacity];
    for (i, lp) in long_arr.iter().enumerate() {
        let high = lp[0] as u32;
        let low = lp[1] as u32;
        for b in 0..32 {
            let idx = i * 64 + b;
            if idx < capacity { out[idx] = ((low >> b) & 1) as u8; }
        }
        for b in 0..32 {
            let idx = i * 64 + 32 + b;
            if idx < capacity { out[idx] = ((high >> b) & 1) as u8; }
        }
    }
    out
}

/// Full light parse helper used by fixture scripts. Returns (skylight or blocklight)
/// of size num_sections * 4096.
///
/// `light_buffers` are the already-unpacked raw buffers from dumpLight().skyLight /
/// blockLight, in the order of the set bits in the mask. Mask capacity is
/// num_sections+2 (i=0 below world, i=num_sections+1 above world — both skipped).
pub fn parse_light_field(
    light_buffers: &[Vec<u8>],
    long_mask: &[[i32; 2]],
    num_sections: usize,
) -> io::Result<Vec<u8>> {
    let mask_capacity = num_sections + 2;
    let bits = mask_to_bits(long_mask, mask_capacity);
    let mut out = vec![0u8; num_sections * BLOCK_SECTION_VOLUME];
    let mut buf_idx = 0;
    for i in 0..mask_capacity {
        if bits[i] == 0 { continue; }
        let real_section_idx = i as i32 - 1;
        if buf_idx >= light_buffers.len() {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "mask says more sections than buffers"));
        }
        let buf = &light_buffers[buf_idx];
        buf_idx += 1;
        if real_section_idx < 0 || real_section_idx as usize >= num_sections {
            continue;
        }
        let unpacked = unpack_light_section(buf)?;
        let off = real_section_idx as usize * BLOCK_SECTION_VOLUME;
        out[off..off + BLOCK_SECTION_VOLUME].copy_from_slice(&unpacked);
    }
    if buf_idx != light_buffers.len() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "mask says fewer sections than buffers"));
    }
    Ok(out)
}

// ─────────────────────────────────────────────────────────────────────────────
// NBT skipper
// ─────────────────────────────────────────────────────────────────────────────
//
// We never need NBT contents in the meshing pipeline (heightmaps and blockEntities
// are skipped), but we MUST advance the cursor past them. Implementing a full NBT
// reader in Rust is overkill — a structural skipper is enough.
//
// Two top-level shapes appear in the protocol:
//   - "nbt" (≤1.21.4): root tag id + (if not TAG_End) u16 BE name length + name + payload
//   - "anonymousNbt" (1.21.5+): root tag id + payload (no name)
//
// In practice the root is always TAG_Compound (id=10) for heightmaps, so the
// distinction only changes whether we read a name string for the root.

const TAG_END: u8 = 0;
const TAG_BYTE: u8 = 1;
const TAG_SHORT: u8 = 2;
const TAG_INT: u8 = 3;
const TAG_LONG: u8 = 4;
const TAG_FLOAT: u8 = 5;
const TAG_DOUBLE: u8 = 6;
const TAG_BYTE_ARRAY: u8 = 7;
const TAG_STRING: u8 = 8;
const TAG_LIST: u8 = 9;
const TAG_COMPOUND: u8 = 10;
const TAG_INT_ARRAY: u8 = 11;
const TAG_LONG_ARRAY: u8 = 12;

fn skip_nbt_string(reader: &mut PacketReader) -> io::Result<()> {
    let len = reader.read_u16_be()? as usize;
    reader.skip(len)
}

fn skip_nbt_payload(reader: &mut PacketReader, tag: u8) -> io::Result<()> {
    match tag {
        TAG_END => Ok(()),
        TAG_BYTE => reader.skip(1),
        TAG_SHORT => reader.skip(2),
        TAG_INT => reader.skip(4),
        TAG_LONG => reader.skip(8),
        TAG_FLOAT => reader.skip(4),
        TAG_DOUBLE => reader.skip(8),
        TAG_BYTE_ARRAY => {
            let n = reader.read_u32_be()? as usize;
            reader.skip(n)
        }
        TAG_STRING => skip_nbt_string(reader),
        TAG_LIST => {
            let item_tag = reader.read_u8()?;
            let n = reader.read_u32_be()? as i32;
            if n <= 0 { return Ok(()); }
            for _ in 0..n {
                skip_nbt_payload(reader, item_tag)?;
            }
            Ok(())
        }
        TAG_COMPOUND => {
            loop {
                let inner_tag = reader.read_u8()?;
                if inner_tag == TAG_END { break; }
                skip_nbt_string(reader)?;
                skip_nbt_payload(reader, inner_tag)?;
            }
            Ok(())
        }
        TAG_INT_ARRAY => {
            let n = reader.read_u32_be()? as usize;
            reader.skip(n * 4)
        }
        TAG_LONG_ARRAY => {
            let n = reader.read_u32_be()? as usize;
            reader.skip(n * 8)
        }
        other => Err(io::Error::new(io::ErrorKind::InvalidData,
            format!("unknown NBT tag {}", other))),
    }
}

/// Skip a `nbt` field (named root). Layout: tag_id (+ name + payload). TAG_End → 0 bytes after.
pub fn skip_nbt(reader: &mut PacketReader) -> io::Result<()> {
    let tag = reader.read_u8()?;
    if tag == TAG_END { return Ok(()); }
    skip_nbt_string(reader)?;
    skip_nbt_payload(reader, tag)
}

/// Skip an `anonymousNbt` field (1.21.5+, no root name). Layout: tag_id + payload.
pub fn skip_anonymous_nbt(reader: &mut PacketReader) -> io::Result<()> {
    let tag = reader.read_u8()?;
    if tag == TAG_END { return Ok(()); }
    skip_nbt_payload(reader, tag)
}

/// Convert an array of i64 (BitSet/light mask wire format) into the [low, high] u32
/// layout that `mask_bit_get` and `assemble_light_full_column` expect.
pub fn i64_mask_to_u32_pairs(mask: &[i64]) -> Vec<u32> {
    let mut out = Vec::with_capacity(mask.len() * 2);
    for v in mask {
        let u = *v as u64;
        out.push(u as u32);          // low
        out.push((u >> 32) as u32);  // high
    }
    out
}

/// Read a wire `array` of i64s prefixed by a VarInt count.
/// Used for the four light masks in both 1.17 `update_light` and 1.18+
/// `map_chunk` packets.
pub fn read_i64_array(r: &mut PacketReader) -> io::Result<Vec<i64>> {
    let n = r.read_varint()? as usize;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n { out.push(r.read_i64_be()?); }
    Ok(out)
}

/// Read a BitSet sent as a byte array prefixed by a VarInt count, the 26.3+
/// (protocol 777+) light mask encoding. Bit `i` is bit `i % 8` of byte `i / 8`
/// (java.util.BitSet.valueOf(byte[])). Returns the same longs the long array
/// encoding of that BitSet decodes to, so both feed `build_full_column_light`.
pub fn read_byte_array_bitset(r: &mut PacketReader) -> io::Result<Vec<i64>> {
    let n = r.read_varint()? as usize;
    let bytes = r.read_bytes(n)?;
    Ok(bytes
        .chunks(8)
        .map(|chunk| {
            let mut long = [0u8; 8];
            long[..chunk.len()].copy_from_slice(chunk);
            i64::from_le_bytes(long)
        })
        .collect())
}

/// Read the sky/blockLight wire field: VarInt count + array of (VarInt size + bytes[size]).
/// In practice each inner buffer is exactly 2048 bytes (one nibble per block).
pub fn read_light_arrays(r: &mut PacketReader) -> io::Result<Vec<Vec<u8>>> {
    let n = r.read_varint()? as usize;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let size = r.read_varint()? as usize;
        out.push(r.read_bytes(size)?.to_vec());
    }
    Ok(out)
}

/// Convert (i64 mask, i64 empty_mask, per-section buffers) into a full-column
/// light array laid out as `index = x + z*16 + y_abs*256`.
///
/// Wraps `assemble_light_full_column`: translates the i64 masks to the [low, high]
/// u32 layout, concatenates the per-section buffers (each must be 2048 bytes),
/// and delegates the heavy lifting (mask iteration, nibble unpacking, indexing).
pub fn build_full_column_light(
    section_buffers: &[Vec<u8>],
    mask: &[i64],
    empty_mask: &[i64],
    num_sections: usize,
    default_value: u8,
    long_encoded: bool,
) -> io::Result<Vec<u8>> {
    let mask_pairs = i64_mask_to_u32_pairs(mask);
    let empty_pairs = i64_mask_to_u32_pairs(empty_mask);

    let mut concat = Vec::with_capacity(section_buffers.len() * LIGHT_SECTION_BUFFER_BYTES);
    for buf in section_buffers {
        if buf.len() != LIGHT_SECTION_BUFFER_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData,
                format!("light buffer size {} != {}", buf.len(), LIGHT_SECTION_BUFFER_BYTES)));
        }
        concat.extend_from_slice(buf);
    }

    assemble_light_full_column(&concat, &mask_pairs, &empty_pairs, num_sections, default_value, long_encoded)
}

/// Like `build_full_column_light`, but omitted sections stay 0 and padding is kept.
pub fn build_light_with_padding(
    section_buffers: &[Vec<u8>],
    mask: &[i64],
    empty_mask: &[i64],
    num_sections: usize,
    long_encoded: bool,
) -> io::Result<AssembledLightWithPadding> {
    let mask_pairs = i64_mask_to_u32_pairs(mask);
    let empty_pairs = i64_mask_to_u32_pairs(empty_mask);

    let mut concat = Vec::with_capacity(section_buffers.len() * LIGHT_SECTION_BUFFER_BYTES);
    for buf in section_buffers {
        if buf.len() != LIGHT_SECTION_BUFFER_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData,
                format!("light buffer size {} != {}", buf.len(), LIGHT_SECTION_BUFFER_BYTES)));
        }
        concat.extend_from_slice(buf);
    }

    assemble_light_with_padding(&concat, &mask_pairs, &empty_pairs, num_sections, long_encoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One present, non-empty section (mask_bit = 1, since bit 0 is the
    /// border below the chunk). 16 bits: 0b10 = 2.
    fn one_section_mask() -> Vec<u32> { vec![2u32, 0u32] }
    fn empty_mask_zero() -> Vec<u32> { vec![0u32, 0u32] }

    /// `count` longs, each made by `long(i)`, as big-endian bytes.
    fn longs(count: usize, long: impl Fn(usize) -> u64) -> Vec<u8> {
        (0..count).flat_map(|i| long(i).to_be_bytes()).collect()
    }

    /// A direct block container: `value_at_0` at block 0 and `value_at_4` at block 4, 15 bits each
    /// (4 values per long, so block 4 starts the second long).
    fn direct_block_longs(value_at_0: u64, value_at_4: u64) -> Vec<u8> {
        longs(1024, |i| match i { 0 => value_at_0, 1 => value_at_4, _ => 0 })
    }

    #[test]
    fn single_value_container_has_an_empty_array_only_when_prefixed() {
        let bytes = [0u8, 9, 0, 0xAA];
        let mut r = PacketReader::new(&bytes);
        let container = parse_wire_container(&mut r, WireContainer::blocks(15, false)).unwrap();
        assert_eq!(container.get(4095), 9);
        assert_eq!(r.position(), 3);
        // 1.21.5+: bits 0, value 9, and nothing after it
        let mut r = PacketReader::new(&bytes);
        let container = parse_wire_container(&mut r, WireContainer::blocks(15, true)).unwrap();
        assert_eq!(container.get(4095), 9);
        assert_eq!(r.position(), 2);
    }

    #[test]
    fn unprefixed_block_palette_derives_its_long_count() {
        // 5 bits per block: 12 blocks per long, 342 longs for a section, and no count on the wire
        let mut bytes = vec![5u8, 2, 5, 7]; // bits, palette [5, 7]
        bytes.extend(longs(342, |i| if i == 0 { 1 << 5 } else { 0 })); // block 1 -> palette 1
        bytes.push(0xAA);
        let mut r = PacketReader::new(&bytes);
        let container = parse_wire_container(&mut r, WireContainer::blocks(15, true)).unwrap();
        assert_eq!([container.get(0), container.get(1), container.get(4095)], [5, 7, 5]);
        assert_eq!(r.position(), bytes.len() - 1);
    }

    #[test]
    fn block_palette_of_one_to_three_bits_is_stored_with_four() {
        // Strategy.createForBlockStates reads bits 1–4 as FOUR_BITS_LINEAR: 256 longs of 4-bit entries
        let mut bytes = vec![2u8, 2, 5, 7];
        bytes.extend(longs(256, |i| if i == 0 { 0x10 } else { 0 })); // block 1 -> palette 1
        let mut r = PacketReader::new(&bytes);
        let container = parse_wire_container(&mut r, WireContainer::blocks(15, true)).unwrap();
        assert_eq!([container.get(0), container.get(1), container.get(2)], [5, 7, 5]);
        assert_eq!(r.position(), bytes.len());
    }

    #[test]
    fn biome_palette_keeps_its_bits() {
        // 1 bit per biome: 64 biomes fit in a single long
        let mut bytes = vec![1u8, 2, 3, 4];
        bytes.extend_from_slice(&0x8000_0000_0000_0001u64.to_be_bytes());
        let mut r = PacketReader::new(&bytes);
        let container = parse_wire_container(&mut r, WireContainer::biomes(7, true)).unwrap();
        assert_eq!([container.get(0), container.get(1), container.get(63)], [4, 3, 4]);
        assert_eq!(r.position(), bytes.len());
    }

    #[test]
    fn direct_block_container_uses_the_global_bits() {
        let mut bytes = vec![15u8];
        bytes.extend(direct_block_longs(12345, 300));
        let mut r = PacketReader::new(&bytes);
        let container = parse_wire_container(&mut r, WireContainer::blocks(15, true)).unwrap();
        assert_eq!([container.get(0), container.get(4), container.get(4095)], [12345, 300, 0]);
        assert_eq!(r.position(), bytes.len());
    }

    #[test]
    fn direct_container_ignores_the_bits_on_the_wire() {
        // vanilla stores a direct container with globalPaletteBitsInMemory, not the 9 the wire names
        let mut bytes = vec![9u8];
        bytes.extend(direct_block_longs(12345, 300));
        let mut r = PacketReader::new(&bytes);
        let container = parse_wire_container(&mut r, WireContainer::blocks(15, true)).unwrap();
        assert_eq!([container.get(0), container.get(4)], [12345, 300]);
        assert_eq!(r.position(), bytes.len());
    }

    #[test]
    fn prefixed_direct_container_reads_its_long_count() {
        let mut bytes = vec![15u8, 0x80, 0x08]; // VarInt 1024
        bytes.extend(direct_block_longs(12345, 300));
        let mut r = PacketReader::new(&bytes);
        let container = parse_wire_container(&mut r, WireContainer::blocks(15, false)).unwrap();
        assert_eq!([container.get(0), container.get(4)], [12345, 300]);
        assert_eq!(r.position(), bytes.len());
    }

    #[test]
    fn byte_array_bitset_matches_the_long_array_encoding() {
        // bits 1 and 64: byte 0 = 0x02, byte 8 = 0x01
        let bytes = [9u8, 0x02, 0, 0, 0, 0, 0, 0, 0, 0x01];
        let mut r = PacketReader::new(&bytes);
        assert_eq!(read_byte_array_bitset(&mut r).unwrap(), vec![2i64, 1]);
        assert_eq!(r.position(), bytes.len());
        let mut empty = PacketReader::new(&[0u8]);
        assert!(read_byte_array_bitset(&mut empty).unwrap().is_empty());
    }

    #[test]
    fn long_encoded_true_mirrors_x_within_z_row() {
        // Long_encoded=true: byte 0 of an 8-byte run holds blocks 14,15 (top X
        // pair of the row); byte 7 holds blocks 0,1. We feed byte 0 = 0x21
        // (low nibble 1, high nibble 2) and read back the row.
        let mut section = vec![0u8; LIGHT_SECTION_BUFFER_BYTES];
        section[0] = 0x21;
        let out = assemble_light_full_column(
            &section, &one_section_mask(), &empty_mask_zero(), 1, 0, true,
        ).unwrap();
        // Block 14 in row 0 (y=0,z=0,x=14) -> low nibble = 1
        // Block 15 in row 0 (y=0,z=0,x=15) -> high nibble = 2
        assert_eq!(out[0 * 256 + 0 * 16 + 14], 1, "long_encoded x=14 nibble");
        assert_eq!(out[0 * 256 + 0 * 16 + 15], 2, "long_encoded x=15 nibble");
        // Confirm block 0 NOT touched
        assert_eq!(out[0], 0);
    }

    #[test]
    fn long_encoded_false_is_sequential_for_v17() {
        // Long_encoded=false: byte 0 holds blocks 0,1 directly.
        let mut section = vec![0u8; LIGHT_SECTION_BUFFER_BYTES];
        section[0] = 0x21;
        let out = assemble_light_full_column(
            &section, &one_section_mask(), &empty_mask_zero(), 1, 0, false,
        ).unwrap();
        // Block 0 -> low nibble 1; block 1 -> high nibble 2
        assert_eq!(out[0 * 256 + 0 * 16 + 0], 1, "sequential x=0 nibble");
        assert_eq!(out[0 * 256 + 0 * 16 + 1], 2, "sequential x=1 nibble");
        // Block 14/15 untouched
        assert_eq!(out[0 * 256 + 0 * 16 + 14], 0);
        assert_eq!(out[0 * 256 + 0 * 16 + 15], 0);
    }

    #[test]
    fn long_encoded_modes_differ() {
        // Sanity check: a non-trivial pattern produces different output under
        // each mode (proves the parameter actually has effect).
        let mut section = vec![0u8; LIGHT_SECTION_BUFFER_BYTES];
        for i in 0..8 { section[i] = (i as u8) << 4 | (i as u8); }
        let a = assemble_light_full_column(
            &section, &one_section_mask(), &empty_mask_zero(), 1, 0, true,
        ).unwrap();
        let b = assemble_light_full_column(
            &section, &one_section_mask(), &empty_mask_zero(), 1, 0, false,
        ).unwrap();
        assert_ne!(a, b, "long_encoded modes must produce different layouts");
    }
}
