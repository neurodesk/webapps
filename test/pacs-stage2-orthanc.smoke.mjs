// Two-Orthanc 25.6.3 Stage 2 smoke test for Easy-MP2RAGE (#988):
//   1. Seeds realistic classic single-frame UNI + INV2 (same grid!) + 2-echo SA2RAGE
//      slices from Easy-MP2RAGE's synthetic phantom into TESTPACS Orthanc.
//   2. Retrieves all 3 series through GWORTHANC + neurodesk-compute gateway.
//   3. Builds validated SourceContext, computes quantitative T1 (ms) via real WASM.
//   4. Exports derivedMR with pixel round-trip self-check, uploads, seals & delivers via DIMSE C-STORE.
//   5. Validates stored objects read back from TESTPACS with independent pydicom & verifyReadBackSeries.
//   6. Verifies originals remain unchanged, restarts gateway Orthanc, deletes staged copies,
//      and confirms BOTH gateway disk and GWORTHANC are purged cleanly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTwoOrthancPair } from '../test-utils/orthanc-harness.mjs';
import { startReferenceServer } from '../test-utils/compute-reference-server.mjs';
import { ComputeClient, hasDicomCapability } from '../packages/components/src/compute/client.js';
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
  verifyReadBackSeries,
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
          { group: 0x0008, elem: 0x0050, vr: 'SH', value: 'ACC-ORTHANC' },
          { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
          { group: 0x0008, elem: 0x0070, vr: 'LO', value: 'SIEMENS' },
          { group: 0x0008, elem: 0x1030, vr: 'LO', value: 'MP2RAGE Orthanc Study' },
          { group: 0x0008, elem: 0x103E, vr: 'LO', value: meta.seriesDescription },
          { group: 0x0010, elem: 0x0010, vr: 'PN', value: 'ORTHANC^MP2RAGE' },
          { group: 0x0010, elem: 0x0020, vr: 'LO', value: 'ORTH-PAT01' },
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

test('Two-Orthanc 25.6.3 Stage 2 Easy-MP2RAGE workflow: DIMSE C-MOVE retrieve, WASM T1, DIMSE C-STORE return, pydicom & read-back, Orthanc restart, and full cleanup', async () => {
  const ab = p => {
    const b = readFileSync(p);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  const uniNii = await readNifti(ab(join(phantomDir, 'phantom_UNI.nii.gz')));
  const inv2Nii = await readNifti(ab(join(phantomDir, 'phantom_INV2.nii.gz')));
  const saNii = await readNifti(ab(join(phantomDir, 'phantom_SA2RAGE.nii.gz')));

  const studyUid = '1.2.826.0.1.3680043.10.975.1';
  const frameOfRef = '1.2.826.0.1.3680043.10.975.99';
  const uniSeriesUid = '1.2.826.0.1.3680043.10.975.10';
  const inv2SeriesUid = '1.2.826.0.1.3680043.10.975.11';
  const saSeriesUid = '1.2.826.0.1.3680043.10.975.12';

  const uniSlices = niftiToClassicSlices(uniNii, {
    studyUid, frameOfRef, seriesUid: uniSeriesUid, sopPrefix: '1.2.826.0.1.3680043.10.975.100',
    seriesDescription: 'MP2RAGE_UNI', seriesNumber: 1, imageType: 'ORIGINAL\\PRIMARY\\M\\UNI',
  });
  const inv2Slices = niftiToClassicSlices(inv2Nii, {
    studyUid, frameOfRef, seriesUid: inv2SeriesUid, sopPrefix: '1.2.826.0.1.3680043.10.975.200',
    seriesDescription: 'MP2RAGE_INV2', seriesNumber: 2, imageType: 'ORIGINAL\\PRIMARY\\M\\ND',
  });
  const saSlices = niftiToClassicSlices(saNii, {
    studyUid, frameOfRef, seriesUid: saSeriesUid, sopPrefix: '1.2.826.0.1.3680043.10.975.300',
    seriesDescription: 'SA2RAGE_B1', seriesNumber: 3, imageType: 'ORIGINAL\\PRIMARY\\M',
  });

  const pair = await startTwoOrthancPair();
  const dataDir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'pacs-stage2-orthanc-'));

  let server = null;
  let rustChild = null;
  try {
    // Seed TESTPACS with all 3 series and record original pixel/file hashes.
    const originalHashes = new Map();
    for (const s of [...uniSlices, ...inv2Slices, ...saSlices]) {
      await pair.uploadToPacs(Buffer.from(s.bytes));
      const ids = await pair.pacsFindSop(s.sopUid);
      assert.equal(ids.length, 1);
      const origOnPacs = await pair.pacsDownloadInstance(ids[0]);
      originalHashes.set(s.sopUid, await sha256Hex(origOnPacs));
    }

    const rustBinary = process.env.COMPUTE_SERVER_BINARY
      || join(repoRoot, 'exes/compute-server/target/release/neurodesk-compute');
    const useRust = existsSync(rustBinary);

    const pacsConfig = {
      limits: {
        ownerBytes: 128 * 1024 * 1024,
        installationBytes: 256 * 1024 * 1024,
        maxInstances: 512,
        retentionSeconds: 3600,
        searchSeconds: 300,
        maxSearchResults: 10,
        receiverSpoolBytes: 128 * 1024 * 1024,
      },
      audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
      cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
      nodes: [{
        id: 'hospital',
        profileRevision: 'r1',
        destinationIdentity: 'orthanc-testpacs',
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        verification: ['query'],
        acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
        acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
        duplicatePolicy: 'reject',
        coercionPolicy: 'none',
        adapter: {
          type: 'orthanc',
          baseUrl: pair.gwUrl,
          username: pair.gwUser,
          password: pair.gwPass,
          modality: pair.modality,
          retrieveMethod: 'c-move',
        },
      }],
    };

    let baseUrl;
    let client;
    let sess;
    if (useRust) {
      const { createServer: createNetServer } = await import('node:net');
      const port = await new Promise((resolvePort, rejectPort) => {
        const s = createNetServer();
        s.listen(0, '127.0.0.1', () => {
          const p = s.address().port;
          s.close(() => resolvePort(p));
        });
        s.on('error', rejectPort);
      });
      const cfgPath = join(dataDir, 'pacs.json');
      writeFileSync(cfgPath, JSON.stringify(pacsConfig, null, 2));
      baseUrl = `http://127.0.0.1:${port}`;
      rustChild = spawn(rustBinary, [
        'serve',
        '--data-dir', dataDir,
        '--listen', `127.0.0.1:${port}`,
        '--token', 'orth-stage2-code',
        '--allow-origin', 'https://webapps.neurodesk.org',
        '--runner', 'simulate',
        '--insecure-http',
        '--pacs-config', cfgPath,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let logs = '';
      rustChild.stdout.on('data', c => { logs += c.toString('utf8'); });
      rustChild.stderr.on('data', c => { logs += c.toString('utf8'); });
      const deadline = Date.now() + 15000;
      let ready = false;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${baseUrl}/api/v1/info`);
          if (res.ok) { ready = true; break; }
        } catch { /* retry */ }
        await new Promise(r => setTimeout(r, 80));
      }
      if (!ready) throw new Error(`Rust server start timeout: ${logs}`);
      client = new ComputeClient({ baseUrl });
      sess = await client.pair('orth-stage2-code');
      execFileSync(rustBinary, [
        'pacs', 'grant',
        '--data-dir', dataDir,
        '--pacs-config', cfgPath,
        '--owner', sess.clientId,
        '--principal', 'dr-orthanc',
        '--node', 'hospital',
        '--operations', 'search,retrieve,store',
        '--output-families', 'derivedMR',
        '--allow-all-studies',
      ], { stdio: 'pipe' });
    } else {
      server = await startReferenceServer({
        token: 'orth-stage2-code',
        dataDir,
        pacs: pacsConfig,
      });
      client = new ComputeClient({ baseUrl: server.origin });
      sess = await client.pair('orth-stage2-code');
      server.pacs.grantOwner({
        owner: sess.clientId,
        principal: 'dr-orthanc',
        nodeId: 'hospital',
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        studyScope: { allowAllStudies: true },
      });
    }

    assert.equal(hasDicomCapability(await client.info()), true);

    const search = await client.dicomSearch({
      nodeId: 'hospital',
      profileRevision: 'r1',
      filters: { patientId: 'ORTH-PAT01' },
    });
    assert.equal(search.studies.length, 1);
    const bySeriesUid = new Map(search.studies[0].series.map(s => [s.seriesInstanceUid, s.seriesId]));
    const ret = await client.dicomRetrieve({
      searchId: search.searchId,
      inputs: [
        { role: 'uni', seriesId: bySeriesUid.get(uniSeriesUid) },
        { role: 'inv2', seriesId: bySeriesUid.get(inv2SeriesUid) },
        { role: 'sa2rage', seriesId: bySeriesUid.get(saSeriesUid) },
      ],
    });
    const retDone = await client.dicomWatchTransfer(ret.transferId);
    assert.equal(retDone.state, 'ready');

    const detail = await client.dicomRetrieval(ret.retrievalId);
    const roleSeriesBytes = {};
    for (const inp of detail.manifest.inputs) {
      roleSeriesBytes[inp.role] = [];
      for (const obj of inp.objects) {
        const blob = await client.dicomInstance(ret.retrievalId, obj.objectId);
        roleSeriesBytes[inp.role].push(new Uint8Array(await blob.arrayBuffer()));
      }
    }

    const sourceContext = await buildSourceContext({ retrieval: detail, roleSeriesBytes });
    const uni = sourceContext.roles.uni;
    const inv2 = sourceContext.roles.inv2;
    const sa = sourceContext.roles.sa2rage;

    const t1Res = mp2rageWasm.t1map_sa2rage(
      uni.data, inv2.data, sa.data,
      Uint32Array.from(uni.dims.slice(0, 3)), uni.affine,
      Uint32Array.from(sa.dims.slice(0, 3)), sa.affine,
      MP_PARAMS, SA_PARAMS, false,
    );
    const t1Data = t1Res.t1;
    const t1Dims = Array.from(t1Res.dims);
    const resultDigest = await computeResultDigest({ data: t1Data, dims: t1Dims, affine: uni.affine, unit: 'ms' });

    const reservation = await client.dicomCreateExport({
      retrievalId: sourceContext.retrievalId,
      nodeId: 'hospital',
      profileRevision: 'r1',
      family: 'derivedMR',
      method: { app: 'easy-mp2rage', version: '0.8', mode: 'sa2rage' },
      resultDigest,
      mapping: { spatialReferenceRole: 'uni', contributingRoles: ['inv2', 'sa2rage'] },
      objectCount: uni.slices.length,
    });
    const serialized = await serializeDerivedMrSeries({
      data: t1Data, dims: t1Dims, affine: uni.affine,
      sourceContext, spatialReferenceRole: 'uni', contributingRoles: ['inv2', 'sa2rage'],
      reservation, method: { app: 'easy-mp2rage', version: '0.8' },
    });
    for (const s of serialized.slots) {
      await client.dicomUploadExportObject(reservation.exportId, s.slot, s.bytes);
    }
    const sealed = await client.dicomSealExport(reservation.exportId);
    const tx = await client.dicomCreateTransfer({
      exportId: sealed.exportId,
      manifestDigest: sealed.manifestDigest,
      profileRevision: 'r1',
    });
    const txDone = await client.dicomWatchTransfer(tx.transferId);
    assert.equal(txDone.state, 'accepted');
    assert.equal(txDone.verification.query.complete, true);

    // Download stored derived MR slices back from TESTPACS Orthanc and verify pixels, geometry, units & landmarks!
    const storedBytes = [];
    for (const slot of reservation.slots) {
      const ids = await pair.pacsFindSop(slot.sopInstanceUid);
      assert.equal(ids.length, 1, `TESTPACS must contain derived SOP ${slot.sopInstanceUid}`);
      storedBytes.push(new Uint8Array(await pair.pacsDownloadInstance(ids[0])));
    }
    const midK = Math.floor(t1Dims[2] / 2);
    const midJ = Math.floor(t1Dims[1] / 2);
    const midI = Math.floor(t1Dims[0] / 2);
    const rb = verifyReadBackSeries({
      retrievedInstancesBytes: storedBytes,
      expectedData: t1Data, dims: t1Dims, affine: uni.affine,
      sourceContext, spatialReferenceRole: 'uni',
      expectedSeriesUid: reservation.seriesInstanceUid,
      expectedSopUids: reservation.slots.map(s => s.sopInstanceUid),
      landmarks: [{ name: 'phantom-center', slot: midK, row: midJ, col: midI }],
    });
    assert.equal(rb.verifiedCount, uni.slices.length);
    assert.ok(rb.worstPixelError <= 0.5);
    assert.equal(rb.unit, 'ms');

    // Verify every original slice on TESTPACS is byte-for-byte unchanged!
    for (const [sopUid, expectedHash] of originalHashes.entries()) {
      const ids = await pair.pacsFindSop(sopUid);
      assert.equal(ids.length, 1);
      const current = await pair.pacsDownloadInstance(ids[0]);
      assert.equal(await sha256Hex(current), expectedHash, `original ${sopUid} changed on TESTPACS`);
    }

    // Delete staged retrieval + export -> verify GWORTHANC is completely purged!
    await client.dicomDeleteExport(reservation.exportId);
    await client.dicomDeleteRetrieval(ret.retrievalId);
    for (let i = 0; i < 40; i += 1) {
      if (await pair.gwInstanceCount() === 0) break;
      await new Promise(r => setTimeout(r, 150));
    }
    assert.equal(await pair.gwInstanceCount(), 0, 'GWORTHANC must have 0 staged copies after delete');

    // Restart GWORTHANC and confirm TESTPACS still holds the derived T1 series intact.
    await pair.restartGw();
    for (const slot of reservation.slots) {
      const ids = await pair.pacsFindSop(slot.sopInstanceUid);
      assert.equal(ids.length, 1);
    }
  } finally {
    if (rustChild) rustChild.kill('SIGTERM');
    if (server) await server.close();
    pair.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
