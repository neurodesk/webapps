#!/usr/bin/env bash
# Resolves the pinned threaded ITK-Wasm Emscripten toolchain image and prints its reference to stdout.
# Uses the published GHCR digest when available locally or pullable; otherwise builds a
# source-content-addressed local tag from scripts/itkwasm-emscripten-threaded/Dockerfile.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
pinned_digest="ghcr.io/neurodesk/itkwasm-emscripten-threaded@sha256:bbf51bcb7aa04d1d00bfb9af178feb8dcf7f1d1dd1f45a35f5db7b62ef8f3648"
source_hash=$(cat "$script_dir/Dockerfile" "$script_dir/patch-itk.py" | sha256sum | cut -c1-12)
local_tag="neurodesk/itkwasm-emscripten-threaded:itk-5.4.6-${source_hash}"

if [ -n "${ITKWASM_THREADED_TOOLCHAIN:-}" ]; then
  echo "$ITKWASM_THREADED_TOOLCHAIN"
  exit 0
fi

if docker image inspect "$pinned_digest" >/dev/null 2>&1; then
  echo "$pinned_digest"
  exit 0
fi

if docker pull "$pinned_digest" >&2; then
  echo "$pinned_digest"
  exit 0
fi

echo "Could not pull $pinned_digest; falling back to local build of $local_tag from $script_dir/Dockerfile..." >&2
if ! docker image inspect "$local_tag" >/dev/null 2>&1; then
  jobs=$(nproc 2>/dev/null || echo 4)
  if [ "$jobs" -gt 8 ]; then jobs=8; fi
  docker build --platform linux/amd64 --build-arg "BUILD_JOBS=$jobs" -t "$local_tag" "$script_dir" >&2
fi

echo "$local_tag"
