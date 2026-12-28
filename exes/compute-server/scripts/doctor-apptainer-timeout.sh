#!/usr/bin/env bash
# Linux smoke test for the real CLI. Supply the absolute path to libfaketime.so.1.
# Only the server clock is accelerated. The outer timeout uses real time.
set -euo pipefail

clock=${1:?usage: bash scripts/doctor-apptainer-timeout.sh /path/to/libfaketime.so.1 [binary]}
binary=${2:-target/debug/neurodesk-compute}
[[ "$clock" = /* && -f "$clock" && -x "$binary" ]]
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work"/{bin,scratch,data}
printf 'sif' > "$work/image.simg"
cat > "$work/bin/apptainer" <<'SH'
#!/bin/sh
unset LD_PRELOAD FAKETIME
if [ "$MARKER" = yes ]; then
  echo 'INFO:    Converting SIF file to temporary sandbox...' >&2
fi
# Wake the runtime periodically so it observes the accelerated clock.
while echo progress >&2; do /bin/sleep 0.1; done
SH
chmod +x "$work/bin/apptainer"

for marker in no yes; do
  code=0
  timeout -k 3 12 env -i PATH="$work/bin" HOME="$work" TMPDIR="$work/scratch" \
    MARKER="$marker" LD_PRELOAD="$clock" FAKETIME='+0 x30' TOKIO_WORKER_THREADS=2 \
    "$binary" doctor --runner apptainer --cpu --image "$work/image.simg" \
    --data-dir "$work/data" > "$work/report" 2>&1 || code=$?
  echo "Unpack notice $marker, doctor exit $code"
  [[ "$code" = 1 ]]
  grep -F 'NeSVoR (nesvor): unconfirmed' "$work/report"
  if [[ "$marker" = yes ]]; then
    grep -F 'unpacks the whole image' "$work/report"
  elif grep -F 'unpacks the whole image' "$work/report"; then
    echo 'Unexpected unpacking advice without a conversion notice' >&2
    exit 1
  fi
  [[ -z "$(ls -A "$work/scratch")" ]]
done
