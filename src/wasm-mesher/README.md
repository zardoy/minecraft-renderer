# src/wasm-mesher

- `runtime-build/`: what `pnpm build:wasm` makes of the Rust crate in [`/wasm-mesher`](../../wasm-mesher). Generated, but in git.
- `wasmBinaryUrl.ts`: where a worker finds the wasm file.
- `tests/`: real chunks and light of a 1.17.1 server against our own light.

The code that uses it is in [`src/world-mesher`](../world-mesher).
