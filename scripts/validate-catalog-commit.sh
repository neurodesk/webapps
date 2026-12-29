#!/usr/bin/env bash
# Sourced only by the trusted publisher, after rechecking the release assets.
# The App push starts an eligible check suite. GITHUB_TOKEN pushes are silent,
# so use that token for deleting the temporary ref and advancing main.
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

# Only the check-only job can opt in. Never accept a branch name as an input.
# Prove the workflow token can't advance a prepared test ref before validation.
if [[ "${VERIFY_RULES:-}" == true ]]; then
  test "$GITHUB_EVENT_NAME:$GITHUB_REF" = 'workflow_dispatch:refs/heads/main'
  test "$(git rev-parse HEAD^)" = "$GITHUB_SHA"
  trial_ref="refs/heads/ci/verify-catalog-$GITHUB_SHA"
  test "$(git_with_token ls-remote --exit-code "$remote" "$trial_ref" | cut -f1)" = "$GITHUB_SHA"
  if denied=$(git_with_token push --quiet "$remote" "HEAD:$trial_ref" 2>&1); then
    echo "::error::The test branch accepted an unchecked commit."
    exit 1
  fi
  echo "$denied"
  grep -qi 'required status check' <<< "$denied"
fi

GH_TOKEN="${CATALOG_STAGE_TOKEN:?Missing catalogue staging token}" \
  git_with_token push --quiet --force-with-lease="$ref:" "$remote" "HEAD:$ref"
trap cleanup_catalog_ref EXIT

# GitHub can take a few seconds to list a new push. Wait for its workflow
# and verify the returned identity independently of the query parameters.
api="repos/$GITHUB_REPOSITORY/actions"
endpoint="$api/workflows/catalog-validation.yml/runs?event=push&branch=$branch&head_sha=$commit&per_page=1"
fields='(.workflow_runs[0] // .) | select(.id != null) | [.id, .head_sha, .head_branch, .actor.login, .event, .status, (.conclusion // "-")] | @tsv'
run=''
started=$SECONDS
deadline=$((started + 1800))
while ((SECONDS < deadline)); do
  if result=$(gh api "$endpoint" --jq "$fields") && [[ -n "$result" ]]; then
    IFS=$'\t' read -r found sha head actor event status conclusion <<< "$result"
    [[ "$found" =~ ^[1-9][0-9]*$ ]]
    test "$sha" = "$commit"
    test "$head" = "$branch"
    test "$actor" = 'neurodesk-webapps-upstream-sync[bot]'
    test "$event" = push
    if [[ -z "$run" ]]; then
      run=$found
      endpoint="$api/runs/$run"
      echo "Checking $commit in $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$run"
    fi
    test "$found" = "$run"
    if [[ "$status" == completed ]]; then
      test "$conclusion" = success
      if [[ "${VERIFY_RULES:-}" == true ]]; then
        cleanup_catalog_ref
        git_with_token push --quiet "$remote" "HEAD:$trial_ref"
        test "$(git_with_token ls-remote --exit-code "$remote" "$trial_ref" | cut -f1)" = "$commit"
        echo "The test branch accepted the same commit after validation."
      fi
      # Keep the branch until the checked commit is on main or the push fails.
      return 0
    fi
  fi
  if [[ -z "$run" ]] && ((SECONDS - started >= 300)); then
    echo "::error::No catalogue validation run appeared for $commit within five minutes."
    exit 1
  fi
  if ((SECONDS - started >= 120)); then sleep 30; else sleep 10; fi
done
echo "::error::Catalogue checks did not finish in 30 minutes"
exit 1
