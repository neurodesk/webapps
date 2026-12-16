import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import parser from '@neurodesk/code-quality';
import { upstreamAppPrefixes } from './upstream-apps.mjs';

const TEST_FILE_RE = /(?:^|\/)(?:test|tests|src|js|tools|scripts)\/.*(?:\.test|_test)\.[cm]?[jt]sx?$|^test\/.*\.test\.[cm]?[jt]sx?$/;
const PY_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/;
const STANDALONE_HELPER_RE = /^(?:assert|expect|check|verify|close|approx|compare|validate|ensure|require|must|test|run.*(?:check|test|suite|workflow|parity))/i;
const GUARD_TITLE_RE = /\b(empty|null|undefined|no-?op|noop|none|missing|doesn't crash|does not crash|without crashing|does not throw|doesn't throw|when false|when disabled)\b/i;
const HIGHER_ORDER_METHODS = new Set(['map', 'filter', 'every', 'some', 'flatMap', 'reduce', 'reduceRight', 'find', 'findIndex', 'forEach']);
const WAIVER_RE = /test-quality:\s*(allow(?:-file)?)\s+([a-z0-9-]+)(?:\s*(?:—|--|:)\s*(.*))?$/i;

function isSkippedPath(file, upstreamPrefixes) {
  if (file.includes('node_modules/') || file.startsWith('dist/') || file.startsWith('dist-sites/')) return true;
  for (const prefix of upstreamPrefixes) {
    if (file.startsWith(prefix)) return true;
  }
  return false;
}

export function normalizeTestPath(cwd, filePath) {
  const rel = relative(cwd, resolve(cwd, filePath)).split(sep).join('/');
  return rel.replace(/^\.\//, '');
}

export function discoverTestFiles(cwd) {
  const upstreamPrefixes = upstreamAppPrefixes(cwd);
  const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd,
    encoding: 'utf8',
  }).split('\0').filter(Boolean);
  const files = [...new Set(tracked)]
    .filter((file) => !isSkippedPath(file, upstreamPrefixes) && existsSync(join(cwd, file)))
    .sort();
  return {
    jsFiles: files.filter((file) => TEST_FILE_RE.test(file) && !file.endsWith('.bench.test.ts') && !file.endsWith('.bench.test.js')),
    pyFiles: files.filter((file) => PY_TEST_FILE_RE.test(file)),
  };
}

function walk(node, visit, { skipFunctions = false } = {}) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit, { skipFunctions });
    return;
  }
  if (typeof node.type !== 'string') return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') continue;
    if (skipFunctions && (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'FunctionDeclaration') && key === 'body') {
      continue;
    }
    walk(value, visit, { skipFunctions });
  }
}

function parseJs(source, file) {
  const options = {
    ecmaVersion: 'latest',
    sourceType: 'module',
    ecmaFeatures: { jsx: file.endsWith('x') },
    loc: true,
    range: true,
    comment: true,
  };
  try {
    return parser.parse(source, options);
  } catch {
    return parser.parse(source, { ...options, sourceType: 'script' });
  }
}

function parseWaivers(ast, file) {
  const byLine = new Map();
  const fileLevel = new Set();
  const invalid = [];
  for (const comment of ast.comments ?? []) {
    const match = comment.value.trim().match(WAIVER_RE);
    if (!match) continue;
    const isFileLevel = match[1].toLowerCase() === 'allow-file';
    const rule = match[2].toLowerCase();
    const reason = (match[3] ?? '').trim();
    const line = comment.loc.end.line;
    if (reason.length < 10) {
      invalid.push({
        file,
        line: comment.loc.start.line,
        rule: 'invalid-waiver',
        title: `waiver for ${rule}`,
        message: `Inline test-quality waiver for "${rule}" must include a concrete reason (at least 10 characters).`,
      });
      continue;
    }
    if (isFileLevel) fileLevel.add(rule);
    else {
      byLine.set(line + 1, { rule, reason });
      byLine.set(line + 2, { rule, reason });
    }
  }
  return { byLine, fileLevel, invalid };
}

function isDescribeCall(node) {
  if (node.type !== 'CallExpression') return false;
  const { callee } = node;
  if (callee.type === 'Identifier' && (callee.name === 'describe' || callee.name === 'suite')) return true;
  if (callee.type === 'MemberExpression' && callee.object?.type === 'Identifier' && (callee.object.name === 'test' || callee.object.name === 'describe' || callee.object.name === 'suite') && callee.property?.type === 'Identifier' && (callee.property.name === 'describe' || callee.property.name === 'suite')) {
    return true;
  }
  return false;
}

function isTestCall(node) {
  if (node.type !== 'CallExpression') return false;
  const { callee } = node;
  if (callee.type === 'Identifier' && (callee.name === 'test' || callee.name === 'it')) return true;
  if (callee.type === 'MemberExpression' && callee.property?.type === 'Identifier') {
    const obj = callee.object;
    const prop = callee.property.name;
    // t.test(...)
    if (obj.type === 'Identifier' && prop === 'test') return true;
    // test.it(...), test.skip(...), it.skip(...), test.todo(...)
    if (obj.type === 'Identifier' && (obj.name === 'test' || obj.name === 'it') && ['it', 'skip', 'concurrent', 'serial'].includes(prop)) return true;
  }
  // it.each(...)(title, cb) / test.each(...)(title, cb)
  if (callee.type === 'CallExpression' && callee.callee?.type === 'MemberExpression' && callee.callee.object?.type === 'Identifier' && (callee.callee.object.name === 'it' || callee.callee.object.name === 'test') && callee.callee.property?.name === 'each') {
    return true;
  }
  return false;
}

function getTestTitle(args) {
  const first = args[0];
  if (!first) return null;
  if (first.type === 'Literal' && typeof first.value === 'string') return first.value;
  if (first.type === 'TemplateLiteral' && first.expressions.length === 0) return first.quasis[0]?.value?.cooked ?? null;
  return null;
}

function getTestCallback(args) {
  for (let i = args.length - 1; i >= 0; i -= 1) {
    const arg = args[i];
    if (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') return arg;
  }
  return null;
}

function collectNamedAssertImports(ast) {
  const map = new Map(); // localName -> canonical `assert.<method>`
  for (const stmt of ast.body) {
    if (stmt.type !== 'ImportDeclaration') continue;
    const src = stmt.source.value;
    if (src !== 'node:assert' && src !== 'node:assert/strict' && src !== 'assert' && src !== 'assert/strict') continue;
    for (const spec of stmt.specifiers) {
      if (spec.type === 'ImportSpecifier') {
        map.set(spec.local.name, `assert.${spec.imported.name}`);
      } else if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
        map.set(spec.local.name, 'assert');
      }
    }
  }
  return map;
}

function parseAssertionCall(node, assertImports) {
  if (node.type !== 'CallExpression') return null;
  const { callee } = node;
  if (callee.type === 'Identifier') {
    const mapped = assertImports.get(callee.name);
    if (mapped) {
      const kind = mapped === 'assert' ? 'assert' : mapped;
      return {
        kind,
        negated: false,
        actual: node.arguments[0] ?? null,
        expected: node.arguments[1] ?? null,
        node,
      };
    }
    if (callee.name === 'assert') {
      return { kind: 'assert', negated: false, actual: node.arguments[0] ?? null, expected: null, node };
    }
    return null;
  }
  if (callee.type === 'MemberExpression') {
    const chain = [];
    let cur = callee;
    while (cur.type === 'MemberExpression') {
      if (cur.property?.type === 'Identifier') chain.unshift(cur.property.name);
      cur = cur.object;
    }
    // assert.<method>(...) or t.assert.<method>(...)
    if (cur.type === 'Identifier') {
      if (cur.name === 'assert' || assertImports.get(cur.name) === 'assert') {
        const method = chain[chain.length - 1] ?? '';
        return {
          kind: `assert.${method}`,
          negated: method === 'notEqual' || method === 'notStrictEqual' || method === 'notDeepEqual' || method === 'doesNotMatch',
          actual: node.arguments[0] ?? null,
          expected: node.arguments[1] ?? null,
          node,
        };
      }
      if (chain.length >= 2 && chain[0] === 'assert') {
        const method = chain[chain.length - 1];
        return {
          kind: `assert.${method}`,
          negated: method === 'notEqual' || method === 'notStrictEqual' || method === 'notDeepEqual' || method === 'doesNotMatch',
          actual: node.arguments[0] ?? null,
          expected: node.arguments[1] ?? null,
          node,
        };
      }
    }
    // expect(target)[.not][.resolves|.rejects].<matcher>(...)
    if (cur.type === 'CallExpression') {
      const isExpect =
        (cur.callee?.type === 'Identifier' && cur.callee.name === 'expect') ||
        (cur.callee?.type === 'MemberExpression' && cur.callee.object?.type === 'Identifier' && cur.callee.object.name === 'expect');
      if (isExpect && chain.length > 0) {
        const matcher = chain[chain.length - 1];
        const negated = chain.includes('not');
        return {
          kind: `expect.${matcher}`,
          negated,
          actual: cur.arguments[0] ?? null,
          expected: node.arguments[0] ?? null,
          node,
        };
      }
    }
  }
  return null;
}

function isPureLiteral(node) {
  if (!node) return false;
  if (node.type === 'Literal') return true;
  if (node.type === 'Identifier' && node.name === 'undefined') return true;
  if (node.type === 'ArrayExpression') return node.elements.every((el) => el && isPureLiteral(el));
  if (node.type === 'ObjectExpression') return node.properties.every((p) => p.type === 'Property' && !p.computed && isPureLiteral(p.value));
  return false;
}

function isNullishOrEmptyArg(node, { includeZeroAndFalse = false } = {}) {
  if (!node) return false;
  if (node.type === 'Literal') {
    if (node.value === null || node.value === '') return true;
    if (includeZeroAndFalse && (node.value === false || node.value === 0)) return true;
    return false;
  }
  if (node.type === 'Identifier' && node.name === 'undefined') return true;
  if (node.type === 'ArrayExpression' && node.elements.length === 0) return true;
  if (node.type === 'ObjectExpression' && node.properties.length === 0) return true;
  if (node.type === 'NewExpression' && node.callee?.type === 'Identifier' && /^(Uint|Int|Float)\d+Array$|^ArrayBuffer$|^Map$|^Set$/.test(node.callee.name)) {
    return node.arguments.length === 0 || (node.arguments.length === 1 && node.arguments[0].type === 'Literal' && node.arguments[0].value === 0);
  }
  return false;
}

function isTautology(assertion, source) {
  const { kind, negated, actual, expected } = assertion;
  if (negated) return false;
  if ((kind === 'assert.ok' || kind === 'assert') && actual?.type === 'Literal' && actual.value === true) return true;
  if (kind === 'expect.toBeTruthy' && actual?.type === 'Literal' && actual.value === true) return true;
  if (['assert.equal', 'assert.strictEqual', 'assert.deepEqual', 'assert.deepStrictEqual', 'expect.toBe', 'expect.toEqual', 'expect.toStrictEqual'].includes(kind)) {
    if (actual && expected && isPureLiteral(actual) && isPureLiteral(expected)) {
      const aSrc = source.slice(actual.range[0], actual.range[1]).trim();
      const eSrc = source.slice(expected.range[0], expected.range[1]).trim();
      if (aSrc === eSrc) return true;
    }
  }
  return false;
}

function isStaticMetadataOrBuiltinAssertion(assertion, source, { hasDynamicImport = false } = {}) {
  const { kind, negated, actual } = assertion;
  const text = source.slice(assertion.node.range[0], assertion.node.range[1]);
  if (isTautology(assertion, source)) return true;
  if (/Object\.(isFrozen|isSealed)\s*\(/.test(text)) return true;
  if (kind === 'expect.toBeDefined' && !negated) return true;
  if (!hasDynamicImport && actual && actual.type === 'UnaryExpression' && actual.operator === 'typeof') return true;
  if (actual && actual.type === 'CallExpression' && actual.callee?.type === 'MemberExpression' && actual.callee.object?.name === 'Array' && actual.callee.property?.name === 'isArray') return true;
  if (actual && actual.type === 'MemberExpression' && actual.object?.type === 'Identifier' && actual.object.name === 'APP' && ['id', 'title', 'version'].includes(actual.property?.name)) {
    return true;
  }
  if (actual && actual.type === 'CallExpression' && actual.callee?.type === 'MemberExpression') {
    const recv = actual.callee.object;
    const method = actual.callee.property?.type === 'Identifier' ? actual.callee.property.name : '';
    if (HIGHER_ORDER_METHODS.has(method)) return false;
    const argsAreLiteral = actual.arguments.every(isPureLiteral);
    if (argsAreLiteral && isPureLiteral(recv)) return true;
    if (argsAreLiteral && recv.type === 'NewExpression' && recv.callee?.type === 'Identifier' && ['Map', 'Set', 'Object', 'Array'].includes(recv.callee.name)) {
      return recv.arguments.every(isPureLiteral);
    }
  }
  return false;
}

function collectLocalHelpers(ast, assertImports) {
  const bodies = new Map();
  for (const stmt of ast.body) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id) {
      bodies.set(stmt.id.name, stmt.body);
    } else if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id.type === 'Identifier' && decl.init && (decl.init.type === 'ArrowFunctionExpression' || decl.init.type === 'FunctionExpression')) {
          bodies.set(decl.id.name, decl.init.body);
        }
      }
    }
  }
  const asserting = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, body] of bodies) {
      if (asserting.has(name)) continue;
      let hasAssert = false;
      walk(body, (n) => {
        if (hasAssert) return;
        if (n.type === 'ThrowStatement' || parseAssertionCall(n, assertImports)) {
          hasAssert = true;
        } else if (n.type === 'CallExpression' && n.callee.type === 'Identifier') {
          const calleeName = n.callee.name;
          if (asserting.has(calleeName) || STANDALONE_HELPER_RE.test(calleeName)) hasAssert = true;
        }
      });
      if (hasAssert) {
        asserting.add(name);
        changed = true;
      }
    }
  }
  return asserting;
}

function normalizeBody(source, range) {
  return source
    .slice(range[0], range[1])
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectPackageTestedSymbols(cwd, jsFiles) {
  const symbols = new Map();
  for (const file of jsFiles) {
    const match = file.match(/^packages\/([^/]+)\/test\//);
    if (!match) continue;
    const pkgDir = match[1];
    const pkgJsonPath = join(cwd, 'packages', pkgDir, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    const pkgName = JSON.parse(readFileSync(pkgJsonPath, 'utf8')).name;
    if (!pkgName) continue;
    if (!symbols.has(pkgName)) symbols.set(pkgName, new Set());
    const set = symbols.get(pkgName);
    const src = readFileSync(join(cwd, file), 'utf8');
    let ast;
    try { ast = parseJs(src, file); } catch { continue; }
    for (const stmt of ast.body) {
      if (stmt.type !== 'ImportDeclaration') continue;
      const spec = stmt.source.value;
      if (spec.startsWith('../src/') || spec.startsWith('../') || spec === pkgName || spec.startsWith(`${pkgName}/`)) {
        for (const s of stmt.specifiers) {
          if (s.type === 'ImportSpecifier') set.add(s.imported.name);
          else if (s.type === 'ImportDefaultSpecifier') set.add(s.local.name);
          else if (s.type === 'ImportNamespaceSpecifier') set.add('*');
        }
      }
    }
  }
  return symbols;
}

function scanPythonTests(cwd, pyFiles) {
  if (!pyFiles.length) return [];
  const pyScript = `
import ast, json, os, re, sys
cwd = sys.argv[1]
files = json.loads(sys.argv[2])
HELPER = re.compile(r'^(?:assert|expect|check|verify|close|approx|compare|validate|parity|fail|reject|raises)', re.I)
GUARD = re.compile(r'empty|null|none|noop|no_op|crash|not_throw', re.I)
WAIVER = re.compile(r'test-quality:\\s*allow\\s+([a-z0-9-]+)(?:\\s*(?:—|--|:)\\s*(.*))?$', re.I)
findings = []

def is_nullish_empty(node):
    if isinstance(node, ast.Constant):
        return node.value in (None, "")
    if isinstance(node, (ast.List, ast.Tuple, ast.Set, ast.Dict)):
        return len(getattr(node, 'elts', getattr(node, 'keys', []))) == 0
    return False

def is_pure_literal(node):
    if isinstance(node, ast.Constant):
        return True
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        return all(is_pure_literal(e) for e in node.elts)
    if isinstance(node, ast.Dict):
        return all(is_pure_literal(k) and is_pure_literal(v) for k, v in zip(node.keys, node.values) if k is not None)
    return False

for rel in files:
    full = os.path.join(cwd, rel)
    src = open(full, 'r', encoding='utf-8').read()
    try:
        tree = ast.parse(src, filename=rel)
    except SyntaxError as exc:
        findings.append({'file': rel, 'line': exc.lineno or 1, 'rule': 'parse-error', 'title': rel, 'message': f'Failed to parse Python test file: {exc.msg}'})
        continue
    lines = src.splitlines()
    waived_by_line = {}
    for idx, line_text in enumerate(lines, start=1):
        m = WAIVER.search(line_text)
        if m:
            rule, reason = m.group(1).lower(), (m.group(2) or '').strip()
            if len(reason) < 10:
                findings.append({'file': rel, 'line': idx, 'rule': 'invalid-waiver', 'title': f'waiver for {rule}', 'message': f'Inline test-quality waiver for "{rule}" must include a concrete reason (at least 10 characters).'})
            else:
                waived_by_line[idx + 1] = rule
                waived_by_line[idx + 2] = rule

    helpers = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and not node.name.startswith('test_'):
            for sub in ast.walk(node):
                if isinstance(sub, (ast.Assert, ast.Raise)):
                    helpers.add(node.name)
                    break
                if isinstance(sub, ast.Call):
                    fn = sub.func
                    nm = fn.attr if isinstance(fn, ast.Attribute) else (fn.id if isinstance(fn, ast.Name) else '')
                    if HELPER.search(nm):
                        helpers.add(node.name)
                        break

    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) or not node.name.startswith('test_'):
            continue
        waived_rule = waived_by_line.get(node.lineno)
        asserts = []
        calls = []
        for sub in ast.walk(node):
            if isinstance(sub, ast.Assert):
                asserts.append(sub)
            elif isinstance(sub, ast.Call):
                fn = sub.func
                nm = fn.attr if isinstance(fn, ast.Attribute) else (fn.id if isinstance(fn, ast.Name) else '')
                calls.append(nm)
                if nm.startswith('assert') or nm in ('raises', 'check_call', 'check_output'):
                    asserts.append(sub)
                elif nm == 'run' and any(kw.arg == 'check' and isinstance(kw.value, ast.Constant) and kw.value.value is True for kw in sub.keywords):
                    asserts.append(sub)
        if not asserts and not any(nm in helpers or HELPER.search(nm) for nm in calls):
            if waived_rule != 'assertionless-test':
                findings.append({'file': rel, 'line': node.lineno, 'rule': 'assertionless-test', 'title': node.name, 'message': f'Test "{node.name}" has no assertions or assertion helper calls.'})
            continue

        stmts = [s for s in node.body if not (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and isinstance(s.value.value, str))]
        if len(stmts) == 1 and len(asserts) == 1:
            a = asserts[0]
            # Built-in / tautology checks: assert True, assert isinstance({}, dict), assert {}.get('a') is None
            if isinstance(a, ast.Assert):
                t = a.test
                if isinstance(t, ast.Constant) and t.value is True:
                    if waived_rule != 'builtin-or-constant-check':
                        findings.append({'file': rel, 'line': node.lineno, 'rule': 'builtin-or-constant-check', 'title': node.name, 'message': f'Test "{node.name}" asserts a tautology.'})
                    continue
                if isinstance(t, ast.Call) and isinstance(t.func, ast.Name) and t.func.id == 'isinstance' and t.args and is_pure_literal(t.args[0]):
                    if waived_rule != 'builtin-or-constant-check':
                        findings.append({'file': rel, 'line': node.lineno, 'rule': 'builtin-or-constant-check', 'title': node.name, 'message': f'Test "{node.name}" only restates Python isinstance() on a literal.'})
                    continue
                if isinstance(t, ast.Compare) and len(t.ops) == 1 and len(t.comparators) == 1:
                    left, op, right = t.left, t.ops[0], t.comparators[0]
                    if isinstance(op, (ast.Is, ast.Eq)) and isinstance(left, ast.Call):
                        if isinstance(left.func, ast.Attribute) and is_pure_literal(left.func.value) and all(is_pure_literal(arg) for arg in left.args):
                            if waived_rule != 'builtin-or-constant-check':
                                findings.append({'file': rel, 'line': node.lineno, 'rule': 'builtin-or-constant-check', 'title': node.name, 'message': f'Test "{node.name}" only restates built-in method behavior on a literal.'})
                            continue
                        if is_nullish_empty(right):
                            if not left.args and not left.keywords:
                                if waived_rule != 'trivial-return-only':
                                    findings.append({'file': rel, 'line': node.lineno, 'rule': 'trivial-return-only', 'title': node.name, 'message': f'Test "{node.name}" only checks a trivial return value with no surrounding context.'})
                            elif all(is_nullish_empty(arg) for arg in left.args) and all(is_nullish_empty(k.value) for k in left.keywords):
                                if waived_rule != 'guard-clause-only':
                                    findings.append({'file': rel, 'line': node.lineno, 'rule': 'guard-clause-only', 'title': node.name, 'message': f'Test "{node.name}" only verifies a trivial guard-clause return.'})
            elif isinstance(a, ast.Call) and isinstance(a.func, ast.Attribute):
                nm = a.func.attr
                if nm == 'assertIsNone' and len(a.args) == 1 and isinstance(a.args[0], ast.Call):
                    inner = a.args[0]
                    if not inner.args and not inner.keywords:
                        if waived_rule != 'trivial-return-only':
                            findings.append({'file': rel, 'line': node.lineno, 'rule': 'trivial-return-only', 'title': node.name, 'message': f'Test "{node.name}" only checks a trivial return value with no surrounding context.'})
                    elif all(is_nullish_empty(arg) for arg in inner.args) and all(is_nullish_empty(k.value) for k in inner.keywords):
                        if waived_rule != 'guard-clause-only':
                            findings.append({'file': rel, 'line': node.lineno, 'rule': 'guard-clause-only', 'title': node.name, 'message': f'Test "{node.name}" only verifies a trivial guard-clause return.'})
                elif nm == 'assertEqual' and len(a.args) == 2 and isinstance(a.args[0], ast.Call) and is_nullish_empty(a.args[1]):
                    inner = a.args[0]
                    if inner.args and all(is_nullish_empty(arg) for arg in inner.args) and all(is_nullish_empty(k.value) for k in inner.keywords):
                        if waived_rule != 'guard-clause-only':
                            findings.append({'file': rel, 'line': node.lineno, 'rule': 'guard-clause-only', 'title': node.name, 'message': f'Test "{node.name}" only verifies a trivial guard-clause return.'})
print(json.dumps(findings))
`;
  const out = execFileSync('python3', ['-c', pyScript, cwd, JSON.stringify(pyFiles)], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(out);
}

function collectTestBlocks(ast, scopePath = []) {
  const results = [];
  function visit(node, currentScope) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, currentScope);
      return;
    }
    if (typeof node.type !== 'string') return;
    if (isDescribeCall(node)) {
      const label = getTestTitle(node.arguments) ?? `describe@${node.loc.start.line}`;
      const cb = getTestCallback(node.arguments);
      if (cb) visit(cb.body, [...currentScope, label]);
      return;
    }
    if (isTestCall(node)) {
      const cb = getTestCallback(node.arguments);
      if (cb && cb.body.type === 'BlockStatement') {
        const title = getTestTitle(node.arguments);
        // Check if this test itself contains nested subtests (e.g. t.test(...))
        const nested = [];
        visit(cb.body, [...currentScope, title ?? `test@${node.loc.start.line}`]);
        // Only register this test if it does not solely delegate to nested subtests
        let hasNestedTest = false;
        walk(cb.body, (sub) => {
          if (sub !== node && isTestCall(sub) && getTestCallback(sub.arguments)) hasNestedTest = true;
        });
        if (!hasNestedTest) {
          results.push({ node, cb, title, scope: currentScope.join(' > ') });
        }
        return;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') continue;
      visit(value, currentScope);
    }
  }
  visit(ast, scopePath);
  return results;
}

export function scanTestQuality({ cwd, files = null } = {}) {
  const upstreamPrefixes = upstreamAppPrefixes(cwd);
  const discovered = files
    ? (() => {
        const normalized = files.map((f) => normalizeTestPath(cwd, f));
        return {
          jsFiles: normalized.filter((f) => TEST_FILE_RE.test(f) && !isSkippedPath(f, upstreamPrefixes) && existsSync(join(cwd, f))),
          pyFiles: normalized.filter((f) => PY_TEST_FILE_RE.test(f) && !isSkippedPath(f, upstreamPrefixes) && existsSync(join(cwd, f))),
        };
      })()
    : discoverTestFiles(cwd);

  if (discovered.jsFiles.length + discovered.pyFiles.length === 0) {
    throw new Error(`No test files matched in ${cwd}.`);
  }

  const findings = [];
  const packageBodies = new Map();
  const appTests = [];
  const normalizedFiles = new Map();
  const pkgTestedSymbols = collectPackageTestedSymbols(cwd, discovered.jsFiles);

  for (const file of discovered.jsFiles) {
    const full = join(cwd, file);
    const source = readFileSync(full, 'utf8');
    let ast;
    try {
      ast = parseJs(source, file);
    } catch (error) {
      findings.push({
        file,
        line: error.lineNumber ?? 1,
        rule: 'parse-error',
        title: file,
        message: `Failed to parse test file: ${error.message}`,
      });
      continue;
    }

    const waivers = parseWaivers(ast, file);
    findings.push(...waivers.invalid);
    const isWaived = (line, rule) => waivers.fileLevel.has(rule) || waivers.byLine.get(line)?.rule === rule;

    const normFile = source
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const isThinHarness = ast.body.length <= 5 && ast.body.some((s) => s.type === 'ImportDeclaration' && s.source.value.includes('test-utils/'));
    if (file.startsWith('apps/') && !isThinHarness && !waivers.fileLevel.has('duplicate-test-file')) {
      if (!normalizedFiles.has(normFile)) normalizedFiles.set(normFile, []);
      normalizedFiles.get(normFile).push(file);
    }

    // Check package-proxy-test on apps/<id>/test/*.test.* (single @neurodesk/* package only; multi-package tests exercise cross-package interactions)
    if (/^apps\/[^/]+\/test\/.+\.test\.[cm]?[jt]s$/.test(file) && !waivers.fileLevel.has('package-proxy-test')) {
      const imports = ast.body.filter((s) => s.type === 'ImportDeclaration');
      const hasLocalImport = imports.some((s) => s.source.value.startsWith('.'));
      const readsAppFiles = /\b(readFile|readFileSync|existsSync|readdir|loadAppsRegistry|index\.html|automation\.json|examples\.json|package\.json|NOTICE|vendor\/|registry\/|models\/)\b/.test(source);
      const pkgImports = imports.filter((s) => s.source.value.startsWith('@neurodesk/'));
      const uniquePackages = new Set(pkgImports.map((imp) => imp.source.value.split('/').slice(0, 2).join('/')));
      if (!hasLocalImport && !readsAppFiles && uniquePackages.size === 1) {
        const [pkgName] = uniquePackages;
        const tested = pkgTestedSymbols.get(pkgName);
        const importedNames = [];
        for (const imp of pkgImports) {
          for (const s of imp.specifiers) {
            if (s.type === 'ImportSpecifier') importedNames.push(s.imported.name);
            else if (s.type === 'ImportNamespaceSpecifier') importedNames.push('*');
          }
        }
        if (tested && importedNames.length > 0 && importedNames.every((name) => tested.has(name) || (name === '*' && tested.size > 0))) {
          findings.push({
            file,
            line: 1,
            rule: 'package-proxy-test',
            title: file,
            message: `App test imports only ${pkgName} symbols already tested in packages/*/test/ and exercises no app-local code.`,
          });
        }
      }
    }

    const assertImports = collectNamedAssertImports(ast);
    const localHelpers = collectLocalHelpers(ast, assertImports);
    const seenTitles = new Map(); // `${scope}::${title}` -> line
    const seenBodies = new Map(); // `${scope}::${normBody}` -> line

    for (const { node, cb, title, scope } of collectTestBlocks(ast)) {
      const line = node.loc.start.line;
      const stmts = cb.body.body;
      const normBody = normalizeBody(source, cb.body.range);

      // Duplicate test title or identical body within the same describe/suite scope
      if (title && !isWaived(line, 'duplicate-test-in-file')) {
        const titleKey = `${scope}::${title}`;
        if (seenTitles.has(titleKey)) {
          findings.push({
            file,
            line,
            rule: 'duplicate-test-in-file',
            title,
            message: `Duplicate test title "${title}" in the same scope (first defined at line ${seenTitles.get(titleKey)}).`,
          });
        } else {
          seenTitles.set(titleKey, line);
        }
      }
      const bodyKey = `${scope}::${normBody}`;
      if (seenBodies.has(bodyKey) && normBody.length > 20 && !isWaived(line, 'duplicate-test-in-file')) {
        findings.push({
          file,
          line,
          rule: 'duplicate-test-in-file',
          title: title ?? '(dynamic)',
          message: `Duplicate test body identical to line ${seenBodies.get(bodyKey)}.`,
        });
      } else {
        seenBodies.set(bodyKey, line);
      }

      if (file.startsWith('packages/')) {
        if (!packageBodies.has(normBody)) packageBodies.set(normBody, []);
        packageBodies.get(normBody).push({ file, line, title });
      } else if (file.startsWith('apps/') && !isWaived(line, 'duplicate-across-layers')) {
        appTests.push({ file, line, title, normBody });
      }

      const assertions = [];
      const standaloneCalls = [];
      const memberCalls = [];
      let hasTopLevelThrow = false;
      let hasDynamicImport = false;

      // Track single-assignment local bindings (`const x = fn(...)`) for indirect guard-clause detection
      const localCallInits = new Map();
      for (const stmt of stmts) {
        if (stmt.type === 'VariableDeclaration') {
          for (const decl of stmt.declarations) {
            if (decl.id.type === 'Identifier' && decl.init) {
              const initExpr = decl.init.type === 'AwaitExpression' ? decl.init.argument : decl.init;
              if (initExpr.type === 'CallExpression') localCallInits.set(decl.id.name, initExpr);
            }
          }
        }
      }

      walk(cb.body, (sub) => {
        if (sub.type === 'ImportExpression') hasDynamicImport = true;
        const parsed = parseAssertionCall(sub, assertImports);
        if (parsed) {
          assertions.push(parsed);
        } else if (sub.type === 'CallExpression') {
          if (sub.callee.type === 'Identifier') standaloneCalls.push(sub.callee.name);
          else if (sub.callee.type === 'MemberExpression' && sub.callee.property?.type === 'Identifier') {
            memberCalls.push({ object: sub.callee.object, prop: sub.callee.property.name });
          }
        }
      });

      // Only count direct `throw` statements in the test body, NOT inside nested mock functions
      for (const stmt of stmts) {
        walk(stmt, (sub) => {
          if (sub.type === 'ThrowStatement') hasTopLevelThrow = true;
        }, { skipFunctions: true });
      }

      // Rule 1: assertionless-test
      if (assertions.length === 0 && !hasTopLevelThrow) {
        const callsStandaloneHelper = standaloneCalls.some((name) =>
          localHelpers.has(name) ||
          STANDALONE_HELPER_RE.test(name) ||
          name === 'execFileSync' ||
          name === 'spawnSync' ||
          name === 'access',
        );
        const callsMemberHelper = memberCalls.some(({ object, prop }) =>
          object.type !== 'Literal' &&
          /^(?:assert|expect|check|verify|validate|execFileSync|spawnSync|access)/i.test(prop),
        );
        if (!callsStandaloneHelper && !callsMemberHelper && !isWaived(line, 'assertionless-test')) {
          findings.push({
            file,
            line,
            rule: 'assertionless-test',
            title: title ?? '(dynamic)',
            message: `Test "${title ?? '(dynamic)'}" contains no assertions or assertion helper calls (crash-only / no-op check).`,
          });
        }
        continue;
      }

      // Rule 2: builtin-or-constant-check (including tautologies)
      if (assertions.length > 0 && assertions.every((a) => isStaticMetadataOrBuiltinAssertion(a, source, { hasDynamicImport }))) {
        if (!isWaived(line, 'builtin-or-constant-check')) {
          findings.push({
            file,
            line,
            rule: 'builtin-or-constant-check',
            title: title ?? '(dynamic)',
            message: `Test "${title ?? '(dynamic)'}" only checks static metadata, a tautology, or JS built-in behavior.`,
          });
        }
        continue;
      }

      // Rule 3: guard-clause-only (short test where every assertion only verifies null/undefined/empty -> null/undefined/empty or doesNotThrow)
      if (stmts.length <= 4 && assertions.length <= 3 && assertions.length > 0) {
        const titleLooksGuard = Boolean(title && GUARD_TITLE_RE.test(title));
        const allGuard = assertions.every((a) => {
          const { kind, negated, actual, expected } = a;
          // Negated assertions like expect(fn(null)).not.toBeNull() are NOT null-return guards;
          // expect(() => fn(null)).not.toThrow() IS a crash-only guard when titled as such.
          if (kind === 'assert.doesNotThrow' || kind === 'assert.doesNotReject' || (negated && kind === 'expect.toThrow')) {
            return titleLooksGuard;
          }
          if (negated) return false;

          // Resolve direct call, negated unary `!fn(null)`, or single-assignment `const x = fn(null)`
          let target = actual;
          let expectsEmpty =
            isNullishOrEmptyArg(expected, { includeZeroAndFalse: titleLooksGuard }) ||
            kind === 'expect.toBeNull' ||
            kind === 'expect.toBeUndefined' ||
            kind === 'expect.toBeFalsy';
          if ((kind === 'assert.ok' || kind === 'assert') && target?.type === 'UnaryExpression' && target.operator === '!') {
            target = target.argument;
            expectsEmpty = true;
          }
          if (!expectsEmpty || !target) return false;

          let call = target.type === 'AwaitExpression' ? target.argument : target;
          if (call.type === 'Identifier' && localCallInits.has(call.name)) {
            call = localCallInits.get(call.name);
          }
          if (call.type !== 'CallExpression' || call.arguments.length === 0) return false;
          if (call.arguments.every((arg) => isNullishOrEmptyArg(arg, { includeZeroAndFalse: false }))) return true;
          if (titleLooksGuard && stmts.length <= 2 && call.arguments.some((arg) => arg.type === 'ArrayExpression' && arg.elements.length === 0)) {
            return true;
          }
          return false;
        });
        if (allGuard && !isWaived(line, 'guard-clause-only')) {
          findings.push({
            file,
            line,
            rule: 'guard-clause-only',
            title: title ?? '(dynamic)',
            message: `Test "${title ?? '(dynamic)'}" only verifies a trivial guard clause (empty/null input returns empty/null or does not throw).`,
          });
          continue;
        }
      }

      // Rule 4: trivial-return-only (1 statement, 1 non-negated assertion checking zero-arg call returns null/undefined/false/"" with no context)
      if (stmts.length === 1 && assertions.length === 1 && !assertions[0].negated) {
        const { kind, actual, expected } = assertions[0];
        const expectsNullish =
          (expected && ((expected.type === 'Literal' && (expected.value === null || expected.value === false || expected.value === '')) || (expected.type === 'Identifier' && expected.name === 'undefined'))) ||
          kind === 'expect.toBeNull' ||
          kind === 'expect.toBeUndefined' ||
          kind === 'expect.toBeFalsy';
        if (expectsNullish && actual) {
          const call = actual.type === 'AwaitExpression' ? actual.argument : actual;
          if (call.type === 'CallExpression' && call.arguments.length === 0 && !isWaived(line, 'trivial-return-only')) {
            findings.push({
              file,
              line,
              rule: 'trivial-return-only',
              title: title ?? '(dynamic)',
              message: `Test "${title ?? '(dynamic)'}" only checks a trivial zero-argument return value with no surrounding context.`,
            });
          }
        }
      }
    }
  }

  // Rule 5: duplicate-across-layers
  for (const appTest of appTests) {
    const matches = packageBodies.get(appTest.normBody);
    if (matches && matches.length > 0 && appTest.normBody.length > 30) {
      const origin = matches[0];
      findings.push({
        file: appTest.file,
        line: appTest.line,
        rule: 'duplicate-across-layers',
        title: appTest.title ?? '(dynamic)',
        message: `App test "${appTest.title ?? '(dynamic)'}" duplicates package test in ${origin.file}:${origin.line}.`,
      });
    }
  }

  // Rule 6: duplicate-test-file
  for (const [, dupFiles] of normalizedFiles) {
    if (dupFiles.length >= 3) {
      for (const file of dupFiles) {
        findings.push({
          file,
          line: 1,
          rule: 'duplicate-test-file',
          title: file,
          message: `Test file is verbatim identical across ${dupFiles.length} apps (${dupFiles.slice(0, 3).join(', ')}...); promote shared checks into one root contract test.`,
        });
      }
    }
  }

  findings.push(...scanPythonTests(cwd, discovered.pyFiles));

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));

  return {
    scanned: { jsFiles: discovered.jsFiles.length, pyFiles: discovered.pyFiles.length },
    findings,
  };
}

export function formatReport(report, { cwd = null } = {}) {
  const lines = [];
  for (const finding of report.findings) {
    const path = cwd ? relative(cwd, join(cwd, finding.file)).split(sep).join('/') : finding.file;
    lines.push(`${path}:${finding.line} [${finding.rule}] ${finding.message}`);
  }
  lines.push(
    `Scanned ${report.scanned.jsFiles} JS/TS and ${report.scanned.pyFiles} Python test files; ${report.findings.length} performative test finding(s).`,
  );
  return lines.join('\n');
}
