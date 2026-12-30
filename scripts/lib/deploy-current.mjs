// Decide whether a main-branch deployment candidate is still publishable.
//
// A candidate may publish when `main` equals it, or when `main` is strictly
// ahead of it and every net file difference is a modification of an automatic
// download listing (`registry/standalone.json` or `registry/scanner-releases.json`).
// Under the publication lock (`checkLive: true`), the newest `main` deployment
// recorded in `site-publication` (and `github-pages`) must also be an ancestor
// of, or equal to, the candidate so the deployed sites never move backwards.

export const ALLOWED_LISTING_PATHS = Object.freeze([
  'registry/standalone.json',
  'registry/scanner-releases.json',
]);

// `site-publication` is recorded before `deploy-workers` updates any host, so a
// partly finished Worker rollout cannot be overwritten by an older candidate.
// `github-pages` is also checked to cover the rollout before the first
// `site-publication` record exists and any direct Pages deployment.
export const DEPLOYMENT_ENVIRONMENTS = Object.freeze([
  'site-publication',
  'github-pages',
]);

// GitHub's REST compare endpoint caps `files` at 300 entries without a
// truncation flag. Treat 300+ files as potentially truncated (superseded).
export const MAX_COMPARE_FILES = 300;

const ALLOWED_LISTING_SET = new Set(ALLOWED_LISTING_PATHS);
const FULL_SHA = /^[0-9a-f]{40}$/;
const COMPARE_STATUSES = new Set(['identical', 'ahead', 'behind', 'diverged']);

export function validateSha(value, label) {
  if (typeof value !== 'string' || !FULL_SHA.test(value)) {
    throw new Error(`Invalid ${label} SHA: ${JSON.stringify(value)}`);
  }
  return value;
}

export function validateCompare(data, label, { requireFiles = false } = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Invalid compare response for ${label}: expected object`);
  }
  const { status, ahead_by: aheadBy, behind_by: behindBy, files } = data;
  if (typeof status !== 'string' || !COMPARE_STATUSES.has(status)) {
    throw new Error(`Invalid compare status for ${label}: ${JSON.stringify(status)}`);
  }
  if (!Number.isSafeInteger(aheadBy) || aheadBy < 0) {
    throw new Error(`Invalid compare ahead_by for ${label}: ${JSON.stringify(aheadBy)}`);
  }
  if (!Number.isSafeInteger(behindBy) || behindBy < 0) {
    throw new Error(`Invalid compare behind_by for ${label}: ${JSON.stringify(behindBy)}`);
  }
  if (
    (status === 'identical' && (aheadBy !== 0 || behindBy !== 0))
    || (status === 'ahead' && (aheadBy <= 0 || behindBy !== 0))
    || (status === 'behind' && (aheadBy !== 0 || behindBy <= 0))
    || (status === 'diverged' && (aheadBy <= 0 || behindBy <= 0))
  ) {
    throw new Error(`Inconsistent compare counts for ${label}: status=${status}, ahead_by=${aheadBy}, behind_by=${behindBy}`);
  }
  let normalizedFiles = null;
  if (requireFiles) {
    if (!Array.isArray(files)) {
      throw new Error(`Invalid compare files for ${label}: expected array`);
    }
    normalizedFiles = files.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Invalid compare file entry at index ${index} for ${label}`);
      }
      if (typeof entry.filename !== 'string' || entry.filename.length === 0) {
        throw new Error(`Invalid compare filename at index ${index} for ${label}`);
      }
      if (typeof entry.status !== 'string' || entry.status.length === 0) {
        throw new Error(`Invalid compare file status at index ${index} for ${label}`);
      }
      if (
        entry.previous_filename !== undefined
        && entry.previous_filename !== null
        && (typeof entry.previous_filename !== 'string' || entry.previous_filename.length === 0)
      ) {
        throw new Error(`Invalid compare previous_filename at index ${index} for ${label}`);
      }
      return {
        filename: entry.filename,
        status: entry.status,
        previous_filename: entry.previous_filename ?? null,
      };
    });
  }
  return { status, ahead_by: aheadBy, behind_by: behindBy, files: normalizedFiles };
}

export function validateLatestDeploymentSha(deployments) {
  if (!Array.isArray(deployments)) {
    throw new Error('Invalid deployments response: expected array');
  }
  if (deployments.length === 0) return null;
  const latest = deployments[0];
  if (!latest || typeof latest !== 'object' || Array.isArray(latest)) {
    throw new Error('Invalid deployment entry: expected object');
  }
  return validateSha(latest.sha, 'deployed');
}

function isAllowedListingFile(entry) {
  return (
    ALLOWED_LISTING_SET.has(entry.filename)
    && entry.previous_filename == null
    && entry.status === 'modified'
  );
}

export function decideMainCurrency({ candidate, mainSha, mainCompare = null, strict = false }) {
  const validCandidate = validateSha(candidate, 'candidate');
  const validMain = validateSha(mainSha, 'main');
  if (validCandidate === validMain) {
    return { current: true, reason: `matches main (${validMain.slice(0, 9)})` };
  }
  if (strict) {
    return { current: false, reason: `superseded by main ${validMain.slice(0, 9)} (strict mode)` };
  }
  const compare = validateCompare(mainCompare, `${validCandidate.slice(0, 9)}...${validMain.slice(0, 9)}`, { requireFiles: true });
  if (compare.status === 'identical') {
    throw new Error(`Inconsistent compare status "identical" for distinct commits ${validCandidate}...${validMain}`);
  }
  if (compare.status !== 'ahead') {
    return { current: false, reason: `main (${validMain.slice(0, 9)}) is ${compare.status} relative to candidate` };
  }
  if (compare.files.length >= MAX_COMPARE_FILES) {
    return { current: false, reason: `diff to main (${validMain.slice(0, 9)}) reached the ${MAX_COMPARE_FILES}-file API cap` };
  }
  const other = compare.files.filter((file) => !isAllowedListingFile(file));
  if (other.length > 0) {
    const sample = other.slice(0, 3).map((file) => file.filename).join(', ');
    return { current: false, reason: `newer non-listing changes on main (${validMain.slice(0, 9)}): ${sample}` };
  }
  if (compare.files.length === 0) {
    return { current: true, reason: `main (${validMain.slice(0, 9)}) is ahead with no net file changes` };
  }
  const listings = compare.files.map((file) => file.filename).join(', ');
  return { current: true, reason: `main (${validMain.slice(0, 9)}) is ahead by download listings only (${listings})` };
}

export function decideLiveMonotonicity({ candidate, liveSha, liveCompare = null, environment = 'site-publication' }) {
  const validCandidate = validateSha(candidate, 'candidate');
  if (liveSha === null) {
    return { current: true, reason: `no prior ${environment} deployment` };
  }
  const validLive = validateSha(liveSha, 'deployed');
  if (validLive === validCandidate) {
    return { current: true, reason: `matches live ${environment} deployment ${validLive.slice(0, 9)}` };
  }
  const compare = validateCompare(liveCompare, `${validLive.slice(0, 9)}...${validCandidate.slice(0, 9)}`, { requireFiles: false });
  if (compare.status === 'identical') {
    throw new Error(`Inconsistent compare status "identical" for distinct commits ${validLive}...${validCandidate}`);
  }
  if (compare.status === 'ahead') {
    return { current: true, reason: `advances live ${environment} deployment ${validLive.slice(0, 9)}` };
  }
  if (compare.status === 'diverged') {
    // Divergence cannot happen on a linear main branch; fail visibly instead of
    // silently skipping every future deployment.
    throw new Error(`Candidate ${validCandidate.slice(0, 9)} diverged from live ${environment} deployment ${validLive.slice(0, 9)} on main`);
  }
  return { current: false, reason: `candidate is behind live ${environment} deployment ${validLive.slice(0, 9)}` };
}

export async function evaluateDeployCurrent({
  candidate,
  strict = false,
  checkLive = false,
  environments = DEPLOYMENT_ENVIRONMENTS,
  getMainSha,
  compare,
  getDeployments,
}) {
  const validCandidate = validateSha(candidate, 'candidate');
  const mainSha = validateSha(await getMainSha(), 'main');

  let mainCompare = null;
  if (validCandidate !== mainSha && !strict) {
    mainCompare = await compare(validCandidate, mainSha);
  }
  const mainDecision = decideMainCurrency({
    candidate: validCandidate,
    mainSha,
    mainCompare,
    strict,
  });
  if (!mainDecision.current) {
    return { current: false, reason: mainDecision.reason, mainSha, liveShas: {} };
  }
  if (!checkLive) {
    return { current: true, reason: mainDecision.reason, mainSha, liveShas: {} };
  }

  const liveShas = {};
  const uniqueChecks = [];
  const seenShas = new Set();
  for (const environment of environments) {
    const sha = validateLatestDeploymentSha(await getDeployments(environment));
    liveShas[environment] = sha;
    if (sha !== null && !seenShas.has(sha)) {
      seenShas.add(sha);
      uniqueChecks.push({ environment, sha });
    }
  }
  if (uniqueChecks.length === 0) {
    return {
      current: true,
      reason: `${mainDecision.reason}; no prior main deployment`,
      mainSha,
      liveShas,
    };
  }

  const liveReasons = [];
  for (const { environment, sha } of uniqueChecks) {
    let liveCompare = null;
    if (sha !== validCandidate) {
      liveCompare = await compare(sha, validCandidate);
    }
    const liveDecision = decideLiveMonotonicity({
      candidate: validCandidate,
      liveSha: sha,
      liveCompare,
      environment,
    });
    if (!liveDecision.current) {
      return { current: false, reason: liveDecision.reason, mainSha, liveShas };
    }
    liveReasons.push(liveDecision.reason);
  }
  return {
    current: true,
    reason: `${mainDecision.reason}; ${liveReasons.join('; ')}`,
    mainSha,
    liveShas,
  };
}
