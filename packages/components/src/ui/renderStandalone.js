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

// Text with **control names** in bold, as the registry writes them.
function appendRich(parent, text, doc) {
  text.split('**').forEach((part, index) => {
    if (part) parent.append(index % 2 ? createElement('strong', { text: part, ownerDocument: doc }) : doc.createTextNode(part));
  });
  return parent;
}

const NVIDIA_TOOLKIT_GUIDE = 'https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html';
const NAMED_ADDRESS = 'https://compute.example.org:8765';
// 203.0.113.0/24 is reserved for documentation (RFC 5737).
const CLOUD_ADDRESS = 'https://203.0.113.10:8765';
const DOCKER_SERVER = {
  required: {
    heading: 'Compute server · Linux with NVIDIA GPU',
    needs: 'The machine needs Docker, an NVIDIA GPU with its driver, and the NVIDIA Container Toolkit (without a GPU, see step 2). It does not need Python or Node.js.',
    check: 'Fix any Docker or NVIDIA problem it reports; ignore lines about other tools. Without an NVIDIA GPU, add --cpu to doctor and to the start command in step 3; a job then takes an estimated day or longer.',
  },
  optional: {
    heading: 'Compute server · Linux with Docker (optional NVIDIA GPU)',
    needs: 'The machine needs Docker. Jobs use an NVIDIA GPU if the machine has one with driver 580 or newer and the NVIDIA Container Toolkit. Otherwise they run on the CPU, much more slowly.',
    check: 'Fix any Docker problem it reports. NVIDIA lines matter only if the machine has an NVIDIA GPU; ignore lines about other tools.',
  },
  none: {
    heading: 'Compute server · Linux with Docker',
    needs: 'The machine needs Docker. It does not need a GPU.',
    check: 'Fix any Docker problem it reports. This app needs no GPU, so ignore NVIDIA lines and lines about other tools.',
  },
};

/**
 * Setup steps for a server that runs one app's jobs in Docker, from download to saved results.
 * The copy of an app inside the server's archive (`bundled`) starts at connecting. An installed
 * application (`installed`) opens no links, accepts no self-signed certificate and reaches only
 * the servers named in NEURODESK_COMPUTE_ORIGINS (packages/desktop/src/main.js).
 */
function renderDockerServer({ title, app, installed, section, element, command }, doc) {
  const server = app.computeServer;
  const { heading, needs, check } = DOCKER_SERVER[server.gpu ?? 'none'];
  const root = server.bundled
    ? section('standalone-compute', 'Compute server · this page', `This page comes from your compute server, which runs the ${title} jobs. To set up the server itself, see INSTALL.md in its folder.`)
    : section('standalone-compute', heading, `The compute server runs ${title} jobs on a Linux x86-64 machine that you control. You keep working in this webapp.`);
  const rich = (tag, text) => appendRich(element(tag), text, doc);
  const steps = (...texts) => {
    const list = element('ol');
    for (const text of texts) list.append(rich('li', text));
    root.append(list);
  };
  const disclosure = (summary, ...texts) => {
    const details = element('details');
    details.append(element('summary', summary));
    for (const text of texts) details.append(rich('p', text));
    root.append(details);
    return details;
  };

  const origin = doc.location?.origin;
  // The server always accepts its own page and pages from this computer's loopback address.
  const allowOrigin = !server.bundled && !installed && /^https?:\/\//.test(origin ?? '') ? ` --allow-origin '${origin.replaceAll("'", "'\\''")}'` : '';
  const start = `./start.sh --runner docker${allowOrigin}`;
  let step = 0;
  const stepHeading = text => root.append(element('h4', `${step += 1}. ${text}`));

  if (!server.bundled) {
    const container = app.containers.find(item => item.id === (server.container ?? server.tool));
    if (installed) root.append(element('p', 'This installed application does not open links. Open this webapp in a browser to use them.', { className: 'nd-message' }));
    root.append(element('p', needs));
    const guides = element('p');
    guides.append(element('a', 'Install Docker', { href: 'https://docs.docker.com/engine/install/' }));
    if (server.gpu !== 'none') guides.append(doc.createTextNode(' · '), element('a', 'Install NVIDIA Container Toolkit', { href: NVIDIA_TOOLKIT_GUIDE }));
    root.append(guides);

    stepHeading('Download and extract on the compute machine');
    const { download } = server;
    if (download) {
      if (download.preview) root.append(element('p', 'Preview build for testing.', { className: 'nd-message warning' }));
      const links = element('p');
      const archive = element('a', `Download Linux x86-64 server (${(download.bytes / 1e6).toFixed(1)} MB)`, { href: download.url, download: download.filename });
      links.append(archive);
      if (download.checksumUrl) links.append(doc.createTextNode(' · '), element('a', 'Checksum file', { href: download.checksumUrl }));
      root.append(links);
      // A preview build may offer its archive only on this computer, where the compute machine cannot fetch it.
      const fetchable = /^https?:\/\/(?!localhost(?:[:/]|$)|127\.|\[::1\])/.test(archive.href);
      root.append(element('p', fetchable
        ? 'Or download it in a terminal on the compute machine. If you copied the archive there, open its folder and leave out the first line:'
        : 'Copy the archive to the compute machine. In a terminal there, open its folder, then run:'));
      command(root, 'compute-extract', [
        ...(fetchable ? [`curl -fLO '${archive.href.replaceAll("'", "'\\''")}'`] : []),
        `tar -xzf ${download.filename}`,
        `cd ${download.filename.replace(/\.tar\.gz$/, '')}`,
      ].join('\n'));
    } else {
      const notice = element('p', 'A released server download is not available yet. ');
      notice.append(element('a', 'Source and build instructions', { href: server.documentation }));
      root.append(notice);
      root.append(element('p', 'After extracting a server archive, open a terminal inside its extracted folder.'));
    }

    stepHeading('Get the container image and check the machine');
    // The server's own pull command fetches the NeSVoR image only.
    command(root, 'compute-pull', server.tool === 'nesvor' ? './neurodesk-compute pull --runner docker' : `docker pull ${container.dockerImage}`);
    root.append(element('p', 'You need this image once. The download needs internet access and up to 15 GB of free disk space, and can take a while.'));
    command(root, 'compute-doctor', './neurodesk-compute doctor');
    root.append(element('p', `Check that ${title} is reported as ready. ${check}`));

    // The certificate is chosen before the first start: a second server cannot use the same data folder and port.
    stepHeading('Start the server');
    root.append(rich('p', installed
      ? 'This application accepts only a certificate that this computer already trusts, for example one from your site. Replace these example paths:'
      : '**For routine or clinical use**, start it with a certificate that your browsers already trust, for example one from your site. Replace these example paths:'));
    command(root, 'compute-tls', `${start} --tls-cert /path/to/cert.pem --tls-key /path/to/key.pem`);
    root.append(element('p', `The server’s address is then the name in the certificate, such as ${NAMED_ADDRESS}, not a numeric address that it prints.`));
    if (!installed) {
      root.append(rich('p', '**For testing and development**, the server can make its own certificate:'));
      command(root, 'compute-start', start);
    }
    if (server.gpu === 'optional') root.append(element('p', 'If the machine has an NVIDIA GPU that Docker cannot use, for example because the NVIDIA Container Toolkit is missing, add --cpu to your start command.'));
    root.append(element('p', 'Leave this terminal open. After “pair code:” it prints the pairing code for step 5. Ctrl+C stops the server and any running job.'));
    root.append(element('p', 'On a cloud machine, also allow incoming TCP port 8765 in your provider’s firewall or security group. Allow it only from this computer’s public address, which many providers offer as “My IP”.'));

    if (installed) {
      stepHeading('Allow the server in this application');
      root.append(element('p', 'It connects only to servers that you name when you start it. Close it, set this variable in a terminal and start it again from there. Use the name in the certificate:'));
      command(root, 'compute-origins', `export NEURODESK_COMPUTE_ORIGINS=${NAMED_ADDRESS}`);
      root.append(element('p', 'On Windows, in PowerShell:'));
      command(root, 'compute-origins-windows', `$env:NEURODESK_COMPUTE_ORIGINS = '${NAMED_ADDRESS}'`);
    } else {
      stepHeading('Allow the server in your browser');
      root.append(element('p', 'With a trusted certificate there is nothing to accept. If the server made its own, check it before you accept it. In a second terminal on the compute machine, show its SHA-256 fingerprint. Use the path that the server prints after “tls:”, for example:'));
      command(root, 'compute-fingerprint', 'openssl x509 -noout -fingerprint -sha256 -in ~/.local/share/neurodesk-compute/cert.pem');
      steps(
        `In the browser you use for this webapp, open a new tab with a printed address that this computer can reach, such as https://192.168.1.20:8765. A cloud machine’s public address is often not printed: look it up in your provider’s console and open it instead, such as ${CLOUD_ADDRESS}. The browser warns you about the certificate.`,
        'View the certificate: look in the warning’s details, or select the warning beside the page address. Compare its SHA-256 fingerprint with the one in the terminal, ignoring colons and capital letters.',
        'Only if they match, choose to continue to the site; the option is in the warning’s details. When a page opens, you can close that tab. The browser may ask again after some days.',
      );
      root.append(element('p', 'If the browser offers no way to continue, use a trusted certificate.'));
      root.append(rich('p', 'With either certificate, the browser may ask in step 5 whether this site can access devices on your local network, or apps and services on this device. Select **Allow**, or the webapp cannot reach the server.'));
      disclosure('If you blocked local network access',
        'Chrome or Edge: select the icon to the left of the page address, open the site settings and allow **Local network** (older versions: **Local network access**). For a server on the same computer, allow **Loopback network**.',
        'Firefox: open **Settings**, **Privacy & Security**, **Permissions**, then **Local network devices**. For a server on the same computer, open **Device apps and services**.',
        'On a Mac, look for your browser under **System Settings**, **Privacy & Security**, **Local Network** and turn it on if it is listed. Safari does not need this setting.',
        'Then reload this webapp and connect again.');
    }
  }

  stepHeading('Connect from this webapp');
  steps(...[
    server.connect,
    server.bundled ? `Check that **Server address** is ${origin}, the address of this page. If it names another server, replace it.`
      : installed ? 'Enter the address from step 4 in **Server address**, including https:// and :8765.'
        : `In **Server address**, enter the name in your trusted certificate, such as ${NAMED_ADDRESS}. With the server’s own certificate, enter the address that you opened in step 4; localhost works only on the compute machine itself.`,
    'Enter the code printed after “pair code:” in **Pairing code**, then select **Connect**.',
    server.gpu === 'required' && 'If you started the server with --cpu, skip this check. Otherwise, check that the message names your GPU. If it says “no GPU visible” or “cannot use”, stop the server, fix what doctor reports and start it again.',
  ].filter(Boolean));

  stepHeading('Run and save your results');
  if (server.run) root.append(rich('p', server.run));
  root.append(element('p', 'Keep this tab open until you have saved your results. If you close it, you lose access to its jobs, even to one that is still running, and pairing again does not bring them back.'));
  root.append(element('p', 'The server deletes finished jobs after one hour. To keep them for a day, for example, add --retain 24h to your start command.'));

  if (server.bundled) {
    root.append(element('a', 'Compute server documentation', { href: server.documentation }));
    return;
  }
  const details = disclosure('If the webapp cannot reach the server',
    'Ask your network administrator to allow TCP port 8765 from this computer to the compute machine. A cloud machine also needs the firewall rule from step 3.');
  details.append(element('a', 'Compute server documentation', { href: server.documentation }));
}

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
    if (installed) {
      root.append(element('p', 'This installed application does not open links. Copy the addresses below into a browser.', { className: 'nd-message' }));
    }
    const externalLink = (label, href, attrs = {}) => {
      if (!installed) return element('a', label, { href, ...attrs });
      const span = element('span');
      span.append(doc.createTextNode(`${label} (`), element('code', href), doc.createTextNode(')'));
      return span;
    };
    const disclosure = title => {
      const details = element('details');
      details.append(element('summary', title));
      root.append(details);
      return details;
    };
    root.append(element('p', 'Movies stay on the cluster. RELION runs in separate CPU and NVIDIA GPU jobs.'));
    root.append(element('h4', '1. Open a cluster terminal'));
    const desktop = element('p', 'For UQ Bunya, launch a CPU desktop in ');
    desktop.append(externalLink('onBunya', 'https://onbunya.rcc.uq.edu.au/', { target: '_blank', rel: 'noopener' }),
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
    ssh.append(externalLink('Bunya user guide', 'https://github.com/UQ-RCC/hpc-docs/blob/main/guides/Bunya-User-Guide.md', { target: '_blank', rel: 'noopener' }));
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
      const archiveHref = element('a', '', { href: download.url }).href;
      root.append(element('p', 'Download and extract on the cluster. Adjust the scratch path for your site.'));
      command(root, 'compute-extract', [
        `mkdir -p "${scratch}" &&`,
        `cd "${scratch}" &&`,
        `wget -O ${download.filename} '${archiveHref.replaceAll("'", "'\\''")}' &&`,
        `tar -xzf ${download.filename} &&`,
        `cd ${folder}`,
      ].join('\n'));
      if (installed) {
        if (download.checksumUrl) {
          const checksum = element('p');
          checksum.append(externalLink('Checksum file', download.checksumUrl));
          root.append(checksum);
        }
      } else {
        const links = element('p');
        links.append(element('a', `Download Linux x86-64 server (${(download.bytes / 1e6).toFixed(1)} MB)`, { href: download.url, download: download.filename }));
        if (download.checksumUrl) links.append(doc.createTextNode(' · '), element('a', 'Checksum file', { href: download.checksumUrl }));
        root.append(links);
      }
      const manual = disclosure('Install a manually downloaded archive');
      manual.append(element('p', 'Transfer the archive to your cryo-em scratch folder and extract it there.'));
      command(manual, 'compute-unpack', `tar -xzf ${download.filename} &&\ncd ${folder}`);
    } else {
      root.append(element('p', 'Open the extracted server folder on shared scratch.'));
      root.append(externalLink('Source and build instructions', documentation, { target: '_blank', rel: 'noopener' }));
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
    root.append(element('p', 'Wait for the line “pair code:” and leave the server running. The checks may queue.'));

    root.append(element('h4', '4. Connect to the cluster copy of Cryo-EM'));
    root.append(element('p', 'On Bunya, use Firefox inside the same desktop. Skip the printed SSH tunnel command.'));
    const tunnel = disclosure('Other clusters · SSH tunnel from your computer');
    tunnel.append(element('p', 'Where permitted, run the printed command in a second local terminal and leave it open.'));
    tunnel.append(element('p', 'Use the exact server host and port. This example assumes direct SSH access.'));
    command(tunnel, 'compute-tunnel', 'ssh -N -L 8765:127.0.0.1:8765 you@login2.cluster.example');
    root.append(element('p', 'Open http://localhost:8765/cryo-em/ in the browser. Use the printed port if different.'));
    root.append(element('p', 'Enter the code printed after “pair code:” in Pairing code, then select Connect.'));
    root.append(element('p', 'Create a project, choose RELION tutorial movies, then run Import movies.'));
    root.append(element('p', 'You can close this tab: projects and Slurm jobs stay. Pair again to return to them.'));
    const details = disclosure('Restarts, cancelling and problems');
    details.append(element('p', 'A weak GLIBC_2.39 warning is nonfatal if startup continues. Check the next error.'));
    details.append(element('p', 'If Apptainer is missing on bunya5, use srun or an onBunya desktop as in step 1.'));
    details.append(element('p', 'Ctrl+C stops the server. Restart with the same data directory to follow Slurm jobs.'));
    details.append(element('p', 'Edit ../data/slurm.json to change the account, partitions or resources. Then restart.'));
    details.append(element('p', 'Add --data-root facility=/path/to/movies to use your own data.'));
    details.append(element('p', 'The status bar × cancels a job. Its folder holds job.sbatch, run.out and run.err.'));
    details.append(element('p', 'After a crash, confirm the old server has stopped before removing a stale lock.'));
    command(details, 'compute-unlock', './neurodesk-compute unlock --data-dir ../data');
    details.append(externalLink('Compute server documentation', documentation, { target: '_blank', rel: 'noopener' }));
  } else if (app.computeServer) {
    renderDockerServer({ title, app, installed, section, element, command }, doc);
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
