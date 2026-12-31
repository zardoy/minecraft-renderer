#!/bin/bash

# Builds the crate into src/wasm-mesher/runtime-build, from where the worker bundles take it.
# Usage: ./build.sh [--dev]    --dev: faster to compile, larger, with debug info

set -e
cd "$(dirname "$0")"

OUT_DIR="$(cd .. && pwd)/src/wasm-mesher/runtime-build"
wasm-pack build --target web --out-dir "$OUT_DIR" "$@"
# wasm-pack writes these for an npm package of its own
rm -f "$OUT_DIR/README.md" "$OUT_DIR/package.json" "$OUT_DIR/.gitignore"
