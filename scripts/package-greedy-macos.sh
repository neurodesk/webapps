#!/bin/bash
set -euo pipefail

[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || { echo 'Apple ARM macOS is required' >&2; exit 2; }
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
version=$(node -p "require('$root/apps/greedy/package.json').version")
identity=${MACOS_SIGN_IDENTITY:--}
installer_identity=${MACOS_INSTALLER_IDENTITY:-}
suffix=-adhoc
if [[ "$identity" != - ]]; then
    : "${installer_identity:?Set MACOS_INSTALLER_IDENTITY}"
    : "${EXPECTED_TEAM_ID:?Set EXPECTED_TEAM_ID}"
    : "${NOTARY_PROFILE:?Set NOTARY_PROFILE}"
    suffix=
fi
pkg="$root/exes/greedy/dist/greedy-$version-macos-arm64$suffix.pkg"
python3 "$root/scripts/lib/macos_notarize.py" package-pkg \
    --name greedy \
    --version "$version" \
    --identifier org.neurodesk.greedy-rs \
    --dist-dir "$root/exes/greedy/dist" \
    --binary "$root/exes/greedy/target/release/greedy-rs=usr/local/bin/greedy-rs" \
    --extra "$root/exes/greedy/README.md=usr/local/share/greedy-rs/README.md" \
    --extra "$root/exes/greedy/LICENSE=usr/local/share/greedy-rs/LICENSE" \
    --extra "$root/exes/greedy/NOTICE=usr/local/share/greedy-rs/NOTICE" \
    --extra "$root/exes/greedy/THIRD_PARTY_NOTICES.md=usr/local/share/greedy-rs/THIRD_PARTY_NOTICES.md" \
    --minos none
if [[ "$identity" != - ]]; then
    python3 -c '
import os, pathlib, subprocess, sys
sys.path.insert(0, sys.argv[1])
import macos_notarize
pkg = pathlib.Path(sys.argv[2])
macos_notarize.check_pkg_signature(pkg, team=os.environ["EXPECTED_TEAM_ID"])
subprocess.run(["xcrun", "notarytool", "submit", str(pkg), "--keychain-profile", os.environ["NOTARY_PROFILE"], "--wait"], check=True)
macos_notarize.stapler_with_retry("staple", pkg)
macos_notarize.stapler_with_retry("validate", pkg)
subprocess.run(["spctl", "--assess", "--type", "install", "--verbose=4", str(pkg)], check=True)
' "$root/scripts/lib" "$pkg"
fi
work=$(mktemp -d "${TMPDIR:?}/greedy-pkg.XXXXXX")
trap 'rm -rf "$work"' EXIT
pkgutil --expand-full "$pkg" "$work/expanded"
extracted=$(find "$work/expanded" -type f -path '*/usr/local/bin/greedy-rs' -print -quit)
[[ -n "$extracted" ]]
codesign --verify --strict "$extracted"
python3 "$root/scripts/package-greedy.py" verify "$extracted" > "$pkg.validation.txt"
(cd "$(dirname "$pkg")" && shasum -a 256 "$(basename "$pkg")") > "$pkg.sha256"
if [[ "$identity" != - ]]; then
    pkgutil --check-signature "$pkg" >> "$pkg.validation.txt"
    python3 -c 'import pathlib, sys; sys.path.insert(0, sys.argv[1]); import macos_notarize; print(macos_notarize.stapler_with_retry("validate", pathlib.Path(sys.argv[2])), end="")' "$root/scripts/lib" "$pkg" >> "$pkg.validation.txt" 2>&1
fi
# The digest of the stapled package; the Standalone catalog accepts a receipt only when it records it.
printf 'sha256: %s\n' "$(cat "$pkg.sha256")" >> "$pkg.validation.txt"

if [[ "$identity" != - ]]; then
    mkdir -p "$root/packages/greedy/native/macos-arm64"
    cp "$extracted" "$root/packages/greedy/native/macos-arm64/greedy-rs"
fi
