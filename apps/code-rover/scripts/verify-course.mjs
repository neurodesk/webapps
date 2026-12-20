// Check the same bytes the offline installer verifies. Run again from lecture
// venues with the published artifact. CF-Ray identifies the serving edge only.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
const dir = process.argv[2] || 'dist-sites/engg1001';
const origin = process.argv[3] || 'https://engg1001.sciget.org';
const read = (path) => readFileSync(dir + (path === '/' ? '/index.html' : path));
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const worker = read('/coi-serviceworker.js').toString();
const manifest = worker.match(/const practiceRequest = practiceCache\((.*), "([a-f0-9]+)"\);/);
if (!manifest || sha(manifest[1]) !== manifest[2]) throw Error('Missing or invalid offline manifest');
const files = JSON.parse(manifest[1]);
files['/coi-serviceworker.js'] = { mime: 'text/javascript', hash: sha(read('/coi-serviceworker.js')) };
// Check the course entry points as well as every byte used for offline practice.
for (const path of ['/?teach=present&week=0', '/?today=welcome', '/?teach=present&week=14'])
  files[path] = files['/'];
for (const key of ['/', '/kernel/pyodide.asm.wasm', '/analytics.js'])
  if (!files[key]) throw Error('Missing asset ' + key);
const paths = Object.keys(files),
  locations = new Set();
function accepted(mime, type) {
  if (type === 'text/html' && mime !== 'text/html') return false;
  // Wheels and archives are fetched as bytes. Wrangler can omit their media type.
  if (mime === 'application/octet-stream' && !type) return true;
  if (!type) return false;
  if (mime === 'text/javascript') return ['application/javascript', 'text/javascript'].includes(type);
  if (mime === 'application/octet-stream' || !mime) return true;
  return mime === type;
}
async function verify(path) {
  const { hash, mime } = files[path];
  if (!/^\/(?!\/)/.test(path) || sha(read(path.split('?')[0])) !== hash) throw Error('Artifact mismatch ' + path);
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(origin + path, {
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(30000),
      });
      const type = r.headers.get('content-type')?.split(';')[0].toLowerCase();
      const location = r.headers.get('cf-ray')?.split('-').at(-1);
      if (location) locations.add(location);
      const data = Buffer.from(await r.arrayBuffer());
      if (!r.ok || !accepted(mime, type) || sha(data) !== hash)
        throw Error(
          path +
            ' · HTTP ' +
            r.status +
            ' · ' +
            type +
            ' · ' +
            (sha(data) === hash ? 'MIME mismatch' : 'content mismatch'),
        );
      return;
    } catch (err) {
      if (attempt >= 12) throw err;
      if (attempt % 4 === 0) console.log('Waiting for ' + path + ' · ' + err.message);
      await delay(12500);
    }
  }
}
const queue = paths.slice();
await Promise.all(
  Array.from({ length: 5 }, async () => {
    while (queue.length) await verify(queue.shift());
  }),
);
const edges = [...locations].sort();
console.log(
  paths.length +
    ' assets verified on ' +
    origin +
    ' · ' +
    manifest[2] +
    ' · edges ' +
    (edges.join(', ') || 'local or unknown'),
);
console.log(
  'Australian edges observed · ' +
    (edges.filter((e) => ['BNE', 'SYD', 'MEL', 'PER', 'ADL', 'CBR', 'HBA'].includes(e)).join(', ') ||
      'none verified'),
);
