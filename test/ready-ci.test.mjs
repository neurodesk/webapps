import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyReadyCi } from '../scripts/lib/ready-ci.mjs';

const matrices = {
  apps: 'app-tests', app_batches: 'app-tests-batch', browser_apps: 'browser-e2e',
  browser_batches: 'browser-e2e-batch', gpu_apps: 'browser-e2e-gpu',
};
const matrix = JSON.stringify({ include: [{ app: 'a' }, { app: 'b' }] });
const placeholder = JSON.stringify({ include: [{ app: '__none__' }] });
const passed = (name) => ({ name, conclusion: 'success' });

function fixture({ active = true, all = false } = {}) {
  const plan = {
    withheld: 'false', full_plan: String(active), has_site: String(active),
    easter_egg: active ? 'run' : 'skip', all_apps: String(all),
  };
  const jobs = [
    ...['app-plan', 'workspace-contracts', 'package-tests (general)', 'package-tests (numerical)'].map(passed),
    { name: 'webapps-ci', conclusion: null },
    { name: 'full-plan-withheld', conclusion: 'skipped' },
  ];
  for (const [key, family] of Object.entries(matrices)) {
    plan[`has_${key}`] = String(active);
    plan[key] = active ? matrix : placeholder;
    if (active && !(key === 'gpu_apps' && all)) jobs.push(passed(`${family} (a)`), passed(`${family} (b)`));
    else jobs.push({ name: family, conclusion: 'skipped' });
  }
  if (active) jobs.push(...[
    'full-plan', 'homepage-easter-egg', 'composite-site', 'site-audit', 'site-runtime', 'site-e2e',
    'site-mobile', 'site-catalog', 'site-webmcp-interaction (1, 2)', 'site-webmcp-interaction (2, 2)',
  ].map(passed));
  else jobs.push({ name: 'composite-site', conclusion: 'skipped' });
  return { plan, jobs };
}

test('ready verification admits intentional skips but refuses withheld or inconsistent evidence', () => {
  const { plan, jobs } = fixture({ active: false });
  verifyReadyCi(plan, '', jobs);
  assert.throws(() => verifyReadyCi({ ...plan, withheld: 'true' }, '', jobs), /withheld/);
  assert.throws(() => verifyReadyCi({ ...plan, apps: matrix }, '', jobs), /Inconsistent/);
  assert.throws(() => verifyReadyCi({ ...plan, has_site: '' }, '', jobs), /has_site/);
  assert.throws(() => verifyReadyCi(plan, '', [...jobs, passed('unexpected')]), /Unexpected/);
  const whole = fixture({ all: true });
  verifyReadyCi(whole.plan, matrix, whole.jobs);
  assert.throws(() => verifyReadyCi(whole.plan, matrix, [...whole.jobs, passed('browser-e2e-gpu (a)')]), /browser-e2e-gpu/);
});

test('one absent, skipped, cancelled, incomplete or failed leg blocks every active family', () => {
  const { plan, jobs } = fixture();
  verifyReadyCi(plan, matrix, jobs);
  for (const target of jobs.filter((job) => job.conclusion === 'success')) {
    const rest = jobs.filter((job) => job !== target);
    assert.throws(() => verifyReadyCi(plan, matrix, rest), /expected/, target.name);
    for (const conclusion of ['skipped', 'cancelled', 'timed_out', null, 'failure']) {
      assert.throws(() => verifyReadyCi(plan, matrix, [...rest, { ...target, conclusion }]), /skipped|cancelled|timed_out|incomplete|failure/, target.name);
    }
  }
  assert.throws(() => verifyReadyCi(plan, matrix, [...jobs, passed('browser-e2e (extra)')]), /expected 2/);
  assert.throws(() => verifyReadyCi(plan, '{"include":[]}', jobs), /WebMCP/);
});
