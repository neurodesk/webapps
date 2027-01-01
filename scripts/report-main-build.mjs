import { createGitHubClient } from './lib/nightly-failures.mjs';
import { reportMainBuild } from './lib/main-broken.mjs';

// Opens or closes the "main is broken" issue for main-ci's build job (scripts/lib/main-broken.mjs).
const { GH_TOKEN: token, GITHUB_REPOSITORY: repository, BUILD_RESULT: result, GITHUB_SHA: sha, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt } = process.env;
console.log(JSON.stringify(await reportMainBuild({ client: createGitHubClient({ token, repository }), repository, result, sha, runId, attempt })));
