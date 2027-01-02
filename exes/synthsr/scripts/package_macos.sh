#!/bin/sh
# Build a signed macOS installer package for synthsr.
#
#   package_macos.sh <version>
#
# Environment:
#   MACOS_SIGN_IDENTITY       "Developer ID Application: ..." or its SHA-1, or "-" for ad-hoc.
#   MACOS_INSTALLER_IDENTITY  "Developer ID Installer: ..." or its SHA-1. Unset = unsigned.
#
# The package installs /usr/local/bin/synthsr and /usr/local/lib/synthsr/libwebgpu_dawn.dylib.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
repo=$(CDPATH= cd -- "$root/../.." && pwd)
version=${1:?usage: package_macos.sh VERSION}
exec python3 "$repo/scripts/lib/macos_notarize.py" package-pkg \
	--name synthsr \
	--version "$version" \
	--identifier org.neurodesk.synthsr \
	--dist-dir "$root/dist" \
	--binary "$root/target/release/libwebgpu_dawn.dylib=usr/local/lib/synthsr/libwebgpu_dawn.dylib" \
	--binary "$root/target/release/synthsr=usr/local/bin/synthsr" \
	--self-check-dest usr/local/bin/synthsr \
	--minos 13.4 \
	--allow-dep @rpath/libwebgpu_dawn.dylib
