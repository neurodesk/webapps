#!/usr/bin/env bash
# Sourced only by the trusted publisher, after rechecking the release assets.
# Push a temporary ref with GITHUB_TOKEN, which does not start push workflows.
# Dispatch the read-only checks and wait for their exact run and commit.
set -euo pipefail
remote="${GITHUB_SERVER_URL%/}/${GITHUB_REPOSITORY}.git"
commit=$(git rev-parse HEAD)
branch="automation/catalog-$commit"
ref="refs/heads/$branch"
git_with_token() {
  GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL%/}/.extraheader" \
    GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)" \
    git "$@"
}
cleanup_catalog_ref() {
  # Never delete someone else's ref, including one moved during the checks.
  git_with_token push --quiet --force-with-lease="$ref:$commit" "$remote" ":$ref" ||
    echo "::warning::Could not clean up $ref"
  trap - EXIT
}
git_with_token push --quiet --force-with-lease="$ref:" "$remote" "HEAD:$ref"
trap cleanup_catalog_ref EXIT

# Wait for visibility before the one POST. A lost POST response doesn't
# establish whether GitHub started a run, so never blindly dispatch twice.
for pause in 1 2 4 8 16; do
  if staged=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/$branch" --jq .object.sha); then
    test "$staged" = "$commit"
    break
  fi
  sleep "$pause"
done
test "$staged" = "$commit"
api="repos/$GITHUB_REPOSITORY/actions"
run=$(gh api -H 'X-GitHub-Api-Version: 2026-03-10' "$api/workflows/catalog-validation.yml/dispatches" \
  -f ref="$branch" -f "inputs[candidate]=$commit" --jq .workflow_run_id)
[[ "$run" =~ ^[1-9][0-9]*$ ]]
echo "Checking $commit in $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$run"
# Allow runner queueing for both jobs. Poll less often during long waits.
started=$SECONDS
deadline=$((started + 1800))
while ((SECONDS < deadline)); do
  interval=10
  if ((SECONDS - started >= 120)); then interval=30; fi
  if ! result=$(gh api "$api/runs/$run" --jq '[.head_sha, .status, .conclusion] | @tsv'); then
    sleep "$interval"
    continue
  fi
  read -r sha status conclusion <<< "$result"
  test "$sha" = "$commit"
  if [[ "$status" == completed ]]; then
    test "$conclusion" = success
    # Keep the branch until the checked commit is on main or the push fails.
    return 0
  fi
  sleep "$interval"
done
echo "::error::Catalogue checks did not finish in 30 minutes"
gh api --method POST "$api/runs/$run/cancel" || echo "::warning::Could not cancel validation $run"
exit 1
