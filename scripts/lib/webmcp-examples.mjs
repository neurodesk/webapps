import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { operationParametersSchema } from '../../packages/components/src/automation/parameters.js';
import { exampleInputs } from '../../packages/components/src/webmcp/examples.js';
import { repoRoot } from './apps-registry.mjs';

const EXTENSION_FORMATS = new Set([
  'csv', 'tsv', 'json', 'xlsx', 'parquet', 'txt', 'bed', 'gff', 'gff3', 'gtf', 'vcf',
  'fastq', 'fq', 'fa', 'fasta', 'fna', 'gb', 'gbk', 'gbff', 'ab1', 'paf', 'bam', 'bai',
  'nwk', 'tre', 'tree', 'mtx', 'swc', 'stl', 'ply', 'obj', 'png', 'jpg', 'jpeg', 'gif',
  'tif', 'tiff', 'svg', 'zip', 'gz', 'mat', 'edf', 'bdf', 'snirf', 'dcm', 'gii', 'bval', 'bvec',
  'tck', 'trk', 'trx',
]);
const EXTENSION_ALIASES = { tif: 'tiff', jpg: 'jpeg' };

// How each example of one app reaches a browser agent's inputs_load_example and its run tool, and what in
// examples.json would make an example silently disappear from app_describe or fail its run.
export async function auditAppExamples(appId, root = repoRoot) {
  const contract = JSON.parse(await readFile(join(root, 'apps', appId, 'automation.json'), 'utf8'));
  const examples = JSON.parse(await readFile(join(root, 'apps', appId, 'examples.json'), 'utf8'));
  const fileRoles = new Set(Object.values(contract.operations).flatMap(operation => Object.entries(operation.inputs)
    .filter(([, field]) => field.source === 'files').map(([role]) => role)));
  const parameterNames = new Set(Object.values(contract.operations).flatMap(operation => Object.keys(operation.parameters)));
  const problems = [];
  const results = [];
  for (const example of examples.filter(item => !item.rotation)) {
    const { roles = {}, files = {}, reason, unavailable, parameters = {} } = example.automation ?? {};
    for (const name of Object.keys(parameters)) if (!parameterNames.has(name)) problems.push(`${example.id}: automation.parameters names ${name}, which no operation takes`);
    const exampleRoles = new Set(example.files.map(file => file.role));
    const names = new Set(example.files.map(file => file.name));
    for (const role of Object.keys(roles)) if (!exampleRoles.has(role)) problems.push(`${example.id}: automation.roles names ${role}, which no file has`);
    for (const name of Object.keys(files)) if (!names.has(name)) problems.push(`${example.id}: automation.files names ${name}, which is not one of its files`);
    for (const target of [...Object.values(roles), ...Object.values(files)]) {
      if (target !== null && !fileRoles.has(target)) problems.push(`${example.id}: automation maps a file to ${target}, which is not a file input of the contract`);
    }
    if (unavailable !== undefined && (typeof unavailable !== 'string' || !unavailable.trim())) problems.push(`${example.id}: automation.unavailable must say why`);
    const outcome = exampleInputs(example, contract.operations, contract.defaultOperation);
    if (outcome.undeclared) problems.push(`${example.id}: file role ${outcome.undeclared} is not a file input of the contract; map it in automation.roles or say why it is unavailable`);
    if (!unavailable && !outcome.undeclared && !outcome.files) problems.push(`${example.id}: ${outcome.unavailable} Map its files or say why it is unavailable`);
    if (outcome.files && outcome.files.length < example.files.length && !reason?.trim()) problems.push(`${example.id}: files are left out without automation.reason`);
    if (outcome.operation) {
      // The page's own parameters that name no contract parameter reach no agent unless translated.
      const untranslated = Object.keys(example.parameters ?? {}).filter(name => !parameterNames.has(name));
      if (untranslated.length && !Object.keys(parameters).length) problems.push(`${example.id}: its parameters ${untranslated.join(', ')} name no contract parameter; translate them in automation.parameters`);
      const operation = contract.operations[outcome.operation];
      const counts = new Map();
      for (const file of outcome.files) counts.set(file.role, (counts.get(file.role) ?? 0) + 1);
      for (const [role, field] of Object.entries(operation.inputs)) {
        if (field.source !== 'files') continue;
        const count = counts.get(role) ?? 0;
        if (field.minimum !== undefined && count < field.minimum) {
          problems.push(`${example.id}: ${outcome.operation} requires at least ${field.minimum} ${role} file(s), got ${count}`);
        }
        if (field.maximum !== undefined && count > field.maximum) {
          problems.push(`${example.id}: ${outcome.operation} accepts at most ${field.maximum} ${role} file(s), got ${count}`);
        }
      }
      for (const file of outcome.files) {
        const formats = operation.inputs[file.role]?.formats;
        if (!formats?.length || !formats.every(fmt => EXTENSION_FORMATS.has(fmt.toLowerCase()))) continue;
        const ext = file.name.split('.').at(-1)?.toLowerCase() ?? '';
        const canonical = EXTENSION_ALIASES[ext] ?? ext;
        if (!formats.some(fmt => { const lower = fmt.toLowerCase(); return lower === ext || (EXTENSION_ALIASES[lower] ?? lower) === canonical; })) {
          problems.push(`${example.id}: ${file.name} extension .${ext} is not in ${file.role}.formats (${formats.join(', ')})`);
        }
      }
      const missing = Object.keys(operation.parameters).filter(name => operation.parameters[name].required && !Object.hasOwn(outcome.parameters ?? {}, name));
      if (missing.length) problems.push(`${example.id}: ${outcome.operation} requires ${missing.join(', ')}, which the example does not give`);
      const checked = operationParametersSchema(operation.parameters).safeParse(outcome.parameters ?? {});
      if (!checked.success) problems.push(`${example.id}: ${outcome.operation} refuses its parameters: ${checked.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('; ')}`);
    }
    results.push({ id: example.id, ...(outcome.files ? {
      loads: outcome.files.length, of: example.files.length, operation: outcome.operation,
      ...(outcome.parameters && { parameters: outcome.parameters }), ...(outcome.omitted && { omitted: outcome.omitted }),
    } : { unavailable: outcome.unavailable }) });
  }
  return { app: appId, examples: results, problems };
}
