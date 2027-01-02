#!/bin/sh
# Verify an installer package WITHOUT installing it: expand it, check the executable's
# signature, dependencies, absence of build-machine paths, and that it runs offline.
#
#   verify_macos_pkg.sh FILE.pkg [--allow-adhoc]
set -eu
repo=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
pkg=${1:?usage: verify_macos_pkg.sh FILE.pkg}
adhoc_flag=
case "${2:-}" in
	--allow-adhoc) adhoc_flag=--allow-adhoc ;;
	'') ;;
	*) echo "Unknown option: $2" >&2; exit 2 ;;
esac
exec python3 "$repo/scripts/lib/macos_notarize.py" verify-pkg "$pkg" \
	--binary usr/local/lib/synthsr/libwebgpu_dawn.dylib \
	--binary usr/local/bin/synthsr \
	--self-check-binary usr/local/bin/synthsr \
	--allow-dep @rpath/libwebgpu_dawn.dylib \
	--require-rpath usr/local/bin/synthsr=@executable_path/../lib/synthsr \
	--script-name verify_macos_pkg.sh \
	${adhoc_flag:+"$adhoc_flag"}
