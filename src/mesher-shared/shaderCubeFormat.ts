export const SHADER_CUBES_FORMAT_VERSION = 4 as const
export const SHADER_CUBES_WORDS_PER_FACE = 4 as const

/** Layout of the four words of a face. The rest of the file knows them, and the shaders of both renderers. */
export const WORD0 = {
  LX_BITS: 4,
  LY_BITS: 4,
  LZ_BITS: 4,
  FACE_BITS: 3,
  TINT_BITS: 8,
  AO_BITS_PER_CORNER: 2,
  NUM_CORNERS: 4,
  // Bit offsets
  LX_SHIFT: 0,
  LY_SHIFT: 4,
  LZ_SHIFT: 8,
  FACE_SHIFT: 12,
  TINT_SHIFT: 15,
  AO_SHIFT: 23,
  /** sv<0 mirror flag — no free bits remain in word0 after this. */
  FLIP_V_SHIFT: 31
} as const

export const WORD1 = {
  LIGHT_BITS_PER_CORNER: 8,
  NUM_CORNERS: 4
} as const

export const WORD2 = {
  TEX_INDEX_BITS: 12,
  DIAGONAL_FLAG_SHIFT: 12,
  SECTION_Y_SHIFT: 13,
  SECTION_Y_BITS: 5,
  EMPTY_SHIFT: 18,
  SECTION_X_HI_SHIFT: 19,
  SECTION_Z_HI_SHIFT: 25,
  SECTION_HI_BITS: 6,
  /** su<0 mirror flag — no free bits remain in word2 after this. */
  FLIP_U_SHIFT: 31
} as const

/** Section base X/Z: low 16 bits in a_w3, high 6 in a_w2 (22-bit biased section index). */
export const WORD3 = {
  SECTION_BITS: 22,
  SECTION_MASK: (1 << 22) - 1,
  LO_BITS: 16,
  HI_BITS: 6,
  SECTION_BIAS: 2097152
} as const
