import { createElement } from '../core/dom.js';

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
const PACS_QUALIFICATION_GUIDE = 'https://github.com/neurodesk/webapps/blob/main/docs/architecture/pacs-destination-qualification.md';
const NAMED_ADDRESS = 'https://compute.example.org:8765';
const PACS_NAMED_ADDRESS = 'https://pacs-gateway.example.org:8765';
// 203.0.113.0/24 is reserved for documentation (RFC 5737).
const CLOUD_ADDRESS = 'https://203.0.113.10:8765';

function allowOriginFlag(origin, disabled) {
  return !disabled && /^https?:\/\//.test(origin ?? '') ? ` --allow-origin '${origin.replaceAll("'", "'\\''")}'` : '';
}

function renderDownloadExtract({ root, download, documentation, machine, commandId, element, command, doc }) {
  if (download) {
    if (download.preview) root.append(element('p', 'Preview build for testing.', { className: 'nd-message warning' }));
    const links = element('p');
    const archive = element('a', `Download Linux x86-64 server (${(download.bytes / 1e6).toFixed(1)} MB)`, { href: download.url, download: download.filename });
    links.append(archive);
    if (download.checksumUrl) links.append(doc.createTextNode(' · '), element('a', 'Checksum file', { href: download.checksumUrl }));
    root.append(links);
    // A preview build may offer its archive only on this computer, where the server machine cannot fetch it.
    const fetchable = /^https?:\/\/(?!localhost(?:[:/]|$)|127\.|\[::1\])/.test(archive.href);
    root.append(element('p', fetchable
      ? `Or download it in a terminal on the ${machine}. If you copied the archive there, open its folder and leave out the first line:`
      : `Copy the archive to the ${machine}. In a terminal there, open its folder, then run:`));
    command(root, commandId, [
      ...(fetchable ? [`curl -fLO '${archive.href.replaceAll("'", "'\\''")}'`] : []),
      `tar -xzf ${download.filename}`,
      `cd ${download.filename.replace(/\.tar\.gz$/, '')}`,
    ].join('\n'));
  } else {
    const notice = element('p', 'A released server download is not available yet. ');
    notice.append(element('a', 'Source and build instructions', { href: documentation }));
    root.append(notice);
    root.append(element('p', 'After extracting a server archive, open a terminal inside its extracted folder.'));
  }
}

function renderCertificateStart({ root, start, installed, namedAddress, subject, tlsId, startId, rich, element, command }) {
  root.append(rich('p', installed
    ? 'This application accepts only a certificate that this computer already trusts, for example one from your site. Replace these example paths:'
    : '**For routine or clinical use**, start it with a certificate that your browsers already trust, for example one from your site. Replace these example paths:'));
  command(root, tlsId, `${start} --tls-cert /path/to/cert.pem --tls-key /path/to/key.pem`);
  root.append(element('p', `The ${subject}’s address is then the name in the certificate, such as ${namedAddress}, not a numeric address that it prints.`));
  if (!installed) {
    root.append(rich('p', `**For testing and development**, the ${subject} can make its own certificate:`));
    command(root, startId, start);
  }
}

function renderInstalledOrigins({ root, namedAddress, originsId, originsWindowsId, element, command }) {
  root.append(element('p', 'It connects only to servers that you name when you start it. Close it, set this variable in a terminal and start it again from there. Use the name in the certificate:'));
  command(root, originsId, `export NEURODESK_COMPUTE_ORIGINS=${namedAddress}`);
  root.append(element('p', 'On Windows, in PowerShell:'));
  command(root, originsWindowsId, `$env:NEURODESK_COMPUTE_ORIGINS = '${namedAddress}'`);
}

function renderBrowserAllow({ root, certPath, fingerprintId, machine, subject, connectStep, steps, disclosure, rich, element, command }) {
  root.append(element('p', `With a trusted certificate there is nothing to accept. If the ${subject} made its own, check it before you accept it. In a second terminal on the ${machine}, show its SHA-256 fingerprint. Use the path that the ${subject} prints after “tls:”, for example:`));
  command(root, fingerprintId, `openssl x509 -noout -fingerprint -sha256 -in ${certPath}`);
  steps(
    `In the browser you use for this webapp, open a new tab with a printed address that this computer can reach, such as https://192.168.1.20:8765. A cloud machine’s public address is often not printed: look it up in your provider’s console and open it instead, such as ${CLOUD_ADDRESS}. The browser warns you about the certificate.`,
    'View the certificate: look in the warning’s details, or select the warning beside the page address. Compare its SHA-256 fingerprint with the one in the terminal, ignoring colons and capital letters.',
    'Only if they match, choose to continue to the site; the option is in the warning’s details. When a page opens, you can close that tab. The browser may ask again after some days.',
  );
  root.append(element('p', 'If the browser offers no way to continue, use a trusted certificate.'));
  root.append(rich('p', `With either certificate, the browser may ask in step ${connectStep} whether this site can access devices on your local network, or apps and services on this device. Select **Allow**, or the webapp cannot reach the ${subject}.`));
  disclosure('If you blocked local network access',
    `Chrome or Edge: select the icon to the left of the page address, open the site settings and allow **Local network** (older versions: **Local network access**). For a ${subject} on the same computer, allow **Loopback network**.`,
    `Firefox: open **Settings**, **Privacy & Security**, **Permissions**, then **Local network devices**. For a ${subject} on the same computer, open **Device apps and services**.`,
    'On a Mac, look for your browser under **System Settings**, **Privacy & Security**, **Local Network** and turn it on if it is listed. Safari does not need this setting.',
    'Then reload this webapp and connect again.');
}
const DOCKER_SERVER = {
  required: {
    heading: 'Compute server · Linux with NVIDIA GPU',
    needs: 'The machine needs Docker, an NVIDIA GPU with its driver, and the NVIDIA Container Toolkit (without a GPU, see step 2). It does not need Python or Node.js.',
    check: 'Fix any Docker or NVIDIA problem it reports; ignore lines about other tools. Without an NVIDIA GPU, add --cpu to doctor and to the start command in step 3; a job then takes an estimated day or longer.',
  },
  optional: {
    heading: 'Compute server · Linux with Docker (optional NVIDIA GPU)',
    needs: 'The machine needs Docker. Jobs use an NVIDIA GPU of the Turing generation (2018) or newer with driver 525.60.13 or newer (tested with 535; Blackwell cards such as the RTX 50 series need 570.26 or newer) and the NVIDIA Container Toolkit. Otherwise they run on the CPU, much more slowly.',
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
  const allowOrigin = allowOriginFlag(origin, server.bundled || installed);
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
    renderDownloadExtract({
      root,
      download: server.download,
      documentation: server.documentation,
      machine: 'compute machine',
      commandId: 'compute-extract',
      element,
      command,
      doc,
    });

    stepHeading('Get the container image and check the machine');
    // The server's own pull command fetches the NeSVoR image only.
    command(root, 'compute-pull', server.tool === 'nesvor' ? './neurodesk-compute pull --runner docker' : `docker pull ${container.dockerImage}`);
    root.append(element('p', 'You need this image once. The download needs internet access and up to 15 GB of free disk space, and can take a while.'));
    command(root, 'compute-doctor', './neurodesk-compute doctor');
    root.append(element('p', `Check that ${title} is reported as ready. ${check}`));

    // The certificate is chosen before the first start: a second server cannot use the same data folder and port.
    stepHeading('Start the server');
    renderCertificateStart({
      root,
      start,
      installed,
      namedAddress: NAMED_ADDRESS,
      subject: 'server',
      tlsId: 'compute-tls',
      startId: 'compute-start',
      rich,
      element,
      command,
    });
    if (server.gpu === 'optional') root.append(element('p', 'If the machine has an NVIDIA GPU that Docker cannot use, for example because the NVIDIA Container Toolkit is missing, add --cpu to your start command.'));
    root.append(element('p', 'Leave this terminal open. After “pair code:” it prints the pairing code for step 5. Ctrl+C stops the server and any running job.'));
    root.append(element('p', 'On a cloud machine, also allow incoming TCP port 8765 in your provider’s firewall or security group. Allow it only from this computer’s public address, which many providers offer as “My IP”.'));

    if (installed) {
      stepHeading('Allow the server in this application');
      renderInstalledOrigins({
        root,
        namedAddress: NAMED_ADDRESS,
        originsId: 'compute-origins',
        originsWindowsId: 'compute-origins-windows',
        element,
        command,
      });
    } else {
      stepHeading('Allow the server in your browser');
      renderBrowserAllow({
        root,
        certPath: '~/.local/share/neurodesk-compute/cert.pem',
        fingerprintId: 'compute-fingerprint',
        machine: 'compute machine',
        subject: 'server',
        connectStep: 5,
        steps,
        disclosure,
        rich,
        element,
        command,
      });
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

function renderSlurmServer({ app, installed, section, element, command }, doc) {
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
  const disclosure = summary => {
    const details = element('details');
    details.append(element('summary', summary));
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
  root.append(element('p', 'Use --account NAME, --cpu-partition NAME or --gpu-partition NAME only when creating slurm.json.'));
  command(root, 'compute-start', './neurodesk-compute cryo-em --data-dir ../data');
  root.append(element('p', 'The server downloads RELION and the tutorial (17 GB), then checks CPU and GPU jobs.'));
  root.append(element('p', 'Wait for the line “pair code:” and leave the server running. The checks may queue.'));

  root.append(element('h4', '4. Connect to the cluster copy of Cryo-EM'));
  root.append(element('p', 'On Bunya, use Firefox inside the same desktop. Skip the printed SSH tunnel command.'));
  const tunnel = disclosure('Other clusters · SSH tunnel from your computer');
  tunnel.append(element('p', 'Where permitted, run the printed command in a second local terminal and leave it open.'));
  tunnel.append(element('p', 'Use the exact server host and port. This example assumes direct SSH access.'));
  command(tunnel, 'compute-tunnel', 'ssh -N -L 8765:127.0.0.1:8765 you@login2.cluster.example');
  tunnel.append(element('p', 'To use the hosted page https://microscopyapps.sciget.org/cryo-em/ through the tunnel instead, start the server with --allow-origin https://microscopyapps.sciget.org and connect to http://localhost:8765.'));
  root.append(element('p', 'Open http://localhost:8765/cryo-em/ in the browser. Use the printed port if different.'));
  root.append(element('p', 'Enter the code printed after “pair code:” in Pairing code, then select Connect.'));
  root.append(element('p', 'Create a project, choose RELION tutorial movies, then run Import movies.'));
  root.append(element('p', 'You can close this tab: projects and Slurm jobs stay. Pair again to return to them.'));
  const details = disclosure('Restarts, cancelling and problems');
  details.append(element('p', 'A weak GLIBC_2.39 warning is nonfatal if startup continues. Check the next error.'));
  details.append(element('p', 'If Apptainer is missing on bunya5, use srun or an onBunya desktop as in step 1.'));
  details.append(element('p', 'Ctrl+C stops the server. Restart with the same data directory to follow Slurm jobs.'));
  details.append(element('p', 'Edit ../data/slurm.json to change the account, partitions, resources or "userns": true, or rename it as a backup to write a new one. Then restart.'));
  details.append(element('p', 'Add --data-root facility=/path/to/movies to use your own data.'));
  details.append(element('p', 'The status bar × cancels a job. Its folder holds job.sbatch, run.out and run.err.'));
  details.append(element('p', 'After a crash, confirm the old server has stopped before removing a stale lock.'));
  command(details, 'compute-unlock', './neurodesk-compute unlock --data-dir ../data');
  details.append(externalLink('Compute server documentation', documentation, { target: '_blank', rel: 'noopener' }));
}

const PACS_READ_ONLY_CONFIG = `(umask 077 && set -C && cat > pacs.json <<'EOF'
{
  "limits": {
    "ownerBytes": 536870912,
    "installationBytes": 1073741824,
    "maxInstances": 1024,
    "receiverSpoolBytes": 536870912,
    "retentionSeconds": 3600,
    "searchSeconds": 300,
    "maxSearchResults": 20
  },
  "audit": {
    "enabled": true,
    "retentionDays": 30,
    "includeProtectedIdentifiers": false
  },
  "cleanup": {
    "enabled": true,
    "duplicatePreventionSeconds": 3600,
    "allowProtectedDeliveryRecords": false
  },
  "nodes": [
    {
      "id": "lab",
      "profileRevision": "r1",
      "destinationIdentity": "lab-archive-1",
      "operations": ["search", "retrieve"],
      "adapter": {
        "type": "dicomweb",
        "qidoUrl": "https://pacs.example.org/dicom-web",
        "wadoUrl": "https://pacs.example.org/dicom-web",
        "stowUrl": "",
        "username": "REPLACE_ME",
        "password": "REPLACE_ME"
      }
    }
  ]
}
EOF
)`;

function pacsStoreDetails(outputFamilies) {
  const hasSeg = outputFamilies.includes('seg');
  const hasSr = outputFamilies.includes('sr');
  const hasDerivedMr = outputFamilies.includes('derivedMR');
  const sopClasses = [
    ...(hasDerivedMr ? ['1.2.840.10008.5.1.4.1.1.4'] : []),
    ...(hasSeg ? ['1.2.840.10008.5.1.4.1.1.66.4'] : []),
    ...(hasSr ? ['1.2.840.10008.5.1.4.1.1.88.33'] : []),
  ];
  const nodePatch = JSON.stringify({
    profileRevision: 'r2',
    operations: ['search', 'retrieve', 'store'],
    outputFamilies,
    verification: ['query', 'readBack'],
    acceptedSopClasses: sopClasses,
    acceptedTransferSyntaxes: ['1.2.840.10008.1.2.1', '1.2.840.10008.1.2'],
  }, null, 2);
  const grantCommand = [
    './neurodesk-compute pacs grant \\',
    '  --data-dir ./pacs-data \\',
    '  --pacs-config ./pacs.json \\',
    '  --owner OWNER_ID \\',
    '  --principal lab-user \\',
    '  --node lab \\',
    '  --patient-id PAT001 \\',
    '  --study-uid STUDY_INSTANCE_UID \\',
    '  --operations search,retrieve,store \\',
    `  --output-families ${outputFamilies.join(',')}`,
  ].join('\n');
  if (hasSeg || hasSr) {
    return {
      summary: 'Optional · send DICOM SEG and SR results back to PACS',
      description: 'Brain extraction can return binary DICOM SEG masks (seg) and coded TID 1500 Measurement Report DICOM SR objects (sr). Enable seg, sr, or both. If your archive accepts Enhanced SR instead of Comprehensive SR, use 1.2.840.10008.5.1.4.1.1.88.22 in acceptedSopClasses.',
      roleStep: 'Choose one study, assign one 3D **MR image** (leave unrelated series ignored), select **Load from PACS**, then run brain extraction as usual.',
      nodePatch,
      grantCommand,
      sendStep: 'Select **Refresh permissions**, run brain extraction, then select **Review & send SEG to PACS** or **Review & send SR to PACS** under **Output** to review the patient, study, result and destination before confirming.',
    };
  }
  return {
    summary: 'Optional · send derived MR results back to PACS',
    description: 'Easy MP2RAGE can return derived MR T1 maps in milliseconds (derivedMR).',
    roleStep: 'Choose one study, assign **UNI** plus **SA2RAGE** or **B1 map** (and **INV2** for masking when available; leave unrelated series ignored), select **Load from PACS**, then compute the T1 map as usual.',
    nodePatch,
    grantCommand,
    sendStep: 'Select **Refresh permissions**, compute the T1 map, then select **Review & send to PACS** under **Output** to review the patient, study, series and destination before confirming.',
  };
}

/**
 * Setup steps for the PACS gateway used by browser-native apps (Easy MP2RAGE, Brain extraction).
 * Reuses the shared download/extract, certificate, installed-app and browser-permission helpers.
 */
function renderPacsGateway({ title, app, installed, section, element, command }, doc) {
  const gateway = app.pacsGateway;
  const root = section(
    'standalone-pacs',
    'PACS archive',
    `The PACS gateway is part of the Neurodesk compute server (neurodesk-compute). It runs on a Linux x86-64 machine that can reach your archive, so ${title} can fetch studies while processing stays in your browser.`,
  );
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
  const externalLink = (label, href) => {
    if (!installed) return element('a', label, { href, target: '_blank', rel: 'noopener noreferrer' });
    const span = element('span');
    span.append(doc.createTextNode(`${label} (`), element('code', href), doc.createTextNode(')'));
    return span;
  };

  const origin = doc.location?.origin;
  const allowOrigin = allowOriginFlag(origin, installed);
  const start = `./start.sh --runner simulate --data-dir ./pacs-data --pacs-config ./pacs.json${allowOrigin}`;
  const readmeBase = gateway.documentation.replace(/#.*$/, '');
  const readmePacsUrl = `${readmeBase}#connect-a-pacs`;
  const readmeSendUrl = `${readmeBase}#optional-send-results-back-to-pacs`;
  let step = 0;
  const stepHeading = text => root.append(element('h4', `${step += 1}. ${text}`));

  if (installed) root.append(element('p', 'This installed application does not open links. Open this webapp in a browser to use them.', { className: 'nd-message' }));
  root.append(element('p', 'Requires an archive with DICOMweb (QIDO-RS and WADO-RS; STOW-RS is only needed to send results back). No GPU, Docker, or container image is needed. Coordinate with your PACS administrator before connecting to a clinical archive, and start with synthetic or de-identified test data, not patient data.'));

  stepHeading('Download and extract on the PACS gateway machine');
  renderDownloadExtract({
    root,
    download: gateway.download,
    documentation: gateway.documentation,
    machine: 'PACS gateway machine',
    commandId: 'pacs-extract',
    element,
    command,
    doc,
  });

  stepHeading('Write pacs.json (read-only archive access)');
  root.append(element('p', 'Inside the extracted folder, paste this command unchanged to create a private pacs.json file (mode 0600, refusing to overwrite an existing file) with read-only archive access. Then open pacs.json in an editor to replace the DICOMweb URLs and credentials so your archive password does not land in shell history (use bearerToken instead of username/password for bearer-token archives, or remove both on a private test archive without authentication):'));
  command(root, 'pacs-config', PACS_READ_ONLY_CONFIG);
  root.append(element('p', 'Read-only archive access (search and retrieve, with required stowUrl left as "") prevents storing results back to PACS, but the PACS gateway still keeps queries, patient metadata and retrieved images in ./pacs-data while staged. Protect ./pacs-data as clinical storage even when read-only.'));

  stepHeading('Start the PACS gateway');
  const originRule = installed
    ? 'Normal mode accepts the built-in Neurodesk origins, pages from this computer, the PACS gateway’s own page, and any --allow-origin entries. Strict mode (--strict-origins) accepts only --allow-origin entries and the PACS gateway’s own page; do not use --strict-origins with this installed application, because its local page uses a changing port.'
    : 'Normal mode accepts the built-in Neurodesk origins, pages from this computer, the PACS gateway’s own page, and any --allow-origin entries. Strict mode (--strict-origins) accepts only --allow-origin entries and the PACS gateway’s own page; use --strict-origins only when the webapp’s origin is known and listed with --allow-origin.';
  root.append(element('p', `By default the PACS gateway listens over HTTPS on all network interfaces (0.0.0.0:8765); add --listen 127.0.0.1:8765 for a test on the same machine. ${originRule}`));
  renderCertificateStart({
    root,
    start,
    installed,
    namedAddress: PACS_NAMED_ADDRESS,
    subject: 'PACS gateway',
    tlsId: 'pacs-tls',
    startId: 'pacs-start',
    rich,
    element,
    command,
  });
  root.append(element('p', 'The --runner simulate flag starts the PACS gateway without Docker or a GPU while still talking to your real archive. Run this in an interactive terminal and leave it open (Ctrl+C stops it). After “pair code:” it prints the code for step 5; redirected output hides the pairing code, so read it from ./pacs-data/token instead. On a remote or cloud machine, allow incoming TCP port 8765 only from this computer’s address.'));

  if (installed) {
    stepHeading('Allow the PACS gateway in this application');
    renderInstalledOrigins({
      root,
      namedAddress: PACS_NAMED_ADDRESS,
      originsId: 'pacs-origins',
      originsWindowsId: 'pacs-origins-windows',
      element,
      command,
    });
  } else {
    stepHeading('Allow the PACS gateway in your browser');
    renderBrowserAllow({
      root,
      certPath: './pacs-data/cert.pem',
      fingerprintId: 'pacs-fingerprint',
      machine: 'PACS gateway machine',
      subject: 'PACS gateway',
      connectStep: 5,
      steps,
      disclosure,
      rich,
      element,
      command,
    });
  }

  const store = pacsStoreDetails(gateway.outputFamilies);

  stepHeading('Connect and pair from this webapp');
  steps(
    'Open **PACS archive** in the sidebar.',
    installed
      ? 'Enter the address from step 4 in **Server address**, including https:// and :8765.'
      : `In **Server address**, enter the name in your trusted certificate, such as ${PACS_NAMED_ADDRESS}. With the PACS gateway’s own certificate, enter the address that you opened in step 4; localhost works only on the PACS gateway machine itself.`,
    'Enter the code printed after “pair code:” in **Pairing code**, then select **Connect**.',
    'Copy the **Owner ID** shown in the panel and give it to the PACS gateway operator through an approved channel.',
  );
  root.append(element('p', 'The owner ID identifies this browser tab’s pairing and gives no archive access by itself until the operator grants access in step 6.'));

  stepHeading('Grant access to matching studies, refresh and load');
  root.append(element('p', 'In a second terminal inside the extracted folder, the operator grants that owner read-only access to studies with this patient ID (replace OWNER_ID, lab-user and PAT001):'));
  command(root, 'pacs-grant', [
    './neurodesk-compute pacs grant \\',
    '  --data-dir ./pacs-data \\',
    '  --pacs-config ./pacs.json \\',
    '  --owner OWNER_ID \\',
    '  --principal lab-user \\',
    '  --node lab \\',
    '  --patient-id PAT001 \\',
    '  --operations search,retrieve',
  ].join('\n'));
  root.append(element('p', 'A --patient-id grant covers every study in the configured archive with that exact Patient ID, even from another issuer; use a Patient ID known to be unique in the archive or add --study-uid STUDY_INSTANCE_UID to limit access to one study. Each pacs grant replaces the owner’s entire grant for that node (it does not add to it), so always repeat every patient ID, study UID and modality that should stay allowed. Patient IDs and Study Instance UIDs are sensitive identifiers, including in shell history.'));
  steps(
    'In **PACS archive**, select **Refresh permissions**.',
    'Enter the exact granted patient ID in **Patient ID** and select **Search PACS**.',
    store.roleStep,
  );
  root.append(rich('p', 'Reloading the same tab keeps its pairing, owner ID and grant: select **Connect** to reconnect. Closing the tab clears the browser’s credential so this tab loses local access, but the PACS gateway keeps the credential and grant (including across restarts, with no idle expiry; an in-flight delivery can continue). Only a successful **Disconnect** revokes the credential on the PACS gateway.'));
  root.append(element('p', 'To revoke a lost or closed tab (or withdraw an owner’s grants), run on the PACS gateway:'));
  command(root, 'pacs-revoke', [
    './neurodesk-compute pacs revoke-owner \\',
    '  --data-dir ./pacs-data \\',
    '  --pacs-config ./pacs.json \\',
    '  --owner OWNER_ID',
  ].join('\n'));

  const storeDetails = disclosure(store.summary);
  storeDetails.append(element('p', 'Sending results writes new DICOM objects into your archive. Qualify the destination archive and clinical viewer before enabling store on a clinical PACS.', { className: 'nd-message warning' }));
  const qualRow = element('p', 'Review the ');
  qualRow.append(externalLink('destination qualification guide', PACS_QUALIFICATION_GUIDE), doc.createTextNode(' before enabling store.'));
  storeDetails.append(qualRow);
  storeDetails.append(element('p', store.description));
  storeDetails.append(element('p', 'In pacs.json, set cleanup.allowProtectedDeliveryRecords to true, set adapter.stowUrl to your archive’s DICOMweb STOW-RS URL (for example https://pacs.example.org/dicom-web), bump profileRevision to a new value (such as "r2"), keep destinationIdentity unchanged only if it is the same archive, and update the node fields to:'));
  command(storeDetails, 'pacs-store-config', store.nodePatch);
  const reloadRow = element('p', 'Existing grants stay attached to each owner and node across profile changes, so review active grants before enabling store. The running PACS gateway reloads pacs.json on pacs grant or an authenticated permission refresh; an invalid edit leaves the last valid configuration active. Changing profileRevision pauses in-flight deliveries; see ');
  reloadRow.append(externalLink('PACS gateway README · send results back to PACS', readmeSendUrl), doc.createTextNode(' for transfer review and authorize-revision.'));
  storeDetails.append(reloadRow);
  storeDetails.append(element('p', 'Then update the owner’s grant to allow store and the required output families, repeating every restriction you want to keep (omit --study-uid only if the Patient ID is unique in the archive):'));
  command(storeDetails, 'pacs-store-grant', store.grantCommand);
  storeDetails.append(rich('p', store.sendStep));

  const dimse = disclosure('Archive without DICOMweb (DIMSE) and DICOM limits');
  dimse.append(element('p', 'If your archive speaks only DIMSE (C-FIND, C-MOVE/C-GET, C-STORE), run a dedicated, disposable Orthanc receiver alongside the PACS gateway and use the orthanc adapter in pacs.json.'));
  dimse.append(element('p', 'The PACS gateway purges unsolicited instances from that Orthanc receiver. Never point the orthanc adapter at an archive or Orthanc server holding other data.', { className: 'nd-message warning' }));
  const dimseRef = element('p', 'See the Orthanc adapter configuration in ');
  dimseRef.append(externalLink('PACS gateway README · Connect a PACS', readmePacsUrl), doc.createTextNode('.'));
  dimse.append(dimseRef);
  dimse.append(rich('p', '**DICOM limits:** Supported inputs are classic single-frame MR series with uncompressed little-endian pixels (Explicit or Implicit VR Little Endian). Enhanced multiframe MR and compressed transfer syntaxes are not supported; for compressed archives, qualify a decoder at the archive or receiver so it returns uncompressed single-frame instances.'));

  const problems = disclosure('If search finds nothing or access is refused',
    '**Access refused or no usable PACS nodes shown after pairing:** Confirm the PACS gateway started with --pacs-config ./pacs.json and without --single-owner, that pacs grant used the panel’s Owner ID, --data-dir, --node ID and both search and retrieve, then select **Refresh permissions**. If refresh reports that the pairing is no longer valid, enter the pairing code, select **Connect**, and get a grant for the new Owner ID.',
    '**Browser cannot reach the PACS gateway:** Check TCP port 8765, --listen, --allow-origin (and --strict-origins if set), the certificate or fingerprint, and browser local network permission from step 4.',
    '**Search finds nothing:** Enter the exact granted Patient ID (case-sensitive; studies outside the grant scope are filtered out). Check qidoUrl, wadoUrl, archive credentials and reachability in the PACS gateway terminal log.',
    '**Load fails on a series:** Confirm the series is classic single-frame MR with uncompressed little-endian pixels and uniformly spaced slices.');
  const docRow = element('p');
  docRow.append(externalLink('PACS gateway documentation', readmePacsUrl));
  problems.append(docRow);
}

export function renderComputeServer(context, doc = globalThis.document) {
  if (context.app.computeServer?.runner === 'slurm') {
    renderSlurmServer(context, doc);
  } else if (context.app.computeServer) {
    renderDockerServer(context, doc);
  } else if (context.app.pacsGateway) {
    renderPacsGateway(context, doc);
  }
}
