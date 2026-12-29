/**
 * New sections fade in, like vanilla's "Chunk Fade" (Options.chunkSectionFadeInTime, default 0.75 s): every column records
 * when it was first shown and the vertex shader reads that time. The opaque sections still fading are taken out of the terrain
 * pass and drawn after it with blending (ChunkMeshManager's fade pass, SECTION_FADE_SET_ALPHA): a real see-through fade over
 * whatever is behind. (An ordered dither looked like a dot grid on 1x displays. Vanilla mixes from the fog colour,
 * `mix(FogColor, color, chunkVisibility)`; with our thinner fog that read as white chunks flashing.) Only the camera's own column is not faded (within 8 blocks, full effect from 16). Vanilla spares everything within
 * 16 blocks and fades fully from 32 (terrain.vsh), but there chunks near the player already exist; here late chunks (generated or
 * meshed after the ones around them) are often revealed close to the camera and popped in without any fade.
 *
 * The matrix reveal is the same timing with another look: every triangle side as a thin cyan line, seen through the ground, then the
 * blocks fade in under them. The lines are a second draw of the fading sections (`SectionFadePass`). The WebGPU side is
 * `webgpu/shaders/sectionFadeNode.ts`, keep the numbers the same.
 *
 * The start times live in a small ring texture (see sectionFade.ts): one float per section, 4 sections per RGBA texel
 * along x. A section is addressed by its world section coordinates: x and z modulo SECTION_FADE_RING, y from the lowest
 * section of the world. Defines: SECTION_FADE (on), SECTION_FADE_MATRIX (that look) with
 * SECTION_FADE_SET_ALPHA (its blocks), SECTION_FADE_LINES (its lines) or SECTION_FADE_MUL_ALPHA (both, for water and glass).
 */

/** sections along x and z kept in the texture (render distance up to 31 chunks fits) */
export const SECTION_FADE_RING = 64
/** section rows along y (a 512-block world); sections above are not faded */
export const SECTION_FADE_Y = 32

/** Vertex chunk: `float sectionFadeVisibility(ivec3 section, vec2 columnCenterRel)`, 0 = just shown, 1 = fully visible. */
export const SECTION_FADE_VERTEX_GLSL = /* glsl */ `
#ifdef SECTION_FADE
uniform highp sampler2D u_sectionFadeTex;
/** x: now (seconds since the fade epoch), y: fade duration (seconds) */
uniform vec2 u_sectionFadeTime;
/** lowest section y of the world */
uniform int u_sectionFadeMinY;
/** render origin: whole sections and the rest (blocks), to find the section of legacy geometry */
uniform ivec3 u_sectionFadeOriginSection;
uniform vec3 u_sectionFadeOriginRem;
out float v_sectionFade;
#ifdef SECTION_FADE_MATRIX
/** 0..1 along both sides of the quad: its two triangles meet where they add up to 1 */
out vec2 v_sectionFadeSide;

/** The far side of a column is a little later than the near one. fromCenter: place in the column, blocks. */
float sectionFadeWave(float visibility, vec2 fromCenter, vec2 columnCenterRel) {
    float alongView = dot(fromCenter, normalize(columnCenterRel + 0.001)) / 22.7 + 0.5;
    return clamp(visibility * 1.3 - alongView * 0.3, 0.0, 1.0);
}
#endif

/**
 * @param columnCenterRel horizontal position of the column's centre relative to the camera. The whole column uses it, so a column is
 *   always at one stage: with the per-vertex distance of vanilla, flying above terrain showed the near top of a column finished while
 *   its farther lower sections were still fading (fog-coloured or edges only: blocks on air)
 */
float sectionFadeVisibility(ivec3 section, vec2 columnCenterRel) {
    int sy = section.y - u_sectionFadeMinY;
    if (sy < 0 || sy >= ${SECTION_FADE_Y}) return 1.0;
    int sx = section.x & ${SECTION_FADE_RING - 1};
    int sz = section.z & ${SECTION_FADE_RING - 1};
    vec4 texel = texelFetch(u_sectionFadeTex, ivec2(sx >> 2, sz * ${SECTION_FADE_Y} + sy), 0);
    float start = dot(texel, vec4(equal(ivec4(0, 1, 2, 3), ivec4(sx & 3))));
    if (start <= 0.0) return 1.0;
    float visibility = clamp((u_sectionFadeTime.x - start) / max(u_sectionFadeTime.y, 0.001), 0.0, 1.0);
    // the column the camera is in does not fade (no dissolving blocks around the player), see above
    return mix(1.0, visibility, clamp((length(columnCenterRel) - 8.0) / 8.0, 0.0, 1.0));
}

/** section of legacy geometry from its origin relative to the render origin */
ivec3 sectionFadeSectionOf(vec3 originRel) {
    return ivec3(floor((originRel + u_sectionFadeOriginRem + 0.5) / 16.0)) + u_sectionFadeOriginSection;
}
#endif
`

/** Fragment chunk: `applySectionFade(inout vec4 color)` (discards what is not there yet). */
export const SECTION_FADE_FRAGMENT_GLSL = /* glsl */ `
#ifdef SECTION_FADE
in float v_sectionFade;

#ifdef SECTION_FADE_MATRIX
in vec2 v_sectionFadeSide;
uniform highp vec2 u_sectionFadeTime;
const vec3 SECTION_FADE_CYAN = vec3(0.05, 0.92, 0.93);

/** How strong a triangle side is at this pixel. All of them are equally thin, near and far. */
float sectionFadeLines(float t) {
    vec2 side = v_sectionFadeSide;
    vec2 perPixel = max(fwidth(side), vec2(1e-5));
    vec2 edge = min(side, 1.0 - side) / perPixel;
    float diagonal = abs(side.x + side.y - 1.0) / max(fwidth(side.x + side.y), 1e-5);
    // the lines grow from one end to the other
    float grown = smoothstep(0.0, 1.0, clamp(t * 3.3, 0.0, 1.0));
    float alongX = min(edge.y, diagonal);
    float wire = max((1.0 - smoothstep(0.2, 0.9, alongX)) * step(side.x, grown), (1.0 - smoothstep(0.2, 0.9, edge.x)) * step(side.y, grown));
    // quads of a few pixels are all line: as bright as thin lines would be on average
    wire *= clamp(1.1 - max(perPixel.x, perPixel.y) * 2.6, 0.12, 1.0);
    float pulse = 0.55 + 0.12 * sin(u_sectionFadeTime.x * 5.0);
    return wire * pulse * (1.0 - smoothstep(0.6, 1.0, t)) * smoothstep(0.0, 0.02, t);
}
#endif

void applySectionFade(inout vec4 color) {
    float t = v_sectionFade;
#ifdef SECTION_FADE_MATRIX
    float solid = smoothstep(0.35, 0.85, t);
#ifdef SECTION_FADE_LINES
    float lines = sectionFadeLines(t);
    if (lines < 0.01) discard;
    color = vec4(SECTION_FADE_CYAN, lines);
#elif defined(SECTION_FADE_SET_ALPHA)
    if (solid < 0.01) discard;
    color.a = solid;
#elif defined(SECTION_FADE_MUL_ALPHA)
    // water, glass: the lines over the block in one draw
    float lines = sectionFadeLines(t);
    if (t >= 1.0) return;
    float blockAlpha = color.a * solid * (1.0 - lines);
    float alpha = lines + blockAlpha;
    if (alpha < 0.01) discard;
    color = vec4((SECTION_FADE_CYAN * lines + color.rgb * blockAlpha) / alpha, alpha);
#endif
#elif defined(SECTION_FADE_SET_ALPHA)
    // fade pass (opaque geometry of the sections still fading, drawn after the terrain with blending): the block over what is
    // behind it (sky, terrain), no colour of its own (fading from the fog colour like vanilla read as white chunks flashing)
    if (t < 1.0) color.a = t;
#elif defined(SECTION_FADE_MUL_ALPHA)
    // already blended geometry (water, glass): fades with its own alpha
    color.a *= t;
#endif
    // otherwise (opaque pass of the global buffers): sections that are still fading are drawn by the fade pass, not here
}
#endif
`
