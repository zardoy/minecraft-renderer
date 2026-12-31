import { SHADER_CUBES_WORDS_PER_FACE, WORD0, WORD2, WORD3 } from '../mesher-shared/shaderCubeFormat'
import type { FaceTile } from './blockModels'

/** The shader counts the corners of the south and the north side from the opposite one. */
const isTurned = (side: number) => side >= 4

/** Whether the quad is cut along its other diagonal, by the shading of its corners (2 bits each, in the order of the shader). */
const CUT_BY_SHADING = Uint8Array.from({ length: 256 }, (_, shading) => {
  const [a, b, c, d] = [shading & 3, (shading >> 2) & 3, (shading >> 4) & 3, shading >> 6]
  return Number(a + d >= b + c)
})

/** Four sums of four lights (0 to 60) to four averages from 0 to 15. */
const averages = (sums: number) => ((sums + 0x02_02_02_02) >>> 2) & 0x0f_0f_0f_0f

/** Faces of one section in the format of the cube shaders, see `shaderCubeFormat.ts`. The array is used again for the next section. */
export class CubeFaces {
  count = 0
  private words = new Uint32Array(1024 * SHADER_CUBES_WORDS_PER_FACE)
  private sectionInWord2 = 0
  private word3 = 0

  /** Start with an empty list for this section. */
  begin(sx: number, sy: number, sz: number) {
    this.count = 0
    const [x, z] = [(sx + WORD3.SECTION_BIAS) & WORD3.SECTION_MASK, (sz + WORD3.SECTION_BIAS) & WORD3.SECTION_MASK]
    const y = (sy + 4) & ((1 << WORD2.SECTION_Y_BITS) - 1)
    this.sectionInWord2 =
      (y << WORD2.SECTION_Y_SHIFT) | ((x >>> WORD3.LO_BITS) << WORD2.SECTION_X_HI_SHIFT) | ((z >>> WORD3.LO_BITS) << WORD2.SECTION_Z_HI_SHIFT)
    this.word3 = (x & 0xff_ff) | ((z & 0xff_ff) << 16)
  }

  /**
   * @param cell of the block in the section, x + y * 16 + z * 256
   * @param shading 2 bits per corner, or -1 for a block without shading
   * @param blockLight 8 bits per corner, 0 to 60
   */
  add(cell: number, side: number, tile: FaceTile, tint: number, shading: number, blockLight: number, skyLight: number) {
    if ((this.count + 1) * SHADER_CUBES_WORDS_PER_FACE > this.words.length) {
      const bigger = new Uint32Array(this.words.length * 2)
      bigger.set(this.words)
      this.words = bigger
    }
    let light = (averages(skyLight) << 4) | averages(blockLight)
    let corners = shading === -1 ? 0xff : shading
    if (isTurned(side)) {
      light = (light >>> 16) | (light << 16)
      corners = (corners >> 4) | ((corners & 15) << 4)
    }
    const isCut = shading === -1 ? 0 : CUT_BY_SHADING[corners]!
    const at = this.count++ * SHADER_CUBES_WORDS_PER_FACE
    this.words[at] =
      cell | (side << WORD0.FACE_SHIFT) | ((tint & 0xff) << WORD0.TINT_SHIFT) | (corners << WORD0.AO_SHIFT) | (Number(tile.flipV) << WORD0.FLIP_V_SHIFT)
    this.words[at + 1] = light
    this.words[at + 2] = this.sectionInWord2 | tile.index | (isCut << WORD2.DIAGONAL_FLAG_SHIFT) | (Number(tile.flipU) << WORD2.FLIP_U_SHIFT)
    this.words[at + 3] = this.word3
  }

  /** A copy, exactly as large as it has to be. */
  take(): Uint32Array {
    return this.words.slice(0, this.count * SHADER_CUBES_WORDS_PER_FACE)
  }
}
