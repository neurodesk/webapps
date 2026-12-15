import { createElement } from '../core/dom.js';
import { createInfoDialog, renderCommand } from './renderInfoDialog.js';

const platforms = {
  'macos-arm64': 'macOS · Apple silicon',
  'macos-x64': 'macOS · Intel',
  'windows-x64': 'Windows · x64',
  'linux-x64': 'Linux · x64',
};

export function openStandalone({ title, app, installed = false }, doc = globalThis.document) {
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
    const instructions = download.command?.split('\n').filter(line => !/sha256|sha-256|shasum|get-filehash/i.test(line)).join('\n');
    if (instructions) {
      const details = element('details');
      details.append(element('summary', download.url.endsWith('.pkg') ? 'Install and run' : 'Extract and run'));
      command(details, `install-${id}`, instructions);
      row.append(details);
    }
    root.append(row);
  };
  const serverDownload = (root, server, missing) => {
    const download = server.download;
    if (download) {
      if (download.preview) root.append(element('p', 'Preview build for testing.', { className: 'nd-message warning' }));
      const links = element('p');
      links.append(element('a', `Download Linux x86-64 server (${(download.bytes / 1e6).toFixed(1)} MB)`, { href: download.url, download: download.filename }));
      if (download.checksumUrl) links.append(doc.createTextNode(' · '), element('a', 'Checksum file', { href: download.checksumUrl }));
      root.append(links);
      root.append(element('p', 'In a terminal, open the folder where you saved the archive, then run:'));
      command(root, 'compute-extract', `tar -xzf ${download.filename}\ncd ${download.filename.replace(/\.tar\.gz$/, '')}`);
      return;
    }
    const notice = element('p', `${missing} `);
    notice.append(element('a', 'Source and build instructions', { href: server.documentation }));
    root.append(notice);
    root.append(element('p', 'After extracting a server archive, open a terminal inside its extracted folder.'));
  };
  if (app.computeServer?.runner === 'slurm') {
    const server = app.computeServer;
    const root = section('standalone-compute', 'Compute server · Slurm cluster',
      'Run the server as yourself on a cluster host that submits Slurm jobs. Your movies stay on the cluster; only the results you open reach this page.');
    root.append(element('p', 'The cluster needs Slurm with job accounting (sacct), Apptainer and, for the GPU steps, NVIDIA GPUs. Python and Node.js are not required. Never run the server as root or as a shared account.'));
    root.append(element('h4', '1. Download the server on a login host'));
    serverDownload(root, server, 'A released server with Slurm support is not available yet.');
    root.append(element('h4', '2. Start Cryo-EM on that host'));
    command(root, 'compute-start', 'tmux new -s cryo-em\n./neurodesk-compute cryo-em');
    root.append(element('p', 'The first start fetches RELION and the tutorial (17 GB), writes slurm.json and tests nodes.'));
    root.append(element('p', 'Add --account NAME or --gpu-partition NAME if your site needs them.'));
    root.append(element('h4', '3. Connect from your computer'));
    root.append(element('p', 'On your computer, run the tunnel command the server prints:'));
    command(root, 'compute-tunnel', 'ssh -N -L 8765:127.0.0.1:8765 you@login2.cluster.example');
    root.append(element('p', 'Open http://localhost:8765/cryo-em/, pair with the printed code, run the tutorial.'));
    const details = element('details');
    details.append(element('summary', 'Restarts, cancelling and problems'));
    details.append(element('p', 'Jobs keep running in Slurm when the server stops. Start it again with the same command and it follows them again.'));
    details.append(element('p', 'Change partitions, accounts or resources in the slurm.json it names; the next start checks the nodes again. Add --data-root facility=/path/to/movies for your own data, and --data-dir PATH when home is too small.'));
    details.append(element('p', 'The × in the status bar cancels the running job with scancel. Each job folder holds job.sbatch, run.out and run.err.'));
    details.append(element('p', 'If the server refuses to start after a crash because the data directory is in use, confirm no server is running, then:'));
    command(details, 'compute-unlock', './neurodesk-compute unlock');
    details.append(element('a', 'Compute server documentation', { href: server.documentation }));
    root.append(details);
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
    serverDownload(root, server, 'A released backend download is not available yet.');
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
      'Choose Run on compute server to run registration in the container.',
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
  if (app.openrecon) {
    const root = section('standalone-openrecon', 'OpenRecon · MRI scanner console',
      `Run the ${app.openrecon.label} container on the MRI scanner console with OpenRecon.`);
    const download = element('p');
    download.append(doc.createTextNode('Download the official OpenRecon package from the '),
      element('a', 'Siemens teamplay C2P exchange', { href: 'https://webclient.us.api.teamplay.siemens-healthineers.com/c2p' }),
      doc.createTextNode('.'));
    const build = element('p');
    build.append(doc.createTextNode('Or build it using '),
      element('a', 'neurodesk/openrecon', { href: 'https://github.com/neurodesk/openrecon/' }),
      doc.createTextNode(' with the '),
      element('a', `${app.openrecon.label} recipe`, { href: `https://github.com/neurodesk/openrecon/tree/main/recipes/${app.openrecon.recipe}` }),
      doc.createTextNode('.'));
    root.append(download, build);
  }
  // Only this app's own command line: the all-apps desktop suite is linked from the catalog page.
  const downloads = app.downloads;
  if (downloads.length) {
    // An external command line states its own prerequisites instead of a model note.
    const models = app.commandLine ? '' : downloads.every(download => download.modelsIncluded) ? ' Models are included.' : ' Models download when first used.';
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
  if (!downloads.length && !installed) content.append(element('p', 'Standalone downloads have not been published yet.'));
  doc.getElementById('neurodeskStandaloneDialog')?.remove();
  const dialog = createInfoDialog({ id: 'neurodeskStandaloneDialog' }, doc);
  dialog.open(`${title} · Standalone`, content, { wide: true });
  return dialog;
}
