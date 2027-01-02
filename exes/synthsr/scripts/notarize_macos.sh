#!/bin/sh
# Notarize, staple and validate a signed installer package.
#
#   notarize_macos.sh FILE.pkg [KEYCHAIN_PROFILE]
#
# VERIFY_MACOS_PKG names the payload verifier, run as VERIFIER FILE.pkg; it defaults to
# this directory's verify_macos_pkg.sh. exes/node-cli supplies its own.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
repo=$(CDPATH= cd -- "$root/../.." && pwd)
verify=${VERIFY_MACOS_PKG:-$root/scripts/verify_macos_pkg.sh}
pkg=${1:?usage: notarize_macos.sh FILE.pkg [KEYCHAIN_PROFILE]}
profile=${2:-synthsr-notary}
exec python3 "$repo/scripts/lib/macos_notarize.py" notarize "$pkg" "$profile" \
	--verifier "$verify" \
	--require-team-env \
	--script-name notarize_macos.sh
