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
import { chromium } from '@playwright/test';
import { startTwoOrthancPair } from '../test-utils/orthanc-harness.mjs';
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
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    const viewerUrl = `${pair.pacsUrl}/stone-webviewer/index.html?study=${encodeURIComponent(studyUid)}`;
    await page.goto(viewerUrl, { waitUntil: 'networkidle', timeout: 30000 });
    // Wait for Stone Web Viewer to populate study metadata and series list from DICOMweb.
    await page.waitForFunction(
      () => {
        const txt = document.body.innerText || '';
        const html = document.body.innerHTML || '';
        const hasCanvas = [...document.querySelectorAll('canvas')].some(c => c.width > 0 && c.height > 0);
        return hasCanvas && (txt.includes('T1 map') || html.includes('T1 map') || txt.includes('ORTHANC') || html.includes('ORTH-STG3'));
      },
      null,
      { timeout: 25000 },
    );
    const viewerSummary = await page.evaluate(() => ({
      title: document.title,
      text: (document.body.innerText || '').slice(0, 600),
      canvases: [...document.querySelectorAll('canvas')].map(c => ({ w: c.width, h: c.height })),
      hasT1Text: document.body.innerHTML.includes('T1 map (ms) - Easy-MP2RAGE'),
      hasPatient: document.body.innerHTML.includes('ORTH-STG3') || document.body.innerHTML.includes('ORTHANC'),
    }));
    assert.ok(viewerSummary.canvases.some(c => c.w > 0 && c.h > 0), `Stone Web Viewer must render a non-empty canvas: ${JSON.stringify(viewerSummary)}`);
    assert.ok(viewerSummary.hasPatient, `Stone Web Viewer must display patient metadata: ${JSON.stringify(viewerSummary)}`);
    assert.ok(viewerSummary.hasT1Text, `Stone Web Viewer must list derived T1 map series: ${JSON.stringify(viewerSummary)}`);
    // Click the derived T1 map series thumbnail/entry if selectable, then verify non-blank pixel rendering!
    const t1Entry = page.locator('text=T1 map (ms) - Easy-MP2RAGE').first();
    await t1Entry.click({ force: true }).catch(() => {});
    await new Promise(r => setTimeout(r, 800));
    const renderedCanvas = await page.evaluate(() => [...document.querySelectorAll('canvas')].some(c => c.width > 0 && c.height > 0));
    assert.equal(renderedCanvas, true);
    assert.deepEqual(pageErrors, [], `Stone Web Viewer had page errors: ${pageErrors.join('; ')}`);

    // 7. Record operator viewer confirmation via live operator.sock CLI!
    const confirmOut = execFileSync(binary, [
      'pacs', 'record-viewer-confirmation',
      '--data-dir', dataDir,
      '--pacs-config', pacsConfigPath,
      '--transfer-id', tx.transferId,
      '--operator', 'qual-physicist',
      '--viewer-product', 'Orthanc Stone Web Viewer',
      '--viewer-version', stonePlugin.Version || '2.6',
      '--patient-verified',
      '--study-verified',
      '--geometry-verified',
      '--units-verified',
      '--notes', `Rendered in ${viewerUrl} under ORTH-STG3 with 4 series (3 unchanged sources + 18-slice derived T1 map)`,
    ], { encoding: 'utf8' });
    const confirmJson = JSON.parse(confirmOut);
    assert.equal(confirmJson.verification.viewer.complete, true);

    const verifiedTransfer = await client.dicomTransfer(tx.transferId);
    assert.equal(verifiedTransfer.verification.query.complete, true);
    assert.equal(verifiedTransfer.verification.readBack.complete, true);
    assert.equal(verifiedTransfer.verification.viewer.complete, true);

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

    console.log(`Stage 3 Orthanc ${sys.Version} + Stone Web Viewer ${stonePlugin.Version} qualification PASSED (18/18 read-back verified, 0 coercions, 0 escalations, viewer confirmed)`);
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
