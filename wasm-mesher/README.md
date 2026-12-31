# wasm-mesher (Rust crate)

The part of the renderer that holds the world and does the heavy work on it, compiled to WebAssembly. What runs around it is in
[`src/world-mesher`](../src/world-mesher).

| file                                       | what it does                                                                                                |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| [column_store.rs](src/column_store.rs)     | the only copy of the world: blocks, light, biomes, revisions and which sections changed                     |
| [light_solver.rs](src/light_solver.rs)     | block and sky light where the server sent none, and after a block changed                                   |
| [world.rs](src/world.rs)                   | what happens to the world, in which order things are done, and which sections change on the screen together |
| [column_dump.rs](src/column_dump.rs)       | reads the packed copy of a chunk that the page sends (`packColumn.ts`)                                      |
| [faces.rs](src/faces.rs)                   | the visible faces of a section with their light and corner shading                                          |
| [world_store_js.rs](src/world_store_js.rs) | `WasmWorld` (world worker) and `WasmMesher` (mesh workers) for JavaScript                                   |

One wasm file has both classes: the world worker uses `WasmWorld`, every mesh worker `WasmMesher`.

## Building and testing

```bash
pnpm build:wasm     # needs wasm-pack, writes src/wasm-mesher/runtime-build (commit it)
pnpm test:wasm      # cargo test
```

`runtime-build` is in git, so nobody needs Rust to build the renderer.

The Rust tests compare the store, the light and the scheduler with plain and slow versions of the same thing on random worlds. The tests
that need block models or real chunks are TypeScript, next to the code in `src/world-mesher` and in `src/wasm-mesher/tests`.

## The parsers for raw packets are gone

The first version of this crate also read raw `map_chunk` packets and `prismarine-chunk` dumps, and made whole geometry. All versions now
come in one format (`packColumn`). The old parsers are in the git history at `e1428dd` (`parser_v16_v17.rs`, `parser_v18plus.rs`,
`dump_parser.rs`), in case the chunks should go around `prismarine-chunk` one day.
