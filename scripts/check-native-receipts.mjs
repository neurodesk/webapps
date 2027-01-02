// Checks that each native archive's validation receipt records its SHA-256, as the Standalone catalog
// requires before it lists the archive. Fails before a release uploads a receipt the catalog would refuse.
// Usage: node scripts/check-native-receipts.mjs DIRECTORY...
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256File } from './lib/hash.mjs';
import { releasePlatform } from './lib/portable-command.mjs';
import { checkReceipt } from './lib/standalone-import.mjs';

const directories = process.argv.slice(2);
if (!directories.length) throw new Error('Usage: check-native-receipts.mjs DIRECTORY...');
let checked = 0;
for (const directory of directories) {
  for (const name of (await readdir(directory)).sort()) {
    const platform = releasePlatform(null, name);
    if (!platform) continue;
    const digest = await sha256File(join(directory, name));
    const text = await readFile(join(directory, `${name}.validation.txt`), 'utf8');
    checkReceipt({ name, digest, platform, native: { portable: false }, text });
    if (platform === 'windows-x64') execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['scripts/lib/windows_signing.py', 'verify', join(directory, name)], { stdio: 'inherit' });
    console.log(`${name}: receipt records ${digest}`);
    checked += 1;
  }
}
if (!checked) throw new Error(`No native archives in ${directories.join(', ')}`);
