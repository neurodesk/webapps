#!/usr/bin/env bash
# Regenerates test/fixtures/upstream-reference/ with upstream MuscleMap (PyTorch), independent of
# this app's ONNX export and JavaScript pipeline.
#
#   MUSCLEMAP_UPSTREAM=<clone of https://github.com/MuscleMap/MuscleMap at the revision in model-sources/release.json> \
#   MUSCLEMAP_PYTHON=<python with scripts/requirements-reference.txt installed> \
#   bash scripts/make_upstream_reference.sh
#
# Run the verified upstream code with its original crop behavior. Set MUSCLEMAP_CHECKPOINT to
# reuse a local v1.4 checkpoint. Otherwise fetch it from the pinned Zenodo release.
# Overlap 0 and a 5-slice chunk match what the browser test selects.
# After regenerating, update the fixture SHA-256 and counts in test/upstream-reference.mjs and the
# versions in the fixture README.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app_dir="$(dirname "$script_dir")"
: "${MUSCLEMAP_UPSTREAM:?clone of MuscleMap/MuscleMap}"
python="${MUSCLEMAP_PYTHON:-python3}"
scratch="${TMPDIR:-$app_dir/.tmp_model_release}"
mkdir -p "$scratch"
work="$(mktemp -d "$scratch/musclemap-upstream-reference.XXXXXX")"
trap 'rm -rf -- "$work"' EXIT
name="body_mri_s0175_slab"

node "$script_dir/write_body_slab.mjs" "$work/$name.nii" ${MUSCLEMAP_BODY_SOURCE:+"$MUSCLEMAP_BODY_SOURCE"}
weights=(--download-checkpoint)
if [[ -n "${MUSCLEMAP_CHECKPOINT:-}" ]]; then
  weights=(--checkpoint "$MUSCLEMAP_CHECKPOINT")
fi
"$python" "$script_dir/generate_upstream_reference.py" \
  --input "$work/$name.nii" --output "$work/out" \
  --upstream-directory "$MUSCLEMAP_UPSTREAM/scripts" \
  --release "$app_dir/model-sources/release.json" "${weights[@]}" \
  --model wholebody --model-version 1.4 --chunk-size 5 --overlap-percent 0
"$python" "$script_dir/pack_upstream_reference.py" "$work/out/${name}_dseg.nii.gz" \
  "$app_dir/test/fixtures/upstream-reference/${name}_musclemap-wholebody-v1.4_dseg.nii.gz"
shasum -a 256 "$app_dir/test/fixtures/upstream-reference/${name}_musclemap-wholebody-v1.4_dseg.nii.gz"
