// Two-Orthanc Docker integration harness for Stage 1 of #988.
// Pins the multi-arch Orthanc 25.6.3 image by digest (linux/amd64 and linux/arm64).
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ORTHANC_IMAGE =
  'orthancteam/orthanc:25.6.3@sha256:b58aab778e06b5965d99d9ff0b2a7c5d5cca269a85813fbbd1010f4222d21404';

function docker(args, opts = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

async function waitForOrthanc(url, headers = {}, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'timeout';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/system`, { headers });
      if (res.ok) return res.json();
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err.message;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`Orthanc at ${url} did not become ready: ${lastError}`);
}

/**
 * Starts two isolated pinned Orthanc containers on a dedicated Docker bridge network:
 * - `testPacs` (AET `TESTPACS`): acts as the hospital PACS
 * - `gwOrthanc` (AET `GWORTHANC`, Basic Auth protected): acts as the private gateway Orthanc
 */
export async function startTwoOrthancPair({ enableViewer = false, pacsExtraConfig = {} } = {}) {
  const suffix = randomBytes(4).toString('hex');
  const network = `nd-pacs-net-${suffix}`;
  const pacsName = `nd-test-pacs-${suffix}`;
  const gwName = `nd-gw-orthanc-${suffix}`;
  const gwUser = 'gwadmin';
  const gwPass = randomBytes(12).toString('hex');
  const workDir = mkdtempSync(join(tmpdir(), 'nd-orthanc-cfg-'));

  const pacsCfgPath = join(workDir, 'pacs.json');
  const gwCfgPath = join(workDir, 'gw.json');

  writeFileSync(pacsCfgPath, JSON.stringify({
    Name: 'TEST_PACS',
    DicomAet: 'TESTPACS',
    DicomPort: 4242,
    HttpPort: 8042,
    RemoteAccessAllowed: true,
    AuthenticationEnabled: false,
    DicomCheckModalityHost: false,
    DicomAlwaysAllowEcho: true,
    DicomAlwaysAllowFind: true,
    DicomAlwaysAllowMove: true,
    DicomAlwaysAllowGet: true,
    DicomAlwaysAllowStore: true,
    ...(enableViewer ? {
      Plugins: [
        '/usr/share/orthanc/plugins-available/libOrthancDicomWeb.so',
        '/usr/share/orthanc/plugins-available/libStoneWebViewer.so',
      ],
      DicomWeb: { Enable: true, Root: '/dicom-web/', EnableWado: true, WadoRoot: '/wado', Ssl: false },
      StoneWebViewer: { ExpectedMessageOrigin: '*' },
    } : {}),
    DicomModalities: {
      gw: ['GWORTHANC', gwName, 4242],
    },
    ...pacsExtraConfig,
  }, null, 2));

  writeFileSync(gwCfgPath, JSON.stringify({
    Name: 'GW_ORTHANC',
    DicomAet: 'GWORTHANC',
    DicomPort: 4242,
    HttpPort: 8042,
    RemoteAccessAllowed: true,
    AuthenticationEnabled: true,
    RegisteredUsers: { [gwUser]: gwPass },
    DicomCheckModalityHost: false,
    DicomAlwaysAllowEcho: true,
    DicomAlwaysAllowStore: true,
    DicomModalities: {
      hospital: ['TESTPACS', pacsName, 4242],
    },
  }, null, 2));

  const containers = [];
  const cleanup = () => {
    for (const c of containers) {
      try { docker(['rm', '-f', c]); } catch { /* ignore */ }
    }
    try { docker(['network', 'rm', network]); } catch { /* ignore */ }
    rmSync(workDir, { recursive: true, force: true });
  };

  try {
    docker(['network', 'create', network]);
    docker([
      'run', '-d',
      '--name', pacsName,
      '--network', network,
      '-p', '127.0.0.1::8042',
      '-v', `${pacsCfgPath}:/etc/orthanc/orthanc.json:ro`,
      ORTHANC_IMAGE,
    ]);
    containers.push(pacsName);

    docker([
      'run', '-d',
      '--name', gwName,
      '--network', network,
      '-p', '127.0.0.1::8042',
      '-v', `${gwCfgPath}:/etc/orthanc/orthanc.json:ro`,
      ORTHANC_IMAGE,
    ]);
    containers.push(gwName);

    const pacsPort = docker(['port', pacsName, '8042/tcp']).split(':').at(-1);
    const gwPort = docker(['port', gwName, '8042/tcp']).split(':').at(-1);
    const pacsUrl = `http://127.0.0.1:${pacsPort}`;
    const gwUrl = `http://127.0.0.1:${gwPort}`;
    const gwAuth = `Basic ${Buffer.from(`${gwUser}:${gwPass}`).toString('base64')}`;

    await waitForOrthanc(pacsUrl);
    await waitForOrthanc(gwUrl, { Authorization: gwAuth });

    // Verify C-ECHO from gateway Orthanc to hospital PACS before tests start.
    const echo = await fetch(`${gwUrl}/modalities/hospital/echo`, {
      method: 'POST',
      headers: { Authorization: gwAuth },
    });
    if (!echo.ok) throw new Error(`C-ECHO from GWORTHANC to TESTPACS failed: ${echo.status}`);

    return {
      pacsUrl,
      gwUrl,
      gwUser,
      gwPass,
      gwAuth,
      modality: 'hospital',
      async uploadToPacs(dicomBytes) {
        const res = await fetch(`${pacsUrl}/instances`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/dicom' },
          body: dicomBytes,
        });
        if (!res.ok) throw new Error(`upload to TESTPACS failed: ${res.status}`);
        return res.json();
      },
      async uploadUnsolicitedToGateway(dicomBytes) {
        const res = await fetch(`${gwUrl}/instances`, {
          method: 'POST',
          headers: { Authorization: gwAuth, 'Content-Type': 'application/dicom' },
          body: dicomBytes,
        });
        if (!res.ok) throw new Error(`upload to GWORTHANC failed: ${res.status}`);
        return res.json();
      },
      async gwInstanceCount() {
        const res = await fetch(`${gwUrl}/instances`, { headers: { Authorization: gwAuth } });
        if (!res.ok) throw new Error(`GET gw /instances failed: ${res.status}`);
        return (await res.json()).length;
      },
      async pacsFindSop(sopInstanceUid) {
        const res = await fetch(`${pacsUrl}/tools/find`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ Level: 'Instance', Query: { SOPInstanceUID: sopInstanceUid } }),
        });
        if (!res.ok) throw new Error(`TESTPACS find failed: ${res.status}`);
        return res.json();
      },
      async pacsDownloadInstance(orthancId) {
        const res = await fetch(`${pacsUrl}/instances/${orthancId}/file`);
        if (!res.ok) throw new Error(`TESTPACS download failed: ${res.status}`);
        return Buffer.from(await res.arrayBuffer());
      },
      async restartGw() {
        docker(['restart', gwName]);
        const nextPort = docker(['port', gwName, '8042/tcp']).split(':').at(-1);
        const nextUrl = `http://127.0.0.1:${nextPort}`;
        await waitForOrthanc(nextUrl, { Authorization: gwAuth });
        return nextUrl;
      },
      close: cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}
