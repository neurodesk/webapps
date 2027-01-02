#!/bin/sh
set -eu
repo=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
profile=${1:?usage: store_notary_credentials.sh PROFILE APPLE_ID TEAM_ID}
apple_id=${2:?usage: store_notary_credentials.sh PROFILE APPLE_ID TEAM_ID}
team_id=${3:?usage: store_notary_credentials.sh PROFILE APPLE_ID TEAM_ID}
exec python3 "$repo/scripts/lib/macos_notarize.py" store-credentials "$profile" "$apple_id" "$team_id"
