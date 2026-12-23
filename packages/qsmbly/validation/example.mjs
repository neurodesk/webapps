// The web app's pinned example (apps/qsmbly/examples.json), laid out as the BIDS dataset QSMxT reads.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const examples = JSON.parse(await readFile(new URL('../../../apps/qsmbly/examples.json', import.meta.url), 'utf8'));
const example = examples.find((entry) => entry.id === 'real-brain-qsm');
if (!example) throw new Error('apps/qsmbly/examples.json is missing real-brain-qsm');
export const EXAMPLE = example;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Download (or reuse) every example file, verified against examples.json; returns { role, name, path }. */
export async function pinnedExample(directory = join(tmpdir(), 'qsmbly-validation-example')) {
  await mkdir(directory, { recursive: true });
  const files = [];
  for (const file of example.files) {
    const path = join(directory, file.name);
    let bytes = await readFile(path).catch(() => null);
    if (!bytes || sha256(bytes) !== file.sha256) {
      const response = await fetch(file.url);
      if (!response.ok) throw new Error(`${file.name}: HTTP ${response.status}`);
      bytes = Buffer.from(await response.arrayBuffer());
      if (sha256(bytes) !== file.sha256) throw new Error(`${file.name} failed SHA-256 verification`);
      await writeFile(path, bytes);
    }
    files.push({ role: file.role, name: file.name, path });
  }
  return files;
}

/** Copy the unchanged pinned example into BIDS at `root`; its names are already BIDS names. */
export async function stageBids(files, root) {
  const [subject, session] = files[0].name.split('_');
  const anat = join(root, subject, session, 'anat');
  await mkdir(anat, { recursive: true });
  for (const file of files) {
    const destination = join(anat, file.name);
    await copyFile(file.path, destination);
  }
  await writeFile(join(root, 'dataset_description.json'), `${JSON.stringify({ Name: 'QSMbly example', BIDSVersion: '1.8.0' })}\n`);
  return { subject, session };
}
