#!/bin/sh
# Build a signed macOS installer package for synthseg.
#
#   package_macos.sh <version>
#
# Environment:
#   MACOS_SIGN_IDENTITY       "Developer ID Application: ..." or its SHA-1, or "-" for ad-hoc.
#   MACOS_INSTALLER_IDENTITY  "Developer ID Installer: ..." or its SHA-1 (a different certificate). Unset = unsigned.
#
# The package installs /usr/local/bin/synthseg (model embedded, ONNX Runtime statically linked).
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
repo=$(CDPATH= cd -- "$root/../.." && pwd)
version=${1:?usage: package_macos.sh VERSION}
exec python3 "$repo/scripts/lib/macos_notarize.py" package-pkg \
	--name synthseg \
	--version "$version" \
	--identifier org.neurodesk.synthseg \
	--dist-dir "$root/dist" \
	--binary "$root/target/release/synthseg=usr/local/bin/synthseg" \
	--self-check-dest usr/local/bin/synthseg \
	--minos 13.4
