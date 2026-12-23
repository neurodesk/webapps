import { publisherSpec } from '../../packages/components/src/worker/publisherExample.js';
import uploadOnly from '../../registry/upload-only.json' with { type: 'json' };
import { exampleMenuOrder } from '../../packages/components/src/elements/example-order.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { repoRoot } from './apps-registry.mjs';

export function exampleAssets(examples) {
  return examples.flatMap(example => example.files);
}

/** @returns {Promise<import('../../packages/components/src/elements/example-selector.js').AppExample[]>} */
export async function loadAppExamples(app, root = repoRoot, { uploadOnlyMap = uploadOnly } = {}) {
  let examples;
  try {
    examples = JSON.parse(await readFile(join(root, 'apps', app.id, 'examples.json'), 'utf8'));
  } catch (error) {
    throw new Error(`${app.id}: provide examples.json with a working, pinned example`, { cause: error });
  }
  const uploads = Object.hasOwn(uploadOnlyMap, app.id);
  if (!Array.isArray(examples) || (!uploads && examples.length === 0)) {
    throw new Error(`${app.id}: examples.json must contain at least one example`);
  }
  if (uploads && examples.length) {
    throw new Error(`${app.id}: remove the upload-only entry when publishing an example`);
  }
  const ids = new Set();
  for (const example of examples) {
    if (!/^[a-z][a-z0-9-]*$/.test(example.id ?? '') || ids.has(example.id)) {
      throw new Error(`${app.id}: examples need unique lowercase ids`);
    }
    ids.add(example.id);
    for (const field of ['label', 'description', 'expectedResult']) {
      if (typeof example[field] !== 'string' || !example[field].trim() || /TODO|placeholder/i.test(example[field])) {
        throw new Error(`${app.id}: each example needs a descriptive ${field}`);
      }
    }
    if (example.generated !== undefined || /\b(?:synthetic|simulated|simulation)\b/i.test(example.id + ' ' + example.label)) {
      throw new Error(`${app.id}: examples must use measured data`);
    }
    if (!Array.isArray(example.files) || example.files.length === 0) {
      throw new Error(`${app.id}: each example needs its complete files bundle`);
    }
    const names = new Set();
    for (const file of example.files) {
      if (!/^[a-z][a-z0-9-]*$/.test(file.role ?? '')) {
        throw new Error(`${app.id}: example file roles must be lowercase ids`);
      }
      if (typeof file.name !== 'string' || !file.name || /[\\/]/.test(file.name) || names.has(file.name)) {
        throw new Error(`${app.id}: example file names must be unique basenames`);
      }
      names.add(file.name);
      if (file.publisher !== undefined) {
        const spec = publisherSpec(file);
        if (!spec || app.id !== file.publisher || file.url !== spec.url || example.license !== (spec.license ?? 'CC-BY-4.0')
            || (spec.unchanged && (file.sha256 !== spec.member.sha256 || file.bytes !== spec.member.bytes))
            || example.source !== spec.source
            || !file.sha256 || !Number.isSafeInteger(file.bytes) || file.bytes <= 0) {
          throw new Error(`${app.id}: unknown or unpinned publisher example`);
        }
      } else if (!/^https:\/\/huggingface\.co\/datasets\/neurodeskorg\/webapps\/resolve\/[a-f0-9]{40}\/.+/.test(file.url ?? '')) {
        throw new Error(`${app.id}: pin example URLs to a neurodeskorg/webapps dataset commit`);
      }
      if (file.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(file.sha256)) {
        throw new Error(`${app.id}: example checksums must be SHA-256 hex digests`);
      }
    }
  }
  for (const example of examples) {
    if (example.rotation === undefined) continue;
    if (!Array.isArray(example.rotation) || example.rotation.length < 2 || new Set(example.rotation).size !== example.rotation.length) {
      throw new Error(`${app.id}: example rotations need at least two unique catalogue ids`);
    }
    const cases = example.rotation.map(id => examples.find(item => item.id === id));
    if (cases.some(item => !item || item.rotation !== undefined)) {
      throw new Error(`${app.id}: example rotations must reference concrete catalogue entries`);
    }
    if (JSON.stringify(example.files) !== JSON.stringify(cases[0].files)) {
      throw new Error(`${app.id}: rotation files must match its first case`);
    }
  }
  if (app.ci.browser_test !== true) throw new Error(`${app.id}: enable ci.browser_test for the example workflow`);
  return exampleMenuOrder(examples);
}
