#!/usr/bin/env bash
# Builds wasm/niftyreg.{mjs,wasm}: NiftyReg 1.5.69.6 (reg_aladin, reg_resample, reg_f3d)
# using the pinned ITK-Wasm Emscripten container image, single-threaded (no SharedArrayBuffer).
# Docker, curl, python3 and sha256sum are required.
#
#   bash packages/niftyreg/scripts/build.sh /absolute/build/dir          rebuild and copy into wasm/
#   bash packages/niftyreg/scripts/build.sh --check /absolute/build/dir  rebuild and fail unless both
#                                                                        files equal the committed ones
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

root=$(cd "$(dirname "$0")/../../.." && pwd)
build=$1
case "$build" in /*) ;; *) echo 'Build directory must be absolute' >&2; exit 1;; esac
mkdir -p "$build"

commit=8ad2f11507ddedb09ed74a9bd97377b70532ee75
archive_sha256=35f69b4947f50ad2ada8516f575610b4c5701347afed6382c5bba34cef221c12
toolchain=itkwasm/emscripten@sha256:d6c35290a9f1c5cfeb8168c18bbf64d78394cd111b6a19c6091921e98a3aaa1d
source_date_epoch=1796515200

archive="$build/niftyreg-$commit.zip"
src="$build/niftyreg-$commit"
if [ ! -f "$archive" ]; then
  curl --fail --location "https://github.com/KCL-BMEIS/niftyreg/archive/$commit.zip" -o "$archive"
fi
echo "$archive_sha256  $archive" | sha256sum --check --quiet
if [ ! -f "$src/reg-apps/reg_aladin.cpp" ]; then
  python3 -c "import zipfile, sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$archive" "$build"
fi

docker run --rm --network none --memory "${NIFTYREG_BUILD_MEMORY:-4g}" --entrypoint bash \
  -e SOURCE_DATE_EPOCH="$source_date_epoch" \
  -v "$build:/build" -v "$root/packages/niftyreg:/source:ro" \
  "$toolchain" -c "
    set -euo pipefail
    rm -rf /build/wasm
    emcmake cmake -S /source -B /build/wasm \
      -DNIFTYREG_SOURCE_DIR=/build/niftyreg-$commit \
      -DCMAKE_BUILD_TYPE=Release
    cmake --build /build/wasm -j 4
  "

if [ "$mode" = check ]; then
  status=0
  for file in niftyreg.wasm niftyreg.mjs; do
    committed=$(sha256sum < "$root/packages/niftyreg/wasm/$file" | cut -c1-64)
    rebuilt=$(sha256sum < "$build/wasm/$file" | cut -c1-64)
    if cmp -s "$build/wasm/$file" "$root/packages/niftyreg/wasm/$file"; then
      echo "PASS wasm/$file equals a rebuild from source ($committed)"
    else
      echo "FAIL wasm/$file differs from a rebuild from source: committed $committed, rebuilt $rebuilt" >&2
      status=1
    fi
  done
  if [ "$status" -ne 0 ]; then
    echo "Run 'bash packages/niftyreg/scripts/build.sh /absolute/build/dir' and commit wasm/." >&2
  fi
  exit "$status"
fi

mkdir -p "$root/packages/niftyreg/wasm"
cp "$build/wasm/niftyreg.mjs" "$build/wasm/niftyreg.wasm" "$root/packages/niftyreg/wasm/"
sha256sum "$root/packages/niftyreg/wasm/niftyreg.mjs" "$root/packages/niftyreg/wasm/niftyreg.wasm"
