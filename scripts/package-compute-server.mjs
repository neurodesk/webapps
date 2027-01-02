#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile, stat, readdir, chmod } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { disabledAnalyticsModule, stripAnalyticsFromHtml } from './lib/disable-analytics.mjs';
import { moduleClosure } from './lib/module-closure.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function checkFrontend(directory) {
  const problems = [];
  const jsFiles = [];
  const checkRef = async (filename, ref) => {
    if (/^(?:https?:|data:|blob:|#)/.test(ref)) return;
    const target = resolve(ref.startsWith('/') ? directory : dirname(filename), ref.startsWith('/') ? `.${ref}` : ref.split(/[?#]/)[0]);
    if (relative(directory, target).startsWith('..')) throw new Error(`Asset escapes frontend: ${ref}`);
    try {
      await stat(target);
    } catch {
      problems.push(`${relative(directory, filename)} -> ${ref}`);
    }
  };
  const walk = async path => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const filename = join(path, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Symlink in frontend: ${filename}`);
      if (entry.isDirectory()) await walk(filename);
      else if (filename.endsWith('.html')) {
        const text = await readFile(filename, 'utf8');
        for (const match of text.matchAll(/<(?:script|link|img)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/g)) {
          await checkRef(filename, match[1]);
        }
      } else if (filename.endsWith('.css')) {
        const text = await readFile(filename, 'utf8');
        for (const match of text.matchAll(/url\(["']?([^\s)'";]+)["']?\)/g)) {
          await checkRef(filename, match[1]);
        }
      } else if (/\.[cm]?js$/.test(filename)) {
        jsFiles.push(filename);
        const text = await readFile(filename, 'utf8');
        // moduleClosure resolves relative ESM/URL specifiers; also verify root-relative /... asset refs.
        for (const match of text.matchAll(/(?:from\s*|import\s*\(?\s*|new URL\(\s*)["'](\/[^"']+)["']/g)) {
          await checkRef(filename, match[1]);
        }
      }
    }
  };
  await walk(directory);
  if (jsFiles.length) {
    const seeds = jsFiles.map(file => relative(directory, file));
    for (const resolvedRel of moduleClosure(directory, seeds, { missing: true })) {
      if (resolvedRel.startsWith('..')) throw new Error(`Asset escapes frontend: ${resolvedRel}`);
      const candidate = resolve(directory, resolvedRel);
      try {
        await stat(candidate);
      } catch {
        problems.push(`module closure -> ${resolvedRel}`);
      }
    }
  }
  if (problems.length) throw new Error(`Missing packaged frontend dependencies:\n${problems.join('\n')}`);
  const index = await readFile(join(directory, 'nesvor/index.html'), 'utf8');
  if (!index.includes('/nesvor/assets/')) throw new Error('Expected production /nesvor/ asset base');
  if (!index.includes('data-neurodesk-app-shell')) throw new Error('Production app is missing the shared shell');
  const cryoEm = await readFile(join(directory, 'cryo-em/index.html'), 'utf8').catch(() => null);
  if (cryoEm !== null && !cryoEm.includes('/cryo-em/assets/')) throw new Error('Expected production /cryo-em/ asset base');
}

// Copies one production app to www/<id>/: no analytics, no Standalone download of the
// archive it is in, and (for the cryo-em app) the marker that its page is served by the server.
async function addFrontend(directory, id, frontend, { servedByServer = false } = {}) {
  const target = join(directory, 'www', id);
  await cp(frontend, target, { recursive: true });
  const catalogPath = join(target, 'standalone.json');
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  // The installed server cannot embed a checksum for its own containing archive.
  // cryo-em keeps its cluster steps; NeSVoR's start at connecting, as this server is the one they set up.
  const { computeServer } = catalog.apps[id];
  delete computeServer?.download;
  if (id === 'nesvor' && computeServer) computeServer.bundled = true;
  await writeFile(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
  const analyticsPath = join(target, 'analytics.js');
  if (existsSync(analyticsPath)) {
    await writeFile(analyticsPath, disabledAnalyticsModule('offline'));
  }
  const indexPath = join(target, 'index.html');
  let index = stripAnalyticsFromHtml(await readFile(indexPath, 'utf8'));
  if (servedByServer) {
    if (!index.includes('<head>')) throw new Error(`${id}: index.html has no <head>`);
    index = index.replace('<head>', '<head>\n    <meta name="neurodesk-compute" content="same-origin" />');
  }
  await writeFile(indexPath, index);
}

// INSTALL.md of the archive: what each app needs, in the order an operator does it.
export function installGuide(images, { cryoEm = false } = {}) {
  return `# Neurodesk compute server for Linux x86-64

This archive contains the compute server and the web page${cryoEm ? 's of NeSVoR and Cryo-EM' : ' of NeSVoR'}. Docker, NVIDIA drivers, the NVIDIA Container Toolkit and the scientific containers are not bundled. Set up only the apps you want to use:

| App | NVIDIA GPU | Container image |
| --- | --- | --- |
| NeSVoR | Required, or start the server with \`--cpu\`, which takes an estimated day or longer per job with the default settings | \`${images.nesvor}\` |
| Spinal Cord Toolbox | Not needed | \`${images.spinalcordtoolbox}\` |
| Histology to MRI | Optional: Turing generation (2018) or newer, driver 525.60.13 or newer (tested with 535; Blackwell cards such as the RTX 50 series need 570.26 or newer); otherwise it runs on the CPU, much more slowly | \`${images.histo2mri}\` |
${cryoEm ? '\nCryo-EM runs on a Slurm cluster with Apptainer instead of Docker. Run `./neurodesk-compute cryo-em` on the cluster (it accepts the hosted Neurodesk and SciGet catalogues including `https://microscopyapps.sciget.org`; add `--allow-origin <origin>` for a custom site) and follow "Quick start" in README.md; the steps below do not apply to it.\n' : ''}
## Set up

1. Install Docker using your site's supported procedure. To use a GPU, also install the NVIDIA driver and the NVIDIA Container Toolkit.
2. While connected to the internet, pull the image of each app you want. An image needs up to 15 GB of free disk space:

   \`\`\`sh
   docker pull ${images.nesvor}
   docker pull ${images.spinalcordtoolbox}
   docker pull ${images.histo2mri}
   \`\`\`

   The server never downloads the Spinal Cord Toolbox and Histology to MRI images itself. \`./neurodesk-compute pull --runner docker\` pulls only the NeSVoR image.
3. Run \`./neurodesk-compute doctor\`. It says for each app whether it is ready and how to fix what is missing. It exits with 0 when at least one app is ready, and with 1 when none is or when the server would not start with the same flags.
4. Start the server and leave the terminal open. It accepts its own page and the hosted Neurodesk and SciGet catalogue sites (including \`webapps.neurodesk.org\` and \`microscopyapps.sciget.org\`). To use an app on another host, add \`--allow-origin <origin>\` to the command. Choose the certificate now too, because a second server cannot use the same port and data folder:
   - For routine or clinical use, start it with a certificate that your browsers already trust, for example one from your site: \`./start.sh --runner docker --tls-cert /path/to/cert.pem --tls-key /path/to/key.pem\`.
   - For testing, the server can make its own: \`./start.sh --runner docker\`.

   It prints the server's HTTPS addresses and a pair code.
5. On a cloud machine, allow incoming TCP port 8765 in the provider's firewall or security group. Allow it only from the public address of the computer with your browser, which many providers offer as "My IP".

When the server finds that jobs cannot use an NVIDIA GPU, it refuses NeSVoR jobs unless you add \`--cpu\`, and says what is missing. When it cannot tell, it tries them. The other apps keep working.

## Connect

1. Find the server's address and make sure that the browser trusts its certificate:
   - With your own certificate, the address is the name in the certificate, for example https://compute.example.org:8765, not one that the server prints. There is no browser warning.
   - With the certificate that the server made, check first that it really comes from your server. In a second terminal on the server, show the fingerprint of the file that the server names after "tls:", by default:

     \`\`\`sh
     openssl x509 -noout -fingerprint -sha256 -in ~/.local/share/neurodesk-compute/cert.pem
     \`\`\`

     In your browser, open a printed address that your computer can reach. A cloud machine's public address is often not printed: look it up in the provider's console and open it instead, with \`https://\` in front and \`:8765\` at the end. View the certificate and compare its SHA-256 fingerprint, ignoring colons and capital letters. Continue only if they match.
2. Open the app:
   - NeSVoR: \`/nesvor/\` on the server's address from step 1, or <https://webapps.neurodesk.org/nesvor/>
   - Spinal Cord Toolbox: <https://webapps.neurodesk.org/sct/>
   - Histology to MRI: <https://webapps.neurodesk.org/histo2mri/>
3. In NeSVoR, first set "Process with" to the option that starts with "Remote". It means your compute server, also one without a GPU that you started with \`--cpu\`. "Browser CPU reference (experimental)" is something else: a reduced method for software tests that runs in the browser and does not use your server.
4. In the app's compute server panel, enter the address from step 1, including \`:8765\`, and the pair code, then select Connect.
5. On webapps.neurodesk.org or another hosted site, Chrome and Edge ask whether the site may connect to devices on your local network. Choose Allow. If you blocked it before, set "Local network access" to Allow in the site settings, next to the address bar, and reload. The server's own page does not need this permission.

## Finished jobs are deleted after one hour

The server deletes the inputs and results of a job one hour after the job ends. Download the results before that, or keep them longer with \`--retain\`, for example \`./start.sh --runner docker --retain 24h\` (\`30m\` and \`7d\` also work).${cryoEm ? ' Cryo-EM projects and their jobs are kept until you delete them.' : ''}

## Before offline or clinical use

The server and its own page${cryoEm ? 's' : ''} work without internet access. Offline processing also requires container model assets and example data that the operator has staged and verified. This archive does not establish offline reconstruction readiness and includes no patient or example volumes. Validate a real CUDA reconstruction before clinical use of NeSVoR.
`;
}

export async function packageComputeServer({ binary, frontend, cryoEmFrontend, out, version, repository = root }) {
  if (!/^\d+\.\d+\.\d{8}$/.test(version)) throw new Error('Expected MAJOR.MINOR.YYYYMMDD version');
  const name = `neurodesk-compute-${version}-linux-x64`;
  const directory = join(out, name);
  await mkdir(directory, { recursive: false });
  await cp(binary, join(directory, 'neurodesk-compute'));
  await chmod(join(directory, 'neurodesk-compute'), 0o755);
  for (const filename of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) await cp(join(repository, 'exes/compute-server', filename), join(directory, filename));
  await addFrontend(directory, 'nesvor', frontend);
  if (cryoEmFrontend) {
    await addFrontend(directory, 'cryo-em', cryoEmFrontend, { servedByServer: true });
    await writeFile(join(directory, 'www/index.html'), '<!doctype html>\n<html lang="en"><meta charset="utf-8"><title>Neurodesk Compute</title><ul><li><a href="/cryo-em/">Cryo-EM (RELION on Slurm)</a></li><li><a href="/nesvor/">NeSVoR</a></li></ul></html>\n');
  } else {
    await writeFile(join(directory, 'www/index.html'), '<!doctype html>\n<html lang="en"><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/nesvor/"><title>NeSVoR</title><a href="/nesvor/">Open NeSVoR</a></html>\n');
  }
  const { containers } = JSON.parse(await readFile(join(repository, 'registry/neurocontainers.json'), 'utf8'));
  const images = Object.fromEntries(['nesvor', 'spinalcordtoolbox', 'histo2mri'].map(id => {
    const { image } = containers[id];
    if (!/^vnmd\/[\w.]+@sha256:[a-f0-9]{64}$/.test(image)) throw new Error(`${id} runtime is not digest pinned`);
    return [id, image];
  }));
  const image = images.nesvor;
  await writeFile(join(directory, 'runtime.json'), `${JSON.stringify({ schemaVersion: 1, platform: 'linux-x64', image, included: ['server', 'frontend'], prerequisites: ['Linux x86-64', 'Docker', 'For NeSVoR: NVIDIA GPU, compatible driver and NVIDIA Container Toolkit, or --cpu'], scientificRuntimeBundled: false, firstRunRequiresImagePull: true }, null, 2)}\n`);
  await writeFile(join(directory, 'start.sh'), `#!/bin/sh\nset -eu\ncd "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec ./neurodesk-compute serve --www "$PWD/www" "$@"\n`);
  await chmod(join(directory, 'start.sh'), 0o755);
  await writeFile(join(directory, 'INSTALL.md'), installGuide(images, { cryoEm: Boolean(cryoEmFrontend) }));
  await checkFrontend(join(directory, 'www'));
  const archive = join(out, `${name}.tar.gz`);
  // Relative names: GNU tar reads a Windows drive letter as a remote host.
  const result = spawnSync('tar', ['-czf', `${name}.tar.gz`, name], { cwd: out, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || 'tar failed');
  const bytes = await readFile(archive);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(`${archive}.sha256`, `${sha256}  ${name}.tar.gz\n`);
  const metadata = { schemaVersion: 1, version, platform: 'linux-x64', archive: `${name}.tar.gz`, bytes: bytes.length, sha256, image, frontendBundled: true, scientificRuntimeBundled: false };
  await writeFile(join(out, `${name}.json`), `${JSON.stringify(metadata, null, 2)}\n`);
  return metadata;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const option = name => process.argv[process.argv.indexOf(name) + 1];
  for (const name of ['--binary', '--frontend', '--out', '--version']) if (!process.argv.includes(name)) throw new Error(`Missing ${name}`);
  if (process.platform === 'win32') console.warn('Windows does not store execute permissions in the archive. Package a release on Linux.');
  const out = resolve(option('--out'));
  await mkdir(out, { recursive: true });
  const cryoEmFrontend = process.argv.includes('--cryo-em-frontend') ? resolve(option('--cryo-em-frontend')) : undefined;
  console.log(JSON.stringify(await packageComputeServer({ binary: resolve(option('--binary')), frontend: resolve(option('--frontend')), cryoEmFrontend, out, version: option('--version') }), null, 2));
}
