#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
WASM_CRATE="$ROOT_DIR/exes/hippunfold/wasm"
OUT_DIR="$ROOT_DIR/packages/hippunfold/wasm"

mkdir -p "$OUT_DIR"
cd "$WASM_CRATE"
wasm-pack build --release --target web --out-dir "$OUT_DIR" --out-name hippunfold_wasm
rm -f "$OUT_DIR/.gitignore" "$OUT_DIR/package.json" "$OUT_DIR/README.md"
sha256sum "$OUT_DIR/hippunfold_wasm.js" "$OUT_DIR/hippunfold_wasm_bg.wasm"
