// Stage 3 destination qualification smoke test (#988):
// Qualifies pinned Orthanc 25.6.3 + Orthanc Stone Web Viewer + DICOMweb plugin
// with the real Rust `neurodesk-compute` gateway and real Chromium (zero security flags):
//   1. Runs Easy-MP2RAGE T1 workflow end-to-end via DIMSE C-FIND / C-MOVE / C-STORE.
//   2. Verifies gateway-side `query` AND `readBack` (decoded pixels, geometry,
//      identity, source references, units, and coercion policy) with zero leaked
//      local gateway Orthanc copies.
//   3. Tests real Orthanc 25.6.3 duplicate-UID behavior (AlreadyStored, zero duplicate series).
//   4. Opens the delivered study in real Orthanc Stone Web Viewer in Chromium, confirms
//      patient, study, derived T1 map series, and non-blank rendered canvas.
//   5. Records operator viewer confirmation via live `operator.sock` CLI and verifies cleanup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from '../test-utils/browser-launch.mjs';
import { startTwoOrthancPair } from '../test-utils/orthanc-harness.mjs';
import { parseDicom } from '../test-utils/pacs-dicom.mjs';
import { ComputeClient } from '../packages/components/src/compute/client.js';
import {
  SOP_MR_IMAGE_STORAGE,
  TS_EXPLICIT_VR_LE,
  TS_IMPLICIT_VR_LE,
  buildSourceContext,
  computeResultDigest,
  encodeDicomPart10,
  formatDs,
  serializeDerivedMrSeries,
  sha256Hex,
  u16Bytes,
} from '../packages/components/src/pacs/index.js';
import { readNifti } from '../packages/easy-mp2rage/src/nifti.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const phantomDir = join(repoRoot, 'apps/easy-mp2rage/tools/phantom');

const mp2rageWasm = await import(join(repoRoot, 'packages/easy-mp2rage/wasm/mp2rage_wasm.js'));
await mp2rageWasm.default(readFileSync(join(repoRoot, 'packages/easy-mp2rage/wasm/mp2rage_wasm_bg.wasm')));

const MP_PARAMS = new Float64Array([4.3, 0.840, 2.370, 5, 6, 64, 128, 0.007, 0.96]);
const SA_PARAMS = new Float64Array([2.4, 0.150, 1.500, 6, 6, 24, 24, 0.005, 1.5]);

function niftiToClassicSlices(nii, meta) {
  const [nx, ny, nz] = nii.dims;
  const nt = nii.dims[3] || 1;
  const aff = Array.from(nii.affine);
  const colVecLps = [-aff[0], -aff[4], aff[8]];
  const rowVecLps = [-aff[1], -aff[5], aff[9]];
  const sliceVecLps = [-aff[2], -aff[6], aff[10]];
  const originLps = [-aff[3], -aff[7], aff[11]];
  const colSp = Math.hypot(...colVecLps);
  const rowSp = Math.hypot(...rowVecLps);
  const sliceSp = Math.hypot(...sliceVecLps);
  const iop = [...colVecLps.map(v => v / colSp), ...rowVecLps.map(v => v / rowSp)];

  const slices = [];
  let instNum = 1;
  for (let t = 0; t < nt; t += 1) {
    for (let k = 0; k < nz; k += 1) {
      const ipp = [
        originLps[0] + sliceVecLps[0] * k,
        originLps[1] + sliceVecLps[1] * k,
        originLps[2] + sliceVecLps[2] * k,
      ];
      const sopUid = `${meta.sopPrefix}.${instNum}`;
      const pxBuf = new Uint8Array(ny * nx * 2);
      const view = new DataView(pxBuf.buffer);
      const base = nx * ny * (k + nz * t);
      for (let j = 0; j < ny; j += 1) {
        for (let i = 0; i < nx; i += 1) {
          const val = Math.max(0, Math.min(65535, Math.round(nii.data[base + i + nx * j])));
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
          { group: 0x0008, elem: 0x0008, vr: 'CS', value: meta.imageType },
          { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
          { group: 0x0008, elem: 0x0018, vr: 'UI', value: sopUid },
          { group: 0x0008, elem: 0x0020, vr: 'DA', value: '20260115' },
          { group: 0x0008, elem: 0x0030, vr: 'TM', value: '101500' },
          { group: 0x0008, elem: 0x0050, vr: 'SH', value: 'ACC-STAGE3' },
          { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
          { group: 0x0008, elem: 0x0070, vr: 'LO', value: 'SIEMENS' },
          { group: 0x0008, elem: 0x1030, vr: 'LO', value: 'MP2RAGE Stage 3 Qualification' },
          { group: 0x0008, elem: 0x103E, vr: 'LO', value: meta.seriesDescription },
          { group: 0x0010, elem: 0x0010, vr: 'PN', value: 'ORTHANC^STAGE3' },
          { group: 0x0010, elem: 0x0020, vr: 'LO', value: 'ORTH-STG3' },
          { group: 0x0010, elem: 0x0021, vr: 'LO', value: 'HOSP-ORTH' },
          { group: 0x0010, elem: 0x0030, vr: 'DA', value: '19850601' },
          { group: 0x0010, elem: 0x0040, vr: 'CS', value: 'O' },
          { group: 0x0018, elem: 0x0020, vr: 'CS', value: 'GR\\IR' },
          { group: 0x0018, elem: 0x0021, vr: 'CS', value: 'SP\\MP' },
          { group: 0x0018, elem: 0x0023, vr: 'CS', value: '3D' },
          { group: 0x0018, elem: 0x0050, vr: 'DS', value: formatDs(sliceSp) },
          { group: 0x0018, elem: 0x0080, vr: 'DS', value: '4300' },
          { group: 0x0018, elem: 0x0081, vr: 'DS', value: '2.98' },
          { group: 0x0018, elem: 0x0086, vr: 'IS', value: String(t + 1) },
          { group: 0x0018, elem: 0x0088, vr: 'DS', value: formatDs(sliceSp) },
          { group: 0x0018, elem: 0x0091, vr: 'IS', value: '1' },
          { group: 0x0018, elem: 0x5100, vr: 'CS', value: 'HFS' },
          { group: 0x0020, elem: 0x000D, vr: 'UI', value: meta.studyUid },
          { group: 0x0020, elem: 0x000E, vr: 'UI', value: meta.seriesUid },
          { group: 0x0020, elem: 0x0011, vr: 'IS', value: String(meta.seriesNumber) },
          { group: 0x0020, elem: 0x0013, vr: 'IS', value: String(instNum) },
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
      instNum += 1;
    }
  }
  return slices;
}

function findRustBinary() {
  if (process.env.COMPUTE_SERVER_BINARY && existsSync(process.env.COMPUTE_SERVER_BINARY)) {
    return process.env.COMPUTE_SERVER_BINARY;
  }
  const releaseBin = join(repoRoot, 'exes/compute-server/target/release/neurodesk-compute');
  if (existsSync(releaseBin)) return releaseBin;
  const debugBin = join(repoRoot, 'exes/compute-server/target/debug/neurodesk-compute');
  if (existsSync(debugBin)) return debugBin;
  throw new Error('neurodesk-compute binary not found; build exes/compute-server first');
}

async function waitForHttp(url) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`${url}/api/v1/info`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`server at ${url} did not start`);
}

test('Stage 3: Orthanc 25.6.3 + Stone Web Viewer destination qualification (DIMSE readBack, duplicate-UID, real viewer render, operator confirmation)', async () => {
  const binary = findRustBinary();
  const work = mkdtempSync(join(tmpdir(), 'nd-pacs-stage3-orthanc-'));
  const pair = await startTwoOrthancPair({ enableViewer: true });
  let child = null;
  let browser = null;

  try {
    // 1. Verify Orthanc 25.6.3 system + plugins (dicom-web + stone-webviewer).
    const sys = await (await fetch(`${pair.pacsUrl}/system`)).json();
    const plugins = await (await fetch(`${pair.pacsUrl}/plugins`)).json();
    assert.ok(plugins.includes('dicom-web'), `dicom-web plugin must be active: ${JSON.stringify(plugins)}`);
    assert.ok(plugins.includes('stone-webviewer'), `stone-webviewer plugin must be active: ${JSON.stringify(plugins)}`);
    const stonePlugin = await (await fetch(`${pair.pacsUrl}/plugins/stone-webviewer`)).json();

    // 2. Seed synthetic MP2RAGE phantom into hospital PACS.
    const studyUid = '1.2.826.0.1.3680043.10.988.3.1';
    const frameOfRef = '1.2.826.0.1.3680043.10.988.3.99';
    const loadNii = async name => {
      const b = readFileSync(join(phantomDir, name));
      return readNifti(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    };
    const uniNii = await loadNii('phantom_UNI.nii.gz');
    const inv2Nii = await loadNii('phantom_INV2.nii.gz');
    const saNii = await loadNii('phantom_SA2RAGE.nii.gz');
    const uniSlices = niftiToClassicSlices(uniNii, { studyUid, seriesUid: '1.2.826.0.1.3680043.10.988.3.2.1', sopPrefix: '1.2.826.0.1.3680043.10.988.3.3.1', frameOfRef, seriesDescription: 'MP2RAGE_UNI', seriesNumber: 10, imageType: 'DERIVED\\PRIMARY\\M\\UNI' });
    const inv2Slices = niftiToClassicSlices(inv2Nii, { studyUid, seriesUid: '1.2.826.0.1.3680043.10.988.3.2.2', sopPrefix: '1.2.826.0.1.3680043.10.988.3.3.2', frameOfRef, seriesDescription: 'MP2RAGE_INV2', seriesNumber: 11, imageType: 'ORIGINAL\\PRIMARY\\M\\ND' });
    const saSlices = niftiToClassicSlices(saNii, { studyUid, seriesUid: '1.2.826.0.1.3680043.10.988.3.2.3', sopPrefix: '1.2.826.0.1.3680043.10.988.3.3.3', frameOfRef, seriesDescription: 'SA2RAGE_B1', seriesNumber: 12, imageType: 'ORIGINAL\\PRIMARY\\M\\ND' });

    const origHashes = new Map();
    for (const s of [...uniSlices, ...inv2Slices, ...saSlices]) {
      origHashes.set(s.sopUid, await sha256Hex(s.bytes));
      await pair.uploadToPacs(s.bytes);
    }

    // 3. Start real Rust neurodesk-compute with query + readBack verification enabled.
    const dataDir = join(work, 'gw-data');
    const pacsConfigPath = join(work, 'pacs.json');
    writeFileSync(pacsConfigPath, JSON.stringify({
      limits: { ownerBytes: 1e8, installationBytes: 2e8, maxInstances: 512, retentionSeconds: 3600, searchSeconds: 300, maxSearchResults: 20, receiverSpoolBytes: 1e8 },
      audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
      cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
      nodes: [{
        id: 'orthanc-qual',
        profileRevision: 'r3-qual',
        destinationIdentity: 'orthanc-25.6.3-stone',
        destinationProduct: { name: 'Orthanc', version: sys.Version || '25.6.3' },
        viewerProduct: { name: 'Orthanc Stone Web Viewer', version: stonePlugin.Version || '2.6' },
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        verification: ['query', 'readBack'],
        acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
        acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
        duplicatePolicy: 'ignore-duplicate',
        coercionPolicy: 'none',
        allowedCoercions: [],
        adapter: {
          type: 'orthanc',
          baseUrl: pair.gwUrl,
          username: pair.gwUser,
          password: pair.gwPass,
          modality: pair.modality,
          retrieveMethod: 'c-move',
        },
      }],
    }, null, 2));

    const port = Number(execFileSync(process.execPath, [
      '-e',
      "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); });",
    ], { encoding: 'utf8' }).trim());
    const gwOrigin = `http://127.0.0.1:${port}`;
    child = spawn(binary, [
      'serve', '--runner', 'simulate', '--insecure-http',
      '--listen', `127.0.0.1:${port}`,
      '--data-dir', dataDir,
      '--token', 'stage3-orthanc-secret',
      '--pacs-config', pacsConfigPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForHttp(gwOrigin);

    // 4. Pair, grant, search, retrieve via C-MOVE, compute Easy-MP2RAGE T1, deliver via C-STORE + readBack!
    const client = new ComputeClient({ baseUrl: gwOrigin });
    const paired = await client.pair('stage3-orthanc-secret');
    execFileSync(binary, [
      'pacs', 'grant',
      '--data-dir', dataDir,
      '--pacs-config', pacsConfigPath,
      '--owner', paired.clientId,
      '--principal', 'qual-physicist',
      '--node', 'orthanc-qual',
      '--operations', 'search,retrieve,store',
      '--output-families', 'derivedMR',
      '--allow-all-studies',
    ], { stdio: 'pipe' });

    const search = await client.dicomSearch({ nodeId: 'orthanc-qual', profileRevision: 'r3-qual', filters: { patientId: 'ORTH-STG3' } });
    assert.equal(search.studies.length, 1);
    const byDesc = name => search.studies[0].series.find(s => s.seriesDescription === name).seriesId;
    const retCreate = await client.dicomRetrieve({
      searchId: search.searchId,
      inputs: [
        { role: 'uni', seriesId: byDesc('MP2RAGE_UNI') },
        { role: 'inv2', seriesId: byDesc('MP2RAGE_INV2') },
        { role: 'sa2rage', seriesId: byDesc('SA2RAGE_B1') },
      ],
    });
    let ret = null;
    for (let i = 0; i < 80; i += 1) {
      ret = await client.dicomRetrieval(retCreate.retrievalId);
      if (ret.status === 'ready') break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(ret.status, 'ready');

    const roleSeriesBytes = {};
    for (const inp of ret.manifest.inputs) {
      roleSeriesBytes[inp.role] = [];
      for (const obj of inp.objects) {
        roleSeriesBytes[inp.role].push(new Uint8Array(await (await client.dicomInstance(ret.retrievalId, obj.objectId)).arrayBuffer()));
      }
    }
    const ctx = await buildSourceContext({ retrieval: ret, roleSeriesBytes });
    const uni = ctx.roles.uni;
    const inv2 = ctx.roles.inv2;
    const sa = ctx.roles.sa2rage;
    const t1Res = mp2rageWasm.t1map_sa2rage(
      uni.data, inv2.data, sa.data,
      Uint32Array.from(uni.dims.slice(0, 3)), uni.affine,
      Uint32Array.from(sa.dims.slice(0, 3)), sa.affine,
      MP_PARAMS, SA_PARAMS, false,
    );
    const t1Ms = t1Res.t1;
    const dims = Array.from(t1Res.dims);
    const affine = uni.affine;
    const resultDigest = await computeResultDigest({ data: t1Ms, dims, affine, units: 'ms', method: { name: 'easy-mp2rage', version: '0.8.20261124' } });
    const exp = await client.dicomCreateExport({
      retrievalId: ret.retrievalId,
      nodeId: 'orthanc-qual',
      profileRevision: 'r3-qual',
      family: 'derivedMR',
      method: { name: 'easy-mp2rage', version: '0.8.20261124' },
      resultDigest,
      mapping: { spatialReferenceRole: 'uni', contributingRoles: ['inv2', 'sa2rage'] },
      objectCount: dims[2],
    });
    const serialized = await serializeDerivedMrSeries({
      data: t1Ms,
      dims,
      affine,
      sourceContext: ctx,
      spatialReferenceRole: 'uni',
      contributingRoles: ['inv2', 'sa2rage'],
      reservation: exp,
      method: { name: 'easy-mp2rage', version: '0.8.20261124' },
    });
    for (const s of serialized.slots) {
      await client.dicomUploadExportObject(exp.exportId, s.slot, s.bytes);
    }
    const sealed = await client.dicomSealExport(exp.exportId);
    const tx = await client.dicomCreateTransfer({ exportId: exp.exportId, manifestDigest: sealed.manifestDigest, profileRevision: 'r3-qual' });
    let snap = null;
    for (let i = 0; i < 120; i += 1) {
      snap = await client.dicomTransfer(tx.transferId);
      if (['accepted', 'partial', 'failed', 'cancelled', 'unknown'].includes(snap.state)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(snap.state, 'accepted');
    assert.equal(snap.verification.query.complete, true);
    assert.equal(snap.verification.query.found, dims[2]);
    assert.equal(snap.verification.readBack.complete, true, `readBack must pass cleanly: ${JSON.stringify(snap.verification.readBack)}`);
    assert.equal(snap.verification.readBack.verified, dims[2]);
    assert.equal(snap.verification.readBack.maxPixelDelta, 0);
    assert.equal(snap.verification.readBack.maxGeometryDeltaMm, 0);
    assert.deepEqual(snap.verification.readBack.coercions, []);
    assert.deepEqual(snap.verification.readBack.escalations, []);

    // 5. Real Orthanc duplicate-UID behavior test: re-uploading an identical SOP yields AlreadyStored with no duplicate series.
    const dupUpload = await pair.uploadToPacs(serialized.slots[0].bytes);
    assert.equal(dupUpload.Status, 'AlreadyStored', 'Orthanc default duplicate policy should report AlreadyStored');
    const pacsStudyIds = await (await fetch(`${pair.pacsUrl}/tools/find`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Level: 'Study', Query: { StudyInstanceUID: studyUid } }),
    })).json();
    assert.equal(pacsStudyIds.length, 1);
    const pacsStudy = await (await fetch(`${pair.pacsUrl}/studies/${pacsStudyIds[0]}`)).json();
    assert.equal(pacsStudy.Series.length, 4, 'Study must contain 3 source series + 1 derived T1 series (no duplicate series)');

    // 6. Verify delivered T1 map renders in REAL Orthanc Stone Web Viewer in Chromium (ZERO security flags)!
    const derivedSeriesNumber = parseDicom(serialized.slots[0].bytes).seriesNumber;
    browser = await launchChromium();
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    const viewerUrl = `${pair.pacsUrl}/stone-webviewer/index.html?study=${encodeURIComponent(studyUid)}`;
    await page.goto(viewerUrl, { waitUntil: 'networkidle', timeout: 30000 });

    // 6a. Wait for and dismiss Stone Web Viewer's "Intended use" disclaimer dialog.
    const closeBtn = page.getByRole('button', { name: 'Close' });
    await closeBtn.waitFor({ state: 'visible', timeout: 15000 });
    await closeBtn.click();
    await closeBtn.waitFor({ state: 'hidden', timeout: 5000 });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));

    // 6b. Wait for all 4 series (3 sources + 1 derived T1 map) to load in Stone's series list.
    const seriesItems = page.locator('li.wvSerieslist__seriesItem');
    await page.waitForFunction(
      () => document.querySelectorAll('li.wvSerieslist__seriesItem').length === 4,
      null,
      { timeout: 25000 },
    );
    assert.equal(await seriesItems.count(), 4, 'Stone Web Viewer must list all 4 series under the single study');

    // 6c. Select the derived T1 series item cleanly by its SeriesNumber badge (NO swallowed errors!).
    const t1SeriesItem = derivedSeriesNumber !== null
      ? seriesItems.filter({ hasText: new RegExp(`#${derivedSeriesNumber}\\b`) }).first()
      : seriesItems.last();
    await t1SeriesItem.waitFor({ state: 'visible', timeout: 10000 });
    await t1SeriesItem.click();
    await t1SeriesItem.dblclick();

    // Wait until the active viewport overlay displays the derived T1 series description AND canvas1 is sized.
    await page.waitForFunction(
      () => {
        const txt = document.body.innerText || '';
        const c = document.getElementById('canvas1');
        return Boolean(
          c
          && c.width >= 200
          && c.height >= 200
          && txt.includes('T1 map (ms) - Easy-MP2RAGE')
          && txt.includes('ORTH-STG3')
          && txt.includes('ORTHANC^STAGE3'),
        );
      },
      null,
      { timeout: 15000 },
    );
    await new Promise(r => setTimeout(r, 800));

    // 6d. Hide Stone Web Viewer HUD overlays inside the viewport before screenshotting
    //     #canvas1 so ONLY rendered WebGL image pixels are measured (proving also that
    //     hiding #canvas1 itself drops non-black pixels to 0!).
    const overlayStyle = await page.addStyleTag({
      content: `
        #canvas1 ~ *,
        .wvViewport__overlay,
        .wvLayout__overlay,
        [class*="overlay"],
        [class*="Overlay"],
        input[type="range"] {
          visibility: hidden !important;
          opacity: 0 !important;
        }
      `,
    });
    const sampleCanvasPixels = async () => {
      const pngBuf = await page.locator('#canvas1').screenshot({ type: 'png' });
      return page.evaluate(async b64 => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0);
        const { data } = g.getImageData(0, 0, c.width, c.height);
        const distinct = new Set();
        let nonBlack = 0;
        let minLuma = 255;
        let maxLuma = 0;
        for (let i = 0; i < data.length; i += 4) {
          const luma = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
          if (luma > 8) nonBlack += 1;
          if (luma < minLuma) minLuma = luma;
          if (luma > maxLuma) maxLuma = luma;
          distinct.add(luma);
        }
        return { width: c.width, height: c.height, nonBlack, distinctCount: distinct.size, minLuma, maxLuma };
      }, pngBuf.toString('base64'));
    };

    const pixelStats = await sampleCanvasPixels();
    // Negative control: hiding #canvas1 itself must drop non-black pixels to 0 (proving zero HUD bleed!).
    await page.evaluate(() => { document.getElementById('canvas1').style.opacity = '0'; });
    const hiddenCanvasStats = await sampleCanvasPixels();
    await page.evaluate(() => { document.getElementById('canvas1').style.opacity = ''; });
    await overlayStyle.evaluate(el => el.remove());

    assert.equal(
      hiddenCanvasStats.nonBlack,
      0,
      `overlay-stripped capture must have 0 non-black pixels when #canvas1 is hidden, got ${JSON.stringify(hiddenCanvasStats)}`,
    );
    assert.ok(
      pixelStats.nonBlack > 1000 && pixelStats.distinctCount >= 16 && (pixelStats.maxLuma - pixelStats.minLuma) >= 30,
      `Stone Web Viewer #canvas1 must render real non-uniform T1 image pixels, got ${JSON.stringify(pixelStats)}`,
    );

    const viewerText = await page.evaluate(() => document.body.innerText || '');
    const patientObserved = viewerText.includes('ORTH-STG3') && viewerText.includes('ORTHANC^STAGE3');
    const studyObserved = viewerText.includes('T1 map (ms) - Easy-MP2RAGE') && /\/\s*18\b/.test(viewerText);
    // Stone Web Viewer's default HUD displays patient, series, slice count (/ 18) and
    // numeric ww/wc windowing, not explicit physical orientation vectors or RescaleType
    // unit strings. Record ONLY the flags directly observed in the viewer UI; geometry
    // and ms units are verified quantitatively by gateway readBack above.
    const geometryObservedInHud = false;
    const unitsObservedInHud = false;
    assert.equal(patientObserved, true, `Stone Web Viewer must visibly display ORTH-STG3 and ORTHANC^STAGE3: ${viewerText.slice(0, 500)}`);
    assert.equal(studyObserved, true, `Stone Web Viewer must visibly display derived T1 series and 18-slice stack: ${viewerText.slice(0, 500)}`);
    assert.match(viewerText, /ww\/wc:\s*\d+\s*\/\s*-?\d+/i, 'Stone Web Viewer viewport must show active window/level overlay');
    assert.deepEqual(pageErrors, [], `Stone Web Viewer had page errors: ${pageErrors.join('; ')}`);

    // 7. Record operator viewer confirmation via live operator.sock CLI using ONLY actually observed flags!
    const confirmArgs = [
      'pacs', 'record-viewer-confirmation',
      '--data-dir', dataDir,
      '--pacs-config', pacsConfigPath,
      '--transfer-id', tx.transferId,
      '--operator', 'qual-physicist',
      '--viewer-product', 'Orthanc Stone Web Viewer',
      '--viewer-version', stonePlugin.Version || '2.6',
      ...(patientObserved ? ['--patient-verified'] : []),
      ...(studyObserved ? ['--study-verified'] : []),
      ...(geometryObservedInHud ? ['--geometry-verified'] : []),
      ...(unitsObservedInHud ? ['--units-verified'] : []),
      '--notes', `Rendered in Stone Web Viewer under ORTH-STG3 (${pixelStats.width}x${pixelStats.height}, ${pixelStats.distinctCount} distinct luma levels, 4 series / 18 slices; geometry & ms units verified via gateway readBack)`,
    ];
    const confirmOut = execFileSync(binary, confirmArgs, { encoding: 'utf8' });
    const confirmJson = JSON.parse(confirmOut);
    assert.equal(confirmJson.verification.viewer.patientVerified, true);
    assert.equal(confirmJson.verification.viewer.studyVerified, true);
    assert.equal(confirmJson.verification.viewer.geometryVerified, false);
    assert.equal(confirmJson.verification.viewer.unitsVerified, false);
    assert.equal(confirmJson.verification.viewer.complete, false);

    const verifiedTransfer = await client.dicomTransfer(tx.transferId);
    assert.equal(verifiedTransfer.verification.query.complete, true);
    assert.equal(verifiedTransfer.verification.readBack.complete, true);
    assert.equal(verifiedTransfer.verification.viewer.patientVerified, true);
    assert.equal(verifiedTransfer.verification.viewer.studyVerified, true);

    // 7b. Real two-Orthanc post-crash stale-local-copy regression test:
    //     Seed an UNMODIFIED copy of a reserved SOP directly in GWORTHANC (no adapter_local_id
    //     in state.json, simulating a crash before persisting adapter_local_id) AND upload a
    //     PIXEL-TAMPERED copy of that same SOP directly to TESTPACS (OverwriteInstances=false).
    //     When delivery settles and readBack runs, purge_local_sops MUST remove the stale
    //     GWORTHANC copy by SOPInstanceUID, C-MOVE the real tampered copy from TESTPACS,
    //     and escalate the PixelData difference!
    const crashDigest = await computeResultDigest({ data: t1Ms, dims, affine, units: 'ms', method: { name: 'easy-mp2rage', version: '0.8.20261124-crash-probe' } });
    const expCrash = await client.dicomCreateExport({
      retrievalId: ret.retrievalId,
      nodeId: 'orthanc-qual',
      profileRevision: 'r3-qual',
      family: 'derivedMR',
      method: { name: 'easy-mp2rage', version: '0.8.20261124-crash-probe' },
      resultDigest: crashDigest,
      mapping: { spatialReferenceRole: 'uni', contributingRoles: ['inv2', 'sa2rage'] },
      objectCount: dims[2],
    });
    const serCrash = await serializeDerivedMrSeries({
      data: t1Ms,
      dims,
      affine,
      sourceContext: ctx,
      spatialReferenceRole: 'uni',
      contributingRoles: ['inv2', 'sa2rage'],
      reservation: expCrash,
      method: { name: 'easy-mp2rage', version: '0.8.20261124-crash-probe' },
    });
    const cleanSlotBytes = Buffer.from(serCrash.slots[0].bytes);
    const tamperedSlotBytes = Buffer.from(cleanSlotBytes);
    // Flip pixel bytes near the end of PixelData so TESTPACS holds corrupted pixels on slot 0.
    for (let i = tamperedSlotBytes.length - 64; i < tamperedSlotBytes.length - 4; i += 2) {
      tamperedSlotBytes[i] ^= 0x7f;
    }
    // Upload clean copy into GWORTHANC (stale pre-existing local copy!) and tampered copy into TESTPACS!
    const gwSeedResp = await fetch(`${pair.gwUrl}/instances`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/dicom',
        Authorization: `Basic ${Buffer.from(`${pair.gwUser}:${pair.gwPass}`).toString('base64')}`,
      },
      body: cleanSlotBytes,
    });
    assert.equal(gwSeedResp.ok, true, 'seeding stale local copy in GWORTHANC must succeed');
    const pacsTamperUpload = await pair.uploadToPacs(tamperedSlotBytes);
    assert.equal(pacsTamperUpload.Status, 'Success', 'seeding tampered remote copy in TESTPACS must succeed');

    for (const s of serCrash.slots) {
      await client.dicomUploadExportObject(expCrash.exportId, s.slot, s.bytes);
    }
    const sealedCrash = await client.dicomSealExport(expCrash.exportId);
    const txCrash = await client.dicomCreateTransfer({
      exportId: expCrash.exportId,
      manifestDigest: sealedCrash.manifestDigest,
      profileRevision: 'r3-qual',
    });
    let crashSnap = null;
    for (let i = 0; i < 120; i += 1) {
      crashSnap = await client.dicomTransfer(txCrash.transferId);
      if (['accepted', 'partial', 'failed', 'cancelled', 'unknown'].includes(crashSnap.state)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(crashSnap.state, 'accepted');
    assert.equal(
      crashSnap.verification.readBack.complete,
      false,
      `stale local copy in GWORTHANC must be purged so readBack catches tampered TESTPACS pixels: ${JSON.stringify(crashSnap.verification.readBack)}`,
    );
    assert.ok(
      crashSnap.verification.readBack.escalations.some(e => e.attribute === 'PixelData'),
      `expected PixelData escalation from tampered TESTPACS copy, got ${JSON.stringify(crashSnap.verification.readBack.escalations)}`,
    );

    // 7c. Exact post-crash stale-local-copy regression (adapterLocalId === null in state.json):
    //     Re-seed unmodified cleanSlotBytes into GWORTHANC, clear adapterLocalId + readBack in
    //     persisted state while stopped, restart gateway, and trigger retry -> purge_local_sops
    //     MUST discover & delete the orphaned GWORTHANC copy by SOPInstanceUID and escalate PixelData!
    child.kill('SIGTERM');
    await new Promise(r => child.once('exit', r));
    child = null;

    const gwReseedResp = await fetch(`${pair.gwUrl}/instances`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/dicom',
        Authorization: `Basic ${Buffer.from(`${pair.gwUser}:${pair.gwPass}`).toString('base64')}`,
      },
      body: cleanSlotBytes,
    });
    assert.equal(gwReseedResp.ok, true, 're-seeding orphaned stale copy in GWORTHANC must succeed');

    const stateFile = join(dataDir, 'pacs', 'state.json');
    const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
    const crashTransfer = persisted.transfers[txCrash.transferId];
    assert.ok(crashTransfer, 'crash transfer must exist in persisted state');
    crashTransfer.objects[0].adapterLocalId = null;
    crashTransfer.verification.readBack = null;
    writeFileSync(stateFile, JSON.stringify(persisted, null, 2));

    child = spawn(binary, [
      'serve', '--runner', 'simulate', '--insecure-http',
      '--listen', `127.0.0.1:${port}`,
      '--data-dir', dataDir,
      '--token', 'stage3-orthanc-secret',
      '--pacs-config', pacsConfigPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForHttp(gwOrigin);

    await client.dicomRetryTransfer(txCrash.transferId);
    let postCrashSnap = null;
    for (let i = 0; i < 120; i += 1) {
      postCrashSnap = await client.dicomTransfer(txCrash.transferId);
      if (postCrashSnap.state === 'accepted' && postCrashSnap.verification?.readBack) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(postCrashSnap?.verification?.readBack, 'retry must re-run readBack after crash recovery');
    assert.equal(
      postCrashSnap.verification.readBack.complete,
      false,
      `orphaned GWORTHANC copy with adapterLocalId=null must be purged by SOP UID: ${JSON.stringify(postCrashSnap.verification.readBack)}`,
    );
    assert.ok(
      postCrashSnap.verification.readBack.escalations.some(e => e.attribute === 'PixelData'),
      `post-crash readBack must catch tampered TESTPACS pixels: ${JSON.stringify(postCrashSnap.verification.readBack.escalations)}`,
    );

    // 8. Delete staged retrieval (and dependent export) and confirm gateway Orthanc is cleanly purged while originals stay intact.
    await client.dicomDeleteRetrieval(ret.retrievalId);
    let gwCount = -1;
    for (let i = 0; i < 60; i += 1) {
      gwCount = await pair.gwInstanceCount();
      if (gwCount === 0) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(gwCount, 0, 'gateway Orthanc must have 0 instances after cleanup');

    // Confirm all source instances remain byte-for-byte unchanged on hospital PACS!
    for (const s of [uniSlices[0], inv2Slices[0], saSlices[0]]) {
      const ids = await pair.pacsFindSop(s.sopUid);
      assert.equal(ids.length, 1);
      const storedBytes = await pair.pacsDownloadInstance(ids[0]);
      assert.equal(await sha256Hex(storedBytes), origHashes.get(s.sopUid));
    }

    console.log(`Stage 3 Orthanc ${sys.Version} + Stone Web Viewer ${stonePlugin.Version} qualification PASSED (18/18 read-back verified, 0 coercions, 0 escalations, viewer patient+study verified, post-crash stale-copy purge verified)`);
  } finally {
    await browser?.close();
    if (child) {
      child.kill('SIGTERM');
      await new Promise(r => child.once('exit', r));
    }
    pair.close();
    rmSync(work, { recursive: true, force: true });
  }
});
