const [current, total] = (process.env.NEURODESK_E2E_SHARD || '').split('/').map(Number);
const splitPatterns = (value) => (value || '').split(',').map((entry) => entry.trim()).filter(Boolean);
const shardMatch = splitPatterns(process.env.NEURODESK_E2E_SHARD_MATCH);
const shardIgnore = splitPatterns(process.env.NEURODESK_E2E_SHARD_IGNORE);
const hasFileGroupShard = shardMatch.length > 0 || shardIgnore.length > 0;
// Pull requests and pushes to main leave out @slow tests (NEURODESK_E2E_SKIP_SLOW),
// @heavy ones for an app a change reaches only through shared code (NEURODESK_E2E_SKIP_HEAVY),
// and @gpu-owned / @cpu-owned @heavy tests when the peer lane owns them in the same run.
const skipped = [
  process.env.NEURODESK_E2E_SKIP_SLOW === '1' && '@slow',
  process.env.NEURODESK_E2E_SKIP_HEAVY === '1' && '@heavy',
  process.env.NEURODESK_E2E_SKIP_GPU_OWNED === '1' && '@gpu-owned',
  process.env.NEURODESK_E2E_SKIP_CPU_OWNED === '1' && '@cpu-owned',
].filter(Boolean);
const retriesEnv = process.env.NEURODESK_E2E_RETRIES;
const ciRetries = retriesEnv !== undefined && retriesEnv !== ''
  ? Number(retriesEnv)
  : (process.env.CI ? 1 : 0);
export const e2eTier = {
  ...(skipped.length ? { grepInvert: new RegExp(skipped.join('|')) } : {}),
  ...(shardMatch.length ? { testMatch: shardMatch } : {}),
  ...(shardIgnore.length ? { testIgnore: shardIgnore } : {}),
  ...(!hasFileGroupShard && total > 1 ? { shard: { current, total } } : {}),
  ...(ciRetries > 0 ? { retries: ciRetries } : {}),
};
