#!/bin/sh
# Notarize, staple and validate a signed installer package.
#
#   notarize_macos.sh FILE.pkg [KEYCHAIN_PROFILE]
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
repo=$(CDPATH= cd -- "$root/../.." && pwd)
pkg=${1:?usage: notarize_macos.sh FILE.pkg [KEYCHAIN_PROFILE]}
profile=${2:-synthseg-notary}
verify=${VERIFY_MACOS_PKG:-$root/scripts/verify_macos_pkg.sh}
exec python3 "$repo/scripts/lib/macos_notarize.py" notarize "$pkg" "$profile" \
	--verifier "$verify" \
	--script-name notarize_macos.sh
