import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  SOP_MR_IMAGE_STORAGE,
  TS_EXPLICIT_VR_LE,
  TS_IMPLICIT_VR_LE,
  assembleValidatedSeries,
  buildSourceContext,
  computeResultDigest,
  encodeDicomPart10,
  extractMappedPlane,
  extractMp2rageAscconvParams,
  formatDs,
  mapVolumeToSourcePlanes,
  parseDicomInstance,
  serializeDerivedMrSeries,
  sha256Hex,
  u16Bytes,
  verifyReadBackSeries,
  verifySerializedSlice,
} from '../src/pacs/index.js';
import { createPacsPanel } from '../src/elements/pacs-panel.js';

function makeMrSlice({
  patientId = 'PAT001',
  issuer = 'HOSP',
  patientName = 'DOE^JANE',
  studyUid = '1.2.826.0.1.3680043.10.200.1',
  seriesUid = '1.2.826.0.1.3680043.10.200.2',
  sopUid = '1.2.826.0.1.3680043.10.200.3.1',
  frameOfRef = '1.2.826.0.1.3680043.10.200.99',
  rows = 6,
  cols = 8,
  ipp = [0, 0, 0],
  iop = [1, 0, 0, 0, 1, 0],
  pixelSpacing = [1, 1],
  instanceNumber = 1,
  echoNumber = 1,
  seriesDescription = 'MP2RAGE_UNI',
  imageType = 'ORIGINAL\\PRIMARY\\M\\UNI',
  pixels = null,
  ascconvText = '',
  transferSyntax = TS_EXPLICIT_VR_LE,
  extraDataset = [],
} = {}) {
  const pxCount = rows * cols;
  const pxBuf = new Uint8Array(pxCount * 2);
  const view = new DataView(pxBuf.buffer);
  for (let i = 0; i < pxCount; i += 1) {
    const val = pixels ? pixels[i] : (100 * instanceNumber + i);
    view.setUint16(i * 2, val & 0xffff, true);
  }
  const metaElements = [
    { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0, 1]) },
    { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
    { group: 0x0002, elem: 0x0003, vr: 'UI', value: sopUid },
    { group: 0x0002, elem: 0x0010, vr: 'UI', value: transferSyntax },
    { group: 0x0002, elem: 0x0012, vr: 'UI', value: '1.2.826.0.1.3680043.10.1' },
  ];
  const datasetElements = [
    { group: 0x0008, elem: 0x0008, vr: 'CS', value: imageType },
    { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
    { group: 0x0008, elem: 0x0018, vr: 'UI', value: sopUid },
    { group: 0x0008, elem: 0x0020, vr: 'DA', value: '20260101' },
    { group: 0x0008, elem: 0x0030, vr: 'TM', value: '120000' },
    { group: 0x0008, elem: 0x0050, vr: 'SH', value: 'ACC100' },
    { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
    { group: 0x0008, elem: 0x0070, vr: 'LO', value: 'SIEMENS' },
    { group: 0x0008, elem: 0x1030, vr: 'LO', value: 'Brain MP2RAGE' },
    { group: 0x0008, elem: 0x103E, vr: 'LO', value: seriesDescription },
    { group: 0x0010, elem: 0x0010, vr: 'PN', value: patientName },
    { group: 0x0010, elem: 0x0020, vr: 'LO', value: patientId },
    { group: 0x0010, elem: 0x0021, vr: 'LO', value: issuer },
    { group: 0x0010, elem: 0x0030, vr: 'DA', value: '19800101' },
    { group: 0x0010, elem: 0x0040, vr: 'CS', value: 'F' },
    { group: 0x0018, elem: 0x0020, vr: 'CS', value: 'GR\\IR' },
    { group: 0x0018, elem: 0x0021, vr: 'CS', value: 'SP\\MP' },
    { group: 0x0018, elem: 0x0023, vr: 'CS', value: '3D' },
    { group: 0x0018, elem: 0x0050, vr: 'DS', value: '1' },
    { group: 0x0018, elem: 0x0080, vr: 'DS', value: '4300' },
    { group: 0x0018, elem: 0x0081, vr: 'DS', value: '2.98' },
    { group: 0x0018, elem: 0x0086, vr: 'IS', value: String(echoNumber) },
    { group: 0x0020, elem: 0x000D, vr: 'UI', value: studyUid },
    { group: 0x0020, elem: 0x000E, vr: 'UI', value: seriesUid },
    { group: 0x0020, elem: 0x0011, vr: 'IS', value: '1' },
    { group: 0x0020, elem: 0x0013, vr: 'IS', value: String(instanceNumber) },
    { group: 0x0020, elem: 0x0032, vr: 'DS', value: ipp.map(formatDs).join('\\') },
    { group: 0x0020, elem: 0x0037, vr: 'DS', value: iop.map(formatDs).join('\\') },
    { group: 0x0020, elem: 0x0052, vr: 'UI', value: frameOfRef },
    { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
    { group: 0x0028, elem: 0x0004, vr: 'CS', value: 'MONOCHROME2' },
    { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(rows) },
    { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(cols) },
    { group: 0x0028, elem: 0x0030, vr: 'DS', value: pixelSpacing.map(formatDs).join('\\') },
    { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
    { group: 0x0028, elem: 0x0101, vr: 'US', value: u16Bytes(16) },
    { group: 0x0028, elem: 0x0102, vr: 'US', value: u16Bytes(15) },
    { group: 0x0028, elem: 0x0103, vr: 'US', value: u16Bytes(0) },
    ...(ascconvText ? [{ group: 0x0029, elem: 0x1020, vr: 'OB', value: new TextEncoder().encode(ascconvText) }] : []),
    ...extraDataset,
    { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: pxBuf },
  ];
  return encodeDicomPart10({ metaElements, datasetElements });
}

test('parseDicomInstance handles UTF-8, ASCCONV, and rejects compressed or multi-frame instances', () => {
  const ascconv = `### ASCCONV BEGIN ###
alTR[0] = 4300000
alTI[0] = 840000
alTI[1] = 2370000
adFlipAngleDegree[0] = 5
adFlipAngleDegree[1] = 6
sKSpace.lImagesPerSlab = 192
sKSpace.ucSlicePartialFourier = 0x10
sPat.lAccelFact3D = 1
### ASCCONV END ###`;
  const bytes = makeMrSlice({ patientName: 'MÜL^JAN', ascconvText: ascconv });
  const parsed = parseDicomInstance(bytes);
  assert.equal(parsed.originalAttributes.patientName, 'MÜL^JAN');
  assert.equal(parsed.rows, 6);
  assert.equal(parsed.columns, 8);
  assert.deepEqual(extractMp2rageAscconvParams(parsed.ascconv), [4.3, 0.84, 2.37, 5, 6, 96, 96]);

  // Compressed transfer syntax must be rejected.
  const compressed = makeMrSlice({ transferSyntax: '1.2.840.10008.1.2.4.90' });
  assert.throws(() => parseDicomInstance(compressed), /Unsupported or compressed/);

  // Multi-frame instance must be rejected.
  const multiframe = makeMrSlice({
    extraDataset: [{ group: 0x0028, elem: 0x0008, vr: 'IS', value: '4' }],
  });
  assert.throws(() => parseDicomInstance(multiframe), /NumberOfFrames/);

  // Truncated file must be rejected.
  assert.throws(() => parseDicomInstance(bytes.subarray(0, 180)), /truncated|missing/i);
});

test('assembleValidatedSeries rejects missing interior slices, unreadable files, mixed identity, and sheared stacks', async () => {
  // Missing interior slice: z = [0, 1, 3] MUST be refused!
  const gap = [0, 1, 3].map((z, idx) => makeMrSlice({
    sopUid: `1.2.826.0.1.3680043.10.200.3.${idx + 1}`,
    ipp: [0, 0, z],
    instanceNumber: idx + 1,
  }));
  await assert.rejects(() => assembleValidatedSeries(gap), /not uniformly spaced/);

  // Unreadable fourth instance alongside 3 valid slices MUST be refused (never silently dropped)!
  const withCorrupt = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.200.4.1', ipp: [0, 0, 0], instanceNumber: 1 }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.200.4.2', ipp: [0, 0, 1], instanceNumber: 2 }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.200.4.3', ipp: [0, 0, 2], instanceNumber: 3 }),
    new Uint8Array([1, 2, 3, 4]),
  ];
  await assert.rejects(() => assembleValidatedSeries(withCorrupt), /Unreadable DICOM instance/);

  // Mixed patient identity MUST be refused!
  const mixed = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.200.5.1', ipp: [0, 0, 0], patientId: 'PAT001' }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.200.5.2', ipp: [0, 0, 1], patientId: 'PAT999' }),
  ];
  await assert.rejects(() => assembleValidatedSeries(mixed), /Mixed patient or study identity/);

  // Sheared / laterally shifted stack MUST be refused!
  const sheared = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.200.6.1', ipp: [0, 0, 0] }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.200.6.2', ipp: [2, 0, 1] }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.200.6.3', ipp: [4, 0, 2] }),
  ];
  await assert.rejects(() => assembleValidatedSeries(sheared), /sheared|laterally shifted/i);
});

test('buildSourceContext keeps same-grid series distinct and maps supported reorientations while rejecting bad geometry and reversed pixels', async () => {
  const studyUid = '1.2.826.0.1.3680043.10.300.1';
  const uniSeriesUid = '1.2.826.0.1.3680043.10.300.2';
  const inv2SeriesUid = '1.2.826.0.1.3680043.10.300.3';
  const rows = 5;
  const cols = 6;
  const nz = 4;

  const uniBytes = [];
  const inv2Bytes = [];
  const uniSops = [];
  const inv2Sops = [];
  for (let k = 0; k < nz; k += 1) {
    const uSop = `1.2.826.0.1.3680043.10.300.10.${k + 1}`;
    const iSop = `1.2.826.0.1.3680043.10.300.20.${k + 1}`;
    uniSops.push(uSop);
    inv2Sops.push(iSop);
    const uPx = Array.from({ length: rows * cols }, (_, idx) => 1000 + k * 100 + idx);
    const iPx = Array.from({ length: rows * cols }, (_, idx) => 200 + k * 50 + idx);
    uniBytes.push(makeMrSlice({ studyUid, seriesUid: uniSeriesUid, sopUid: uSop, rows, cols, ipp: [10, 20, k * 2], instanceNumber: k + 1, pixels: uPx, seriesDescription: 'UNI' }));
    inv2Bytes.push(makeMrSlice({ studyUid, seriesUid: inv2SeriesUid, sopUid: iSop, rows, cols, ipp: [10, 20, k * 2], instanceNumber: k + 1, pixels: iPx, seriesDescription: 'INV2' }));
  }

  const retrieval = {
    status: 'ready',
    expiresAt: '2099-01-01T00:00:00Z',
    manifest: {
      retrievalId: 'ret-1',
      manifestDigest: 'digest-1',
      nodeId: 'lab',
      profileRevision: 'r1',
      destinationIdentity: 'orthanc-lab',
      patientId: 'PAT001',
      issuerOfPatientId: 'HOSP',
      studyInstanceUid: studyUid,
      originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
      inputs: [
        {
          role: 'uni',
          seriesInstanceUid: uniSeriesUid,
          expectedSopInstanceUids: [...uniSops].sort(),
          objects: await Promise.all(uniBytes.map(async (b, i) => ({ sopInstanceUid: uniSops[i], sha256: await sha256Hex(b) }))),
        },
        {
          role: 'inv2',
          seriesInstanceUid: inv2SeriesUid,
          expectedSopInstanceUids: [...inv2Sops].sort(),
          objects: await Promise.all(inv2Bytes.map(async (b, i) => ({ sopInstanceUid: inv2Sops[i], sha256: await sha256Hex(b) }))),
        },
      ],
    },
  };

  const ctx = await buildSourceContext({
    retrieval,
    roleSeriesBytes: { uni: uniBytes, inv2: inv2Bytes },
  });

  // Same-grid UNI and INV2 must stay completely distinct!
  assert.notEqual(ctx.roles.uni.seriesInstanceUid, ctx.roles.inv2.seriesInstanceUid);
  assert.deepEqual(ctx.roles.uni.dims, [cols, rows, nz]);
  assert.deepEqual(ctx.roles.inv2.dims, [cols, rows, nz]);
  assert.equal(ctx.roles.uni.data[0], 1000);
  assert.equal(ctx.roles.inv2.data[0], 200);

  // Build synthetic T1 map volume on a REORIENTED grid: swap x/y AND reverse z, with matching RAS affine!
  // Original RAS affine of UNI:
  //   x_ras = -10 - 1 * i
  //   y_ras = -20 - 1 * j
  //   z_ras =   0 + 2 * k
  // Reoriented grid has dims [rows, cols, nz] where (i' = j, j' = i, k' = (nz - 1) - k):
  //   x_ras = -10 - 1 * j'
  //   y_ras = -20 - 1 * i'
  //   z_ras = 2*(nz-1) - 2 * k'
  const origT1 = new Float32Array(cols * rows * nz);
  for (let k = 0; k < nz; k += 1) {
    for (let j = 0; j < rows; j += 1) {
      for (let i = 0; i < cols; i += 1) {
        origT1[i + cols * (j + rows * k)] = 850 + k * 250 + j * 20 + i * 3;
      }
    }
  }
  const reorientedDims = [rows, cols, nz];
  const reorientedData = new Float32Array(rows * cols * nz);
  for (let k = 0; k < nz; k += 1) {
    for (let j = 0; j < rows; j += 1) {
      for (let i = 0; i < cols; i += 1) {
        const ip = j;
        const jp = i;
        const kp = (nz - 1) - k;
        reorientedData[ip + rows * (jp + cols * kp)] = origT1[i + cols * (j + rows * k)];
      }
    }
  }
  const reorientedAffine = [
    0, -1, 0, -10,
    -1, 0, 0, -20,
    0, 0, -2, 2 * (nz - 1),
    0, 0, 0, 1,
  ];

  // Incompatible result dimensions MUST be rejected!
  assert.throws(() => mapVolumeToSourcePlanes({
    dims: [cols + 1, rows, nz],
    affine: ctx.roles.uni.affine,
    sourceContext: ctx,
    spatialReferenceRole: 'uni',
  }), /Incompatible result dimensions/);

  // Supported reorientation MUST map back accurately to every source slice and pixel!
  const reservation = {
    seriesInstanceUid: '2.25.999999999999999999999999999990001',
    slots: Array.from({ length: nz }, (_, slot) => ({
      slot,
      sopInstanceUid: `2.25.99999999999999999999999999999010${slot + 1}`,
    })),
  };

  const exported = await serializeDerivedMrSeries({
    data: reorientedData,
    dims: reorientedDims,
    affine: reorientedAffine,
    sourceContext: ctx,
    spatialReferenceRole: 'uni',
    contributingRoles: ['inv2'],
    reservation,
    method: { app: 'easy-mp2rage', version: '0.8' },
  });

  assert.equal(exported.slots.length, nz);
  assert.equal(exported.worstPixelError, 0);

  // Verify read-back against the ORIGINAL (non-reoriented) T1 volume and physical landmarks!
  const readBack = verifyReadBackSeries({
    retrievedInstancesBytes: exported.slots.map(s => s.bytes),
    expectedData: origT1,
    dims: [cols, rows, nz],
    affine: ctx.roles.uni.affine,
    sourceContext: ctx,
    spatialReferenceRole: 'uni',
    expectedSeriesUid: reservation.seriesInstanceUid,
    expectedSopUids: reservation.slots.map(s => s.sopInstanceUid),
    landmarks: [
      { name: 'landmark-k0', slot: 0, row: 2, col: 3 },
      { name: 'landmark-k3', slot: 3, row: 4, col: 5 },
    ],
  });
  assert.equal(readBack.verifiedCount, nz);
  assert.equal(readBack.worstPixelError, 0);
  assert.equal(readBack.unit, 'ms');

  // Reversed pixels with valid headers MUST be rejected by verifySerializedSlice!
  const slice0 = exported.slots[0];
  const mappedOrig = mapVolumeToSourcePlanes({
    dims: [cols, rows, nz],
    affine: ctx.roles.uni.affine,
    sourceContext: ctx,
    spatialReferenceRole: 'uni',
  });
  const reversedPlane = Float64Array.from(extractMappedPlane(origT1, [cols, rows, nz], mappedOrig.planes[0])).reverse();
  assert.throws(() => verifySerializedSlice({
    bytes: slice0.bytes,
    expectedPlane: reversedPlane,
    expectedMeta: {
      slot: 0,
      seriesInstanceUid: reservation.seriesInstanceUid,
      sopInstanceUid: reservation.slots[0].sopInstanceUid,
      studyInstanceUid: studyUid,
      patientId: 'PAT001',
      issuerOfPatientId: 'HOSP',
      originalAttributes: ctx.originalAttributes,
      frameOfReferenceUid: ctx.roles.uni.frameOfReferenceUid,
      rows,
      columns: cols,
      pixelSpacing: [1, 1],
      imagePositionPatient: [10, 20, 0],
      imageOrientationPatient: [1, 0, 0, 0, 1, 0],
      rescaleSlope: 1,
      rescaleIntercept: 0,
      rescaleType: 'ms',
      primarySourceSopUid: uniSops[0],
    },
  }), /Decoded pixel verification failed/);

  // Canonical resultDigest is deterministic and changes when a pixel changes.
  const d1 = await computeResultDigest({ data: origT1, dims: [cols, rows, nz], affine: ctx.roles.uni.affine });
  const d2 = await computeResultDigest({ data: origT1, dims: [cols, rows, nz], affine: ctx.roles.uni.affine });
  assert.equal(d1, d2);
  const mutated = origT1.slice();
  mutated[5] += 10;
  const d3 = await computeResultDigest({ data: mutated, dims: [cols, rows, nz], affine: ctx.roles.uni.affine });
  assert.notEqual(d1, d3);
});

test('nd-pacs-panel keeps archive controls disabled in single-owner mode and enforces explicit review before sending', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://webapps.neurodesk.org/easy-mp2rage/' });
  const { window } = dom;
  const { document } = window;
  // jsdom lacks HTMLDialogElement.prototype.showModal / close.
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

  // 1. Single-owner mode MUST keep archive disabled!
  let mode = 'single-owner';
  let sentTransferSpec = null;
  const sliceBytes = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.400.3.1', ipp: [0, 0, 0], instanceNumber: 1, rows: 4, cols: 4 }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.400.3.2', ipp: [0, 0, 1], instanceNumber: 2, rows: 4, cols: 4 }),
  ];
  const hashes = await Promise.all(sliceBytes.map(b => sha256Hex(b)));

  const fakeClient = {
    baseUrl: 'http://127.0.0.1:9999',
    token: 'tok-1',
    async pair() { return { token: 'tok-1', clientId: 'owner-1' }; },
    async disconnect() {},
    async info() {
      if (mode === 'single-owner') {
        return { service: 'neurodesk-compute', ownership: 'single-owner', tools: [] };
      }
      return {
        service: 'neurodesk-compute',
        ownership: 'pairing',
        tools: [],
        dicom: {
          version: 1,
          nodes: [{ id: 'lab', profileRevision: 'r1', operations: ['search', 'retrieve', 'store'], outputFamilies: ['derivedMR'], verification: ['query'] }],
          limits: { ownerBytes: 1e8, maxInstances: 512, retentionSeconds: 3600, searchSeconds: 300 },
        },
      };
    },
    async dicomSearch() {
      return {
        searchId: 's-1',
        nodeId: 'lab',
        profileRevision: 'r1',
        studies: [{
          studyHandle: 'st-1',
          studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
          reviewMetadata: { patientId: 'PAT001', patientName: 'DOE^JANE', studyDate: '20260101', studyDescription: 'Brain' },
          series: [{ seriesId: 'ser-uni', seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2', modality: 'MR', seriesDescription: 'MP2RAGE_UNI', instanceCount: 2 }],
        }],
      };
    },
    async dicomRetrieve() { return { retrievalId: 'ret-1', transferId: 'tr-ret-1', status: 'queued' }; },
    async dicomWatchTransfer(id, handlers) {
      const snap = id === 'tr-ret-1'
        ? { transferId: id, state: 'ready', sequence: 2, counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 } }
        : { transferId: id, state: 'accepted', sequence: 2, counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 }, verification: { query: { found: 2, expected: 2 } } };
      handlers.onState?.(snap);
      return snap;
    },
    async dicomRetrieval() {
      return {
        retrievalId: 'ret-1',
        status: 'ready',
        expiresAt: '2099-01-01T00:00:00Z',
        manifest: {
          retrievalId: 'ret-1',
          manifestDigest: 'md-1',
          nodeId: 'lab',
          profileRevision: 'r1',
          destinationIdentity: 'orthanc-lab',
          patientId: 'PAT001',
          issuerOfPatientId: 'HOSP',
          studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
          originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
          inputs: [{
            role: 'uni',
            seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2',
            expectedSopInstanceUids: ['1.2.826.0.1.3680043.10.400.3.1', '1.2.826.0.1.3680043.10.400.3.2'],
            objects: [
              { objectId: 'o0', sopInstanceUid: '1.2.826.0.1.3680043.10.400.3.1', sha256: hashes[0] },
              { objectId: 'o1', sopInstanceUid: '1.2.826.0.1.3680043.10.400.3.2', sha256: hashes[1] },
            ],
          }],
        },
      };
    },
    async dicomInstance(_rid, oid) {
      const idx = oid === 'o0' ? 0 : 1;
      return { async arrayBuffer() { return sliceBytes[idx].buffer.slice(sliceBytes[idx].byteOffset, sliceBytes[idx].byteOffset + sliceBytes[idx].byteLength); } };
    },
    async dicomCreateExport() {
      return {
        exportId: 'exp-1',
        seriesInstanceUid: '2.25.888888888888888888888888888880001',
        slots: [
          { slot: 0, sopInstanceUid: '2.25.888888888888888888888888888880101' },
          { slot: 1, sopInstanceUid: '2.25.888888888888888888888888888880102' },
        ],
      };
    },
    async dicomUploadExportObject() { return { ok: true }; },
    async dicomSealExport() {
      return {
        exportId: 'exp-1',
        status: 'sealed',
        manifestDigest: 'export-md-1',
        nodeId: 'lab',
        profileRevision: 'r1',
        seriesInstanceUid: '2.25.888888888888888888888888888880001',
        objectCount: 2,
        reviewMetadata: { patientId: 'PAT001', issuerOfPatientId: 'HOSP', patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100', studyInstanceUid: '1.2.826.0.1.3680043.10.200.1' },
        priorDeliveries: [{ seriesInstanceUid: '2.25.1', state: 'accepted' }],
      };
    },
    async dicomCreateTransfer(spec) {
      sentTransferSpec = spec;
      return { transferId: 'tr-del-1', state: 'queued', sequence: 1 };
    },
  };

  let retrievedCtx = null;
  const panel = createPacsPanel({
    id: 'testPacs',
    storageKey: 'test.pacs',
    createClient: () => fakeClient,
    onRetrieved: ({ sourceContext }) => { retrievedCtx = sourceContext; },
  }, document);
  document.body.append(panel);

  // Zero primary buttons inside nd-pacs-panel!
  assert.equal(panel.querySelectorAll('.nd-btn-primary').length, 0);

  panel.connection.address = 'http://127.0.0.1:9999';
  panel.connection.token = 'pair-code';
  await panel.connection.connect();
  assert.equal(panel.archiveEnabled, false);
  assert.equal(panel.canSendToNode('lab'), false);

  // 2. Switch to pairing mode with explicit dicom capability -> search, retrieve, review, confirm send!
  await panel.connection.disconnect();
  mode = 'pairing';
  panel.connection.token = 'pair-code';
  await panel.connection.connect();
  assert.equal(panel.archiveEnabled, true);
  assert.equal(panel.canSendToNode('lab', 'derivedMR'), true);

  const waitFor = async (predicate, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for async UI update');
      await new Promise(r => setTimeout(r, 10));
    }
  };

  panel.querySelector('input[placeholder="e.g. PAT001"]').value = 'PAT001';
  const searchBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Search PACS');
  searchBtn.click();
  const loadBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Load from PACS');
  await waitFor(() => !loadBtn.disabled);
  assert.equal(loadBtn.disabled, false);
  loadBtn.click();
  await waitFor(() => Boolean(retrievedCtx));
  assert.ok(retrievedCtx);
  assert.equal(retrievedCtx.roles.uni.slices.length, 2);

  // Open pre-send review dialog: MUST NOT send until user confirms!
  const t1Data = Float32Array.from({ length: 4 * 4 * 2 }, (_, idx) => 1100 + idx);
  await panel.openSendReview({
    data: t1Data,
    dims: [4, 4, 2],
    affine: retrievedCtx.roles.uni.affine,
    sourceContext: retrievedCtx,
    spatialReferenceRole: 'uni',
  });
  assert.equal(sentTransferSpec, null, 'must not dispatch delivery before explicit user confirmation');

  const dialog = document.querySelector('dialog.nd-dialog[open]');
  assert.ok(dialog);
  assert.match(dialog.textContent, /DOE\^JANE/);
  assert.match(dialog.textContent, /PAT001/);
  assert.match(dialog.textContent, /prior delivery record/i);

  // Confirm send -> delivery dispatches and settles!
  dialog.querySelector('[data-pacs-confirm-send]').click();
  await waitFor(() => Boolean(sentTransferSpec));
  assert.deepEqual(sentTransferSpec, {
    exportId: 'exp-1',
    manifestDigest: 'export-md-1',
    profileRevision: 'r1',
  });
});
