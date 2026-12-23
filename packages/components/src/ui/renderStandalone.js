import { createElement } from '../core/dom.js';
import { createInfoDialog, renderCommand } from './renderInfoDialog.js';

const platforms = {
  'macos-arm64': 'macOS · Apple silicon',
  'macos-x64': 'macOS · Intel',
  'windows-x64': 'Windows · x64',
  'linux-x64': 'Linux · x64',
};

const SCANNER_ORDER = ['openrecon', 'pride', 'signaworks'];
const SCANNER_TARGETS = {
  pride: 'windows-x64',
  signaworks: 'linux-x64',
};
const SCANNER_CATALOG_URL = 'https://github.com/neurodesk/webapps/releases/tag/scanner-catalog';

const DEFAULT_SCANNERS = {
  openrecon: {
    vendor: 'Siemens Healthineers',
    platform: 'OpenRecon',
    repository: 'neurodesk/openrecon',
    exchangeUrl: 'https://webclient.us.api.teamplay.siemens-healthineers.com/c2p',
    guideUrl: 'https://github.com/neurodesk/openrecon/',
  },
  pride: {
    vendor: 'Philips',
    platform: 'PRIDE',
    repository: 'neurodesk/pride',
    guideUrl: 'https://github.com/neurodesk/pride#readme',
    catalogUrl: SCANNER_CATALOG_URL,
  },
  signaworks: {
    vendor: 'GE HealthCare',
    platform: 'SIGNAWorks',
    repository: 'neurodesk/gedataapps',
    guideUrl: 'https://github.com/neurodesk/gedataapps#readme',
    catalogUrl: SCANNER_CATALOG_URL,
  },
};

function archiveBasename(url) {
  if (typeof url !== 'string') return null;
  const last = url.split('/').at(-1);
  return last && /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:zip|tar\.gz)$/.test(last) ? last : null;
}

function scannerInstallCommand(platformId, archiveName, meta) {
  if (!archiveName) return null;
  if (platformId === 'signaworks') {
    return [
      'sudo /opt/gehc/mr_neurodesk_dataapps/run_ge_dataapp \\',
      `  --install-archive ${archiveName} \\`,
      '  --catalog scanner-catalog.json \\',
      '  --catalog-sig scanner-catalog.json.sig \\',
      '  --register',
    ].join('\n');
  }
  if (platformId === 'pride') {
    const toolsDir = meta?.adapter ? null : meta?.toolsBundle?.toolsDir;
    const prefix = toolsDir ? `.\\${toolsDir}\\` : '.\\';
    return [
      `${prefix}pride-runner.exe install ${archiveName} \``,
      '  --install-root E:\\Research\\PRIDE `',
      '  --xml-dir E:\\Research\\PRIDE\\packageconfiguration `',
      '  --catalog scanner-catalog.json `',
      '  --catalog-sig scanner-catalog.json.sig `',
      `  --dcm2niix ${prefix}dcm2niix.exe \``,
      `  --trampoline ${prefix}pride-launch.pl`,
    ].join('\n');
  }
  return null;
}

function filterUserCommands(text) {
  return text?.split('\n').filter(line => !/sha256|sha-256|shasum|get-filehash/i.test(line)).join('\n');
}

// Bunya requires a GPU QoS and a typed GPU request. The server's automatic
// slurm.json cannot set these, so supply them before the first node checks.
const bunyaSetup = `if [ ! -e ../data/slurm.json ]; then
  mkdir -p ../data &&
  data=$(cd ../data && pwd -P) &&
  account=\${SLURM_JOB_ACCOUNT:?Set SLURM_JOB_ACCOUNT to your a_ group} &&
  apptainer=$(command -v apptainer) &&
  cat > "$data/slurm.json" <<EOF
{
  "apptainer": "$apptainer",
  "image": {"path": "$data/images/relion/relion_5.1.1.sif"},
  "scratch": "\\$TMPDIR",
  "profiles": {
    "cpu": {
      "account": "$account", "partition": "general", "qos": "normal",
      "cpus": 8, "gpus": 0, "memory": "32G", "time": "12:00:00"
    },
    "gpu": {
      "account": "$account", "partition": "gpu_cuda", "qos": "gpu",
      "cpus": 8, "gpus": 1, "gres": "gpu:a100:1",
      "memory": "64G", "time": "24:00:00"
    }
  },
  "defaults": {
    "import": "cpu", "motioncorr": "cpu", "ctffind": "cpu",
    "autopick": "cpu", "extract": "cpu", "select": "cpu",
    "maskcreate": "cpu", "postprocess": "cpu",
    "class2d": "gpu", "initialmodel": "gpu", "refine3d": "gpu"
  }
}
EOF
fi && ls -l ../data/slurm.json`;

export function openStandalone({ title, app, scanners = DEFAULT_SCANNERS, installed = false }, doc = globalThis.document) {
  const content = doc.createElement('div');
  const element = (tag, text, attributes = {}) => createElement(tag, { text, ...attributes, ownerDocument: doc });
  const section = (id, heading, description) => {
    const root = element('section', undefined, { className: 'nd-dialog-section', 'aria-labelledby': id });
    root.append(element('h3', heading, { id }));
    if (description) root.append(element('p', description));
    content.append(root);
    return root;
  };
  const command = (parent, id, text) => parent.append(renderCommand({ id, command: text }, doc).root);
  const addDownload = (root, download, id) => {
    const row = element('div', undefined, { className: 'nd-download-option' });
    const label = `${title} command line · ${platforms[download.platform] || download.platform}`;
    const size = !download.bytes ? '' : ` · ${(download.bytes / 1e6).toFixed(0)} MB`;
    row.append(element('h4', `${label}${size}`));
    row.append(element('a', 'Download', { href: download.url }));
    // Integrity metadata stays in the release catalog, outside the user flow.
    const instructions = filterUserCommands(download.command);
    if (instructions) {
      const details = element('details');
      details.append(element('summary', download.url.endsWith('.pkg') ? 'Install and run' : 'Extract and run'));
      command(details, `install-${id}`, instructions);
      row.append(details);
    }
    root.append(row);
  };
  if (app.computeServer?.runner === 'slurm') {
    const { download, documentation } = app.computeServer;
    const root = section('standalone-compute', 'Compute server · Slurm cluster',
      'Use your own account on a Linux x86-64 host with Slurm accounting (sacct) and Apptainer.');
    const disclosure = title => {
      const details = element('details');
      details.append(element('summary', title));
      root.append(details);
      return details;
    };
    root.append(element('p', 'Movies stay on the cluster. RELION runs in separate CPU and NVIDIA GPU jobs.'));
    root.append(element('h4', '1. Open a cluster terminal'));
    const desktop = element('p', 'For UQ Bunya, launch a CPU desktop in ');
    desktop.append(element('a', 'onBunya', { href: 'https://onbunya.rcc.uq.edu.au/', target: '_blank', rel: 'noopener' }),
      doc.createTextNode(' and open MATE Terminal.'));
    root.append(desktop);
    const ssh = disclosure('Bunya over SSH · get a compute shell for installation');
    ssh.append(element('p', 'Replace YOUR_ID and a_YOUR_GROUP. Wait for a new prompt after each command.'));
    command(ssh, 'compute-login', 'ssh YOUR_ID@bunya.rcc.uq.edu.au');
    ssh.append(element('p', 'Run “groups” to find your a_ account. Skip salloc if you already have an allocation.'));
    command(ssh, 'compute-allocate', 'salloc --nodes=1 --ntasks-per-node=1 --cpus-per-task=1 --mem=50G \\\n  --job-name=cryo-em --time=05:00:00 --partition=general \\\n  --account=a_YOUR_GROUP');
    ssh.append(element('p', 'salloc leaves you on a login node such as bunya5. Enter the allocated node with srun.'));
    command(ssh, 'compute-shell', 'srun --export=PATH,TERM,HOME,LANG --pty /bin/bash -l');
    ssh.append(element('p', 'After step 2, type exit twice to leave the compute shell and release the allocation.'));
    ssh.append(element('p', 'For steps 3 and 4, use the same onBunya desktop for the server and Firefox.'));
    ssh.append(element('a', 'Bunya user guide', { href: 'https://github.com/UQ-RCC/hpc-docs/blob/main/guides/Bunya-User-Guide.md' }));
    const other = disclosure('Other clusters · choose a submit host');
    other.append(element('p', 'Use a host that permits running the server and submitting Slurm jobs.'));
    other.append(element('p', 'If you use tmux, start it separately and wait for its prompt before continuing.'));
    command(other, 'compute-tmux', 'tmux new -s cryo-em');
    other.append(element('p', 'If Apptainer needs a module, load it in this shell. Use your site’s module name.'));
    command(other, 'compute-module', 'module load apptainer');
    root.append(element('p', 'Check for Apptainer before continuing. Bunya installs it only on compute nodes.'));
    command(root, 'compute-check-host', 'hostname\napptainer --version');

    root.append(element('h4', '2. Install on shared scratch'));
    const scratch = '/scratch/user/$USER/cryo-em';
    const folder = download?.filename.replace(/\.tar\.gz$/, '');
    if (download) {
      if (download.preview) root.append(element('p', 'Preview build for testing.', { className: 'nd-message warning' }));
      const links = element('p');
      const archive = element('a', `Download Linux x86-64 server (${(download.bytes / 1e6).toFixed(1)} MB)`, { href: download.url, download: download.filename });
      links.append(archive);
      if (download.checksumUrl) links.append(doc.createTextNode(' · '), element('a', 'Checksum file', { href: download.checksumUrl }));
      root.append(element('p', 'Download and extract on the cluster. Adjust the scratch path for your site.'));
      command(root, 'compute-extract', [
        `mkdir -p "${scratch}" &&`,
        `cd "${scratch}" &&`,
        `wget -O ${download.filename} '${archive.href.replaceAll("'", "'\\''")}' &&`,
        `tar -xzf ${download.filename} &&`,
        `cd ${folder}`,
      ].join('\n'));
      root.append(links);
      const manual = disclosure('Install a manually downloaded archive');
      manual.append(element('p', 'Transfer the archive to your cryo-em scratch folder and extract it there.'));
      command(manual, 'compute-unpack', `tar -xzf ${download.filename} &&\ncd ${folder}`);
    } else {
      root.append(element('p', 'Open the extracted server folder on shared scratch.'));
      root.append(element('a', 'Source and build instructions', { href: documentation }));
    }
    root.append(element('p', 'All compute nodes need read and write access. Save important results off scratch.'));

    root.append(element('h4', '3. Configure and start Cryo-EM'));
    if (folder) {
      const resume = disclosure('New terminal · return to the server folder');
      command(resume, 'compute-resume', `cd "${scratch}/${folder}"`);
    }
    const bunya = disclosure('First run on Bunya · set up CPU and GPU jobs');
    bunya.append(element('p', 'Paste the whole block in the extracted server folder. It creates ../data if needed.'));
    bunya.append(element('p', 'This uses your desktop’s Slurm account and requests one A100 per GPU job.'));
    bunya.append(element('p', 'If SLURM_JOB_ACCOUNT is unset, run “export SLURM_JOB_ACCOUNT=a_YOUR_GROUP” first.'));
    command(bunya, 'compute-bunya', bunyaSetup);
    bunya.append(element('p', 'Check that ../data/slurm.json is listed. Existing settings are preserved.'));
    root.append(element('p', 'On Bunya, run the setup above first. Other clusters can let the server write slurm.json.'));
    root.append(element('p', 'Use --account NAME or --gpu-partition NAME only when creating slurm.json.'));
    command(root, 'compute-start', './neurodesk-compute cryo-em --data-dir ../data');
    root.append(element('p', 'The server downloads RELION and the tutorial (17 GB), then checks CPU and GPU jobs.'));
    root.append(element('p', 'Wait for the pair code and leave the server running. The checks may queue.'));

    root.append(element('h4', '4. Connect to the cluster copy of Cryo-EM'));
    root.append(element('p', 'On Bunya, use Firefox inside the same desktop. Skip the printed SSH tunnel command.'));
    const tunnel = disclosure('Other clusters · SSH tunnel from your computer');
    tunnel.append(element('p', 'Where permitted, run the printed command in a second local terminal and leave it open.'));
    tunnel.append(element('p', 'Use the exact server host and port. This example assumes direct SSH access.'));
    command(tunnel, 'compute-tunnel', 'ssh -N -L 8765:127.0.0.1:8765 you@login2.cluster.example');
    root.append(element('p', 'Open http://localhost:8765/cryo-em/ in the browser. Use the printed port if different.'));
    root.append(element('p', 'Enter the terminal’s pair code in Pairing code and select Connect.'));
    root.append(element('p', 'Create a project, choose RELION tutorial movies, then run Import movies.'));
    const details = disclosure('Restarts, cancelling and problems');
    details.append(element('p', 'A weak GLIBC_2.39 warning is nonfatal if startup continues. Check the next error.'));
    details.append(element('p', 'If Apptainer is missing on bunya5, use srun or an onBunya desktop as in step 1.'));
    details.append(element('p', 'Ctrl+C stops the server. Restart with the same data directory to follow Slurm jobs.'));
    details.append(element('p', 'Edit ../data/slurm.json to change the account, partitions or resources. Then restart.'));
    details.append(element('p', 'Add --data-root facility=/path/to/movies to use your own data.'));
    details.append(element('p', 'The status bar × cancels a job. Its folder holds job.sbatch, run.out and run.err.'));
    details.append(element('p', 'After a crash, confirm the old server has stopped before removing a stale lock.'));
    command(details, 'compute-unlock', './neurodesk-compute unlock --data-dir ../data');
    details.append(element('a', 'Compute server documentation', { href: documentation }));
  } else if (app.computeServer && app.computeServer.tool && app.computeServer.tool !== 'nesvor') {
    const server = app.computeServer;
    const container = app.containers.find(item => item.id === server.tool) ?? app.containers[0];
    const optionalGpu = server.gpu === 'optional';
    const root = section(
      'standalone-compute',
      optionalGpu ? 'Compute server · Linux with Docker (optional NVIDIA GPU)' : 'Compute server · Linux with Docker',
      'Install this on a local Linux machine or lab server to process large slides or high-resolution MRIs with full memory. Your images stay on your own machine or network.',
    );
    root.append(element('p', optionalGpu
      ? 'The compute machine needs Docker. An NVIDIA driver and NVIDIA Container Toolkit are optional—with them, registration uses the GPU; without them, it runs on the CPU. Python and Node.js are not required.'
      : 'The compute machine needs Docker. Python and Node.js are not required.'));
    if (optionalGpu) {
      const prerequisites = element('p');
      prerequisites.append(element('a', 'NVIDIA Container Toolkit installation', { href: 'https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html' }));
      root.append(prerequisites);
    }
    root.append(element('h4', '1. Download and extract on the compute machine'));
    const download = server.download;
    if (download) {
      if (download.preview) root.append(element('p', 'Preview build for testing.', { className: 'nd-message warning' }));
      const links = element('p');
      links.append(element('a', `Download Linux x86-64 server (${(download.bytes / 1e6).toFixed(1)} MB)`, { href: download.url, download: download.filename }));
      if (download.checksumUrl) links.append(doc.createTextNode(' · '), element('a', 'Checksum file', { href: download.checksumUrl }));
      root.append(links);
      root.append(element('p', 'In a terminal, open the folder where you saved the archive, then run:'));
      command(root, 'compute-extract', `tar -xzf ${download.filename}\ncd ${download.filename.replace(/\.tar\.gz$/, '')}`);
    } else {
      const notice = element('p', 'A released backend download is not available yet. ');
      notice.append(element('a', 'Source and build instructions', { href: server.documentation }));
      root.append(notice);
      root.append(element('p', 'After extracting a server archive, open a terminal inside its extracted folder.'));
    }
    root.append(element('h4', `2. Check Docker and pull ${server.tool}`));
    command(root, 'compute-doctor', './neurodesk-compute doctor');
    root.append(element('p', 'Resolve any reported Docker setup problems, then pull the container image once. This first download requires internet access and may take several minutes.'));
    if (container?.dockerImage) {
      command(root, 'compute-pull', `docker pull ${container.dockerImage}`);
    }
    root.append(element('h4', '3. Start the server and leave the terminal open'));
    const origin = doc.location?.origin;
    const allowOrigin = origin && /^https?:\/\//.test(origin) ? ` --allow-origin '${origin.replaceAll("'", "'\\''")}'` : '';
    command(root, 'compute-start', `./start.sh --runner docker${allowOrigin}`);
    root.append(element('p', 'The terminal prints a listening address such as https://127.0.0.1:8765 (or your server’s LAN address) and a pairing code. Keep the server running. Ctrl+C stops it.'));
    root.append(element('h4', '4. Connect from this webapp'));
    const steps = element('ol');
    for (const text of [
      'Open the printed server address once in this browser if it uses a self-signed certificate; trust it only after confirming it is your own server. A site-trusted certificate is needed for routine deployment.',
      'Return to this webapp, open Compute server, enter the full https:// address (including :8765) and pairing code, and select Connect.',
      'Choose Run on local computer to run registration in the container.',
    ]) steps.append(element('li', text));
    root.append(steps);
    const details = element('details');
    details.append(element('summary', 'Certificates and network access'));
    details.append(element('p', 'When the browser and compute machine are on separate computers, allow access on TCP port 8765 and use the server’s LAN address instead of localhost.'));
    details.append(element('p', 'To use a certificate supplied by your site, replace these example paths:'));
    command(details, 'compute-tls', `./start.sh --runner docker${allowOrigin} --tls-cert /path/to/cert.pem --tls-key /path/to/key.pem`);
    details.append(element('a', 'Compute server documentation', { href: server.documentation }));
    root.append(details);
  } else if (app.computeServer) {
    const server = app.computeServer;
    const root = section('standalone-compute', 'Compute server · Linux with NVIDIA GPU',
      'Install this on the Linux x86-64 machine that will process the scans. Keep the webapp open on the clinician’s computer.');
    root.append(element('p', 'The compute machine needs an NVIDIA driver, Docker and NVIDIA Container Toolkit. Python and Node.js are not required.'));
    const prerequisites = element('p');
    prerequisites.append(element('a', 'NVIDIA Container Toolkit installation', { href: 'https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html' }));
    root.append(prerequisites);
    const download = server.download;
    root.append(element('h4', '1. Download and extract on the compute machine'));
    if (download) {
      if (download.preview) root.append(element('p', 'Preview build for testing. Full reconstruction on an NVIDIA backend has not yet been validated.', { className: 'nd-message warning' }));
      const links = element('p');
      links.append(element('a', `Download Linux x86-64 backend (${(download.bytes / 1e6).toFixed(1)} MB)`, { href: download.url, download: download.filename }));
      if (download.checksumUrl) links.append(doc.createTextNode(' · '), element('a', 'Checksum file', { href: download.checksumUrl }));
      root.append(links);
      root.append(element('p', 'In a terminal, open the folder where you saved the archive, then run:'));
      command(root, 'compute-extract', `tar -xzf ${download.filename}\ncd ${download.filename.replace(/\.tar\.gz$/, '')}`);
    } else {
      const notice = element('p', 'A released backend download is not available yet. Preview deployments may provide a test archive here. ');
      notice.append(element('a', 'Source and build instructions', { href: server.documentation }));
      root.append(notice);
      root.append(element('p', 'After extracting a backend archive, open a terminal inside its extracted folder.'));
    }
    root.append(element('h4', '2. Check the machine and download NeSVoR'));
    command(root, 'compute-doctor', './neurodesk-compute doctor');
    root.append(element('p', 'Resolve any reported Docker or NVIDIA setup problems. A missing NeSVoR image is expected before this next command, which downloads the pinned scientific container. This first download requires internet access and may take several minutes.'));
    command(root, 'compute-pull', './neurodesk-compute pull --runner docker');
    root.append(element('h4', '3. Start the server and leave the terminal open'));
    const origin = doc.location?.origin;
    const allowOrigin = origin && /^https?:\/\//.test(origin) ? ` --allow-origin '${origin.replaceAll("'", "'\\''")}'` : '';
    command(root, 'compute-start', `./start.sh --runner docker${allowOrigin}`);
    root.append(element('p', 'The terminal prints a listening address such as https://192.168.1.20:8765 and a pair code. Keep the server running. Ctrl+C stops it.'));
    root.append(element('h4', '4. Connect from this webapp'));
    const steps = element('ol');
    for (const text of [
      'On the clinician’s computer, open the printed server address once. For this test build, the default certificate is self-signed; trust it only after confirming it is your own server. A site-trusted certificate is needed for routine deployment.',
      'Return to this webapp and select Remote NeSVoR (Linux NVIDIA). Enter the full https:// address, including :8765, in Compute server.',
      'Copy the pair code from the server terminal into Pairing code and select Connect. The clinician’s computer must be able to reach the compute machine on port 8765.',
    ]) steps.append(element('li', text));
    root.append(steps);
    const details = element('details');
    details.append(element('summary', 'Certificates, network access and model readiness'));
    details.append(element('p', 'Ask your network administrator to allow access from the clinician’s computer to the compute machine on TCP port 8765. Use its LAN address, not localhost, when the computers are separate.'));
    details.append(element('p', 'To use a certificate supplied by your site, replace these example paths:'));
    command(details, 'compute-tls', `./start.sh --runner docker${allowOrigin} --tls-cert /path/to/cert.pem --tls-key /path/to/key.pem`);
    details.append(element('p', 'The archive includes the server and web frontend. Docker, NVIDIA drivers, the NeSVoR container and its model checkpoints are separate. Pulling the image alone has not yet been verified to provide every checkpoint; a successful connection does not establish reconstruction readiness.'));
    details.append(element('a', 'Compute server documentation', { href: server.documentation }));
    root.append(details);
  }
  if (installed) content.append(element('p', 'Installed application. Models download when first used, unless a model pack is installed.'));
  if (app.containers.length) {
    const root = section('standalone-neurodesk', 'Neurodesk containers');
    for (const container of app.containers) {
      root.append(element('h4', container.label));
      if (container.dockerImage) {
        const row = element('p');
        row.append(element('a', container.dockerLabel || 'Docker Hub', { href: container.url }));
        root.append(row);
        command(root, `docker-${container.id}`, `docker pull ${container.dockerImage}`);
      }
      if (container.apptainerUrl) {
        const row = element('p');
        row.append(element('a', 'Download Apptainer image', { href: container.apptainerUrl }));
        root.append(row);
        command(root, `apptainer-${container.id}`, `curl -fLO ${container.apptainerUrl}`);
      }
    }
  }
  const appScanners = app.scanners ?? null;
  const activeScanners = appScanners ? SCANNER_ORDER.filter(id => Boolean(appScanners[id])) : [];
  if (activeScanners.length) {
    const root = section('standalone-scanners', 'MRI scanner console',
      'Run directly on supported MRI scanner consoles.');
    for (const id of activeScanners) {
      const entry = appScanners[id];
      const meta = { ...DEFAULT_SCANNERS[id], ...(scanners?.[id] ?? {}) };
      const row = element('div', undefined, { className: 'nd-download-option' });
      if (id === 'openrecon') {
        row.append(element('h4', `${meta.vendor} · ${meta.platform}`));
        const related = entry.relationship === 'related' ? ' Related scanner implementation.' : '';
        row.append(element('p', `Run the ${entry.label} container on the MRI scanner console with OpenRecon.${related}`));
        const download = element('p');
        download.append(doc.createTextNode('Download the official OpenRecon package from the '),
          element('a', 'Siemens teamplay C2P exchange', { href: meta.exchangeUrl }),
          doc.createTextNode('.'));
        const build = element('p');
        build.append(doc.createTextNode('Or build it using '),
          element('a', meta.repository, { href: meta.guideUrl }),
          doc.createTextNode(' with the '),
          element('a', `${entry.label} recipe`, { href: `https://github.com/${meta.repository}/tree/main/recipes/${entry.recipe}` }),
          doc.createTextNode('.'));
        row.append(download, build);
      } else if (entry.distribution === 'adapter-and-cli') {
        const target = SCANNER_TARGETS[id];
        const cliDownload = (app.downloads ?? []).find((item) => item.kind === 'cli' && item.platform === target);
        const archiveName = archiveBasename(cliDownload?.url);
        const adapter = meta.adapter;
        const toolsBundle = !adapter ? meta.toolsBundle : null;
        const platformText = target ? ` · ${platforms[target] || target}` : '';
        row.append(element('h4', `${meta.vendor} · ${meta.platform}${platformText}`));
        if (id === 'pride') {
          row.append(element('p', 'Requires Philips PRIDE with EFO key (research use). Install the Windows CLI below.'));
        } else {
          row.append(element('p', `Install the ${meta.vendor} ${meta.platform} adapter, then register the Linux CLI below.`));
        }
        const links = element('p');
        const linkParts = [];
        if (adapter?.url) {
          const adapterSize = adapter.bytes ? ` (${Math.max(1, Math.round(adapter.bytes / 1e6))} MB)` : '';
          linkParts.push(element('a', `Download adapter${adapterSize}`, { href: adapter.url }));
        } else if (toolsBundle?.url) {
          const toolsSize = toolsBundle.bytes ? ` (${Math.max(1, Math.round(toolsBundle.bytes / 1e6))} MB)` : '';
          linkParts.push(element('a', `Download PRIDE tools${toolsSize}`, { href: toolsBundle.url }));
        }
        if (meta.releaseUrl) linkParts.push(element('a', `${meta.platform}${meta.tag ? ` ${meta.tag}` : ''} release`, { href: meta.releaseUrl }));
        if (meta.catalogUrl) linkParts.push(element('a', 'Signed scanner catalog', { href: meta.catalogUrl }));
        if (meta.guideUrl) linkParts.push(element('a', 'Installation guide', { href: meta.guideUrl }));
        for (const [index, node] of linkParts.entries()) {
          if (index) links.append(doc.createTextNode(' · '));
          links.append(node);
        }
        row.append(links);
        const setupArchive = adapter ?? toolsBundle;
        const setupInstructions = filterUserCommands(setupArchive?.command);
        const installInstructions = filterUserCommands(scannerInstallCommand(id, archiveName, meta));
        if (setupInstructions || installInstructions) {
          const details = element('details');
          details.append(element('summary', 'Install on scanner'));
          const archiveNote = archiveName
            ? `Download this app’s untouched ${platforms[target] || target} CLI archive (${archiveName}) from Command line below together with scanner-catalog.json and scanner-catalog.json.sig from the signed scanner catalog.`
            : `Download this app’s untouched ${platforms[target] || target} CLI archive from Command line below together with scanner-catalog.json and scanner-catalog.json.sig from the signed scanner catalog.`;
          const modelNote = cliDownload?.modelsIncluded === false
            ? ' Models are not bundled in this archive and download on first use.'
            : '';
          details.append(element('p', `${archiveNote}${modelNote}`));
          if (setupInstructions) {
            const setupHeading = adapter
              ? `1. Install the ${meta.vendor} ${meta.platform} adapter once:`
              : `1. Extract the PRIDE tools archive to obtain ${toolsBundle.toolsDir}\\pride-runner.exe, dcm2niix.exe and pride-launch.pl:`;
            details.append(element('p', setupHeading));
            command(details, `scanner-adapter-${id}`, setupInstructions);
          }
          if (installInstructions) {
            const folderHint = adapter && id === 'pride'
              ? '2. From the extracted adapter folder (see the installation guide if paths differ), install the CLI archive:'
              : `${setupInstructions ? '2. From the folder holding' : 'From the folder holding'} the CLI archive and signed scanner catalog files:`;
            details.append(element('p', folderHint));
            command(details, `scanner-${id}`, installInstructions);
          }
          row.append(details);
        }
      } else {
        const download = entry.download;
        const platformText = download?.platform ? ` · ${platforms[download.platform] || download.platform}` : '';
        const size = download?.bytes ? ` · ${(download.bytes / 1e6).toFixed(0)} MB` : '';
        row.append(element('h4', `${meta.vendor} · ${meta.platform}${platformText}${size}`));
        if (entry.relationship === 'related') {
          row.append(element('p', `Related scanner implementation (${entry.label}) for ${meta.vendor} ${meta.platform}.`));
        }
        const links = element('p');
        const linkParts = [];
        if (download?.url) linkParts.push(element('a', 'Download', { href: download.url }));
        if (meta.releaseUrl) linkParts.push(element('a', `${meta.platform}${meta.tag ? ` ${meta.tag}` : ''} release`, { href: meta.releaseUrl }));
        if (meta.guideUrl) linkParts.push(element('a', 'Installation guide', { href: meta.guideUrl }));
        for (const [index, node] of linkParts.entries()) {
          if (index) links.append(doc.createTextNode(' · '));
          links.append(node);
        }
        row.append(links);
        const instructions = filterUserCommands(download?.command);
        if (instructions) {
          const details = element('details');
          details.append(element('summary', 'Extract and install'));
          command(details, `scanner-${id}`, instructions);
          row.append(details);
        }
      }
      root.append(row);
    }
  }
  // Only this app's own command line: the all-apps desktop suite is linked from the catalog page.
  const downloads = app.downloads;
  if (downloads.length) {
    // External command lines state their own prerequisites, and model-free command lines
    // omit modelsIncluded so no misleading model note is shown.
    const models = app.commandLine || downloads.every(download => download.modelsIncluded === undefined)
      ? ''
      : downloads.every(download => download.modelsIncluded === true)
        ? ' Models are included.'
        : ' Models download when first used.';
    const root = section('standalone-downloads', 'Command line', `Download the archive for your platform.${models}`);
    if (app.commandLine) {
      for (const note of app.commandLine.notes) root.append(element('p', note));
      const links = element('p');
      for (const [index, link] of app.commandLine.links.entries()) {
        if (index) links.append(doc.createTextNode(' · '));
        links.append(element('a', link.label, { href: link.url }));
      }
      root.append(links);
    }
    for (const [index, download] of downloads.entries()) addDownload(root, download, `platform-${index}`);
  }
  if (!downloads.length && !app.computeServer && !activeScanners.length && !installed) {
    content.append(element('p', 'Standalone downloads have not been published yet.'));
  }
  doc.getElementById('neurodeskStandaloneDialog')?.remove();
  const dialog = createInfoDialog({ id: 'neurodeskStandaloneDialog' }, doc);
  dialog.open(`${title} · Standalone`, content, { wide: true });
  return dialog;
}
