import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const manifest = JSON.parse(await readFile(new URL('../../../models/syncro.manifest.json', import.meta.url), 'utf8'));
const mniTemplate = manifest.assets.find((asset) => asset.filename === 'tpl-MNI152NLin2009cAsym_res-01_desc-brain_T1w.nii.gz');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const TEMPLATE_FILENAME = mniTemplate.filename;

export async function ensureSyncroTemplatePath() {
  if (process.env.SYNCRO_TEMPLATE) return process.env.SYNCRO_TEMPLATE;
  const path = join(tmpdir(), 'neurodesk-syncro-e2e', mniTemplate.sha256, mniTemplate.filename);
  const cached = await readFile(path).catch(() => null);
  if (cached && cached.length === mniTemplate.bytes && sha256(cached) === mniTemplate.sha256) return path;
  const response = await fetch(mniTemplate.url);
  if (!response.ok) throw new Error(`${mniTemplate.url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== mniTemplate.bytes || sha256(bytes) !== mniTemplate.sha256) {
    throw new Error(`${mniTemplate.url}: SHA-256 differs from its pin`);
  }
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(`${path}.partial`, bytes);
  await rename(`${path}.partial`, path);
  return path;
}
