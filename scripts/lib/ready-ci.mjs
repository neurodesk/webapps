// Check the jobs of this exact ready attempt against the planner. needs alone
// can report success for a matrix with a cancelled leg. Matrix names may be
// truncated, so count distinct job IDs per family, not unique display names.
const APP_MATRICES = {
  'app-tests': 'apps',
  'app-tests-batch': 'app_batches',
  'browser-e2e': 'browser_apps',
  'browser-e2e-batch': 'browser_batches',
  'browser-e2e-gpu': 'gpu_apps',
};
const SITE = ['composite-site', 'site-runtime', 'site-audit', 'site-e2e', 'site-mobile', 'site-catalog'];
const INACTIVE = ['turbo-cache-retention', 'example-cache-retention', 'processing-workflows', 'agent-interactions', 'full-plan-withheld'];

function rows(text, name) {
  const matrix = JSON.parse(text);
  if (!Array.isArray(matrix?.include) || !matrix.include.length) throw new Error(`Missing rows for ${name}`);
  return matrix.include;
}

export function readyPlan(env) {
  return Object.fromEntries(Object.entries(env)
    .filter(([key]) => key.startsWith('PLAN_'))
    .map(([key, value]) => [key.slice(5).toLowerCase(), value]));
}

export function verifyReadyCi(plan, webmcpShards, jobs) {
  const flag = (name) => {
    if (!['true', 'false'].includes(plan[name])) throw new Error(`Missing or invalid ${name}`);
    return plan[name] === 'true';
  };
  if (flag('withheld')) throw new Error('Full plan withheld. Check app-plan, then use full-ci and Re-run all jobs if needed.');
  if (!['run', 'skip'].includes(plan.easter_egg)) throw new Error('Invalid easter_egg decision');
  const site = flag('has_site');
  const all = flag('all_apps');
  const expected = new Map([
    ['app-plan', 1], ['workspace-contracts', 1],
    ['package-tests (general)', 1], ['package-tests (numerical)', 1],
    ['full-plan', Number(flag('full_plan'))],
    ['homepage-easter-egg', Number(plan.easter_egg === 'run')],
    ...INACTIVE.map((name) => [name, 0]),
    ...SITE.map((name) => [name, Number(site)]),
    ['site-webmcp-interaction', site ? rows(webmcpShards, 'WebMCP').length : 0],
  ]);
  for (const [name, key] of Object.entries(APP_MATRICES)) {
    const matrix = rows(plan[key], key);
    const active = flag(`has_${key}`);
    const empty = matrix.length === 1 && (matrix[0].app === '__none__' || matrix[0].batch === '__none__');
    if (active === empty) throw new Error(`Inconsistent matrix for ${key}`);
    expected.set(name, active && !(key === 'gpu_apps' && all) ? matrix.length : 0);
  }

  const passed = new Map();
  for (const { name, conclusion } of jobs) {
    if (name === 'webapps-ci') continue;
    const family = name.replace(/ \(.*/, '');
    const matrix = Object.hasOwn(APP_MATRICES, family) || family === 'site-webmcp-interaction';
    const key = matrix ? family : name;
    if (!expected.has(key)) throw new Error(`Unexpected job ${name}`);
    if (expected.get(key) === 0 && name === key && conclusion === 'skipped') continue;
    if (conclusion !== 'success') throw new Error(`${name}: ${conclusion ?? 'incomplete'}`);
    if (matrix && name === family) throw new Error(`Missing matrix values for ${name}`);
    passed.set(key, (passed.get(key) ?? 0) + 1);
  }
  for (const [name, count] of expected) {
    const actual = passed.get(name) ?? 0;
    if (count !== actual) throw new Error(`${name}: ${actual} passing jobs, expected ${count}`);
  }
}
