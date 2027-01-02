import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertDistinctPaths,
  assertNonEmptyString,
  assertOutputDirNotInputFile,
  assertPlainOptions,
  buildParseArgsOptions,
  csvTextCell,
  formatOptionsHelp,
  formatSelfCheckReport,
  optionName,
  parseBooleanFlag,
  parseBooleanOption,
  parseNumericFlag,
  parseNumericOption,
  parseStrictNumber,
  parseStringOption,
  readAliasedOption,
  rejectDisallowedFlags,
  rejectDisallowedOptions,
  rejectEmptyStringOptions,
  resolveOfflineOption,
  runCli,
  validateCacheDir,
  validateSubcommandFlags,
} from '../src/cli.js';

test('option validators reject non-plain objects, symbols, non-enumerables, and bad ranges', () => {
  assert.deepEqual(assertPlainOptions(undefined, ['a']), {});
  assert.throws(() => assertPlainOptions(new Date(), ['a']), /plain object/);
  assert.throws(() => assertPlainOptions([], ['a'], { typeError: true }), TypeError);
  assert.throws(() => assertPlainOptions({ bad: 1 }, ['a']), /Unknown option 'bad'/);
  assert.throws(() => assertPlainOptions({ bad: 1 }, ['a'], { prefixFlag: true }), /Unknown option '--bad'/);
  const hidden = {};
  Object.defineProperty(hidden, 'secret', { value: undefined, enumerable: false });
  assert.throws(() => assertPlainOptions(hidden, ['a']), /Unknown option/);
  assert.throws(() => assertPlainOptions({ [Symbol('k')]: 1 }, ['a']), /Unknown option/);

  assert.equal(readAliasedOption({ 'min-size': '10' }, 'min-size', 'minSize'), '10');
  assert.equal(readAliasedOption({ minSize: 10 }, 'min-size', 'minSize'), 10);
  assert.throws(() => readAliasedOption({ 'min-size': '1', minSize: 1 }, 'min-size', 'minSize'), /not both/);

  assert.equal(assertNonEmptyString('  hi  ', 'name'), 'hi');
  assert.throws(() => assertNonEmptyString('   ', 'name'), /requires a non-empty value/);
  assert.throws(() => assertNonEmptyString(null, 'name'), /must be a non-empty string/);
  assert.throws(() => rejectEmptyStringOptions({ a: '  ' }), /requires a non-empty value/);

  assert.throws(() => rejectDisallowedFlags({ diameter: '30' }, ['cache-dir'], 'self-check'), /--diameter is not allowed with self-check/);
  assert.throws(() => rejectDisallowedOptions('self-check', { offline: true }, ['cache-dir']), /Option --offline is not valid for self-check/);
  assert.throws(() => validateSubcommandFlags({ saliency: true }, ['cache-dir'], 'self-check', ['cache-dir']), /--saliency is not valid with self-check/);
  assert.throws(() => validateSubcommandFlags({ 'cache-dir': '  ' }, ['cache-dir'], 'self-check', ['cache-dir']), /--cache-dir requires a non-empty value/);

  assert.equal(parseBooleanFlag(undefined, 'flag'), false);
  assert.equal(parseBooleanFlag(true, 'flag'), true);
  assert.throws(() => parseBooleanFlag('true', 'flag'), /must be a boolean/);
  assert.equal(parseBooleanOption({ flag: true }, 'flag', false), true);
  assert.throws(() => parseBooleanOption({ flag: 'yes' }, 'flag'), /must be a boolean/);

  assert.equal(parseNumericFlag('12', 'n', { integer: true, min: 1, max: 20 }), 12);
  assert.throws(() => parseNumericFlag('12.5', 'n', { integer: true }), /must be an integer/);
  assert.throws(() => parseNumericFlag('25', 'n', { min: 1, max: 20 }), /between 1 and 20/);
  assert.equal(parseNumericOption({ n: '5' }, 'n', { min: 0, minExclusive: true, max: 10 }), 5);
  assert.throws(() => parseNumericOption({ n: '0' }, 'n', { min: 0, minExclusive: true }), /> 0/);

  assert.equal(parseStringOption({ mode: 'AUTO' }, 'mode', { allowed: ['auto', 'manual'], caseInsensitive: true }), 'auto');
  assert.throws(() => parseStringOption({ mode: 'bad' }, 'mode', { allowed: ['auto'] }), /must be one of/);
  assert.equal(parseStrictNumber('3.5', '--scale'), 3.5);
  assert.throws(() => parseStrictNumber('', '--scale'), /finite number/);
});

test('resolveOfflineOption, path guards, CSV escaping, schema formatting, and runCli dispatch', async () => {
  assert.equal(resolveOfflineOption({ offline: true }, { envOffline: false }), true);
  assert.throws(() => resolveOfflineOption({ offline: false }, { envOffline: true }), /NEURODESK_OFFLINE=1/);

  assert.equal(validateCacheDir(undefined), undefined);
  assert.throws(() => validateCacheDir('  '), /non-empty path/);
  assert.throws(() => assertOutputDirNotInputFile('/data/sample.bam'), /looks like an input file/);
  assert.throws(() => assertDistinctPaths(['/a/x.fq', '/a/../a/x.fq']), /Duplicate input path/);
  assert.equal(csvTextCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(csvTextCell('a,"b"'), '"a,""b"""');

  const schema = {
    minSize: { type: 'integer', flag: 'min-size', default: 15, description: 'Minimum mask area.' },
    offline: { type: 'boolean', default: false, description: 'Offline mode.' },
    mode: { type: 'string', enum: ['fast', 'exact'], default: 'fast', description: 'Run mode.' },
  };
  assert.equal(optionName('minSize', schema), 'min-size');
  const help = formatOptionsHelp(schema);
  assert.match(help, /--min-size N\n {6}Minimum mask area\. Default 15\./);
  assert.match(help, /--mode fast\|exact/);
  const parseOpts = buildParseArgsOptions(schema);
  assert.deepEqual(parseOpts['min-size'], { type: 'string' });
  assert.deepEqual(parseOpts.offline, { type: 'boolean' });

  const report = formatSelfCheckReport({ packageJson: { name: '@neurodesk/demo', version: '0.1.0' }, includePackage: true, includeVersion: true });
  assert.equal(report.ok, true);
  assert.equal(report.package, '@neurodesk/demo');
  assert.equal(report.node, process.version);

  const calls = [];
  await runCli({
    argv: ['self-check', '--cache-dir', '/tmp/x'],
    options: { 'cache-dir': { type: 'string' } },
    help: 'HELP',
    onSelfCheck: ({ values }) => calls.push(['self-check', values['cache-dir']]),
    onRun: () => calls.push(['run']),
  });
  assert.deepEqual(calls, [['self-check', '/tmp/x']]);
});
