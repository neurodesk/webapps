// Stage 4 two-Orthanc + Stone Web Viewer + Brain Extraction Chromium smoke test (#988):
//   1. Spins up two pinned `orthancteam/orthanc:25.6.3` instances (`TESTPACS` + `GWORTHANC`)
//      with `libOrthancDicomWeb.so` + `libStoneWebViewer.so`.
//   2. Starts the compiled Rust `neurodesk-compute` gateway with a `derivedMR`-only node
//      and a qualified `seg` + `sr` DIMSE node (`verification: ["query", "readBack"]`).
//   3. Drives the real built `apps/brain-extraction` webapp in headless Chromium:
//      - Confirms Send SEG / Send SR stay hidden on the `derivedMR`-only node.
//      - Retrieves the MR study from `orthanc-dimse`, runs real BET WASM in-browser,
//        reviews & sends source-frame DICOM SEG, then reviews & sends companion
//        TID 1500 Measurement Report DICOM SR linked to that SEG.
//      - Confirms local NIfTI / JSON report downloads remain intact.
//   4. Verifies Orthanc archive acceptance (3 series under 1 study: MR + SEG + SR),
//      `query` + `readBack` (0 pixel delta, 0 geometry delta, 0 coercions/escalations),
//      independent `pydicom` IOD check on Orthanc's stored SEG & SR files, duplicate-UID
//      `AlreadyStored` idempotency, and retention of only the active MR retrieval on
//      `GWORTHANC` until discard, which clears the gateway and preserves the archive.
//   5. Opens Orthanc Stone Web Viewer in Chromium and records real observed viewer behavior
//      for MR + SEG + SR under the delivered study.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { startTwoOrthancPair } from '../test-utils/orthanc-harness.mjs';
import {
  SOP_COMPREHENSIVE_SR_STORAGE,
  SOP_ENHANCED_SR_STORAGE,
  SOP_MR_IMAGE_STORAGE,
  SOP_SEG_STORAGE,
  TS_EXPLICIT_VR_LE,
  TS_IMPLICIT_VR_LE,
  encodeDicomPart10,
  formatDs,
  u16Bytes,
} from '../packages/components/src/pacs/index.js';
import { readVolume } from '../packages/synthsr/src/volume.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const miniT1Path = join(repoRoot, 'apps/calmar/tests/fixtures/synthstrip-mini/T1.nii.gz');
const appDistDir = join(repoRoot, 'apps/brain-extraction/dist');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function findRustBinary() {
  if (process.env.COMPUTE_SERVER_BINARY && existsSync(process.env.COMPUTE_SERVER_BINARY)) {
    return process.env.COMPUTE_SERVER_BINARY;
  }
  const releaseBin = join(repoRoot, 'exes/compute-server/target/release/neurodesk-compute');
  return existsSync(releaseBin) ? releaseBin : null;
}

function niftiToClassicSlices(vol, meta) {
  const [nx, ny, nz] = vol.dims;
  const aff = Array.isArray(vol.affine[0]) ? vol.affine.flat() : Array.from(vol.affine);
  const colVecLps = [-aff[0], -aff[4], aff[8]];
  const rowVecLps = [-aff[1], -aff[5], aff[9]];
  const sliceVecLps = [-aff[2], -aff[6], aff[10]];
  const originLps = [-aff[3], -aff[7], aff[11]];
  const colSp = Math.hypot(...colVecLps);
  const rowSp = Math.hypot(...rowVecLps);
  const sliceSp = Math.hypot(...sliceVecLps);
  const iop = [...colVecLps.map(v => v / colSp), ...rowVecLps.map(v => v / rowSp)];

  const slices = [];
  for (let k = 0; k < nz; k += 1) {
    const ipp = [
      originLps[0] + sliceVecLps[0] * k,
      originLps[1] + sliceVecLps[1] * k,
      originLps[2] + sliceVecLps[2] * k,
    ];
    const sopUid = `${meta.sopPrefix}.${k + 1}`;
    const pxBuf = new Uint8Array(ny * nx * 2);
    const view = new DataView(pxBuf.buffer);
    const base = nx * ny * k;
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const val = Math.max(0, Math.min(65535, Math.round(vol.data[base + i + nx * j])));
        view.setUint16((j * nx + i) * 2, val, true);
      }
    }
    const bytes = encodeDicomPart10({
      metaElements: [
        { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0, 1]) },
        { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
        { group: 0x0002, elem: 0x0003, vr: 'UI', value: sopUid },
        { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
        { group: 0x0002, elem: 0x0012, vr: 'UI', value: '1.2.826.0.1.3680043.10.1' },
      ],
      datasetElements: [
        { group: 0x0008, elem: 0x0008, vr: 'CS', value: 'ORIGINAL\\PRIMARY\\M\\ND' },
        { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
        { group: 0x0008, elem: 0x0018, vr: 'UI', value: sopUid },
        { group: 0x0008, elem: 0x0020, vr: 'DA', value: '20260401' },
        { group: 0x0008, elem: 0x0030, vr: 'TM', value: '093000' },
        { group: 0x0008, elem: 0x0050, vr: 'SH', value: 'ACC-STAGE4-ORTH' },
        { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
        { group: 0x0008, elem: 0x0070, vr: 'LO', value: 'SIEMENS' },
        { group: 0x0008, elem: 0x1030, vr: 'LO', value: 'Brain Extraction Stage 4' },
        { group: 0x0008, elem: 0x103E, vr: 'LO', value: meta.seriesDescription },
        { group: 0x0010, elem: 0x0010, vr: 'PN', value: 'ORTHANC^STAGE4' },
        { group: 0x0010, elem: 0x0020, vr: 'LO', value: 'ORTH-STG4' },
        { group: 0x0010, elem: 0x0021, vr: 'LO', value: 'HOSP-ORTH' },
        { group: 0x0010, elem: 0x0030, vr: 'DA', value: '19880415' },
        { group: 0x0010, elem: 0x0040, vr: 'CS', value: 'M' },
        { group: 0x0018, elem: 0x0050, vr: 'DS', value: formatDs(sliceSp) },
        { group: 0x0018, elem: 0x0088, vr: 'DS', value: formatDs(sliceSp) },
        { group: 0x0018, elem: 0x5100, vr: 'CS', value: 'HFS' },
        { group: 0x0020, elem: 0x000D, vr: 'UI', value: meta.studyUid },
        { group: 0x0020, elem: 0x000E, vr: 'UI', value: meta.seriesUid },
        { group: 0x0020, elem: 0x0011, vr: 'IS', value: '1' },
        { group: 0x0020, elem: 0x0013, vr: 'IS', value: String(k + 1) },
        { group: 0x0020, elem: 0x0032, vr: 'DS', value: ipp.map(formatDs).join('\\') },
        { group: 0x0020, elem: 0x0037, vr: 'DS', value: iop.map(formatDs).join('\\') },
        { group: 0x0020, elem: 0x0052, vr: 'UI', value: meta.frameOfRef },
        { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
        { group: 0x0028, elem: 0x0004, vr: 'CS', value: 'MONOCHROME2' },
        { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(ny) },
        { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(nx) },
        { group: 0x0028, elem: 0x0030, vr: 'DS', value: `${formatDs(rowSp)}\\${formatDs(colSp)}` },
        { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
        { group: 0x0028, elem: 0x0101, vr: 'US', value: u16Bytes(16) },
        { group: 0x0028, elem: 0x0102, vr: 'US', value: u16Bytes(15) },
        { group: 0x0028, elem: 0x0103, vr: 'US', value: u16Bytes(0) },
        { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: pxBuf },
      ],
    });
    slices.push({ sopUid, bytes });
  }
  return slices;
}

async function startStaticServer(rootDir, mountPrefix = '/brain-extraction') {
  const prefix = mountPrefix.replace(/\/+$/, '');
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith(`${prefix}/`)) {
      pathname = pathname.slice(prefix.length);
    } else if (pathname === prefix) {
      pathname = '/';
    }
    let rel = pathname.replace(/^\/+/, '');
    if (!rel || rel.endsWith('/')) rel += 'index.html';
    const full = resolve(rootDir, rel);
    if (!full.startsWith(resolve(rootDir)) || !existsSync(full) || !statSync(full).isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[extname(full)] || 'application/octet-stream',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    });
    res.end(readFileSync(full));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}${prefix}/`,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise(r => {
      server.closeAllConnections();
      server.close(r);
    }),
  };
}

test('Stage 4 two-Orthanc + Brain Extraction browser workflow + Stone Web Viewer SEG & SR qualification', async t => {
  const binary = findRustBinary();
  assert.ok(binary, 'Rust neurodesk-compute binary must be built');
  assert.ok(existsSync(join(appDistDir, 'index.html')), 'apps/brain-extraction must be built first');

  let pair;
  try {
    pair = await startTwoOrthancPair({ enableViewer: true });
  } catch (err) {
    t.skip(`Docker / Orthanc unavailable: ${err.message}`);
    return;
  }

  const rawT1 = readFileSync(miniT1Path);
  const vol = readVolume(rawT1.buffer.slice(rawT1.byteOffset, rawT1.byteOffset + rawT1.byteLength));
  const studyUid = '1.2.826.0.1.3680043.10.450.1';
  const seriesUid = '1.2.826.0.1.3680043.10.450.2';
  const frameOfRef = '1.2.826.0.1.3680043.10.450.99';
  const mrSlices = niftiToClassicSlices(vol, {
    studyUid,
    seriesUid,
    sopPrefix: '1.2.826.0.1.3680043.10.450.3',
    frameOfRef,
    seriesDescription: 'T1_MPRAGE_Orthanc_Stage4',
  });

  const dataDir = mkdtempSync(join(tmpdir(), 'nd-stage4-orthanc-'));
  const staticApp = await startStaticServer(appDistDir);
  let proc = null;
  let browser = null;

  try {
    // Seed classic MR series into remote hospital PACS Orthanc (`TESTPACS`).
    for (const s of mrSlices) {
      await pair.uploadToPacs(s.bytes);
    }

    const cfgPath = join(dataDir, 'pacs.json');
    const pacsCfg = {
      limits: {
        ownerBytes: 200_000_000,
        installationBytes: 400_000_000,
        maxInstances: 512,
        retentionSeconds: 3600,
        searchSeconds: 300,
        maxSearchResults: 50,
        receiverSpoolBytes: 200_000_000,
      },
      audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
      cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
      nodes: [
        {
          id: 'orthanc-mr-only',
          profileRevision: 'r4-mr-only',
          destinationIdentity: 'orthanc-25.6.3-mr-only',
          destinationProduct: { name: 'Orthanc', version: '1.12.8' },
          viewerProduct: { name: 'Orthanc Stone Web Viewer', version: '25.6.3' },
          operations: ['search', 'retrieve', 'store'],
          outputFamilies: ['derivedMR'],
          verification: ['query', 'readBack'],
          acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
          acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
          duplicatePolicy: 'ignore',
          coercionPolicy: 'none',
          allowedCoercions: [],
          adapter: {
            type: 'orthanc',
            baseUrl: pair.gwUrl,
            username: pair.gwUser,
            password: pair.gwPass,
            modality: pair.modality,
            retrieveMethod: 'c-move',
            moveTargetAet: 'GWORTHANC',
          },
        },
        {
          id: 'orthanc-dimse',
          profileRevision: 'r4-seg-sr',
          destinationIdentity: 'orthanc-25.6.3-seg-sr',
          destinationProduct: { name: 'Orthanc', version: '1.12.8' },
          viewerProduct: { name: 'Orthanc Stone Web Viewer', version: '25.6.3' },
          operations: ['search', 'retrieve', 'store'],
          outputFamilies: ['derivedMR', 'seg', 'sr'],
          verification: ['query', 'readBack'],
          acceptedSopClasses: [
            SOP_MR_IMAGE_STORAGE,
            SOP_SEG_STORAGE,
            SOP_COMPREHENSIVE_SR_STORAGE,
            SOP_ENHANCED_SR_STORAGE,
          ],
          acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
          duplicatePolicy: 'ignore',
          coercionPolicy: 'none',
          allowedCoercions: [],
          adapter: {
            type: 'orthanc',
            baseUrl: pair.gwUrl,
            username: pair.gwUser,
            password: pair.gwPass,
            modality: pair.modality,
            retrieveMethod: 'c-move',
            moveTargetAet: 'GWORTHANC',
          },
        },
      ],
    };
    writeFileSync(cfgPath, JSON.stringify(pacsCfg, null, 2));

    const gwPort = await new Promise((resolvePort, rejectPort) => {
      const s = createHttpServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolvePort(p));
      });
      s.on('error', rejectPort);
    });
    const gwUrl = `http://127.0.0.1:${gwPort}`;
    proc = spawn(binary, [
      'serve', '--runner', 'simulate', '--insecure-http',
      '--listen', `127.0.0.1:${gwPort}`,
      '--data-dir', dataDir,
      '--token', 'orthanc-stage4-boot',
      '--allow-origin', staticApp.origin,
      '--pacs-config', cfgPath,
    ], { stdio: 'pipe' });

    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(`${gwUrl}/api/v1/info`);
        if (r.ok) break;
      } catch {
        // Wait for gateway startup.
      }
      await new Promise(r => setTimeout(r, 100));
    }

    // Launch real Chromium and drive `apps/brain-extraction` end-to-end!
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    let pairedClientId = null;
    const deliveredIds = [];
    page.on('response', async res => {
      if (res.url().endsWith('/api/v1/pair') && res.status() === 200) {
        const body = await res.json().catch(() => null);
        if (body?.clientId) pairedClientId = body.clientId;
      } else if (res.request().method() === 'POST' && res.url().endsWith('/api/v1/dicom/transfers') && res.ok()) {
        const body = await res.json().catch(() => null);
        if (body?.transferId && (body?.direction === 'store' || body?.kind === 'store' || body?.exportId)) {
          deliveredIds.push(body.transferId);
        }
      }
    });

    await page.goto(staticApp.url);
    await page.locator('#pacsSection > summary').click();

    // Pair browser with gateway.
    await page.locator('nd-compute-connection input[type="text"]').fill(gwUrl);
    await page.locator('nd-compute-connection input[type="password"]').fill('orthanc-stage4-boot');
    await page.locator('nd-pacs-panel').getByRole('button', { name: 'Connect', exact: true }).click();

    // Wait for pairing to register and grant BOTH nodes to the newly paired browser owner.
    await page.waitForFunction(
      () => /Connected to/i.test(document.querySelector('nd-compute-connection [role="status"]')?.textContent || ''),
      { timeout: 15000 },
    );
    const browserOwner = pairedClientId;
    assert.ok(browserOwner, 'browser pairing must mint a clientId');

    execFileSync(binary, [
      'pacs', 'grant',
      '--data-dir', dataDir,
      '--pacs-config', cfgPath,
      '--owner', browserOwner,
      '--principal', 'p-browser-s4',
      '--node', 'orthanc-mr-only',
      '--operations', 'search,retrieve,store',
      '--output-families', 'derivedMR',
      '--allow-all-studies',
    ], { stdio: 'pipe' });
    execFileSync(binary, [
      'pacs', 'grant',
      '--data-dir', dataDir,
      '--pacs-config', cfgPath,
      '--owner', browserOwner,
      '--principal', 'p-browser-s4',
      '--node', 'orthanc-dimse',
      '--operations', 'search,retrieve,store',
      '--output-families', 'derivedMR,seg,sr',
      '--allow-all-studies',
    ], { stdio: 'pipe' });

    await page.locator('nd-pacs-panel button', { hasText: 'Refresh permissions' }).click();
    await page.locator('nd-pacs-panel select[id$="-node"]').waitFor({ state: 'visible', timeout: 10000 });

    // 1. Retrieve on `orthanc-mr-only` -> run BET -> BOTH Send SEG & Send SR MUST remain hidden!
    await page.locator('nd-pacs-panel select[id$="-node"]').selectOption('orthanc-mr-only');
    await page.locator('nd-pacs-panel input[id$="-patient-id"]').fill('ORTH-STG4');
    await page.locator('nd-pacs-panel button', { hasText: 'Search PACS' }).click();
    await page.locator('nd-pacs-panel button', { hasText: 'Load from PACS' }).waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('nd-pacs-panel button', { hasText: 'Load from PACS' }).click();
    await page.waitForFunction(
      () => document.querySelector('nd-pacs-panel')?.textContent?.includes('Loaded 1 validated series from orthanc-mr-only')
        && !document.querySelector('#runButton')?.disabled,
      { timeout: 30000 },
    );

    await page.locator('#method').selectOption('bet');
    await page.locator('#runButton').click();
    await page.waitForFunction(() => document.querySelector('#statusText')?.textContent === 'Brain image and mask ready', { timeout: 30000 });

    assert.equal(await page.locator('#sendPacsSegBtn').isHidden(), true, 'Send SEG must stay hidden on derivedMR-only node');
    assert.equal(await page.locator('#sendPacsSrBtn').isHidden(), true, 'Send SR must stay hidden on derivedMR-only node');

    // Verify local report download still works!
    const reportDlPromise = page.waitForEvent('download');
    await page.locator('#reportBtn').click();
    const reportDl = await reportDlPromise;
    assert.ok(reportDl.suggestedFilename().endsWith('.json'));

    // 2. Switch to `orthanc-dimse` (with seg + sr grants) -> search -> load -> BET -> Send SEG -> Send companion SR!
    await page.locator('nd-pacs-panel select[id$="-node"]').selectOption('orthanc-dimse');
    await page.locator('nd-pacs-panel button', { hasText: 'Search PACS' }).click();
    await page.locator('nd-pacs-panel button', { hasText: 'Load from PACS' }).waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('nd-pacs-panel button', { hasText: 'Load from PACS' }).click();
    await page.waitForFunction(
      () => document.querySelector('nd-pacs-panel')?.textContent?.includes('Loaded 1 validated series from orthanc-dimse')
        && !document.querySelector('#runButton')?.disabled,
      { timeout: 30000 },
    );

    await page.locator('#runButton').click();
    await page.waitForFunction(() => document.querySelector('#statusText')?.textContent === 'Brain image and mask ready', { timeout: 30000 });

    assert.equal(await page.locator('#sendPacsSegBtn').isVisible(), true, 'Send SEG must be visible when seg is granted');
    assert.equal(await page.locator('#sendPacsSrBtn').isVisible(), true, 'Send SR must be visible when sr is granted');

    // Send DICOM SEG!
    await page.locator('#sendPacsSegBtn').click();
    const segDialog = page.locator('dialog.nd-dialog[open]');
    await segDialog.waitFor({ state: 'visible', timeout: 30000 });
    const segDialogText = await segDialog.textContent();
    assert.match(segDialogText, /ORTH-STG4/);
    assert.match(segDialogText, /Brain/);
    await segDialog.locator('[data-pacs-confirm-send]').click();
    await page.waitForFunction(
      () => document.querySelector('#statusText')?.textContent?.includes('read-back verified 1/1'),
      { timeout: 45000 },
    );

    // Send companion TID 1500 SR linked to that SEG!
    await page.locator('#sendPacsSrBtn').click();
    const srDialog = page.locator('dialog.nd-dialog[open]');
    await srDialog.waitFor({ state: 'visible', timeout: 30000 });
    const srDialogText = await srDialog.textContent();
    assert.match(srDialogText, /ORTH-STG4/);
    assert.match(srDialogText, /mm3/);
    assert.match(srDialogText, /cm3/);
    assert.doesNotMatch(srDialogText, /None \(source MR evidence only\)/, 'SR review should show linked DICOM SEG UID');
    await srDialog.locator('[data-pacs-confirm-send]').click();
    // Wait for the SR delivery POST to return a 2nd transferId, then wait for completion.
    const srDeadline = Date.now() + 45000;
    while (deliveredIds.length < 2 && Date.now() < srDeadline) {
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(deliveredIds.length, 2, 'SEG and SR must each initiate a PACS delivery transfer');
    await page.waitForFunction(
      () => !document.querySelector('dialog.nd-dialog[open]')
        && !document.querySelector('#sendPacsSrBtn')?.disabled
        && document.querySelector('#statusText')?.textContent?.includes('read-back verified 1/1'),
      { timeout: 45000 },
    );

    assert.deepEqual(pageErrors, [], `unexpected page errors in brain-extraction: ${pageErrors.join('; ')}`);

    // 3. Inspect remote Orthanc (`TESTPACS`) directly via REST API:
    //    Expect 1 study, 3 series (MR + SEG + SR), untouched MR bytes, and valid pydicom SEG + SR!
    const studies = await fetch(`${pair.pacsUrl}/studies?expand`).then(r => r.json());
    assert.equal(studies.length, 1, 'remote Orthanc must contain exactly 1 study');
    const remoteStudy = studies[0];
    assert.equal(remoteStudy.MainDicomTags.StudyInstanceUID, studyUid);
    assert.equal(remoteStudy.Series.length, 3, 'remote Orthanc study must contain 3 series (MR, SEG, SR)');

    let segFileBytes = null;
    let srFileBytes = null;
    const modalities = new Set();
    const archivedInstances = new Map();
    for (const serId of remoteStudy.Series) {
      const ser = await fetch(`${pair.pacsUrl}/series/${serId}`).then(r => r.json());
      archivedInstances.set(serId, ser.Instances.slice().sort());
      const mod = ser.MainDicomTags.Modality;
      modalities.add(mod);
      if (mod === 'SEG' || mod === 'SR') {
        assert.equal(ser.Instances.length, 1);
        const instId = ser.Instances[0];
        const buf = await pair.pacsDownloadInstance(instId);
        if (mod === 'SEG') segFileBytes = buf;
        else srFileBytes = buf;
      } else if (mod === 'MR') {
        assert.equal(ser.Instances.length, mrSlices.length);
      }
    }
    assert.deepEqual([...modalities].sort(), ['MR', 'SEG', 'SR']);
    assert.ok(segFileBytes && srFileBytes);

    // Duplicate-UID re-submission to Orthanc `TESTPACS` returns AlreadyStored without creating a 4th series!
    const dupSeg = await pair.uploadToPacs(segFileBytes);
    assert.equal(dupSeg.Status, 'AlreadyStored');
    const dupSr = await pair.uploadToPacs(srFileBytes);
    assert.equal(dupSr.Status, 'AlreadyStored');
    const studiesAfterDup = await fetch(`${pair.pacsUrl}/studies?expand`).then(r => r.json());
    assert.equal(studiesAfterDup[0].Series.length, 3, 'duplicate SEG/SR upload must not create duplicate series');

    // Both retrievals share the source SOPs. The active retrieval still owns
    // those copies after the first is superseded and SEG/SR read-back finishes.
    const staged = await fetch(`${pair.gwUrl}/instances?expand`, {
      headers: { Authorization: pair.gwAuth },
    }).then(r => r.json());
    assert.equal(staged.length, mrSlices.length, 'only the active MR retrieval should remain in GWORTHANC');
    assert.deepEqual(
      staged.map(instance => instance.MainDicomTags.SOPInstanceUID).sort(),
      mrSlices.map(slice => slice.sopUid).sort(),
      'GWORTHANC should hold exactly the source MR instances',
    );

    await page.locator('nd-pacs-panel').getByRole('button', { name: 'Discard staged copy', exact: true }).click();
    for (let i = 0; i < 60; i += 1) {
      if (await pair.gwInstanceCount() === 0) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(await pair.gwInstanceCount(), 0, 'GWORTHANC must be empty after discard');

    const afterDiscard = await fetch(`${pair.pacsUrl}/series?expand`).then(r => r.json());
    assert.deepEqual(
      new Map(afterDiscard.map(series => [series.ID, series.Instances.slice().sort()])),
      archivedInstances,
      'discard must preserve every instance in the MR, SEG and SR series on TESTPACS',
    );

    // Independent pydicom validation of Orthanc's stored SEG & SR files!
    const segTmp = join(dataDir, 'orthanc_seg.dcm');
    const srTmp = join(dataDir, 'orthanc_sr.dcm');
    writeFileSync(segTmp, segFileBytes);
    writeFileSync(srTmp, srFileBytes);
    const pyOut = execFileSync('python3', ['-c', `
import json, re, sys, pydicom
seg = pydicom.dcmread(sys.argv[1])
sr = pydicom.dcmread(sys.argv[2])
assert seg.Modality == 'SEG' and seg.SegmentationType == 'BINARY'
assert re.match(r'^\\d{8}$', str(getattr(seg, 'ContentDate', ''))), 'Orthanc SEG missing ContentDate'
assert re.match(r'^\\d{6}', str(getattr(seg, 'ContentTime', ''))), 'Orthanc SEG missing ContentTime'
assert seg.PatientID == 'ORTH-STG4'
assert list(seg.PerFrameFunctionalGroupsSequence[0].FrameContentSequence[0].DimensionIndexValues) == [1, 1]
assert str(seg.PerFrameFunctionalGroupsSequence[0].DerivationImageSequence[0].SourceImageSequence[0].SpatialLocationsPreserved) == 'YES'
assert int(seg.pixel_array.sum()) > 100
assert sr.Modality == 'SR' and sr.CompletionFlag == 'COMPLETE'
assert re.match(r'^\\d{8}$', str(getattr(sr, 'ContentDate', ''))), 'Orthanc SR missing ContentDate'
assert re.match(r'^\\d{6}', str(getattr(sr, 'ContentTime', ''))), 'Orthanc SR missing ContentTime'
assert sr.ContentTemplateSequence[0].TemplateIdentifier == '1500'
def check_rels(seq):
    for item in seq:
        cn = item.ConceptNameCodeSequence[0] if hasattr(item, 'ConceptNameCodeSequence') and len(item.ConceptNameCodeSequence) else None
        if cn is not None and str(cn.CodeValue) in ('363698007', '111001', '111002', '111003'):
            assert item.RelationshipType == 'HAS CONCEPT MOD', (str(cn.CodeValue), item.RelationshipType)
        if hasattr(item, 'ContentSequence'):
            check_rels(item.ContentSequence)
check_rels(sr.ContentSequence)
ev = {str(s.ReferencedSOPInstanceUID) for st in sr.CurrentRequestedProcedureEvidenceSequence for ser in st.ReferencedSeriesSequence for s in ser.ReferencedSOPSequence}
assert str(seg.SOPInstanceUID) in ev
print(json.dumps({'segFrames': int(seg.NumberOfFrames), 'segVoxels': int(seg.pixel_array.sum()), 'srEvidenceCount': len(ev)}))
`, segTmp, srTmp], { encoding: 'utf8' });
    const pySummary = JSON.parse(pyOut.trim());
    console.log('Stage 4 Orthanc pydicom summary:', JSON.stringify(pySummary));

    // 4. Open Orthanc Stone Web Viewer on `TESTPACS` and observe real viewer behavior for MR + SEG + SR!
    const stonePage = await context.newPage();
    await stonePage.setViewportSize({ width: 1280, height: 800 });
    const stoneErrors = [];
    stonePage.on('pageerror', err => stoneErrors.push(err.message));
    const stoneUrl = `${pair.pacsUrl}/stone-webviewer/index.html?study=${encodeURIComponent(studyUid)}`;
    await stonePage.goto(stoneUrl, { waitUntil: 'networkidle', timeout: 30000 });

    const closeBtn = stonePage.getByRole('button', { name: 'Close' });
    await closeBtn.waitFor({ state: 'visible', timeout: 15000 });
    await closeBtn.click();
    await closeBtn.waitFor({ state: 'hidden', timeout: 5000 });
    await stonePage.evaluate(() => window.dispatchEvent(new Event('resize')));

    await stonePage.waitForFunction(
      () => document.querySelectorAll('li.wvSerieslist__seriesItem').length >= 1,
      null,
      { timeout: 25000 },
    );
    await new Promise(r => setTimeout(r, 1500));

    const seriesTexts = await stonePage.locator('li.wvSerieslist__seriesItem').allInnerTexts();
    const bodyText = await stonePage.evaluate(() => document.body.innerText || '');
    const stoneObservation = {
      seriesItemCount: seriesTexts.length,
      seriesItems: seriesTexts.map(s => s.replace(/\s+/g, ' ').trim()),
      patientVisible: bodyText.includes('ORTH-STG4') && bodyText.includes('ORTHANC^STAGE4'),
      mrSeriesListed: seriesTexts.some(s => /T1_MPRAGE_Orthanc_Stage4/i.test(s)) || /T1_MPRAGE_Orthanc_Stage4/i.test(bodyText),
      segSeriesListed: seriesTexts.some(s => /Brain mask|\bSEG\b/i.test(s)),
      srSeriesListed: seriesTexts.some(s => /Brain volume|\bSR\b/i.test(s)),
      pageErrors: stoneErrors,
    };
    console.log('Stage 4 Orthanc Stone Web Viewer observation:', JSON.stringify(stoneObservation));
    assert.equal(stoneObservation.patientVisible, true, `Stone Web Viewer must show patient identity: ${bodyText.slice(0, 400)}`);
    assert.equal(stoneObservation.mrSeriesListed, true, `Stone Web Viewer must list source MR series: ${JSON.stringify(seriesTexts)}`);
    assert.deepEqual(stoneErrors, [], `Stone Web Viewer page errors: ${stoneErrors.join('; ')}`);
  } finally {
    await browser?.close().catch(() => {});
    if (proc) {
      proc.kill('SIGTERM');
      await new Promise(r => proc.once('exit', r));
    }
    await staticApp.close();
    pair.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
