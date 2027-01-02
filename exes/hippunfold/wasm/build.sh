#!/usr/bin/env bash
# Rebuild the committed HippUnfold WebAssembly core in packages/hippunfold/wasm/ from exes/hippunfold.
#
#   build.sh          rebuild packages/hippunfold/wasm/ from the Rust source
#   build.sh --check  rebuild into a scratch directory and fail unless every file equals packages/hippunfold/wasm/
#
# Because exes/nifti, exes/gifti and exes/native-publish live outside exes/hippunfold, Cargo would
# otherwise hash their absolute checkout paths into symbol metadata. Staging a temporary workspace
# root containing both shared crates and exes/hippunfold makes Cargo hash workspace-relative paths;
# remapping the staging root, Cargo home and std sources removes host paths from panic messages.
set -euo pipefail

RUST_TOOLCHAIN=1.100.1
WASM_PACK_VERSION=0.13.1
FILES=(hippunfold_wasm.js hippunfold_wasm_bg.wasm hippunfold_wasm.d.ts hippunfold_wasm_bg.wasm.d.ts)

mode=build
if [[ $# -gt 0 ]]; then
  if [[ "$1" != --check || $# -gt 1 ]]; then
    echo "usage: $0 [--check]" >&2
    exit 2
  fi
  mode=check
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
OUT_DIR="$ROOT_DIR/packages/hippunfold/wasm"

WASM_PACK="${WASM_PACK:-$(command -v wasm-pack || true)}"
if [[ -z "$WASM_PACK" ]]; then
  echo "wasm-pack $WASM_PACK_VERSION is required to build hippunfold-wasm" >&2
  exit 1
fi
installed=$("$WASM_PACK" --version | awk '{print $2}')
if [[ "$installed" != "$WASM_PACK_VERSION" ]]; then
  echo "wasm-pack $WASM_PACK_VERSION is required (found $installed)" >&2
  exit 1
fi

export RUSTUP_TOOLCHAIN="$RUST_TOOLCHAIN"
rustc_info="$(rustc -vV)"
release="$(printf '%s\n' "$rustc_info" | awk '/^release: /{print $2}')"
if [[ "$release" != "$RUST_TOOLCHAIN" ]]; then
  echo "hippunfold: rustc $RUST_TOOLCHAIN builds the committed module (found $release). Install it with 'rustup toolchain install $RUST_TOOLCHAIN --target wasm32-unknown-unknown'." >&2
  exit 1
fi
commit="$(printf '%s\n' "$rustc_info" | awk '/^commit-hash: /{print $2}')"
sysroot="$(rustc --print sysroot)"
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
target_dir="${CARGO_TARGET_DIR:-$ROOT_DIR/exes/hippunfold/target/wasm-reproducible}"

stage="$(mktemp -d "${TMPDIR:-/tmp}/hippunfold-wasm-stage.XXXXXX")"
out_tmp="$(mktemp -d "${TMPDIR:-/tmp}/hippunfold-wasm-out.XXXXXX")"
trap 'rm -rf "$stage" "$out_tmp"' EXIT

# Stage a unified workspace root so Cargo hashes workspace-relative paths for exes/{nifti,gifti,native-publish}.
node -e '
const fs = require("node:fs");
const path = require("node:path");
const [root, stage] = process.argv.slice(1);
const skipTarget = (src) => path.basename(src) !== "target";
const hipp = path.join(root, "exes/hippunfold");
const rootManifest = fs.readFileSync(path.join(hipp, "Cargo.toml"), "utf8").replace(
  /members\s*=\s*\[[^\]]*\]/,
  "members = [\"exes/hippunfold/core\", \"exes/hippunfold/cli\", \"exes/hippunfold/wasm\"]"
);
fs.writeFileSync(path.join(stage, "Cargo.toml"), rootManifest);
fs.copyFileSync(path.join(hipp, "Cargo.lock"), path.join(stage, "Cargo.lock"));
for (const member of ["core", "cli", "wasm"]) {
  fs.cpSync(path.join(hipp, member), path.join(stage, "exes/hippunfold", member), { recursive: true, filter: skipTarget });
}
for (const shared of ["nifti", "gifti", "native-publish"]) {
  const dest = path.join(stage, "exes", shared);
  fs.cpSync(path.join(root, "exes", shared), dest, { recursive: true, filter: skipTarget });
  const manifestPath = path.join(dest, "Cargo.toml");
  const manifest = fs.readFileSync(manifestPath, "utf8")
    .replace(/\n?\[workspace\]\s*$/m, "\n")
    .replace(/^gzip-zlib-rs\s*=.*$/m, "gzip-zlib-rs = []");
  fs.writeFileSync(manifestPath, manifest);
}
' "$ROOT_DIR" "$stage"

export CARGO_TARGET_DIR="$target_dir"
export RUSTFLAGS="--remap-path-prefix=$stage=/webapps --remap-path-prefix=$cargo_home=/cargo --remap-path-prefix=$sysroot/lib/rustlib/src/rust=/rustc/$commit"

"$WASM_PACK" build "$stage/exes/hippunfold/wasm" --release --target web --out-dir "$out_tmp" --out-name hippunfold_wasm --no-pack -- --locked

# Drop the producers custom section (its wasm-bindgen string varies between cargo install and release binaries)
# and normalize line endings in generated JS/TS glue.
node -e '
const fs = require("node:fs");
const path = require("node:path");
const outDir = process.argv[1];
const wasmPath = path.join(outDir, "hippunfold_wasm_bg.wasm");
const wasm = fs.readFileSync(wasmPath);
const leb = (at) => {
  let value = 0, shift = 0, length = 0, byte;
  do {
    byte = wasm[at + length++];
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
  } while (byte & 0x80);
  return { value, length };
};
const kept = [wasm.subarray(0, 8)];
for (let at = 8; at < wasm.length;) {
  const size = leb(at + 1);
  const end = at + 1 + size.length + size.value;
  const body = at + 1 + size.length;
  const name = wasm[at] === 0 ? leb(body) : null;
  const isProducers = name && wasm.subarray(body + name.length, body + name.length + name.value).toString("utf8") === "producers";
  if (!isProducers) kept.push(wasm.subarray(at, end));
  at = end;
}
fs.writeFileSync(wasmPath, Buffer.concat(kept));
for (const name of ["hippunfold_wasm.js", "hippunfold_wasm.d.ts", "hippunfold_wasm_bg.wasm.d.ts"]) {
  const p = path.join(outDir, name);
  fs.writeFileSync(p, fs.readFileSync(p, "utf8").replaceAll("\r\n", "\n"));
}
' "$out_tmp"

if [[ "$mode" == check ]]; then
  status=0
  for file in "${FILES[@]}"; do
    if [[ -f "$OUT_DIR/$file" ]] && cmp -s "$out_tmp/$file" "$OUT_DIR/$file"; then
      echo "PASS packages/hippunfold/wasm/$file equals a rebuild from source ($(sha256sum < "$OUT_DIR/$file" | cut -c1-16))"
    else
      echo "FAIL packages/hippunfold/wasm/$file differs from a rebuild from source: committed $(sha256sum < "$OUT_DIR/$file" 2>/dev/null | cut -c1-16 || echo missing), rebuilt $(sha256sum < "$out_tmp/$file" | cut -c1-16)" >&2
      status=1
    fi
  done
  if [[ $status -ne 0 ]]; then
    echo "Run 'bash exes/hippunfold/wasm/build.sh' on Linux and commit packages/hippunfold/wasm/." >&2
  fi
  exit $status
fi

mkdir -p "$OUT_DIR"
for file in "${FILES[@]}"; do
  cp "$out_tmp/$file" "$OUT_DIR/$file"
done
sha256sum "$OUT_DIR/hippunfold_wasm.js" "$OUT_DIR/hippunfold_wasm_bg.wasm"
