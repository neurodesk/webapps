#!/usr/bin/env bash
# Run the native CLI on every section of a parity set and check Steps 1A-1D and the export
# against its container fixtures. Usage: scripts/parity.sh PARITY_DIR [extra CLI
# arguments]. SECTIONS="A B" restricts the run to those fixture sections.
set -euo pipefail
dir=$1; shift
bin=${CARGO_TARGET_DIR:-$(dirname "$0")/../target}/release/histo2mri-parity
status=0
for fx in "$dir"/fixtures/*/cpu12; do
  section=$(basename "$(dirname "$fx")")
  if [ -n "${SECTIONS:-}" ] && [[ " $SECTIONS " != *" $section "* ]]; then continue; fi
  # Inputs as recorded in the fixture's command line.
  read -r sub sample stain rss < <(python3 -c '
import json, sys
c = json.load(open(sys.argv[1]))["command"]
a = lambda f, d=None: c[c.index(f) + 1] if f in c else d
print(a("--participant-label"), a("--sample-label"), a("--stain-label"), a("--ransac-sample-size", "5"))' "$fx/manifest.json")
  base=sub-${sub}_sample-${sample}_stain-${stain}
  read -r px orient rot flip crop shape < <(python3 -c '
import json, sys, glob
c = json.load(open(sys.argv[1]))
s = next(json.load(open(f)) for f in glob.glob(sys.argv[2]) if "SectionOrientation" in json.load(open(f)))
m = c.get("Measurements", {})
j = lambda k: ",".join(str(int(v)) for v in m[k]) if m.get(k) else "none"
print(",".join(str(v) for v in c["PixelSize"]), s["SectionOrientation"], s["SectionRotation"], s.get("SectionFlip") or "none",
      j("crop_origin_xy"), j("source_shape_hw"))' \
    "$dir/cleanslide/sub-$sub/micr/${base}_desc-clean_BF.json" "$dir/bids_view/sub-$sub/micr/${base}*.json")
  crop_args=()
  [ "$crop" = none ] || crop_args+=(--crop-origin-xy "$crop")
  [ "$shape" = none ] || crop_args+=(--source-shape-hw "$shape")
  echo "== $section"
  rc=0
  out=$("$bin" run \
    --histo "$dir/cleanslide/sub-$sub/micr/${base}_desc-clean_BF.tif" \
    --histo-mask "$dir/cleanslide/sub-$sub/micr/${base}_desc-tissue_mask.tif" \
    --mri "$dir/bids_view/sub-$sub/anat/sub-${sub}_T1w.nii.gz" \
    --mri-mask "$dir/bids_view/derivatives/brainmask/sub-$sub/anat/sub-${sub}_desc-brain_mask.nii.gz" \
    --pixel-size-um "$px" --orientation "$orient" --rotation "$rot" --flip "$flip" \
    --ransac-sample-size "$rss" --subject "sub-$sub" --sample "sample-$sample" --stain "$stain" \
    --section-id "$base" "${crop_args[@]}" --fixtures "$fx" "$@") || rc=$?
  if [ -n "${VERBOSE:-}" ]; then echo "$out"; else echo "$out" | grep -Ev '^\[PASS\]' || true; fi
  echo "gates passed: $(echo "$out" | grep -c '^\[PASS\]'), failed: $(echo "$out" | grep -c '^\[FAIL\]')"
  [ "$rc" -eq 0 ] || status=1
done
exit $status
