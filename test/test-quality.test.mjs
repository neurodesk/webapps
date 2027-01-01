import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { formatReport, scanTestQuality } from '../scripts/lib/test-quality.mjs';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';

async function fixtureRepo(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'test-quality-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', root]);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}

test('flags built-in restatements, tautologies, static metadata, direct/indirect guards, assertionless tests, and trivial returns', async (t) => {
  const root = await fixtureRepo(t, {
    'apps/demo/test/bad.test.js': `
      import test from 'node:test';
      import assert, { equal } from 'node:assert/strict';
      import { APP, parseValue, getDefault, renderChart } from '../src/app.js';

      test('app config is frozen', () => {
        assert.ok(Object.isFrozen(APP));
      });

      test('app id is lowercase kebab-case', () => {
        assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
      });

      test('map get returns undefined for missing key', () => {
        assert.equal(new Map().get('missing'), undefined);
      });

      test('tautology', () => {
        assert.ok(true);
      });

      test('handles null input gracefully', () => {
        assert.equal(parseValue(null), null);
      });

      test('indirect guard via local variable', () => {
        const result = parseValue(null);
        equal(result, null);
      });

      test('does not crash on empty input even with regex or mock throw', () => {
        const mock = () => { throw new Error('unused'); };
        const RE = /a/;
        RE.test(renderChart([], mock));
      });

      test('trivial zero-arg return', () => {
        assert.equal(getDefault(), null);
      });

      test('parent with nested subtest', async (sub) => {
        await sub.test('nested assertionless subtest', () => {
          renderChart([]);
        });
      });
    `,
    'apps/demo/test/test_bad.py': `
import unittest

def test_no_assertions():
    x = 1 + 1

def test_tautology():
    assert True

def test_builtin_dict_get():
    assert {}.get('a') is None

def test_trivial_return():
    assert get_nothing() is None

def test_handles_none_guard():
    assert parse_none(None) is None

class GuardTests(unittest.TestCase):
    def test_unittest_none_guard(self):
        self.assertIsNone(parse_none(None))
`,
  });

  const report = scanTestQuality({ cwd: root });
  const byTitle = new Map(report.findings.map((f) => [f.title, f.rule]));
  assert.equal(byTitle.get('app config is frozen'), 'builtin-or-constant-check');
  assert.equal(byTitle.get('app id is lowercase kebab-case'), 'builtin-or-constant-check');
  assert.equal(byTitle.get('map get returns undefined for missing key'), 'builtin-or-constant-check');
  assert.equal(byTitle.get('tautology'), 'builtin-or-constant-check');
  assert.equal(byTitle.get('handles null input gracefully'), 'guard-clause-only');
  assert.equal(byTitle.get('indirect guard via local variable'), 'guard-clause-only');
  assert.equal(byTitle.get('does not crash on empty input even with regex or mock throw'), 'assertionless-test');
  assert.equal(byTitle.get('trivial zero-arg return'), 'trivial-return-only');
  assert.equal(byTitle.get('nested assertionless subtest'), 'assertionless-test');
  assert.equal(byTitle.get('test_no_assertions'), 'assertionless-test');
  assert.equal(byTitle.get('test_tautology'), 'builtin-or-constant-check');
  assert.equal(byTitle.get('test_builtin_dict_get'), 'builtin-or-constant-check');
  assert.equal(byTitle.get('test_trivial_return'), 'trivial-return-only');
  assert.equal(byTitle.get('test_handles_none_guard'), 'guard-clause-only');
  assert.equal(byTitle.get('test_unittest_none_guard'), 'guard-clause-only');
  assert.match(formatReport(report), /15 performative test finding\(s\)/);
});

test('flags duplicate tests across layers, single-package proxy tests, same-scope duplicates, and copy-pasted files', async (t) => {
  const sharedTest = `
    test('fft inverse recovers the original signal', () => {
      const input = [1, 2, 3, 4];
      const spectrum = fft(input);
      assert.deepEqual(ifft(spectrum), input);
    });
  `;
  const repeatedFile = `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import { check } from '../src/check.js';
    test('checks contract', () => {
      assert.deepEqual(check({ a: 1 }), { ok: true, a: 1 });
    });
  `;
  const root = await fixtureRepo(t, {
    'packages/core/package.json': JSON.stringify({ name: '@neurodesk/core' }),
    'packages/core/test/core.test.js': `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { fft, ifft } from '../src/fft.js';
      ${sharedTest}
    `,
    'packages/other/package.json': JSON.stringify({ name: '@neurodesk/other' }),
    'packages/other/test/other.test.js': `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { normalize } from '../src/norm.js';
      test('normalizes vector', () => { assert.deepEqual(normalize([2, 0]), [1, 0]); });
    `,
    'apps/core/test/core.test.js': `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { fft, ifft } from '@neurodesk/core/fft';
      ${sharedTest}
    `,
    // Cross-package interaction test should NOT be flagged as package-proxy-test
    'apps/combined/test/integration.test.js': `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { fft } from '@neurodesk/core/fft';
      import { normalize } from '@neurodesk/other/norm';
      test('normalizes spectrum magnitude', () => {
        assert.deepEqual(normalize(fft([1, 0])), [1, 0]);
      });
    `,
    'apps/dup/test/dup.test.js': `
      import test, { describe } from 'node:test';
      import assert from 'node:assert/strict';
      import { compute } from '../src/compute.js';
      test('same name', () => { assert.equal(compute(2), 4); });
      test('same name', () => { assert.equal(compute(3), 9); });
      describe('mode A', () => {
        test('shared subtest name', () => { assert.equal(compute(4), 16); });
      });
      describe('mode B', () => {
        test('shared subtest name', () => { assert.equal(compute(5), 25); });
      });
    `,
    'apps/a/test/config.test.js': repeatedFile,
    'apps/b/test/config.test.js': repeatedFile,
    'apps/c/test/config.test.js': repeatedFile,
  });

  const report = scanTestQuality({ cwd: root });
  const rules = new Set(report.findings.map((f) => f.rule));
  assert.ok(rules.has('duplicate-across-layers'));
  assert.ok(rules.has('package-proxy-test'));
  assert.ok(rules.has('duplicate-test-in-file'));
  assert.ok(rules.has('duplicate-test-file'));
  assert.ok(!report.findings.some((f) => f.file === 'apps/combined/test/integration.test.js'), 'cross-package interaction test is allowed');
  assert.ok(!report.findings.some((f) => f.title === 'shared subtest name'), 'same title under different describe blocks is allowed');
});

test('accepts mathematical identities, negated expect checks, numeric zero bounds, local helpers, and reasoned waivers; rejects empty waivers', async (t) => {
  const root = await fixtureRepo(t, {
    'packages/math/test/identities.test.js': `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { ncc, roundHalfToEven, clamp, sum, forward, adjoint, fallbackConfig } from '../src/math.js';

      function close(a, b, tol = 1e-6) {
        assert.ok(Math.abs(a - b) <= tol, \`\${a} vs \${b}\`);
      }

      test('ncc is invariant under positive gain and offset', () => {
        const a = [3, 1, 4, 1, 5, 9];
        close(ncc(a, a.map((v) => 2 * v + 7)), 1);
      });

      test('rounds halves to even across signed inputs', () => {
        assert.deepEqual([-2.5, -1.5, 0.5, 1.5, 2.5].map(roundHalfToEven), [-2, -2, 0, 2, 2]);
      });

      test('clamp at zero and sum of empty array satisfy boundary identities', () => {
        assert.equal(clamp(0), 0);
        assert.equal(sum([]), 0);
      });

      test('negated expect on null input proves non-null fallback', () => {
        expect(fallbackConfig(null)).not.toBeNull();
      });

      test('forward and adjoint satisfy the inner-product identity', () => {
        const x = [1, -2, 3];
        const y = [4, 5, -6];
        const lhs = forward(x).reduce((s, v, i) => s + v * y[i], 0);
        const rhs = adjoint(y).reduce((s, v, i) => s + v * x[i], 0);
        close(lhs, rhs);
      });

      // test-quality: allow guard-clause-only — regression for upstream null sentinel contract
      test('waived guard clause', () => {
        assert.equal(fallbackConfig(null), null);
      });

      // test-quality: allow guard-clause-only
      test('waiver without reason is rejected', () => {
        assert.equal(clamp(1), 1);
      });
    `,
    'packages/math/test/test_real.py': `
import subprocess, sys

def check_close(a, b):
    assert abs(a - b) < 1e-6

def test_identity():
    check_close(2.0 * 3.0, 6.0)

def test_subprocess_contract():
    subprocess.run([sys.executable, '-c', 'pass'], check=True)
`,
  });

  const report = scanTestQuality({ cwd: root });
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].rule, 'invalid-waiver');
});

test('fails closed on zero matched files and parse errors, and accepts relative/absolute file paths', async (t) => {
  const emptyRoot = await fixtureRepo(t, { 'README.md': '# empty\n' });
  assert.throws(() => scanTestQuality({ cwd: emptyRoot }), /No test files matched/);

  const brokenRoot = await fixtureRepo(t, {
    'apps/demo/test/broken.test.js': 'test("unclosed", () => { assert.ok(1);\n',
  });
  const file = 'apps/demo/test/broken.test.js';
  for (const path of [`./${file}`, join(brokenRoot, file)]) {
    const report = scanTestQuality({ cwd: brokenRoot, files: [path] });
    assert.deepEqual(report.findings.map(({ file, rule }) => [file, rule]), [[file, 'parse-error']], path);
  }
});

test('quality workflow runs the test-quality check in its correctness job', async () => {
  const quality = YAML.parse(await readFile(join(repoRoot, '.github/workflows/quality.yml'), 'utf8'));
  const runs = quality.jobs.correctness.steps.flatMap((step) => (step.run ? [step.run] : []));
  assert.ok(runs.includes('pnpm check:test-quality'));
});
