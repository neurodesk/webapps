#!/usr/bin/env bash
# Build wasm/ants2d.{mjs,wasm}: ANTs antsRegistration (2D float only) at the ANTs commit and
# ITK-Wasm Emscripten image pinned by packages/hmc-registration and packages/n4.
#
#   bash packages/hippunfold/ants2d/scripts/build.sh /absolute/build/dir
#   bash packages/hippunfold/ants2d/scripts/build.sh --check /absolute/build/dir
set -euo pipefail
mode=build
if [ "${1:-}" = --check ]; then
  mode=check
  shift
fi
if [ $# -ne 1 ]; then
  echo "usage: $0 [--check] /absolute/build/dir" >&2
  exit 2
fi
root=$(cd "$(dirname "$0")/../../../.." && pwd)
build=$1
case "$build" in /*) ;; *) echo 'Build directory must be absolute' >&2; exit 1;; esac
mkdir -p "$build"
commit=52bc0ab588102682587303d31c720de94e6ef6c1
toolchain=itkwasm/emscripten@sha256:d6c35290a9f1c5cfeb8168c18bbf64d78394cd111b6a19c6091921e98a3aaa1d
if [ ! -f "$build/ants-$commit/Examples/antsRegistration.cxx" ]; then
  if [ ! -f "$build/ants.tar.gz" ]; then
    curl --fail --location "https://codeload.github.com/ANTsX/ANTs/tar.gz/$commit" -o "$build/ants.tar.gz"
  fi
  mkdir -p "$build/ants-$commit"
  tar -xzf "$build/ants.tar.gz" --strip-components=1 -C "$build/ants-$commit"
fi
docker run --rm --network none --memory "${ANTS2D_BUILD_MEMORY:-8g}" --entrypoint bash \
  -e SOURCE_DATE_EPOCH=1749580381 \
  -v "$build:/build" -v "$root/packages/hippunfold/ants2d:/source:ro" \
  "$toolchain" -c "rm -rf /build/wasm && emcmake cmake -S /source -B /build/wasm -DITK_DIR=/ITK-build -DANTS_SOURCE_DIR=/build/ants-$commit -DCMAKE_BUILD_TYPE=Release && cmake --build /build/wasm -j 1"
if [ "$mode" = check ]; then
  status=0
  for file in ants2d.wasm ants2d.mjs; do
    committed=$(sha256sum < "$root/packages/hippunfold/ants2d/wasm/$file" | cut -c1-64)
    rebuilt=$(sha256sum < "$build/wasm/$file" | cut -c1-64)
    if cmp -s "$build/wasm/$file" "$root/packages/hippunfold/ants2d/wasm/$file"; then
      echo "PASS ants2d/wasm/$file equals a rebuild from source ($committed)"
    else
      echo "FAIL ants2d/wasm/$file differs from a rebuild from source: committed $committed, rebuilt $rebuilt" >&2
      status=1
    fi
  done
  exit "$status"
fi
mkdir -p "$root/packages/hippunfold/ants2d/wasm"
cp "$build/wasm/ants2d.mjs" "$build/wasm/ants2d.wasm" "$root/packages/hippunfold/ants2d/wasm/"
sha256sum "$root/packages/hippunfold/ants2d/wasm/ants2d.mjs" "$root/packages/hippunfold/ants2d/wasm/ants2d.wasm"
