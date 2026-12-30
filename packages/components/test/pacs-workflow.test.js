import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  DEFAULT_BRAIN_SEGMENT,
  SOP_COMPREHENSIVE_SR_STORAGE,
  SOP_ENHANCED_SR_STORAGE,
  SOP_MR_IMAGE_STORAGE,
  SOP_SEG_STORAGE,
  SR_CODE_VOLUME,
  SR_UNIT_CM3,
  SR_UNIT_MM3,
  TS_EXPLICIT_VR_LE,
  TS_IMPLICIT_VR_LE,
  assembleValidatedSeries,
  buildSourceContext,
  computeResultDigest,
  computeSegResultDigest,
  computeSegmentVolumes,
  computeSrResultDigest,
  encodeDicomPart10,
  extractMappedPlane,
  extractMp2rageAscconvParams,
  formatDs,
  mapVolumeToSourcePlanes,
  parseDicomInstance,
  serializeDerivedMrSeries,
  serializeDicomSeg,
  serializeMeasurementSr,
  sha256Hex,
  u16Bytes,
  verifyReadBackSeg,
  verifyReadBackSeries,
  verifyReadBackSr,
  verifySerializedSeg,
  verifySerializedSlice,
  verifySerializedSr,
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
    ...([...patientName].some(ch => ch.charCodeAt(0) > 0x7f) ? [{ group: 0x0008, elem: 0x0005, vr: 'CS', value: 'ISO_IR 192' }] : []),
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

test('DICOM parser enforces BitsStored/HighBit sign-extension, SpecificCharacterSet, and sequence item boundaries', () => {
  // 1. Signed 12-bit (BitsStored=12, HighBit=11, PixelRepresentation=1): 0x0FFF must decode as -1.
  const signed12Px = new Uint8Array(4 * 4 * 2);
  const s12v = new DataView(signed12Px.buffer);
  s12v.setUint16(0, 0x0fff, true); // -1 in 12-bit two's complement
  s12v.setUint16(2, 0x0800, true); // -2048
  s12v.setUint16(4, 0x07ff, true); // +2047
  s12v.setUint16(6, 0xf001, true); // upper overlay bits masked out -> +1
  const dcmSigned12 = encodeDicomPart10({
    metaElements: [
      { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0, 1]) },
      { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0002, elem: 0x0003, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.1' },
      { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
    ],
    datasetElements: [
      { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0008, elem: 0x0018, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.1' },
      { group: 0x0020, elem: 0x000D, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.10' },
      { group: 0x0020, elem: 0x000E, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.20' },
      { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
      { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(4) },
      { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(4) },
      { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
      { group: 0x0028, elem: 0x0101, vr: 'US', value: u16Bytes(12) },
      { group: 0x0028, elem: 0x0102, vr: 'US', value: u16Bytes(11) },
      { group: 0x0028, elem: 0x0103, vr: 'US', value: u16Bytes(1) },
      { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: signed12Px },
    ],
  });
  const parsedS12 = parseDicomInstance(dcmSigned12);
  assert.equal(parsedS12.pixels[0], -1);
  assert.equal(parsedS12.pixels[1], -2048);
  assert.equal(parsedS12.pixels[2], 2047);
  assert.equal(parsedS12.pixels[3], 1);

  // Unsigned 12-bit masks upper unused bits (0xF123 -> 0x0123 = 291).
  const u12Px = new Uint8Array(4 * 4 * 2);
  new DataView(u12Px.buffer).setUint16(0, 0xf123, true);
  const dcmU12 = encodeDicomPart10({
    metaElements: [
      { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0, 1]) },
      { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0002, elem: 0x0003, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.2' },
      { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
    ],
    datasetElements: [
      { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0008, elem: 0x0018, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.2' },
      { group: 0x0020, elem: 0x000D, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.10' },
      { group: 0x0020, elem: 0x000E, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.20' },
      { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
      { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(4) },
      { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(4) },
      { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
      { group: 0x0028, elem: 0x0101, vr: 'US', value: u16Bytes(12) },
      { group: 0x0028, elem: 0x0102, vr: 'US', value: u16Bytes(11) },
      { group: 0x0028, elem: 0x0103, vr: 'US', value: u16Bytes(0) },
      { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: u12Px },
    ],
  });
  assert.equal(parseDicomInstance(dcmU12).pixels[0], 0x0123);

  // 2. SpecificCharacterSet: ISO_IR 100 decodes C3 A9 as 'Ã©' (NOT UTF-8 'é'); unsupported charsets rejected.
  const makeCharsetDcm = (cs, nameBytes) => encodeDicomPart10({
    metaElements: [
      { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0, 1]) },
      { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0002, elem: 0x0003, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.3' },
      { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
    ],
    datasetElements: [
      ...(cs !== null ? [{ group: 0x0008, elem: 0x0005, vr: 'CS', value: cs }] : []),
      { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0008, elem: 0x0018, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.3' },
      { group: 0x0010, elem: 0x0010, vr: 'PN', value: nameBytes },
      { group: 0x0020, elem: 0x000D, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.10' },
      { group: 0x0020, elem: 0x000E, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.20' },
      { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
      { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(2) },
      { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(2) },
      { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
      { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: new Uint8Array(8) },
    ],
  });
  const latin1Parsed = parseDicomInstance(makeCharsetDcm('ISO_IR 100', new Uint8Array([0xc3, 0xa9])));
  assert.equal(latin1Parsed.originalAttributes.patientName, '\u00c3\u00a9');
  const utf8Parsed = parseDicomInstance(makeCharsetDcm('ISO_IR 192', new Uint8Array([0xc3, 0xa9])));
  assert.equal(utf8Parsed.originalAttributes.patientName, '\u00e9');
  assert.throws(() => parseDicomInstance(makeCharsetDcm('ISO_IR 144', new Uint8Array([0xb8, 0xd2]))), /SpecificCharacterSet/);
  assert.throws(() => parseDicomInstance(makeCharsetDcm('ISO 2022 IR 87', new Uint8Array([0x1b, 0x24, 0x42]))), /SpecificCharacterSet/);
  assert.throws(() => parseDicomInstance(makeCharsetDcm(null, new Uint8Array([0xc3, 0xa9]))), /Non-ASCII/);

  // 3. Unterminated undefined-length sequence item & duplicate nested tags are rejected.
  const baseWithSeq = rawSeqBytes => {
    const base = makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.500.4', ipp: [0, 0, 0], rows: 2, cols: 2 });
    const out = new Uint8Array(base.length + 12 + rawSeqBytes.length);
    out.set(base, 0);
    const dv = new DataView(out.buffer, base.length, 12);
    dv.setUint16(0, 0x0008, true);
    dv.setUint16(2, 0x2112, true);
    out[base.length + 4] = 0x53; // 'S'
    out[base.length + 5] = 0x51; // 'Q'
    dv.setUint16(6, 0, true);
    dv.setUint32(8, rawSeqBytes.length, true);
    out.set(rawSeqBytes, base.length + 12);
    return out;
  };
  // Undefined-length item (FFFE,E000 FFFFFFFF) with NO (FFFE,E00D) delimiter!
  const unterminatedItem = new Uint8Array([0xfe, 0xff, 0x00, 0xe0, 0xff, 0xff, 0xff, 0xff]);
  assert.throws(() => parseDicomInstance(baseWithSeq(unterminatedItem)), /Unterminated/);

  // Duplicate ReferencedSOPInstanceUID inside one sequence item.
  const dupItemDcm = encodeDicomPart10({
    metaElements: [
      { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0, 1]) },
      { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0002, elem: 0x0003, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.5' },
      { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
    ],
    datasetElements: [
      { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0008, elem: 0x0018, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.5' },
      {
        group: 0x0008,
        elem: 0x2112,
        vr: 'SQ',
        value: [[
          { group: 0x0008, elem: 0x1155, vr: 'UI', value: '1.2.3.1' },
          { group: 0x0008, elem: 0x1155, vr: 'UI', value: '1.2.3.2' },
        ]],
      },
      { group: 0x0020, elem: 0x000D, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.10' },
      { group: 0x0020, elem: 0x000E, vr: 'UI', value: '1.2.826.0.1.3680043.10.500.20' },
      { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
      { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(2) },
      { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(2) },
      { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
      { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: new Uint8Array(8) },
    ],
  });
  assert.throws(() => parseDicomInstance(dupItemDcm), /Duplicate DICOM tag/);
});

test('SourceContext rejects inconsistent echo inventories, uniform slice gaps, 4D UNI, and second-echo hash tampering', async () => {
  const mkEchoSlice = (sop, z, echoNum, spacingBetweenSlices = 1) => encodeDicomPart10({
    metaElements: [
      { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0, 1]) },
      { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0002, elem: 0x0003, vr: 'UI', value: sop },
      { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
    ],
    datasetElements: [
      { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0008, elem: 0x0018, vr: 'UI', value: sop },
      { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
      { group: 0x0010, elem: 0x0010, vr: 'PN', value: 'DOE^JANE' },
      { group: 0x0010, elem: 0x0020, vr: 'LO', value: 'PAT001' },
      { group: 0x0010, elem: 0x0021, vr: 'LO', value: 'HOSP' },
      { group: 0x0018, elem: 0x0086, vr: 'IS', value: String(echoNum) },
      { group: 0x0018, elem: 0x0088, vr: 'DS', value: String(spacingBetweenSlices) },
      { group: 0x0020, elem: 0x000D, vr: 'UI', value: '1.2.826.0.1.3680043.10.600.1' },
      { group: 0x0020, elem: 0x000E, vr: 'UI', value: '1.2.826.0.1.3680043.10.600.2' },
      { group: 0x0020, elem: 0x0032, vr: 'DS', value: `0\\0\\${z}` },
      { group: 0x0020, elem: 0x0037, vr: 'DS', value: '1\\0\\0\\0\\1\\0' },
      { group: 0x0020, elem: 0x0052, vr: 'UI', value: '1.2.826.0.1.3680043.10.600.99' },
      { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
      { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(2) },
      { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(2) },
      { group: 0x0028, elem: 0x0030, vr: 'DS', value: '1\\1' },
      { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
      { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: new Uint8Array(8) },
    ],
  });

  // Inconsistent echo inventory {1,2} at z=0 vs {2,3} at z=1.
  await assert.rejects(
    assembleValidatedSeries([
      mkEchoSlice('1.2.600.1', 0, 1),
      mkEchoSlice('1.2.600.2', 0, 2),
      mkEchoSlice('1.2.600.3', 1, 2),
      mkEchoSlice('1.2.600.4', 1, 3),
    ]),
    /echo\/acquisition inventory/i,
  );

  // Duplicate same-position/same-echo.
  await assert.rejects(
    assembleValidatedSeries([
      mkEchoSlice('1.2.600.1', 0, 1),
      mkEchoSlice('1.2.600.2', 0, 1),
    ]),
    /same-position\/same-echo/i,
  );

  // Uniform slice gap: z = [0, 2, 4] while SpacingBetweenSlices declares 1 mm.
  await assert.rejects(
    assembleValidatedSeries([
      mkEchoSlice('1.2.600.1', 0, 1, 1),
      mkEchoSlice('1.2.600.2', 2, 1, 1),
      mkEchoSlice('1.2.600.3', 4, 1, 1),
    ]),
    /SpacingBetweenSlices/i,
  );

  // Single-volume (nt === 1) mixed EchoNumber across slices (echo 1 at z=0, echo 2 at z=1) rejected!
  await assert.rejects(
    assembleValidatedSeries([
      mkEchoSlice('1.2.600.21', 0, 1, 1),
      mkEchoSlice('1.2.600.22', 1, 2, 1),
    ], { maxVolumes: 1 }),
    /EchoNumber/i,
  );

  // Valid 2-echo SA2RAGE: verify second-echo manifest SHA-256 tamper is caught AND 4D UNI is rejected.
  const saEchoes = [
    mkEchoSlice('1.2.600.10', 0, 1, 1),
    mkEchoSlice('1.2.600.11', 0, 2, 1),
    mkEchoSlice('1.2.600.12', 1, 1, 1),
    mkEchoSlice('1.2.600.13', 1, 2, 1),
  ];
  const saHashes = await Promise.all(saEchoes.map(b => sha256Hex(b)));
  const mkRetrieval = (role, hashesOverride) => ({
    retrievalId: 'ret-echo',
    status: 'ready',
    expiresAt: '2099-01-01T00:00:00Z',
    manifest: {
      retrievalId: 'ret-echo',
      manifestDigest: 'md-echo',
      nodeId: 'lab',
      profileRevision: 'r1',
      destinationIdentity: 'lab',
      patientId: 'PAT001',
      issuerOfPatientId: 'HOSP',
      studyInstanceUid: '1.2.826.0.1.3680043.10.600.1',
      originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '', patientSex: '', accessionNumber: '' },
      inputs: [{
        role,
        seriesInstanceUid: '1.2.826.0.1.3680043.10.600.2',
        expectedSopInstanceUids: ['1.2.600.10', '1.2.600.11', '1.2.600.12', '1.2.600.13'],
        objects: [
          { objectId: 'o0', sopInstanceUid: '1.2.600.10', sha256: hashesOverride[0] },
          { objectId: 'o1', sopInstanceUid: '1.2.600.11', sha256: hashesOverride[1] },
          { objectId: 'o2', sopInstanceUid: '1.2.600.12', sha256: hashesOverride[2] },
          { objectId: 'o3', sopInstanceUid: '1.2.600.13', sha256: hashesOverride[3] },
        ],
      }],
    },
  });

  // 4D UNI rejected by default maxVolumes=1!
  await assert.rejects(
    buildSourceContext({ retrieval: mkRetrieval('uni', saHashes), roleSeriesBytes: { uni: saEchoes } }),
    /exceeding maximum allowed/,
  );

  // Second-echo SHA-256 tampered -> rejected!
  const tamperedHashes = [...saHashes];
  tamperedHashes[1] = '0'.repeat(64);
  await assert.rejects(
    buildSourceContext({ retrieval: mkRetrieval('sa2rage', tamperedHashes), roleSeriesBytes: { sa2rage: saEchoes } }),
    /SHA-256 differs/,
  );

  // Untampered 2-echo SA2RAGE succeeds and retains all 4 frame records!
  const okCtx = await buildSourceContext({ retrieval: mkRetrieval('sa2rage', saHashes), roleSeriesBytes: { sa2rage: saEchoes } });
  assert.equal(okCtx.roles.sa2rage.frames.length, 4);
  assert.equal(okCtx.roles.sa2rage.slices[0].frames.length, 2);
});

test('nd-pacs-panel handles sealed re-review, in-flight create cancel, watch-error disconnect guard, and reset aborts', async () => {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const { document } = window;
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

  const sliceBytes = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.700.3.1', ipp: [0, 0, 0], instanceNumber: 1, rows: 4, cols: 4 }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.700.3.2', ipp: [0, 0, 1], instanceNumber: 2, rows: 4, cols: 4 }),
  ];
  const hashes = await Promise.all(sliceBytes.map(b => sha256Hex(b)));

  let exportSealed = false;
  let uploadCalls = 0;
  let cancelCalls = [];
  let watchMode = 'cancel-settle'; // 'cancel-settle' | 'watch-error'
  let resolveCreateTransfer = null;
  let disconnectPrompts = 0;
  window.confirm = () => { disconnectPrompts += 1; return false; };

  const fakeClient = {
    baseUrl: 'http://127.0.0.1:9999',
    token: 'tok-1',
    async pair() { return { token: 'tok-1', clientId: 'owner-1' }; },
    async disconnect() {},
    async info() {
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
        searchId: 's-multi',
        nodeId: 'lab',
        profileRevision: 'r1',
        studies: [
          {
            studyHandle: 'st-1',
            studyInstanceUid: '1.2.826.0.1.3680043.10.700.1',
            reviewMetadata: { patientId: 'PAT001', patientName: 'DOE^JANE', studyDate: '20260101', studyDescription: 'Study 1' },
            series: [{ seriesId: 'ser-1', seriesInstanceUid: '1.2.826.0.1.3680043.10.700.2', modality: 'MR', seriesDescription: 'MP2RAGE_UNI', instanceCount: 2 }],
          },
          {
            studyHandle: 'st-2',
            studyInstanceUid: '1.2.826.0.1.3680043.10.701.1',
            reviewMetadata: { patientId: 'PAT001', patientName: 'DOE^JANE', studyDate: '20260102', studyDescription: 'Study 2' },
            series: [{ seriesId: 'ser-2', seriesInstanceUid: '1.2.826.0.1.3680043.10.701.2', modality: 'MR', seriesDescription: 'MP2RAGE_UNI', instanceCount: 2 }],
          },
        ],
      };
    },
    async dicomCreateExport() {
      return {
        exportId: 'exp-r2',
        status: exportSealed ? 'sealed' : 'staging',
        seriesInstanceUid: '2.25.999999999999999999999999999990001',
        slots: [
          { slot: 0, sopInstanceUid: '2.25.999999999999999999999999999990101' },
          { slot: 1, sopInstanceUid: '2.25.999999999999999999999999999990102' },
        ],
      };
    },
    async dicomUploadExportObject() {
      if (exportSealed) throw new Error('export is not in staging state');
      uploadCalls += 1;
      return { ok: true };
    },
    async dicomSealExport() {
      exportSealed = true;
      return {
        exportId: 'exp-r2',
        status: 'sealed',
        manifestDigest: 'export-md-r2',
        nodeId: 'lab',
        profileRevision: 'r1',
        seriesInstanceUid: '2.25.999999999999999999999999999990001',
        objectCount: 2,
        reviewMetadata: { patientId: 'PAT001', issuerOfPatientId: 'HOSP', patientName: 'DOE^JANE', patientBirthDate: '', patientSex: '', accessionNumber: '', studyInstanceUid: '1.2.826.0.1.3680043.10.700.1' },
        priorDeliveries: [],
      };
    },
    async dicomCreateTransfer() {
      return new Promise(resolve => {
        resolveCreateTransfer = () => resolve({ transferId: 'tr-slow-1', state: 'queued', sequence: 1 });
      });
    },
    async dicomCancelTransfer(id) {
      cancelCalls.push(id);
      return { transferId: id, state: 'cancelled' };
    },
    async dicomWatchTransfer(id, handlers) {
      if (watchMode === 'watch-error') {
        throw new Error('network dropped');
      }
      const snap = {
        transferId: id,
        state: 'cancelled',
        sequence: 3,
        counts: { total: 2, accepted: 1, acceptedWithWarning: 0, rejected: 0, unknown: 0 },
      };
      handlers.onState?.(snap);
      return snap;
    },
  };

  let activeCancelFn = null;
  let lastProgress = null;
  const statuses = [];
  const panel = createPacsPanel({
    id: 'testPacsR2',
    storageKey: 'test.pacs.r2',
    createClient: () => fakeClient,
    onCancelHandler: fn => { activeCancelFn = fn; },
    onProgress: p => { lastProgress = p; },
    onStatus: s => { statuses.push(s); },
  }, document);
  document.body.append(panel);

  panel.connection.address = 'http://127.0.0.1:9999';
  panel.connection.token = 'pair-code';
  await panel.connection.connect();

  // Refresh permissions stays visible even after archive is enabled!
  const refreshBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Refresh permissions');
  assert.equal(refreshBtn.hidden, false);

  // Multi-study search only auto-selects roles in Study 1 (not both studies!).
  panel.querySelector('input[placeholder="e.g. PAT001"]').value = 'PAT001';
  const searchBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Search PACS');
  searchBtn.click();
  await new Promise(r => setTimeout(r, 30));
  const selects = [...panel.querySelectorAll('select[data-pacs-series-id]')];
  assert.equal(selects.length, 2);
  assert.equal(selects[0].value, 'uni');
  assert.equal(selects[1].value, '', 'second study must not be auto-selected');

  // Build SourceContext directly and test Review -> Cancel -> Review again without 409!
  const ctx = await buildSourceContext({
    retrieval: {
      retrievalId: 'ret-r2',
      status: 'ready',
      expiresAt: '2099-01-01T00:00:00Z',
      manifest: {
        retrievalId: 'ret-r2',
        manifestDigest: 'md-r2',
        nodeId: 'lab',
        profileRevision: 'r1',
        destinationIdentity: 'lab',
        patientId: 'PAT001',
        issuerOfPatientId: 'HOSP',
        studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
        originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
        inputs: [{
          role: 'uni',
          seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2',
          expectedSopInstanceUids: ['1.2.826.0.1.3680043.10.700.3.1', '1.2.826.0.1.3680043.10.700.3.2'],
          objects: [
            { objectId: 'o0', sopInstanceUid: '1.2.826.0.1.3680043.10.700.3.1', sha256: hashes[0] },
            { objectId: 'o1', sopInstanceUid: '1.2.826.0.1.3680043.10.700.3.2', sha256: hashes[1] },
          ],
        }],
      },
    },
    roleSeriesBytes: { uni: sliceBytes },
  });

  const t1Data = Float32Array.from({ length: 4 * 4 * 2 }, (_, idx) => 1100 + idx);
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  assert.equal(uploadCalls, 2);
  // Cancel review dialog, then re-open review: MUST skip re-upload and succeed!
  document.querySelector('dialog.nd-dialog[open] button').click();
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  assert.equal(uploadCalls, 2, 'sealed export must not re-upload objects');

  // Confirm send, then trigger cancel WHILE POST /transfers is still in flight!
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(typeof activeCancelFn, 'function');
  const cancelPromise = activeCancelFn();
  resolveCreateTransfer();
  await cancelPromise;
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(cancelCalls, ['tr-slow-1'], 'must cancel on server once transferId arrives');
  assert.ok(statuses.some(s => /1\/2 accepted/.test(s)), 'cancelled delivery must report accepted counts');
  assert.equal(activeCancelFn, null, 'cancel handler must be cleared after delivery finishes');

  // Watch failure while activeDelivery is still queued -> clears footer progress AND preserves disconnect guard!
  watchMode = 'watch-error';
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 10));
  resolveCreateTransfer();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(lastProgress, 0, 'delivery error must clear footer progress');
  assert.equal(activeCancelFn, null, 'delivery error must clear cancel handler');
  assert.equal(panel.hasUnresolvedDelivery, true, 'watch failure with queued state must keep unresolved guard');
  await panel.connection.disconnect();
  assert.equal(disconnectPrompts, 1, 'disconnect must prompt when delivery state is unresolved');

  // clearSessionState() MUST abort an in-flight retrieval and prevent late onRetrieved commits!
  let lateRetrievedCalled = false;
  let resolveSlowRetrieval = null;
  const abortPanel = createPacsPanel({
    id: 'testPacsAbort',
    storageKey: 'test.pacs.abort',
    createClient: () => ({
      ...fakeClient,
      async dicomRetrieve() { return { retrievalId: 'ret-abort', transferId: 'tr-abort', status: 'queued' }; },
      async dicomWatchTransfer(_id, _handlers, opts) {
        return new Promise((resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          resolveSlowRetrieval = () => resolve({ transferId: 'tr-abort', state: 'ready', counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 } });
        });
      },
      async dicomDeleteRetrieval() { return { deleted: true }; },
    }),
    onRetrieved: () => { lateRetrievedCalled = true; },
  }, document);
  document.body.append(abortPanel);
  abortPanel.connection.address = 'http://127.0.0.1:9999';
  abortPanel.connection.token = 'pair-code';
  await abortPanel.connection.connect();
  abortPanel.querySelector('input[placeholder="e.g. PAT001"]').value = 'PAT001';
  [...abortPanel.querySelectorAll('button')].find(b => b.textContent === 'Search PACS').click();
  await new Promise(r => setTimeout(r, 30));
  [...abortPanel.querySelectorAll('button')].find(b => b.textContent === 'Load from PACS').click();
  await new Promise(r => setTimeout(r, 20));
  abortPanel.clearSessionState();
  resolveSlowRetrieval?.();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(lateRetrievedCalled, false, 'clearSessionState must abort retrieval and prevent late commits');
});

test('nd-pacs-panel Round 2 lifecycle: replacement preserves active retrieval on failure, unconditional POST recovery + Check status, generation-safe cleanup, repeatable cancel', async () => {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const { document } = window;
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

  const sliceBytes = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.800.3.1', ipp: [0, 0, 0], instanceNumber: 1, rows: 4, cols: 4 }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.800.3.2', ipp: [0, 0, 1], instanceNumber: 2, rows: 4, cols: 4 }),
  ];
  const hashes = await Promise.all(sliceBytes.map(b => sha256Hex(b)));

  const deletedRetrievals = [];
  let retrieveCall = 0;
  let createCalls = [];
  let createBehavior = 'double-drop'; // 'double-drop' | 'recover' | 'manual'
  let cancelAttempts = 0;
  let resolveManualCreate = null;
  let resolveSlowSearch = null;

  const client = {
    baseUrl: 'http://127.0.0.1:9999',
    token: 'tok-1',
    async pair() { return { token: 'tok-1', clientId: 'owner-1' }; },
    async disconnect() {},
    async info() {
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
      if (resolveSlowSearch === 'arm') {
        return new Promise(resolve => {
          resolveSlowSearch = () => resolve({ searchId: 's-new', nodeId: 'lab', profileRevision: 'r1', studies: [] });
        });
      }
      return {
        searchId: 's-r2',
        nodeId: 'lab',
        profileRevision: 'r1',
        studies: [{
          studyHandle: 'st-1',
          studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
          reviewMetadata: { patientId: 'PAT001', patientName: 'DOE^JANE', studyDate: '20260101', studyDescription: 'Brain' },
          series: [{ seriesId: 'ser-1', seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2', modality: 'MR', seriesDescription: 'MP2RAGE_UNI', instanceCount: 2 }],
        }],
      };
    },
    async dicomRetrieve() {
      retrieveCall += 1;
      if (retrieveCall === 1) return { retrievalId: 'ret-keep', transferId: 'tr-keep', status: 'queued' };
      return { retrievalId: 'ret-fail', transferId: 'tr-fail', status: 'queued' };
    },
    async dicomWatchTransfer(id, handlers) {
      if (id === 'tr-keep') {
        const snap = { transferId: id, state: 'ready', counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 } };
        handlers.onState?.(snap);
        return snap;
      }
      if (id === 'tr-fail') {
        const snap = { transferId: id, state: 'failed', error: { message: 'C-MOVE failed' }, counts: { total: 2, accepted: 0, rejected: 2, unknown: 0 } };
        handlers.onState?.(snap);
        return snap;
      }
      if (id === 'tr-cancel-retry') {
        return new Promise(resolve => {
          setTimeout(() => {
            const snap = { transferId: id, state: 'cancelled', counts: { total: 2, accepted: 1, rejected: 0, unknown: 0 } };
            handlers.onState?.(snap);
            resolve(snap);
          }, 80);
        });
      }
      const snap = { transferId: id, state: 'accepted', counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 } };
      handlers.onState?.(snap);
      return snap;
    },
    async dicomRetrieval() {
      return {
        retrievalId: 'ret-keep',
        status: 'ready',
        expiresAt: '2099-01-01T00:00:00Z',
        manifest: {
          retrievalId: 'ret-keep',
          manifestDigest: 'md-keep',
          nodeId: 'lab',
          profileRevision: 'r1',
          destinationIdentity: 'lab',
          patientId: 'PAT001',
          issuerOfPatientId: 'HOSP',
          studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
          originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
          inputs: [{
            role: 'uni',
            seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2',
            expectedSopInstanceUids: ['1.2.826.0.1.3680043.10.800.3.1', '1.2.826.0.1.3680043.10.800.3.2'],
            objects: [
              { objectId: 'o0', sopInstanceUid: '1.2.826.0.1.3680043.10.800.3.1', sha256: hashes[0] },
              { objectId: 'o1', sopInstanceUid: '1.2.826.0.1.3680043.10.800.3.2', sha256: hashes[1] },
            ],
          }],
        },
      };
    },
    async dicomInstance(_rid, oid) {
      const idx = oid === 'o0' ? 0 : 1;
      return { async arrayBuffer() { return sliceBytes[idx].buffer.slice(sliceBytes[idx].byteOffset, sliceBytes[idx].byteOffset + sliceBytes[idx].byteLength); } };
    },
    async dicomDeleteRetrieval(rid) {
      deletedRetrievals.push(rid);
      return { deleted: true };
    },
    async dicomCreateExport() {
      return {
        exportId: 'exp-r3',
        status: 'sealed',
        seriesInstanceUid: '2.25.111111111111111111111111111110001',
        slots: [
          { slot: 0, sopInstanceUid: '2.25.111111111111111111111111111110101' },
          { slot: 1, sopInstanceUid: '2.25.111111111111111111111111111110102' },
        ],
      };
    },
    async dicomSealExport() {
      return {
        exportId: 'exp-r3',
        retrievalId: 'ret-keep',
        status: 'sealed',
        manifestDigest: 'md-exp-r3',
        nodeId: 'lab',
        profileRevision: 'r1',
        seriesInstanceUid: '2.25.111111111111111111111111111110001',
        objectCount: 2,
        reviewMetadata: { patientId: 'PAT001', issuerOfPatientId: 'HOSP', patientName: 'DOE^JANE', patientBirthDate: '', patientSex: '', accessionNumber: '', studyInstanceUid: '1.2.826.0.1.3680043.10.200.1' },
        priorDeliveries: [],
      };
    },
    async dicomCreateTransfer(spec, opts) {
      createCalls.push({ spec, key: opts?.idempotencyKey });
      if (createBehavior === 'double-drop') {
        throw new TypeError('Failed to fetch');
      }
      if (createBehavior === 'recover') {
        return { transferId: 'tr-recovered', state: 'queued', sequence: 1 };
      }
      if (createBehavior === 'cancel-retry') {
        return { transferId: 'tr-cancel-retry', state: 'sending', sequence: 1 };
      }
      return new Promise(resolve => {
        resolveManualCreate = () => resolve({ transferId: 'tr-late-gen', state: 'queued', sequence: 1 });
      });
    },
    async dicomCancelTransfer() {
      cancelAttempts += 1;
      if (cancelAttempts === 1) throw new Error('transient cancel error');
      return { state: 'cancelled' };
    },
  };

  let activeCancelFn = null;
  const panel = createPacsPanel({
    id: 'testPacsR3',
    storageKey: 'test.pacs.r3',
    createClient: () => client,
    onCancelHandler: fn => { activeCancelFn = fn; },
  }, document);
  document.body.append(panel);
  panel.connection.address = 'http://127.0.0.1:9999';
  panel.connection.token = 'pair-code';
  await panel.connection.connect();

  // 1. Load ret-keep, then fail a second load (ret-fail): ret-keep MUST stay active and NOT be deleted!
  panel.querySelector('input[placeholder="e.g. PAT001"]').value = 'PAT001';
  const searchBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Search PACS');
  const loadBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Load from PACS');
  const checkBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Check delivery status');
  searchBtn.click();
  await new Promise(r => setTimeout(r, 30));
  loadBtn.click();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(panel.activeRetrieval?.retrievalId, 'ret-keep');

  loadBtn.click();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(panel.activeRetrieval?.retrievalId, 'ret-keep', 'failed replacement must preserve existing retrieval');
  assert.deepEqual(deletedRetrievals, ['ret-fail'], 'only the failed uncommitted retrieval may be deleted');

  // 2. Unconditional POST /transfers recovery on lost response (without cancel), plus Check status button!
  const ctx = panel.activeRetrieval.sourceContext;
  const t1Data = Float32Array.from({ length: 4 * 4 * 2 }, (_, idx) => 1100 + idx);
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(createCalls.length, 2, 'must retry POST /transfers once with the same idempotency key even without cancel');
  assert.equal(createCalls[0].key, createCalls[1].key);
  assert.equal(panel.hasUnresolvedDelivery, true, 'double-dropped POST must preserve unresolved delivery state');
  assert.equal(checkBtn.hidden, false, 'Check delivery status button must appear for unresolved delivery');

  // Clicking Check delivery status recovers the transfer using the same idempotency key and settles accepted!
  createBehavior = 'recover';
  checkBtn.click();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(createCalls.length, 3);
  assert.equal(createCalls[2].key, createCalls[0].key);
  assert.equal(panel.activeDelivery?.state, 'accepted');
  assert.equal(panel.hasUnresolvedDelivery, false);
  assert.equal(checkBtn.hidden, true);

  // 3. Failed cancel click can be retried!
  createBehavior = 'cancel-retry';
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 20));
  await activeCancelFn(); // first attempt throws
  await activeCancelFn(); // second attempt MUST execute!
  assert.equal(cancelAttempts, 2, 'failed cancel must be repeatable');
  await new Promise(r => setTimeout(r, 90));

  // 4. clearSessionState() during POST /transfers: late POST neither restores activeDelivery nor clobbers new search!
  createBehavior = 'manual';
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 15));
  panel.clearSessionState();
  resolveSlowSearch = 'arm';
  searchBtn.click();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(panel.busy, true, 'new search must be busy');
  resolveManualCreate();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(panel.activeDelivery, null, 'late POST from old generation must not restore activeDelivery');
  assert.equal(panel.busy, true, 'old generation finally must not clear new search busy state');
  assert.equal(typeof activeCancelFn, 'function', 'old generation finally must not clear new search cancel handler');
  resolveSlowSearch();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(panel.busy, false);
});

test('nd-pacs-panel Round 3 recovery: 502+403/409 unresolved preservation, cancel across Check status, different-export block, discard confirmation, and no stray replay after reset', async () => {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const { document } = window;
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

  const sliceBytes = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.900.3.1', ipp: [0, 0, 0], instanceNumber: 1, rows: 4, cols: 4 }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.900.3.2', ipp: [0, 0, 1], instanceNumber: 2, rows: 4, cols: 4 }),
  ];
  const hashes = await Promise.all(sliceBytes.map(b => sha256Hex(b)));

  let exportIdNext = 'exp-a';
  let createCalls = 0;
  let createScript = [];
  let cancelIds = [];
  let deleteCalls = 0;
  let confirmCalls = 0;
  let confirmAnswer = false;
  window.confirm = () => { confirmCalls += 1; return confirmAnswer; };

  const client = {
    baseUrl: 'http://127.0.0.1:9999',
    token: 'tok-1',
    async pair() { return { token: 'tok-1', clientId: 'owner-1' }; },
    async disconnect() {},
    async info() {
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
        searchId: 's-r3',
        nodeId: 'lab',
        profileRevision: 'r1',
        studies: [{
          studyHandle: 'st-1',
          studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
          reviewMetadata: { patientId: 'PAT001', patientName: 'DOE^JANE', studyDate: '20260101', studyDescription: 'Brain' },
          series: [{ seriesId: 'ser-1', seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2', modality: 'MR', seriesDescription: 'MP2RAGE_UNI', instanceCount: 2 }],
        }],
      };
    },
    async dicomRetrieve() { return { retrievalId: 'ret-r3', transferId: 'tr-ret-r3', status: 'queued' }; },
    async dicomWatchTransfer(id, handlers) {
      const snap = id === 'tr-ret-r3'
        ? { transferId: id, state: 'ready', counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 } }
        : { transferId: id, state: cancelIds.includes(id) ? 'cancelled' : 'accepted', counts: { total: 2, accepted: 1, rejected: 0, unknown: 0 } };
      handlers.onState?.(snap);
      return snap;
    },
    async dicomRetrieval() {
      return {
        retrievalId: 'ret-r3',
        status: 'ready',
        expiresAt: '2099-01-01T00:00:00Z',
        manifest: {
          retrievalId: 'ret-r3',
          manifestDigest: 'md-r3',
          nodeId: 'lab',
          profileRevision: 'r1',
          destinationIdentity: 'lab',
          patientId: 'PAT001',
          issuerOfPatientId: 'HOSP',
          studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
          originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
          inputs: [{
            role: 'uni',
            seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2',
            expectedSopInstanceUids: ['1.2.826.0.1.3680043.10.900.3.1', '1.2.826.0.1.3680043.10.900.3.2'],
            objects: [
              { objectId: 'o0', sopInstanceUid: '1.2.826.0.1.3680043.10.900.3.1', sha256: hashes[0] },
              { objectId: 'o1', sopInstanceUid: '1.2.826.0.1.3680043.10.900.3.2', sha256: hashes[1] },
            ],
          }],
        },
      };
    },
    async dicomInstance(_rid, oid) {
      const idx = oid === 'o0' ? 0 : 1;
      return { async arrayBuffer() { return sliceBytes[idx].buffer.slice(sliceBytes[idx].byteOffset, sliceBytes[idx].byteOffset + sliceBytes[idx].byteLength); } };
    },
    async dicomDeleteRetrieval() { deleteCalls += 1; return { deleted: true }; },
    async dicomCreateExport() {
      return {
        exportId: exportIdNext,
        status: 'sealed',
        seriesInstanceUid: '2.25.222222222222222222222222222220001',
        slots: [
          { slot: 0, sopInstanceUid: '2.25.222222222222222222222222222220101' },
          { slot: 1, sopInstanceUid: '2.25.222222222222222222222222222220102' },
        ],
      };
    },
    async dicomSealExport() {
      return {
        exportId: exportIdNext,
        retrievalId: 'ret-r3',
        status: 'sealed',
        manifestDigest: `md-${exportIdNext}`,
        nodeId: 'lab',
        profileRevision: 'r1',
        seriesInstanceUid: '2.25.222222222222222222222222222220001',
        objectCount: 2,
        reviewMetadata: { patientId: 'PAT001', issuerOfPatientId: 'HOSP', patientName: 'DOE^JANE', patientBirthDate: '', patientSex: '', accessionNumber: '', studyInstanceUid: '1.2.826.0.1.3680043.10.200.1' },
        priorDeliveries: [],
      };
    },
    async dicomCreateTransfer() {
      createCalls += 1;
      const step = createScript.shift();
      return step ? step() : { transferId: `tr-${createCalls}`, state: 'queued', sequence: 1 };
    },
    async dicomCancelTransfer(id) {
      cancelIds.push(id);
      return { transferId: id, state: 'cancelled' };
    },
  };

  let activeCancelFn = null;
  const panel = createPacsPanel({
    id: 'testPacsR4',
    storageKey: 'test.pacs.r4',
    createClient: () => client,
    onCancelHandler: fn => { activeCancelFn = fn; },
  }, document);
  document.body.append(panel);
  panel.connection.address = 'http://127.0.0.1:9999';
  panel.connection.token = 'pair-code';
  await panel.connection.connect();

  panel.querySelector('input[placeholder="e.g. PAT001"]').value = 'PAT001';
  const searchBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Search PACS');
  const loadBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Load from PACS');
  const discardBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Discard staged copy');
  const checkBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Check delivery status');
  searchBtn.click();
  await new Promise(r => setTimeout(r, 25));
  loadBtn.click();
  await new Promise(r => setTimeout(r, 60));

  const ctx = panel.activeRetrieval.sourceContext;
  const t1Data = Float32Array.from({ length: 4 * 4 * 2 }, (_, idx) => 1100 + idx);

  // 1. First POST returns 502 (proxy timeout), replay returns 403 (revoked): MUST remain unresolved!
  const httpErr = status => Object.assign(new Error(`HTTP ${status}`), { status });
  createScript = [
    async () => { throw httpErr(502); },
    async () => { throw httpErr(403); },
  ];
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(createCalls, 2, '502 on first POST must trigger idempotent replay');
  assert.equal(panel.hasUnresolvedDelivery, true, '403 on replay after 502 must preserve unresolved state');
  assert.equal(checkBtn.hidden, false);

  // Sending a DIFFERENT export while unresolved must be blocked!
  exportIdNext = 'exp-b';
  await assert.rejects(
    panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' }),
    /earlier PACS delivery is still in progress or unresolved/i,
  );

  // Discarding while unresolved must prompt and respect cancellation!
  discardBtn.click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(confirmCalls, 1, 'discard while unresolved must confirm');
  assert.equal(deleteCalls, 0, 'declining discard confirmation must not delete retrieval');

  // 2. Click Check delivery status, click Stop BEFORE transferId arrives -> cancel must fire once ID arrives!
  let resolveCheckPost = null;
  createScript = [
    () => new Promise(resolve => {
      resolveCheckPost = () => resolve({ transferId: 'tr-check-cancel', state: 'queued', sequence: 1 });
    }),
  ];
  checkBtn.click();
  await new Promise(r => setTimeout(r, 15));
  await activeCancelFn();
  resolveCheckPost();
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(cancelIds, ['tr-check-cancel'], 'Stop during Check status recovery must cancel once transferId arrives');
  assert.equal(panel.activeDelivery?.state, 'cancelled');

  // 3. Stop during first POST + double drop -> Check status MUST still carry cancelRequested and cancel!
  exportIdNext = 'exp-c';
  cancelIds = [];
  let rejectFirstDrop = null;
  createScript = [
    () => new Promise((_res, rej) => { rejectFirstDrop = () => rej(new TypeError('Failed to fetch')); }),
    async () => { throw new TypeError('Failed to fetch'); },
    async () => ({ transferId: 'tr-carried-cancel', state: 'queued', sequence: 1 }),
  ];
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 15));
  await activeCancelFn();
  rejectFirstDrop();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(panel.hasUnresolvedDelivery, true);
  checkBtn.click();
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(cancelIds, ['tr-carried-cancel'], 'Check status must honor cancelRequested from original send');
  assert.equal(panel.activeDelivery?.state, 'cancelled');

  // 4. Reset during first POST (without cancel) -> must NOT send a second POST on network drop!
  exportIdNext = 'exp-d';
  const callsBeforeReset = createCalls;
  let rejectAfterReset = null;
  createScript = [
    () => new Promise((_res, rej) => { rejectAfterReset = () => rej(new TypeError('Failed to fetch')); }),
  ];
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 15));
  panel.clearSessionState();
  rejectAfterReset();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(createCalls, callsBeforeReset + 1, 'must not replay POST after session reset when no cancel was requested');
});

test('nd-pacs-panel Round 4: retry clears cancelRequested, Stop queues during retry ack, and 409 profile-changed is not stuck unresolved', async () => {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const { document } = window;
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

  const sliceBytes = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.950.3.1', ipp: [0, 0, 0], instanceNumber: 1, rows: 4, cols: 4 }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.950.3.2', ipp: [0, 0, 1], instanceNumber: 2, rows: 4, cols: 4 }),
  ];
  const hashes = await Promise.all(sliceBytes.map(b => sha256Hex(b)));

  const events = [];
  let watchStep = 0;
  let createScript = [];
  let retryScript = [];

  const client = {
    baseUrl: 'http://127.0.0.1:9999',
    token: 'tok-1',
    async pair() { return { token: 'tok-1', clientId: 'owner-1' }; },
    async disconnect() {},
    async info() {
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
    async dicomCreateExport() {
      return {
        exportId: 'exp-r4',
        status: 'sealed',
        seriesInstanceUid: '2.25.333333333333333333333333333330001',
        slots: [
          { slot: 0, sopInstanceUid: '2.25.333333333333333333333333333330101' },
          { slot: 1, sopInstanceUid: '2.25.333333333333333333333333333330102' },
        ],
      };
    },
    async dicomSealExport() {
      return {
        exportId: 'exp-r4',
        retrievalId: 'ret-r4',
        status: 'sealed',
        manifestDigest: 'md-exp-r4',
        nodeId: 'lab',
        profileRevision: 'r1',
        seriesInstanceUid: '2.25.333333333333333333333333333330001',
        objectCount: 2,
        reviewMetadata: { patientId: 'PAT001', issuerOfPatientId: 'HOSP', patientName: 'DOE^JANE', patientBirthDate: '', patientSex: '', accessionNumber: '', studyInstanceUid: '1.2.826.0.1.3680043.10.200.1' },
        priorDeliveries: [],
      };
    },
    async dicomCreateTransfer() {
      const fn = createScript.shift();
      return fn ? fn() : { transferId: 'tr-r4', state: 'queued', sequence: 1 };
    },
    async dicomRetryTransfer(id) {
      const fn = retryScript.shift();
      if (fn) await fn();
      events.push(`retry:${id}`);
      return { transferId: id, state: 'queued' };
    },
    async dicomCancelTransfer(id) {
      events.push(`cancel:${id}`);
      return { transferId: id, state: 'cancelled' };
    },
    async dicomWatchTransfer(id, handlers) {
      watchStep += 1;
      if (watchStep === 1) {
        // First send -> wait slightly so Stop fires, then settle cancelled.
        await new Promise(r => setTimeout(r, 30));
        const snap = { transferId: id, state: 'cancelled', counts: { total: 2, accepted: 1, rejected: 0, unknown: 0 } };
        handlers.onState?.(snap);
        return snap;
      }
      if (watchStep === 2) {
        // Retry -> reports sending, then drops!
        handlers.onState?.({ transferId: id, state: 'sending', counts: { total: 2, accepted: 1, rejected: 0, unknown: 0 } });
        throw new Error('SSE dropped');
      }
      if (watchStep === 3) {
        // Check status -> settles accepted (MUST NOT have received a cancel!).
        const snap = { transferId: id, state: 'accepted', counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 } };
        handlers.onState?.(snap);
        return snap;
      }
      const snap = { transferId: id, state: 'cancelled', counts: { total: 2, accepted: 1, rejected: 0, unknown: 0 } };
      handlers.onState?.(snap);
      return snap;
    },
  };

  let activeCancelFn = null;
  const panel = createPacsPanel({
    id: 'testPacsR5',
    storageKey: 'test.pacs.r5',
    createClient: () => client,
    onCancelHandler: fn => { activeCancelFn = fn; },
  }, document);
  document.body.append(panel);
  panel.connection.address = 'http://127.0.0.1:9999';
  panel.connection.token = 'pair-code';
  await panel.connection.connect();

  const ctx = await buildSourceContext({
    retrieval: {
      retrievalId: 'ret-r4',
      status: 'ready',
      expiresAt: '2099-01-01T00:00:00Z',
      manifest: {
        retrievalId: 'ret-r4',
        manifestDigest: 'md-r4',
        nodeId: 'lab',
        profileRevision: 'r1',
        destinationIdentity: 'lab',
        patientId: 'PAT001',
        issuerOfPatientId: 'HOSP',
        studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
        originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
        inputs: [{
          role: 'uni',
          seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2',
          expectedSopInstanceUids: ['1.2.826.0.1.3680043.10.950.3.1', '1.2.826.0.1.3680043.10.950.3.2'],
          objects: [
            { objectId: 'o0', sopInstanceUid: '1.2.826.0.1.3680043.10.950.3.1', sha256: hashes[0] },
            { objectId: 'o1', sopInstanceUid: '1.2.826.0.1.3680043.10.950.3.2', sha256: hashes[1] },
          ],
        }],
      },
    },
    roleSeriesBytes: { uni: sliceBytes },
  });
  const t1Data = Float32Array.from({ length: 4 * 4 * 2 }, (_, idx) => 1100 + idx);
  const retryBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Retry PACS delivery');
  const checkBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Check delivery status');

  // 1. First-attempt 409 profile-changed MUST NOT stick unresolved!
  createScript = [async () => { throw Object.assign(new Error('profile changed'), { status: 409, code: 'profile-changed' }); }];
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(panel.hasUnresolvedDelivery, false, '409 profile-changed on first POST creates no transfer');
  assert.equal(checkBtn.hidden, true);

  // 2. Stop -> cancelled -> Retry -> watch drop -> Check status MUST NOT resend cancel!
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 10));
  await activeCancelFn();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(panel.activeDelivery?.state, 'cancelled');
  assert.deepEqual(events, ['cancel:tr-r4']);

  retryBtn.click();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(panel.hasUnresolvedDelivery, true);
  assert.equal(checkBtn.hidden, false);

  checkBtn.click();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(panel.activeDelivery?.state, 'accepted');
  assert.deepEqual(events, ['cancel:tr-r4', 'retry:tr-r4'], 'Check after explicit retry must NOT resend old cancel');

  // 3. Stop clicked while retry POST is in flight queues until retry resolves, then cancels AFTER retry!
  panel.activeDelivery.state = 'partial';
  panel.activeDelivery.snapshot = { state: 'partial', counts: { total: 2, accepted: 1, rejected: 1, unknown: 0 } };
  retryBtn.hidden = false;
  events.length = 0;
  let resolveRetry = null;
  retryScript = [() => new Promise(r => { resolveRetry = r; })];
  retryBtn.click();
  await new Promise(r => setTimeout(r, 10));
  await activeCancelFn();
  assert.deepEqual(events, [], 'cancel must wait until retry ack completes');
  resolveRetry();
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(events, ['retry:tr-r4', 'cancel:tr-r4'], 'queued cancel must fire immediately AFTER retry ack');
});

test('nd-pacs-panel Round 5: retry stores snapshot before watch, handles lost retry responses with/without Stop, and keeps definite 4xx terminal', async () => {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const { document } = window;
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

  const sliceBytes = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.960.3.1', ipp: [0, 0, 0], instanceNumber: 1, rows: 4, cols: 4 }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.960.3.2', ipp: [0, 0, 1], instanceNumber: 2, rows: 4, cols: 4 }),
  ];
  const hashes = await Promise.all(sliceBytes.map(b => sha256Hex(b)));

  const events = [];
  let retryScript = [];
  let cancelScript = [];
  let watchScript = [];

  const client = {
    baseUrl: 'http://127.0.0.1:9999',
    token: 'tok-1',
    async pair() { return { token: 'tok-1', clientId: 'owner-1' }; },
    async disconnect() {},
    async info() {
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
    async dicomCreateExport() {
      return {
        exportId: 'exp-r5',
        status: 'sealed',
        seriesInstanceUid: '2.25.444444444444444444444444444440001',
        slots: [
          { slot: 0, sopInstanceUid: '2.25.444444444444444444444444444440101' },
          { slot: 1, sopInstanceUid: '2.25.444444444444444444444444444440102' },
        ],
      };
    },
    async dicomSealExport() {
      return {
        exportId: 'exp-r5',
        retrievalId: 'ret-r5',
        status: 'sealed',
        manifestDigest: 'md-exp-r5',
        nodeId: 'lab',
        profileRevision: 'r1',
        seriesInstanceUid: '2.25.444444444444444444444444444440001',
        objectCount: 2,
        reviewMetadata: { patientId: 'PAT001', issuerOfPatientId: 'HOSP', patientName: 'DOE^JANE', patientBirthDate: '', patientSex: '', accessionNumber: '', studyInstanceUid: '1.2.826.0.1.3680043.10.200.1' },
        priorDeliveries: [],
      };
    },
    async dicomCreateTransfer() {
      return { transferId: 'tr-r5', state: 'queued', sequence: 1 };
    },
    async dicomRetryTransfer(id) {
      events.push(`retry:${id}`);
      const fn = retryScript.shift();
      return fn ? fn(id) : { transferId: id, state: 'queued', counts: { total: 2, accepted: 1, rejected: 0, unknown: 0 } };
    },
    async dicomCancelTransfer(id) {
      events.push(`cancel:${id}`);
      const fn = cancelScript.shift();
      return fn ? fn(id) : { transferId: id, state: 'cancelled' };
    },
    async dicomWatchTransfer(id, handlers) {
      events.push(`watch:${id}`);
      const fn = watchScript.shift();
      if (fn) return fn(id, handlers);
      const snap = { transferId: id, state: 'partial', counts: { total: 2, accepted: 1, rejected: 1, unknown: 0 } };
      handlers.onState?.(snap);
      return snap;
    },
  };

  let activeCancelFn = null;
  const panel = createPacsPanel({
    id: 'testPacsR5Retry',
    storageKey: 'test.pacs.r5.retry',
    createClient: () => client,
    onCancelHandler: fn => { activeCancelFn = fn; },
  }, document);
  document.body.append(panel);
  panel.connection.address = 'http://127.0.0.1:9999';
  panel.connection.token = 'pair-code';
  await panel.connection.connect();

  const ctx = await buildSourceContext({
    retrieval: {
      retrievalId: 'ret-r5',
      status: 'ready',
      expiresAt: '2099-01-01T00:00:00Z',
      manifest: {
        retrievalId: 'ret-r5',
        manifestDigest: 'md-r5',
        nodeId: 'lab',
        profileRevision: 'r1',
        destinationIdentity: 'lab',
        patientId: 'PAT001',
        issuerOfPatientId: 'HOSP',
        studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
        originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
        inputs: [{
          role: 'uni',
          seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2',
          expectedSopInstanceUids: ['1.2.826.0.1.3680043.10.960.3.1', '1.2.826.0.1.3680043.10.960.3.2'],
          objects: [
            { objectId: 'o0', sopInstanceUid: '1.2.826.0.1.3680043.10.960.3.1', sha256: hashes[0] },
            { objectId: 'o1', sopInstanceUid: '1.2.826.0.1.3680043.10.960.3.2', sha256: hashes[1] },
          ],
        }],
      },
    },
    roleSeriesBytes: { uni: sliceBytes },
  });
  const t1Data = Float32Array.from({ length: 4 * 4 * 2 }, (_, idx) => 1100 + idx);
  const retryBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Retry PACS delivery');
  const checkBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Check delivery status');

  // Seed initial partial delivery.
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(panel.activeDelivery?.state, 'partial');
  assert.equal(retryBtn.hidden, false);
  assert.equal(checkBtn.hidden, true);

  // 1. Retry acks with state='queued', then watch drops BEFORE emitting any onState event.
  events.length = 0;
  retryScript = [async id => ({ transferId: id, state: 'queued', counts: { total: 2, accepted: 1, rejected: 0, unknown: 0 } })];
  watchScript = [async () => { throw new Error('watch dropped before first event'); }];
  retryBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(panel.activeDelivery?.state, 'queued', 'returned retry snapshot state must be stored before watch');
  assert.equal(panel.hasUnresolvedDelivery, true, 'active retry must stay unresolved when watch drops before first event');
  assert.equal(checkBtn.hidden, false, 'Check must be visible after pre-event watch drop');
  assert.equal(retryBtn.hidden, true, 'Retry must be hidden while delivery is unresolved');

  // Recover to partial via Check.
  watchScript = [async (id, handlers) => {
    const snap = { transferId: id, state: 'partial', counts: { total: 2, accepted: 1, rejected: 1, unknown: 0 } };
    handlers.onState?.(snap);
    return snap;
  }];
  checkBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(panel.activeDelivery?.state, 'partial');
  assert.equal(retryBtn.hidden, false);
  assert.equal(checkBtn.hidden, true);

  // 2. Lost retry response (502) WITHOUT Stop -> unresolved, Check visible, Retry hidden.
  events.length = 0;
  retryScript = [async () => { throw Object.assign(new Error('502 Bad Gateway'), { status: 502 }); }];
  retryBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(panel.activeDelivery?.state, 'unresolved');
  assert.equal(panel.hasUnresolvedDelivery, true);
  assert.equal(checkBtn.hidden, false);
  assert.equal(retryBtn.hidden, true);
  assert.deepEqual(events, ['retry:tr-r5']);

  // Recover back to partial.
  watchScript = [async (id, handlers) => {
    const snap = { transferId: id, state: 'partial', counts: { total: 2, accepted: 1, rejected: 1, unknown: 0 } };
    handlers.onState?.(snap);
    return snap;
  }];
  checkBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(panel.activeDelivery?.state, 'partial');

  // 3. Lost retry response (502) WITH queued Stop -> cancel sent against known transferId; Check watches without resending cancel!
  events.length = 0;
  let rejectRetry502 = null;
  retryScript = [() => new Promise((_res, rej) => {
    rejectRetry502 = () => rej(Object.assign(new Error('502 Bad Gateway'), { status: 502 }));
  })];
  retryBtn.click();
  await new Promise(r => setTimeout(r, 10));
  await activeCancelFn();
  rejectRetry502();
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(events, ['retry:tr-r5', 'cancel:tr-r5'], 'queued Stop must still cancel on ambiguous retry failure');
  assert.equal(panel.activeDelivery?.state, 'unresolved');
  assert.equal(panel.activeDelivery?.cancelRequested, false);
  assert.equal(panel.hasUnresolvedDelivery, true);
  assert.equal(checkBtn.hidden, false);
  assert.equal(retryBtn.hidden, true);

  watchScript = [async (id, handlers) => {
    const snap = { transferId: id, state: 'cancelled', counts: { total: 2, accepted: 1, rejected: 0, unknown: 0 } };
    handlers.onState?.(snap);
    return snap;
  }];
  checkBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(events, ['retry:tr-r5', 'cancel:tr-r5', 'watch:tr-r5'], 'Check after delivered cancel must not resend cancel');
  assert.equal(panel.activeDelivery?.state, 'cancelled');
  assert.equal(retryBtn.hidden, false);

  // 4. Lost retry response (network error) WITH queued Stop AND cancel also fails -> cancelRequested preserved so Check sends it!
  events.length = 0;
  let rejectRetryNet = null;
  retryScript = [() => new Promise((_res, rej) => {
    rejectRetryNet = () => rej(new TypeError('Failed to fetch'));
  })];
  cancelScript = [
    async () => { throw new TypeError('Failed to fetch'); },
    async id => ({ transferId: id, state: 'cancelled' }),
  ];
  retryBtn.click();
  await new Promise(r => setTimeout(r, 10));
  await activeCancelFn();
  rejectRetryNet();
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(events, ['retry:tr-r5', 'cancel:tr-r5']);
  assert.equal(panel.activeDelivery?.state, 'unresolved');
  assert.equal(panel.activeDelivery?.cancelRequested, true, 'failed cancel must keep cancelRequested for Check');
  assert.equal(checkBtn.hidden, false);

  watchScript = [async (id, handlers) => {
    const snap = { transferId: id, state: 'cancelled', counts: { total: 2, accepted: 1, rejected: 0, unknown: 0 } };
    handlers.onState?.(snap);
    return snap;
  }];
  checkBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(events, ['retry:tr-r5', 'cancel:tr-r5', 'cancel:tr-r5', 'watch:tr-r5'], 'Check must resend failed queued cancel');
  assert.equal(panel.activeDelivery?.state, 'cancelled');

  // 5. Definite 4xx refusal (403) keeps prior terminal state, hides Check, keeps Retry visible, and clears queued Stop.
  events.length = 0;
  let rejectRetry403 = null;
  retryScript = [() => new Promise((_res, rej) => {
    rejectRetry403 = () => rej(Object.assign(new Error('forbidden'), { status: 403, code: 'forbidden' }));
  })];
  retryBtn.click();
  await new Promise(r => setTimeout(r, 10));
  await activeCancelFn();
  rejectRetry403();
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(events, ['retry:tr-r5'], 'definite 4xx refusal must not send cancel');
  assert.equal(panel.activeDelivery?.state, 'cancelled', 'definite 4xx refusal must keep prior terminal state');
  assert.equal(panel.activeDelivery?.cancelRequested, false);
  assert.equal(panel.hasUnresolvedDelivery, false);
  assert.equal(checkBtn.hidden, true);
  assert.equal(retryBtn.hidden, false);

  // 6. 409 transfer-paused on retry stays unresolved with Check visible and Retry hidden.
  events.length = 0;
  retryScript = [async () => { throw Object.assign(new Error('paused'), { status: 409, code: 'transfer-paused' }); }];
  retryBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(panel.activeDelivery?.state, 'unresolved');
  assert.equal(panel.hasUnresolvedDelivery, true);
  assert.equal(checkBtn.hidden, false);
  assert.equal(retryBtn.hidden, true);
});

test('nd-pacs-panel renders read-back verification, coercion counts, escalation warning tone, and viewer confirmation', async () => {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const { document } = window;
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

  const sliceBytes = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.970.3.1', ipp: [0, 0, 0], instanceNumber: 1, rows: 4, cols: 4 }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.970.3.2', ipp: [0, 0, 1], instanceNumber: 2, rows: 4, cols: 4 }),
  ];
  const hashes = await Promise.all(sliceBytes.map(b => sha256Hex(b)));
  const snapshots = [
    {
      transferId: 'tr-v1',
      nodeId: 'lab',
      state: 'accepted',
      counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 },
      verification: {
        query: { expected: 2, found: 2, complete: true },
        readBack: { expected: 2, verified: 2, complete: true, coercions: [{ attribute: 'StationName' }], escalations: [] },
        viewer: { viewerProduct: 'Orthanc Stone Web Viewer', viewerVersion: '25.6.3', complete: true },
      },
    },
    {
      transferId: 'tr-v2',
      nodeId: 'lab',
      state: 'accepted',
      counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 },
      verification: {
        query: { expected: 2, found: 2, complete: true },
        readBack: { expected: 2, verified: 1, complete: false, retryable: false, coercions: [], escalations: [{ attribute: 'PixelData' }] },
        viewer: null,
      },
    },
    {
      transferId: 'tr-v2b',
      nodeId: 'lab',
      state: 'accepted',
      counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 },
      verification: {
        query: { expected: 2, found: 2, complete: true },
        readBack: { expected: 2, verified: 0, complete: false, retryable: true, coercions: [], escalations: [{ attribute: 'ReadBackRetrieve' }] },
        viewer: null,
      },
    },
    {
      transferId: 'tr-v3',
      nodeId: 'lab',
      state: 'accepted',
      counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 },
      verification: {
        query: { expected: 2, found: 2, complete: true },
        readBack: null,
        viewer: null,
      },
    },
    {
      transferId: 'tr-v3',
      nodeId: 'lab',
      state: 'accepted',
      counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 },
      verification: {
        query: { expected: 2, found: 2, complete: true },
        readBack: { expected: 2, verified: 2, complete: true, coercions: [], escalations: [] },
        viewer: null,
      },
    },
    {
      transferId: 'tr-v3',
      nodeId: 'lab',
      state: 'accepted',
      counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 },
      verification: {
        query: { expected: 2, found: 2, complete: true },
        readBack: { expected: 2, verified: 2, complete: true, coercions: [], escalations: [] },
        viewer: { viewerProduct: 'Orthanc Stone Web Viewer', viewerVersion: '25.6.3', complete: true },
      },
    },
  ];
  let idx = 0;
  let retryCalls = 0;
  const client = {
    baseUrl: 'http://127.0.0.1:9999',
    token: 'tok-1',
    async pair() { return { token: 'tok-1', clientId: 'owner-1' }; },
    async disconnect() {},
    async info() {
      return {
        service: 'neurodesk-compute',
        ownership: 'pairing',
        tools: [],
        dicom: {
          version: 1,
          nodes: [{ id: 'lab', profileRevision: 'r1', operations: ['search', 'retrieve', 'store'], outputFamilies: ['derivedMR'], verification: ['query', 'readBack', 'viewer'] }],
          limits: { ownerBytes: 1e8, maxInstances: 512, retentionSeconds: 3600, searchSeconds: 300 },
        },
      };
    },
    async dicomCreateExport() {
      return {
        exportId: `exp-v-${idx}`,
        status: 'sealed',
        seriesInstanceUid: '2.25.555555555555555555555555555550001',
        slots: [
          { slot: 0, sopInstanceUid: '2.25.555555555555555555555555555550101' },
          { slot: 1, sopInstanceUid: '2.25.555555555555555555555555555550102' },
        ],
      };
    },
    async dicomSealExport() {
      return {
        exportId: `exp-v-${idx}`,
        retrievalId: 'ret-v',
        status: 'sealed',
        manifestDigest: `md-v-${idx}`,
        nodeId: 'lab',
        profileRevision: 'r1',
        seriesInstanceUid: '2.25.555555555555555555555555555550001',
        objectCount: 2,
        reviewMetadata: { patientId: 'PAT001', issuerOfPatientId: 'HOSP', patientName: 'DOE^JANE', patientBirthDate: '', patientSex: '', accessionNumber: '', studyInstanceUid: '1.2.826.0.1.3680043.10.200.1' },
        priorDeliveries: [],
      };
    },
    async dicomCreateTransfer() { return { transferId: snapshots[idx].transferId, state: 'queued', sequence: 1 }; },
    async dicomRetryTransfer(id) {
      retryCalls += 1;
      return { transferId: id, state: 'queued', sequence: 2 };
    },
    async dicomWatchTransfer(_id, handlers) {
      const snap = snapshots[idx++];
      handlers.onState?.(snap);
      return snap;
    },
  };

  const panel = createPacsPanel({ id: 'testPacsVerify', storageKey: 'test.pacs.verify', createClient: () => client }, document);
  document.body.append(panel);
  panel.connection.address = 'http://127.0.0.1:9999';
  panel.connection.token = 'pair-code';
  await panel.connection.connect();

  const ctx = await buildSourceContext({
    retrieval: {
      retrievalId: 'ret-v',
      status: 'ready',
      expiresAt: '2099-01-01T00:00:00Z',
      manifest: {
        retrievalId: 'ret-v',
        manifestDigest: 'md-ret-v',
        nodeId: 'lab',
        profileRevision: 'r1',
        destinationIdentity: 'lab',
        patientId: 'PAT001',
        issuerOfPatientId: 'HOSP',
        studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
        originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
        inputs: [{
          role: 'uni',
          seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2',
          expectedSopInstanceUids: ['1.2.826.0.1.3680043.10.970.3.1', '1.2.826.0.1.3680043.10.970.3.2'],
          objects: [
            { objectId: 'o0', sopInstanceUid: '1.2.826.0.1.3680043.10.970.3.1', sha256: hashes[0] },
            { objectId: 'o1', sopInstanceUid: '1.2.826.0.1.3680043.10.970.3.2', sha256: hashes[1] },
          ],
        }],
      },
    },
    roleSeriesBytes: { uni: sliceBytes },
  });
  const t1Data = Float32Array.from({ length: 4 * 4 * 2 }, (_, i) => 1100 + i);

  // 1. Clean read-back with 1 permitted coercion + viewer confirmation -> success tone.
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 30));
  const msg1 = [...panel.querySelectorAll('.nd-message')].find(el => el.textContent.includes('PACS delivery accepted'));
  assert.ok(msg1, 'delivery status message should be rendered');
  assert.match(msg1.className, /\bsuccess\b/);
  assert.match(msg1.textContent, /read-back verified 2\/2 \(1 permitted coercion\)/);
  assert.match(msg1.textContent, /viewer confirmed \(Orthanc Stone Web Viewer 25\.6\.3\)/);

  // 2. Final read-back content escalation (retryable=false) -> warning tone, Verify read-back HIDDEN!
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 30));
  const msg2 = [...panel.querySelectorAll('.nd-message')].find(el => el.textContent.includes('read-back escalated'));
  assert.ok(msg2, 'escalated read-back status message should be rendered');
  assert.match(msg2.className, /\bwarning\b/, 'read-back escalation must use warning tone, not success');
  assert.match(msg2.textContent, /read-back escalated \(1 difference\)/);
  const retryBtnFinal = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Retry PACS delivery' || b.textContent === 'Verify read-back');
  assert.equal(retryBtnFinal.hidden, true, 'final content mismatch must keep Verify read-back hidden');

  // 2b. Transient read-back failure (retryable=true) -> warning tone AND Verify read-back VISIBLE!
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 30));
  const verifyBtnTransient = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Verify read-back');
  assert.ok(verifyBtnTransient && !verifyBtnTransient.hidden, 'transient read-back failure must show Verify read-back button');

  // 3. Accepted delivery with missing readBack (e.g. settled via record-slot-evidence) ->
  // MUST warn 'read-back not verified', offer 'Verify read-back', and allow refreshing viewer confirmation!
  await panel.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 30));
  const msg3 = [...panel.querySelectorAll('.nd-message')].find(el => el.textContent.includes('read-back not verified'));
  assert.ok(msg3, 'missing read-back status message must be rendered');
  assert.match(msg3.className, /\bwarning\b/, 'missing read-back must use warning tone');
  assert.match(msg3.textContent, /viewer confirmation pending/);
  const verifyBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Verify read-back');
  assert.ok(verifyBtn && !verifyBtn.hidden, 'Verify read-back button must be visible when readBack is missing');
  const checkBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Check delivery status');
  assert.ok(checkBtn && !checkBtn.hidden, 'Check delivery status must remain available while viewer confirmation is pending');

  verifyBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(retryCalls, 1, 'Verify read-back must invoke dicomRetryTransfer');
  assert.match(msg3.className, /\bsuccess\b/);
  assert.match(msg3.textContent, /read-back verified 2\/2/);
  assert.equal(verifyBtn.hidden, true);
  assert.equal(checkBtn.hidden, false, 'Check delivery status stays visible until viewer confirmation completes');

  checkBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.match(msg3.textContent, /viewer confirmed \(Orthanc Stone Web Viewer 25\.6\.3\)/);
  assert.equal(checkBtn.hidden, true, 'Check delivery status hides once viewer confirmation is complete');
});

test('Stage 4: DICOM SEG serializer preserves oblique/permuted masks bit-for-bit and detects 1-bit tampering', async () => {
  const c = Math.cos(Math.PI / 6);
  const s = Math.sin(Math.PI / 6);
  const iop = [c, s, 0, -s, c, 0];
  const ps = [1.5, 1.25]; // [rowSp, colSp]
  const dz = 2.0;
  const rows = 5;
  const cols = 7; // 5*7 = 35 bits per frame (not byte-aligned, tests cross-frame bit packing!)
  const sops = [
    '1.2.826.0.1.3680043.10.980.3.1',
    '1.2.826.0.1.3680043.10.980.3.2',
    '1.2.826.0.1.3680043.10.980.3.3',
  ];
  const rawSlices = sops.map((sopUid, k) => makeMrSlice({
    studyUid: '1.2.826.0.1.3680043.10.980.1',
    seriesUid: '1.2.826.0.1.3680043.10.980.2',
    sopUid,
    frameOfRef: '1.2.826.0.1.3680043.10.980.99',
    rows,
    cols,
    ipp: [10, -20, k * dz],
    iop,
    pixelSpacing: ps,
    sliceThickness: dz,
    instanceNumber: k + 1,
  }));
  const hashes = await Promise.all(rawSlices.map(b => sha256Hex(b)));
  const ctx = await buildSourceContext({
    retrieval: {
      retrievalId: 'ret-seg-1',
      status: 'ready',
      expiresAt: '2099-01-01T00:00:00Z',
      manifest: {
        retrievalId: 'ret-seg-1',
        manifestDigest: 'md-seg-1',
        nodeId: 'lab',
        profileRevision: 'r4',
        destinationIdentity: 'lab',
        patientId: 'PAT001',
        issuerOfPatientId: 'HOSP',
        studyInstanceUid: '1.2.826.0.1.3680043.10.980.1',
        originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
        inputs: [{
          role: 'image',
          seriesInstanceUid: '1.2.826.0.1.3680043.10.980.2',
          expectedSopInstanceUids: sops,
          objects: sops.map((u, idx) => ({ objectId: `o${idx}`, sopInstanceUid: u, sha256: hashes[idx] })),
        }],
      },
    },
    roleSeriesBytes: { image: rawSlices },
  });

  // Build a multi-segment label volume with reversed Z-axis to exercise affine plane remapping!
  const ref = ctx.roles.image;
  const origAff = ref.affine;
  const reversedZ = Float32Array.from([
    origAff[0], origAff[1], -origAff[2], origAff[3] + origAff[2] * 2,
    origAff[4], origAff[5], -origAff[6], origAff[7] + origAff[6] * 2,
    origAff[8], origAff[9], -origAff[10], origAff[11] + origAff[10] * 2,
    0, 0, 0, 1,
  ]);
  const labels = new Uint8Array(cols * rows * 3);
  // Slice k=0 in source = z=2 in reversedZ: label 1 at (col=1,row=1) and (col=6,row=4)
  labels[1 + cols * (1 + rows * 2)] = 1;
  labels[6 + cols * (4 + rows * 2)] = 1;
  // Slice k=2 in source = z=0 in reversedZ: label 1 at (col=0,row=0), label 2 at (col=3,row=2)
  labels[0 + cols * (0 + rows * 0)] = 1;
  labels[3 + cols * (2 + rows * 0)] = 2;

  const segments = [
    DEFAULT_BRAIN_SEGMENT,
    {
      segmentNumber: 2,
      labelValue: 2,
      label: 'Lesion',
      category: { codeValue: '49755003', codingSchemeDesignator: 'SCT', codeMeaning: 'Morphologically Altered Structure' },
      type: { codeValue: '52988006', codingSchemeDesignator: 'SCT', codeMeaning: 'Lesion' },
      algorithmType: 'AUTOMATIC',
      algorithmName: 'Neurodesk Test',
    },
  ];

  // Empty mask must throw.
  await assert.rejects(
    serializeDicomSeg({
      data: new Uint8Array(cols * rows * 3),
      dims: [cols, rows, 3],
      affine: reversedZ,
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      reservation: { seriesInstanceUid: '2.25.98000001', createdAt: '2026-12-16T00:00:00Z', slots: [{ slot: 0, sopInstanceUid: '2.25.98000002' }] },
      segments,
    }),
    /completely empty/i,
  );

  const digest1 = await computeSegResultDigest({ data: labels, dims: [cols, rows, 3], affine: reversedZ, segments });
  assert.equal(digest1.length, 64);

  const seg = await serializeDicomSeg({
    data: labels,
    dims: [cols, rows, 3],
    affine: reversedZ,
    sourceContext: ctx,
    spatialReferenceRole: 'image',
    reservation: { seriesInstanceUid: '2.25.98000010', createdAt: '2026-12-16T10:00:00Z', slots: [{ slot: 0, sopInstanceUid: '2.25.98000011' }] },
    segments,
    method: { app: 'brain-extraction', version: '0.6.20261216' },
  });
  assert.equal(seg.sopClassUid, SOP_SEG_STORAGE);
  assert.equal(seg.frameCount, 3); // 2 active slices for seg 1 + 1 active slice for seg 2
  assert.equal(seg.totalForegroundVoxels, 4);
  const voxVol = ps[0] * ps[1] * dz; // 1.5 * 1.25 * 2 = 3.75 mm^3
  assert.ok(Math.abs(seg.segments[0].volumeMm3 - 3 * voxVol) < 1e-6);
  assert.ok(Math.abs(seg.segments[1].volumeMm3 - 1 * voxVol) < 1e-6);

  // Read-back verification passes cleanly.
  const rb = verifyReadBackSeg({
    retrievedBytes: seg.slots[0].bytes,
    expectedData: labels,
    dims: [cols, rows, 3],
    affine: reversedZ,
    sourceContext: ctx,
    spatialReferenceRole: 'image',
    segments,
    expectedSeriesUid: seg.seriesInstanceUid,
    expectedSopUid: seg.sopInstanceUid,
  });
  assert.equal(rb.frameCount, 3);
  assert.equal(rb.totalForegroundVoxels, 4);

  // Flipping 1 bit in the serialized PixelData is caught immediately!
  const tampered = new Uint8Array(seg.slots[0].bytes);
  tampered[tampered.length - 2] ^= 0x01;
  assert.throws(
    () => verifyReadBackSeg({
      retrievedBytes: tampered,
      expectedData: labels,
      dims: [cols, rows, 3],
      affine: reversedZ,
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      segments,
      expectedSeriesUid: seg.seriesInstanceUid,
      expectedSopUid: seg.sopInstanceUid,
    }),
    /pixel bit mismatch|padding/i,
  );

  // TID 1500 SR referencing companion SEG (both Comprehensive SR and Enhanced SR).
  const vols = computeSegmentVolumes({ data: labels, dims: [cols, rows, 3], affine: reversedZ, segments });
  const measurementGroups = vols.segments.map(sv => ({
    trackingId: sv.label,
    finding: sv.type,
    findingSite: sv.anatomicRegion || undefined,
    referencedSegmentNumber: sv.segmentNumber,
    measurements: [
      { quantity: SR_CODE_VOLUME, value: sv.volumeMm3, unit: SR_UNIT_MM3 },
      { quantity: SR_CODE_VOLUME, value: sv.volumeCm3, unit: SR_UNIT_CM3 },
    ],
  }));
  const srDigest = await computeSrResultDigest({
    measurementGroups,
    method: { app: 'brain-extraction', version: '0.6.20261216', algorithmName: 'BET' },
    referencedSeg: { seriesInstanceUid: seg.seriesInstanceUid, sopInstanceUid: seg.sopInstanceUid },
  });
  assert.equal(srDigest.length, 64);

  for (const sopClassUid of [SOP_COMPREHENSIVE_SR_STORAGE, SOP_ENHANCED_SR_STORAGE]) {
    const sr = await serializeMeasurementSr({
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      reservation: { seriesInstanceUid: '2.25.98000020', createdAt: '2026-12-16T10:05:00Z', slots: [{ slot: 0, sopInstanceUid: '2.25.98000021' }] },
      measurementGroups,
      referencedSeg: { seriesInstanceUid: seg.seriesInstanceUid, sopInstanceUid: seg.sopInstanceUid },
      method: { app: 'brain-extraction', version: '0.6.20261216', algorithmName: 'BET', parameters: 'threshold=0.5' },
      sopClassUid,
    });
    assert.equal(sr.sopClassUid, sopClassUid);
    assert.equal(sr.measurementCount, 4);
    assert.equal(sr.evidenceCount, 4); // 3 MR slices + 1 companion SEG
    const parsedSr = parseDicomInstance(sr.slots[0].bytes);
    assert.equal(parsedSr.modality, 'SR');
    assert.equal(parsedSr.completionFlag, 'COMPLETE');

    const flatExpected = measurementGroups.flatMap(g => g.measurements);
    const srRb = verifyReadBackSr({
      retrievedBytes: sr.slots[0].bytes,
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      expectedMeasurements: flatExpected,
      referencedSeg: { seriesInstanceUid: seg.seriesInstanceUid, sopInstanceUid: seg.sopInstanceUid },
      expectedSopClassUid: sopClassUid,
      expectedSeriesUid: sr.seriesInstanceUid,
      expectedSopUid: sr.sopInstanceUid,
    });
    assert.equal(srRb.measurementCount, 4);

    // Expecting a wrong measurement value fails verifySerializedSr!
    const wrongExpected = flatExpected.map((m, i) => (i === 0 ? { ...m, value: m.value + 5 } : m));
    assert.throws(
      () => verifySerializedSr({
        bytes: sr.slots[0].bytes,
        expectedMeta: {
          sopClassUid,
          seriesInstanceUid: sr.seriesInstanceUid,
          sopInstanceUid: sr.sopInstanceUid,
          studyInstanceUid: ctx.studyInstanceUid,
          patientId: ctx.patientId,
          issuerOfPatientId: ctx.issuerOfPatientId,
          originalAttributes: ctx.originalAttributes,
          referencedSegSopUid: seg.sopInstanceUid,
        },
        expectedMeasurements: wrongExpected,
        expectedEvidenceUids: [...sops, seg.sopInstanceUid],
      }),
      /NumericValue/i,
    );
  }
});

test('Stage 4: nd-pacs-panel gates SEG and SR strictly by declared node outputFamilies', async () => {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const { document } = window;
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

  const sliceBytes = [
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.990.3.1', ipp: [0, 0, 0], instanceNumber: 1, rows: 4, cols: 4 }),
    makeMrSlice({ sopUid: '1.2.826.0.1.3680043.10.990.3.2', ipp: [0, 0, 1], instanceNumber: 2, rows: 4, cols: 4 }),
  ];
  const hashes = await Promise.all(sliceBytes.map(b => sha256Hex(b)));

  let allowedFamilies = ['derivedMR'];
  const uploadedFamilies = [];
  const createSpecs = [];
  let exportSeq = 0;

  const fakeClient = {
    baseUrl: 'http://127.0.0.1:9999',
    token: 'tok-stage4',
    async pair() { return { token: 'tok-stage4', clientId: 'owner-s4' }; },
    async disconnect() {},
    async info() {
      return {
        service: 'neurodesk-compute',
        ownership: 'pairing',
        tools: [],
        dicom: {
          version: 1,
          nodes: [{
            id: 'hospital',
            profileRevision: 'r4',
            operations: ['search', 'retrieve', 'store'],
            outputFamilies: [...allowedFamilies],
            verification: ['query', 'readBack'],
          }],
          limits: { ownerBytes: 1e8, maxInstances: 512, retentionSeconds: 3600, searchSeconds: 300 },
        },
      };
    },
    async dicomCreateExport(spec) {
      createSpecs.push(spec);
      exportSeq += 1;
      return {
        exportId: `exp-s4-${exportSeq}`,
        retrievalId: spec.retrievalId,
        nodeId: spec.nodeId,
        profileRevision: spec.profileRevision,
        family: spec.family,
        status: 'staging',
        seriesInstanceUid: `2.25.9900000${exportSeq}1`,
        slots: [{ slot: 0, sopInstanceUid: `2.25.9900000${exportSeq}2` }],
        createdAt: '2026-12-16T11:00:00Z',
      };
    },
    async dicomUploadExportObject(exportId, slot, bytes) {
      const parsed = parseDicomInstance(bytes);
      uploadedFamilies.push({ exportId, slot, modality: parsed.modality, sopClassUid: parsed.sopClassUid });
      return { exportId, slot, bytes: bytes.length, sha256: await sha256Hex(bytes), sopInstanceUid: parsed.sopInstanceUid };
    },
    async dicomSealExport(exportId) {
      const idx = createSpecs.length - 1;
      const spec = createSpecs[idx];
      return {
        exportId,
        retrievalId: spec.retrievalId,
        status: 'sealed',
        manifestDigest: `md-${exportId}`,
        nodeId: spec.nodeId,
        profileRevision: spec.profileRevision,
        family: spec.family,
        seriesInstanceUid: `2.25.9900000${exportSeq}1`,
        objectCount: 1,
        reviewMetadata: { patientId: 'PAT001', patientName: 'DOE^JANE', studyInstanceUid: '1.2.826.0.1.3680043.10.200.1' },
        priorDeliveries: [],
      };
    },
    async dicomCreateTransfer(spec) {
      return { transferId: `tx-${spec.exportId}`, state: 'queued', counts: { total: 1, accepted: 0 } };
    },
    async dicomWatchTransfer(transferId, { onState }) {
      const done = {
        transferId,
        nodeId: 'hospital',
        state: 'accepted',
        counts: { total: 1, accepted: 1, rejected: 0, unknown: 0 },
        verification: {
          query: { expected: 1, found: 1 },
          readBack: { expected: 1, verified: 1, complete: true, coercions: [], escalations: [] },
        },
      };
      onState?.(done);
      return done;
    },
  };

  const panel = createPacsPanel({
    id: 'stage4Panel',
    roles: [{ id: 'image', label: 'MR image' }],
    createClient: () => fakeClient,
  }, document);
  document.body.append(panel);
  panel.connection.dispatchEvent(new window.CustomEvent('nd-compute-change', {
    detail: { client: fakeClient, info: await fakeClient.info() },
  }));

  const ctx = await buildSourceContext({
    retrieval: {
      retrievalId: 'ret-s4',
      status: 'ready',
      expiresAt: '2099-01-01T00:00:00Z',
      manifest: {
        retrievalId: 'ret-s4',
        manifestDigest: 'md-s4',
        nodeId: 'hospital',
        profileRevision: 'r4',
        destinationIdentity: 'hospital',
        patientId: 'PAT001',
        issuerOfPatientId: 'HOSP',
        studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
        originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
        inputs: [{
          role: 'image',
          seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2',
          expectedSopInstanceUids: ['1.2.826.0.1.3680043.10.990.3.1', '1.2.826.0.1.3680043.10.990.3.2'],
          objects: [
            { objectId: 'o0', sopInstanceUid: '1.2.826.0.1.3680043.10.990.3.1', sha256: hashes[0] },
            { objectId: 'o1', sopInstanceUid: '1.2.826.0.1.3680043.10.990.3.2', sha256: hashes[1] },
          ],
        }],
      },
    },
    roleSeriesBytes: { image: sliceBytes },
  });

  const mask = new Uint8Array(4 * 4 * 2);
  mask[5] = 1;
  mask[21] = 1;

  // On a derivedMR-only node, SEG and SR MUST both be refused!
  assert.equal(panel.canSendToNode('hospital', 'derivedMR'), true);
  assert.equal(panel.canSendToNode('hospital', 'seg'), false);
  assert.equal(panel.canSendToNode('hospital', 'sr'), false);
  await assert.rejects(
    panel.openSendSegReview({ data: mask, dims: [4, 4, 2], affine: ctx.roles.image.affine, sourceContext: ctx, spatialReferenceRole: 'image' }),
    /not authorized for seg store/i,
  );
  await assert.rejects(
    panel.openSendSrReview({
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      measurementGroups: [{ trackingId: 'Brain', measurements: [{ quantity: SR_CODE_VOLUME, value: 2, unit: SR_UNIT_MM3 }] }],
    }),
    /not authorized for sr store/i,
  );

  // Refresh permissions with seg + sr enabled -> both work and link cleanly!
  allowedFamilies = ['derivedMR', 'seg', 'sr'];
  await panel.refreshCapabilities();
  assert.equal(panel.canSendToNode('hospital', 'seg'), true);
  assert.equal(panel.canSendToNode('hospital', 'sr'), true);

  const segPrep = await panel.openSendSegReview({
    data: mask,
    dims: [4, 4, 2],
    affine: ctx.roles.image.affine,
    sourceContext: ctx,
    spatialReferenceRole: 'image',
  });
  assert.equal(uploadedFamilies[0].modality, 'SEG');
  assert.equal(uploadedFamilies[0].sopClassUid, SOP_SEG_STORAGE);
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 30));

  await panel.openSendSrReview({
    sourceContext: ctx,
    spatialReferenceRole: 'image',
    referencedSeg: { seriesInstanceUid: segPrep.serialized.seriesInstanceUid, sopInstanceUid: segPrep.serialized.sopInstanceUid },
    referencedExportId: segPrep.sealed.exportId,
    measurementGroups: [{
      trackingId: 'Brain',
      finding: DEFAULT_BRAIN_SEGMENT.type,
      referencedSegmentNumber: 1,
      measurements: [{ quantity: SR_CODE_VOLUME, value: segPrep.serialized.segments[0].volumeMm3, unit: SR_UNIT_MM3 }],
    }],
  });
  assert.equal(uploadedFamilies[1].modality, 'SR');
  assert.equal(uploadedFamilies[1].sopClassUid, SOP_COMPREHENSIVE_SR_STORAGE);
  assert.equal(createSpecs[1].mapping.referencedExportId, segPrep.sealed.exportId);
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await new Promise(r => setTimeout(r, 30));
  const msg = [...panel.querySelectorAll('.nd-message')].find(el => el.textContent.includes('PACS delivery accepted'));
  assert.ok(msg && /\bsuccess\b/.test(msg.className));
});

test('Stage 4 Round 1 regressions: Type 1 dates, custom match volumes, >16-char codes, UTF-8 charset, SEG interop, SR TID 1500 relationships, digest precision, read-back strictness, and Enhanced-SR negotiation', async () => {
  const slice0 = makeMrSlice({
    sopUid: '1.2.826.0.1.3680043.10.995.3.1',
    instanceNumber: 1,
    rows: 4,
    cols: 4,
    ipp: [0, 0, 0],
    pixelFill: 500,
  });
  const slice1 = makeMrSlice({
    sopUid: '1.2.826.0.1.3680043.10.995.3.2',
    instanceNumber: 2,
    rows: 4,
    cols: 4,
    ipp: [0, 0, 1],
    pixelFill: 600,
  });
  const slice2 = makeMrSlice({
    sopUid: '1.2.826.0.1.3680043.10.995.3.3',
    instanceNumber: 3,
    rows: 4,
    cols: 4,
    ipp: [0, 0, 2],
    pixelFill: 700,
  });
  const slices = [slice0, slice1, slice2];
  const hashes = await Promise.all(slices.map(b => sha256Hex(b)));
  const ctx = await buildSourceContext({
    retrieval: {
      retrievalId: 'ret-r1-reg',
      status: 'ready',
      expiresAt: '2099-01-01T00:00:00Z',
      manifest: {
        retrievalId: 'ret-r1-reg',
        manifestDigest: 'md-r1-reg',
        nodeId: 'enh-only',
        profileRevision: 'r4',
        destinationIdentity: 'enh-only',
        patientId: 'PAT001',
        issuerOfPatientId: 'HOSP',
        studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
        originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
        inputs: [{
          role: 'image',
          seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2',
          expectedSopInstanceUids: [
            '1.2.826.0.1.3680043.10.995.3.1',
            '1.2.826.0.1.3680043.10.995.3.2',
            '1.2.826.0.1.3680043.10.995.3.3',
          ],
          objects: slices.map((_, idx) => ({
            objectId: `o${idx}`,
            sopInstanceUid: `1.2.826.0.1.3680043.10.995.3.${idx + 1}`,
            sha256: hashes[idx],
          })),
        }],
      },
    },
    roleSeriesBytes: { image: slices },
  });

  // Mask has empty slice 0 and foreground on slices 1 & 2 (2 voxels with value 1).
  const mask = new Uint8Array(4 * 4 * 3);
  mask[16 + 5] = 1;
  mask[32 + 6] = 1;
  const affine = ctx.roles.image.affine;

  // 1. Missing reservation.createdAt / contentDate MUST throw on both SEG and SR!
  await assert.rejects(
    serializeDicomSeg({
      data: mask,
      dims: [4, 4, 3],
      affine,
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      reservation: { seriesInstanceUid: '2.25.88001', slots: [{ slot: 0, sopInstanceUid: '2.25.88002' }] },
      segments: [DEFAULT_BRAIN_SEGMENT],
    }),
    /ContentDate/i,
  );
  await assert.rejects(
    serializeMeasurementSr({
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      reservation: { seriesInstanceUid: '2.25.88003', slots: [{ slot: 0, sopInstanceUid: '2.25.88004' }] },
      measurementGroups: [{ trackingId: 'Brain', measurements: [{ quantity: SR_CODE_VOLUME, value: 2, unit: SR_UNIT_MM3 }] }],
    }),
    /ContentDate/i,
  );

  // 2. Codes > 16 chars MUST throw instead of silently truncating!
  await assert.rejects(
    serializeDicomSeg({
      data: mask,
      dims: [4, 4, 3],
      affine,
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      reservation: { seriesInstanceUid: '2.25.88011', slots: [{ slot: 0, sopInstanceUid: '2.25.88012' }], createdAt: '2026-12-16T12:00:00Z' },
      segments: [{
        ...DEFAULT_BRAIN_SEGMENT,
        anatomicRegion: { codeValue: '123456789012345678', codingSchemeDesignator: 'SCT', codeMeaning: 'TooLong' },
      }],
    }),
    /1–16 characters/,
  );
  await assert.rejects(
    serializeMeasurementSr({
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      reservation: { seriesInstanceUid: '2.25.88013', slots: [{ slot: 0, sopInstanceUid: '2.25.88014' }], createdAt: '2026-12-16T12:00:00Z' },
      measurementGroups: [{
        trackingId: 'Brain',
        finding: { codeValue: '123456789012345678', codingSchemeDesignator: 'SCT', codeMeaning: 'TooLong' },
        measurements: [{ quantity: SR_CODE_VOLUME, value: 2, unit: SR_UNIT_MM3 }],
      }],
    }),
    /1–16 characters/,
  );

  // 3. Custom match predicate, empty leading plane renumbering, unique DimensionOrganizationUID,
  //    SpatialLocationsPreserved=YES, and non-ASCII anatomicRegion + trackingId -> ISO_IR 192!
  const predSeg = {
    ...DEFAULT_BRAIN_SEGMENT,
    labelValue: 9,
    match: v => v === 1,
    trackingId: 'Bräin-Trk',
    anatomicRegion: { codeValue: '12738006', codingSchemeDesignator: 'SCT', codeMeaning: 'Bräin' },
  };
  const segA = await serializeDicomSeg({
    data: mask,
    dims: [4, 4, 3],
    affine,
    sourceContext: ctx,
    spatialReferenceRole: 'image',
    reservation: { seriesInstanceUid: '2.25.88021', slots: [{ slot: 0, sopInstanceUid: '2.25.88022' }], createdAt: '2026-12-16T12:00:00Z' },
    segments: [predSeg],
  });
  const segB = await serializeDicomSeg({
    data: mask,
    dims: [4, 4, 3],
    affine,
    sourceContext: ctx,
    spatialReferenceRole: 'image',
    reservation: { seriesInstanceUid: '2.25.88023', slots: [{ slot: 0, sopInstanceUid: '2.25.88024' }], createdAt: '2026-12-16T12:00:00Z' },
    segments: [predSeg],
  });
  assert.equal(segA.totalForegroundVoxels, 2);
  assert.equal(segA.segments[0].voxelCount, 2, 'custom match predicate must report exact encoded voxel count');
  assert.equal(segA.frameCount, 2);
  const decSegA = parseDicomInstance(segA.slots[0].bytes);
  const decSegB = parseDicomInstance(segB.slots[0].bytes);
  assert.equal(decSegA.specificCharacterSet, 'ISO_IR 192', 'non-ASCII anatomicRegion/trackingId must set ISO_IR 192');
  const dimUidA = new TextDecoder().decode(decSegA.sequences.get('0020,9221')[0].get('0020,9164').raw).replace(/\0+$/, '');
  const dimUidB = new TextDecoder().decode(decSegB.sequences.get('0020,9221')[0].get('0020,9164').raw).replace(/\0+$/, '');
  assert.notEqual(dimUidA, dimUidB, 'DimensionOrganizationUID must be unique per SEG object');

  // verifyReadBackSeg must reject altered algorithmType!
  assert.throws(
    () => verifyReadBackSeg({
      retrievedBytes: segA.slots[0].bytes,
      expectedData: mask,
      dims: [4, 4, 3],
      affine,
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      segments: [{ ...predSeg, algorithmType: 'MANUAL' }],
    }),
    /SegmentAlgorithmType/,
  );

  // 4. SR digest distinguishes 0.1234561 vs 0.1234562 and distinct trackingUids!
  const d1 = await computeSrResultDigest({
    measurementGroups: [{ trackingId: 'B', trackingUid: '2.25.1', measurements: [{ quantity: SR_CODE_VOLUME, value: 0.1234561, unit: SR_UNIT_MM3 }] }],
  });
  const d2 = await computeSrResultDigest({
    measurementGroups: [{ trackingId: 'B', trackingUid: '2.25.1', measurements: [{ quantity: SR_CODE_VOLUME, value: 0.1234562, unit: SR_UNIT_MM3 }] }],
  });
  const d3 = await computeSrResultDigest({
    measurementGroups: [{ trackingId: 'B', trackingUid: '2.25.2', measurements: [{ quantity: SR_CODE_VOLUME, value: 0.1234561, unit: SR_UNIT_MM3 }] }],
  });
  assert.notEqual(d1, d2, 'SR digest must not collapse measurements differing at 7th decimal');
  assert.notEqual(d1, d3, 'SR digest must distinguish explicit trackingUid');

  // 5. Standalone SR (no SEG) omits 121232, sets ISO_IR 192 for non-ASCII measurementMethod,
  //    and verifyReadBackSr rejects altered Tracking Identifier / Algorithm Name / Finding!
  const srGroups = [{
    trackingId: 'Brain',
    finding: DEFAULT_BRAIN_SEGMENT.type,
    findingSite: DEFAULT_BRAIN_SEGMENT.anatomicRegion,
    measurements: [{
      quantity: SR_CODE_VOLUME,
      value: 2.0,
      unit: SR_UNIT_MM3,
      measurementMethod: { codeValue: '126030', codingSchemeDesignator: 'DCM', codeMeaning: 'Vöxel sum' },
    }],
  }];
  const standaloneSr = await serializeMeasurementSr({
    sourceContext: ctx,
    spatialReferenceRole: 'image',
    reservation: { seriesInstanceUid: '2.25.88031', slots: [{ slot: 0, sopInstanceUid: '2.25.88032' }], createdAt: '2026-12-16T12:00:00Z' },
    measurementGroups: srGroups,
    method: { app: 'brain-extraction', version: '0.6', algorithmName: 'BET' },
  });
  const decSr = parseDicomInstance(standaloneSr.slots[0].bytes);
  assert.equal(decSr.specificCharacterSet, 'ISO_IR 192', 'non-ASCII measurementMethod must set ISO_IR 192');
  assert.throws(
    () => verifyReadBackSr({
      retrievedBytes: standaloneSr.slots[0].bytes,
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      expectedGroups: [{ ...srGroups[0], trackingId: 'Tampered' }],
      expectedMethod: { app: 'brain-extraction', version: '0.6', algorithmName: 'BET' },
    }),
    /Tracking Identifier/,
  );
  assert.throws(
    () => verifyReadBackSr({
      retrievedBytes: standaloneSr.slots[0].bytes,
      sourceContext: ctx,
      spatialReferenceRole: 'image',
      expectedGroups: srGroups,
      expectedMethod: { app: 'brain-extraction', version: '0.6', algorithmName: 'OTHER' },
    }),
    /Algorithm Name/,
  );

  // 6. Enhanced-SR-only node auto-negotiates SOP_ENHANCED_SR_STORAGE (.88.22) via nd-pacs-panel!
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const { window } = dom;
  const { document } = window;
  const uploadedClasses = [];
  const enhClient = {
    async info() {
      return {
        version: 1,
        ownership: 'pairing',
        dicom: {
          version: 1,
          nodes: [{
            id: 'enh-only',
            profileRevision: 'r4',
            operations: ['search', 'retrieve', 'store'],
            outputFamilies: ['sr'],
            acceptedSopClasses: [SOP_ENHANCED_SR_STORAGE],
            verification: ['query', 'readBack'],
          }],
        },
      };
    },
    async dicomCreateExport(spec) {
      return {
        exportId: 'exp-enh-1',
        retrievalId: spec.retrievalId,
        nodeId: spec.nodeId,
        profileRevision: spec.profileRevision,
        family: spec.family,
        status: 'staging',
        seriesInstanceUid: '2.25.88091',
        slots: [{ slot: 0, sopInstanceUid: '2.25.88092' }],
        createdAt: '2026-12-16T12:00:00Z',
      };
    },
    async dicomUploadExportObject(_id, _slot, bytes) {
      const p = parseDicomInstance(bytes);
      uploadedClasses.push(p.sopClassUid);
      return { bytes: bytes.length, sha256: await sha256Hex(bytes), sopInstanceUid: p.sopInstanceUid };
    },
    async dicomSealExport() {
      return {
        exportId: 'exp-enh-1',
        status: 'sealed',
        manifestDigest: 'md-enh-1',
        nodeId: 'enh-only',
        profileRevision: 'r4',
        family: 'sr',
        seriesInstanceUid: '2.25.88091',
        objectCount: 1,
        reviewMetadata: { patientId: 'PAT-R1', patientName: 'DOE^JANE', studyInstanceUid: '1.2.826.0.1.3680043.10.200.1' },
        priorDeliveries: [],
      };
    },
  };
  const panel = createPacsPanel({ id: 'enhSrPanel', roles: [{ id: 'image', label: 'MR' }], createClient: () => enhClient }, document);
  document.body.append(panel);
  panel.connection.dispatchEvent(new window.CustomEvent('nd-compute-change', {
    detail: { client: enhClient, info: await enhClient.info() },
  }));
  await panel.openSendSrReview({
    sourceContext: ctx,
    spatialReferenceRole: 'image',
    measurementGroups: [{ trackingId: 'Brain', measurements: [{ quantity: SR_CODE_VOLUME, value: 2, unit: SR_UNIT_MM3 }] }],
  });
  assert.deepEqual(uploadedClasses, [SOP_ENHANCED_SR_STORAGE], 'Enhanced-SR-only node must auto-select SOP_ENHANCED_SR_STORAGE');

  // 7. Impossible calendar dates & clock times MUST be rejected by both SEG and SR exporters!
  for (const [badDate, badTime] of [['20261340', '120000'], ['20260230', '120000'], ['20261216', '250000'], ['20261216', '236100']]) {
    await assert.rejects(
      serializeDicomSeg({
        data: mask,
        dims: [4, 4, 3],
        affine,
        sourceContext: ctx,
        spatialReferenceRole: 'image',
        reservation: { seriesInstanceUid: '2.25.88101', slots: [{ slot: 0, sopInstanceUid: '2.25.88102' }] },
        segments: [DEFAULT_BRAIN_SEGMENT],
        contentDate: badDate,
        contentTime: badTime,
      }),
      /ContentDate|ContentTime/i,
    );
    await assert.rejects(
      serializeMeasurementSr({
        sourceContext: ctx,
        spatialReferenceRole: 'image',
        reservation: { seriesInstanceUid: '2.25.88103', slots: [{ slot: 0, sopInstanceUid: '2.25.88104' }] },
        measurementGroups: [{ trackingId: 'Brain', measurements: [{ quantity: SR_CODE_VOLUME, value: 2, unit: SR_UNIT_MM3 }] }],
        contentDate: badDate,
        contentTime: badTime,
      }),
      /ContentDate|ContentTime/i,
    );
  }

  // 8. Trailing space in algorithmParams and 64th-char space in algorithmName trim cleanly without self-check failure!
  const spacedAlg = `${'A'.repeat(63)} B`;
  const trimmedSeg = await serializeDicomSeg({
    data: mask,
    dims: [4, 4, 3],
    affine,
    sourceContext: ctx,
    spatialReferenceRole: 'image',
    reservation: { seriesInstanceUid: '2.25.88111', slots: [{ slot: 0, sopInstanceUid: '2.25.88112' }], createdAt: '2026-12-16T12:00:00Z' },
    segments: [{ ...DEFAULT_BRAIN_SEGMENT, algorithmName: spacedAlg }],
  });
  assert.equal(trimmedSeg.frameCount, 2);
  const trimmedSr = await serializeMeasurementSr({
    sourceContext: ctx,
    spatialReferenceRole: 'image',
    reservation: { seriesInstanceUid: '2.25.88113', slots: [{ slot: 0, sopInstanceUid: '2.25.88114' }], createdAt: '2026-12-16T12:00:00Z' },
    measurementGroups: [{ trackingId: 'Brain', measurements: [{ quantity: SR_CODE_VOLUME, value: 2, unit: SR_UNIT_MM3 }] }],
    method: { app: 'brain-extraction', version: '0.6', algorithmName: spacedAlg, parameters: 't=0.5 ' },
  });
  assert.equal(trimmedSr.measurementCount, 1);

  // 9. Refused onRetrieved (throwing before changing study) preserves activeRetrieval and MUST NOT call onDiscarded!
  let discardCount = 0;
  let refuseNext = false;
  const refuseClient = {
    async info() {
      return {
        version: 1,
        ownership: 'pairing',
        dicom: {
          version: 1,
          nodes: [{ id: 'n1', profileRevision: 'r1', operations: ['search', 'retrieve'], outputFamilies: [] }],
        },
      };
    },
    async dicomSearch() {
      return {
        searchId: 'srch-refuse',
        studies: [{
          studyHandle: 'st1',
          patientId: 'PAT001',
          patientName: 'DOE^JANE',
          studyDate: '20261216',
          series: [{ seriesId: 'ser1', modality: 'MR', seriesDescription: 'T1', instanceCount: 3 }],
        }],
      };
    },
    async dicomRetrieve() {
      return { retrievalId: refuseNext ? 'ret-refused-2' : 'ret-kept-1', transferId: 'tr-1' };
    },
    async dicomWatchTransfer() {
      return { state: 'ready', counts: { total: 3, accepted: 3 } };
    },
    async dicomRetrieval(rid) {
      return {
        retrievalId: rid,
        status: 'ready',
        expiresAt: '2099-01-01T00:00:00Z',
        manifest: {
          retrievalId: rid,
          manifestDigest: `md-${rid}`,
          nodeId: 'n1',
          profileRevision: 'r1',
          destinationIdentity: 'n1',
          patientId: 'PAT001',
          issuerOfPatientId: 'HOSP',
          studyInstanceUid: '1.2.826.0.1.3680043.10.200.1',
          originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
          inputs: [{
            role: 'image',
            seriesInstanceUid: '1.2.826.0.1.3680043.10.200.2',
            expectedSopInstanceUids: [
              '1.2.826.0.1.3680043.10.995.3.1',
              '1.2.826.0.1.3680043.10.995.3.2',
              '1.2.826.0.1.3680043.10.995.3.3',
            ],
            objects: slices.map((_, idx) => ({
              objectId: `o${idx}`,
              sopInstanceUid: `1.2.826.0.1.3680043.10.995.3.${idx + 1}`,
              sha256: hashes[idx],
            })),
          }],
        },
      };
    },
    async dicomInstance(_rid, oid) {
      const idx = Number(oid.slice(1));
      return { async arrayBuffer() { return slices[idx].buffer.slice(slices[idx].byteOffset, slices[idx].byteOffset + slices[idx].byteLength); } };
    },
    async dicomDeleteRetrieval() { return { deleted: true }; },
  };
  const refusePanel = createPacsPanel({
    id: 'refusePanel',
    roles: [{ id: 'image', label: 'MR' }],
    createClient: () => refuseClient,
    onRetrieved: async () => {
      if (refuseNext) throw new Error('Finish or cancel the active operation');
    },
    onDiscarded: () => { discardCount += 1; },
  }, document);
  document.body.append(refusePanel);
  refusePanel.connection.dispatchEvent(new window.CustomEvent('nd-compute-change', {
    detail: { client: refuseClient, info: await refuseClient.info() },
  }));
  refusePanel.querySelector('input[placeholder="e.g. PAT001"]').value = 'PAT001';
  const rSearchBtn = [...refusePanel.querySelectorAll('button')].find(b => b.textContent === 'Search PACS');
  const rLoadBtn = [...refusePanel.querySelectorAll('button')].find(b => b.textContent === 'Load from PACS');
  rSearchBtn.click();
  await new Promise(r => setTimeout(r, 30));
  rLoadBtn.click();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(refusePanel.activeRetrieval?.retrievalId, 'ret-kept-1');
  refuseNext = true;
  rLoadBtn.click();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(refusePanel.activeRetrieval?.retrievalId, 'ret-kept-1', 'refused load must preserve activeRetrieval');
  assert.equal(discardCount, 0, 'refused onRetrieved must NOT invoke onDiscarded');
});

test('nd-pacs-panel keeps Set up PACS gateway visible until archive access is granted and references it in HTTPS errors', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://webapps.neurodesk.org/brain-extraction/' });
  const { window } = dom;
  const { document } = window;
  let opened = 0;
  let focused = null;
  const standaloneTrigger = document.createElement('button');
  standaloneTrigger.dataset.neurodeskShellControl = 'standalone';
  standaloneTrigger.addEventListener('click', () => {
    opened += 1;
    focused = document.activeElement;
  });
  document.body.append(standaloneTrigger);

  let mode = 'offline';
  let grantedOps = ['search', 'retrieve'];
  const logs = [];
  const createClient = options => ({
    baseUrl: options.baseUrl,
    token: options.token || '',
    clientId: options.clientId || '',
    async pair(code) {
      if (mode === 'offline') throw new TypeError('Failed to fetch');
      this.token = `tok-${code || 'ok'}`;
      this.clientId = 'owner-abc123def456';
      return { token: this.token, clientId: this.clientId };
    },
    async disconnect() {},
    async info() {
      if (mode === 'offline') throw new TypeError('Failed to fetch');
      if (mode === 'refresh-timeout') throw new Error('Request timed out');
      if (mode === 'revoked-200') return { service: 'neurodesk-compute', version: '0.8.20261229', protocol: 1, auth: 'pairing' };
      if (mode === 'revoked-401') {
        const err = new Error('invalid or revoked client token');
        err.status = 401;
        throw err;
      }
      if (mode === 'single') return { service: 'neurodesk-compute', ownership: 'single', tools: [] };
      if (mode === 'ungranted') return { service: 'neurodesk-compute', ownership: 'pairing', tools: [] };
      return {
        service: 'neurodesk-compute',
        ownership: 'pairing',
        tools: [],
        dicom: {
          version: 1,
          nodes: [{ id: 'lab', profileRevision: 'r1', operations: grantedOps, outputFamilies: [], verification: [] }],
        },
      };
    },
  });

  const panel = createPacsPanel({
    id: 'setupBtnPanel',
    storageKey: 'test.pacs.setup',
    createClient,
    onLog: line => logs.push(line),
  }, document);
  document.body.append(panel);

  const setupBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Set up PACS gateway');
  const ownerCode = panel.querySelector('code[id$="-owner-id"]');
  const ownerField = ownerCode.closest('.nd-field');
  assert.ok(setupBtn, 'PACS panel renders Set up PACS gateway button');
  assert.equal(setupBtn.classList.contains('nd-btn-primary'), false);
  assert.equal(setupBtn.hidden, false, 'visible before pairing');
  assert.equal(ownerField.hidden, true, 'owner ID hidden before pairing');
  assert.ok(panel.connection.message.textContent.length <= 90, panel.connection.message.textContent);

  // Clicking dispatches nd-open-standalone targeting #standalone-pacs, falling back to clicking the shell control.
  panel.connection.addressInput.focus();
  let customDetail = null;
  const onStandalone = (event) => {
    customDetail = event.detail;
    event.preventDefault();
  };
  document.addEventListener('nd-open-standalone', onStandalone);
  setupBtn.click();
  assert.deepEqual(customDetail, { section: 'standalone-pacs', trigger: setupBtn });
  assert.equal(opened, 0, 'shell control fallback does not run when nd-open-standalone is handled');
  assert.equal(document.activeElement, setupBtn);
  document.removeEventListener('nd-open-standalone', onStandalone);

  panel.connection.addressInput.focus();
  setupBtn.click();
  assert.equal(opened, 1);
  assert.equal(focused, setupBtn);

  // HTTPS connection error points at the PACS setup label, not the compute-server label.
  panel.connection.address = 'https://192.168.1.20:8765';
  panel.connection.token = 'code';
  await panel.connection.connect();
  assert.match(panel.connection.message.textContent, /“Set up PACS gateway” shows how/);
  assert.doesNotMatch(panel.connection.message.textContent, /Download and set up compute server/);
  assert.equal(setupBtn.hidden, false);

  // Paired in single-owner mode: button stays visible, owner ID stays hidden, message says pairing mode is needed.
  mode = 'single';
  await panel.connection.connect();
  assert.equal(panel.archiveEnabled, false);
  assert.equal(setupBtn.hidden, false, 'stays visible in single-owner mode');
  assert.equal(ownerField.hidden, true, 'no owner ID in single-owner mode');
  const note = panel.querySelector(':scope > p.nd-message');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /pairing mode/i);
  assert.ok(note.textContent.length <= 90, note.textContent);

  // Paired in pairing mode WITHOUT a grant yet: shows non-secret owner ID and keeps setup button visible.
  await panel.connection.disconnect();
  mode = 'ungranted';
  panel.connection.token = 'code';
  await panel.connection.connect();
  assert.equal(panel.archiveEnabled, false);
  assert.equal(setupBtn.hidden, false, 'stays visible after pairing before grant');
  assert.equal(ownerField.hidden, false, 'shows non-secret owner ID after pairing');
  assert.equal(ownerCode.textContent, 'owner-abc123def456');
  assert.equal(panel.ownerId, 'owner-abc123def456');
  assert.equal(logs.some(line => line.includes('owner-abc123def456')), false, 'owner ID is not written to logs');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /No archive permission yet.*Grant access/i);
  assert.ok(note.textContent.length <= 90, note.textContent);

  // Failed Refresh permissions MUST preserve its error AND keep stored session credentials intact.
  const baseUrl = 'https://192.168.1.20:8765';
  const sessionKey = `test.pacs.setup.session.${baseUrl}`;
  const ownerKey = `test.pacs.setup.owner.${baseUrl}`;
  assert.ok(window.sessionStorage.getItem(sessionKey), 'session token persisted before refresh failure');
  assert.equal(window.sessionStorage.getItem(ownerKey), 'owner-abc123def456');
  mode = 'refresh-timeout';
  await panel.refreshCapabilities();
  assert.equal(note.hidden, false);
  assert.equal(note.className, 'nd-message error');
  assert.match(note.textContent, /Could not refresh permissions: Request timed out/);
  assert.doesNotMatch(note.textContent, /No archive permission yet/);
  assert.ok(window.sessionStorage.getItem(sessionKey), 'ordinary network failure must keep stored credential');
  assert.equal(window.sessionStorage.getItem(ownerKey), 'owner-abc123def456', 'ordinary network failure must keep stored owner ID');
  assert.equal(panel.ownerId, 'owner-abc123def456');

  // Partial grants (store-only, search-only, retrieve-only) MUST keep Set up PACS gateway visible.
  for (const ops of [['store'], ['search'], ['retrieve']]) {
    mode = 'granted';
    grantedOps = ops;
    await panel.refreshCapabilities();
    assert.equal(setupBtn.hidden, false, `stays visible for partial grant (${ops.join(',')})`);
    assert.equal(note.hidden, false);
    assert.equal(note.className, 'nd-message info');
    assert.match(note.textContent, /Grant both search and retrieve/i);
    assert.ok(note.textContent.length <= 90, note.textContent);
  }

  // Once a node offers BOTH search and retrieve, setup hides and note clears.
  grantedOps = ['search', 'retrieve'];
  await panel.refreshCapabilities();
  assert.equal(panel.archiveEnabled, true);
  assert.equal(setupBtn.hidden, true, 'hides once a node offers both search and retrieve');
  assert.equal(note.hidden, true);

  // Simulated reload in the same tab (new panel sharing sessionStorage) reconnects and keeps owner ID visible.
  panel.remove();
  const reloaded = createPacsPanel({
    id: 'setupBtnPanelReload',
    storageKey: 'test.pacs.setup',
    createClient,
  }, document);
  document.body.append(reloaded);
  await reloaded.connection.connect();
  assert.equal(reloaded.ownerId, 'owner-abc123def456', 'owner ID survives reload + reconnect in same tab');
  assert.equal(reloaded.querySelector('code[id$="-owner-id"]').textContent, 'owner-abc123def456');
  await reloaded.connection.disconnect();
  assert.equal(window.sessionStorage.getItem(sessionKey), null);
  assert.equal(window.sessionStorage.getItem(ownerKey), null);
  reloaded.remove();

  // Independent invalidation tests: BOTH HTTP 200 without `tools` AND HTTP 401 starting from a
  // fresh granted connection clear stored credential, owner ID, cached capabilities and archive access.
  for (const invalidMode of ['revoked-200', 'revoked-401']) {
    mode = 'granted';
    grantedOps = ['search', 'retrieve'];
    const fresh = createPacsPanel({
      id: `invalid-${invalidMode}`,
      storageKey: `test.pacs.${invalidMode}`,
      createClient,
    }, document);
    document.body.append(fresh);
    fresh.connection.address = baseUrl;
    fresh.connection.token = 'code';
    await fresh.connection.connect();
    const freshSetup = [...fresh.querySelectorAll('button')].find(b => b.textContent === 'Set up PACS gateway');
    const freshOwner = fresh.querySelector('code[id$="-owner-id"]');
    const freshWorkspace = fresh.querySelector('.nd-pacs-workspace');
    assert.equal(fresh.archiveEnabled, true, `${invalidMode}: starts from granted connection`);
    assert.equal(freshSetup.hidden, true);
    assert.equal(freshWorkspace.hidden, false);
    assert.equal(freshOwner.textContent, 'owner-abc123def456');
    assert.ok(window.sessionStorage.getItem(`test.pacs.${invalidMode}.session.${baseUrl}`));
    assert.equal(window.sessionStorage.getItem(`test.pacs.${invalidMode}.owner.${baseUrl}`), 'owner-abc123def456');

    mode = invalidMode;
    await fresh.refreshCapabilities();
    assert.equal(window.sessionStorage.getItem(`test.pacs.${invalidMode}.session.${baseUrl}`), null, `${invalidMode}: clears stored token`);
    assert.equal(window.sessionStorage.getItem(`test.pacs.${invalidMode}.owner.${baseUrl}`), null, `${invalidMode}: clears stored owner ID`);
    assert.equal(fresh.connection.client, null, `${invalidMode}: clears connection client`);
    assert.equal(fresh.connection.ownerId, '', `${invalidMode}: clears connection ownerId`);
    assert.equal(fresh.ownerId, '', `${invalidMode}: clears panel ownerId`);
    assert.equal(freshOwner.closest('.nd-field').hidden, true, `${invalidMode}: hides Owner ID field`);
    assert.equal(freshOwner.textContent, '', `${invalidMode}: clears displayed Owner ID`);
    assert.equal(fresh.archiveEnabled, false, `${invalidMode}: disables archive access`);
    assert.equal(freshWorkspace.hidden, true, `${invalidMode}: hides archive workspace`);
    assert.equal(freshSetup.hidden, false, `${invalidMode}: shows Set up PACS gateway`);
    assert.equal(fresh.connection.message.className, 'nd-message error', `${invalidMode}: shows error tone`);
    assert.match(fresh.connection.message.textContent, /pairing is no longer valid/i, `${invalidMode}: keeps invalid-pairing message`);
    const freshUnresolvedWarn = fresh.querySelector('[data-pacs-unresolved-warning]');
    assert.equal(freshUnresolvedWarn.hidden, true, `${invalidMode}: normal invalidation without a delivery shows no unresolved-delivery warning`);
    assert.equal(fresh.hasUnresolvedDelivery, false, `${invalidMode}: normal invalidation keeps hasUnresolvedDelivery false`);
    assert.equal(window.sessionStorage.getItem(`test.pacs.${invalidMode}.unresolved`), null, `${invalidMode}: normal invalidation writes no unresolved marker`);
    fresh.remove();
  }

  // Legacy session stored before this change (token without owner ID) is kept without discarding,
  // and tells the user to Disconnect and pair again (needing a new grant) to get an Owner ID.
  for (const legacyMode of ['ungranted', 'granted']) {
    const legacyKey = `test.pacs.legacy.${legacyMode}`;
    window.localStorage.setItem(legacyKey, JSON.stringify({ address: baseUrl }));
    window.sessionStorage.setItem(`${legacyKey}.session.${baseUrl}`, 'legacy-tok-only');
    window.sessionStorage.removeItem(`${legacyKey}.owner.${baseUrl}`);
    mode = legacyMode;
    grantedOps = ['search', 'retrieve'];
    const legacy = createPacsPanel({
      id: `legacy-${legacyMode}`,
      storageKey: legacyKey,
      createClient,
    }, document);
    document.body.append(legacy);
    await legacy.connection.connect();
    assert.equal(window.sessionStorage.getItem(`${legacyKey}.session.${baseUrl}`), 'legacy-tok-only', `${legacyMode}: does not discard legacy session`);
    assert.equal(legacy.ownerId, '');
    assert.equal(legacy.querySelector('code[id$="-owner-id"]').closest('.nd-field').hidden, true);
    const legacyNote = legacy.querySelector(':scope > p.nd-message');
    assert.equal(legacyNote.hidden, false, `${legacyMode}: explains missing Owner ID`);
    assert.match(legacyNote.textContent, /Disconnect and pair again.*new grant/i);
    assert.ok(legacyNote.textContent.length <= 90, legacyNote.textContent);
    assert.equal(legacy.archiveEnabled, legacyMode === 'granted', `${legacyMode}: preserves archive usability when granted`);
    legacy.remove();
  }

  window.close();
});

test('nd-pacs-panel preserves an unresolved-delivery warning across session invalidation (HTTP 200 without tools and HTTP 401) and requires confirmation before resending', async () => {
  const waitFor = async (predicate, timeoutMs = 2000) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
      await new Promise(r => setTimeout(r, 10));
    }
  };
  const studyUid = '1.2.826.0.1.3680043.8.498.71001';
  const uniSeriesUid = '1.2.826.0.1.3680043.8.498.71002';
  const sopUids = ['1.2.826.0.1.3680043.8.498.71003', '1.2.826.0.1.3680043.8.498.71004'];
  const slices = [
    makeMrSlice({
      studyUid,
      seriesUid: uniSeriesUid,
      sopUid: sopUids[0],
      rows: 4,
      cols: 4,
      ipp: [0, 0, 0],
      instanceNumber: 1,
      seriesDescription: 'MP2RAGE_UNI',
    }),
    makeMrSlice({
      studyUid,
      seriesUid: uniSeriesUid,
      sopUid: sopUids[1],
      rows: 4,
      cols: 4,
      ipp: [0, 0, 1],
      instanceNumber: 2,
      seriesDescription: 'MP2RAGE_UNI',
    }),
  ];
  const hashes = await Promise.all(slices.map(bytes => sha256Hex(bytes)));
  const baseUrl = 'https://192.168.1.20:8765';
  const t1Data = Float32Array.from({ length: 4 * 4 * 2 }, (_, idx) => 1100 + idx);

  for (const scenario of [
    { name: 'revoked-200-lost-create', invalidMode: 'revoked-200', trigger: 'lost-create' },
    { name: 'revoked-401-retry-and-cancel', invalidMode: 'revoked-401', trigger: 'retry-cancel' },
  ]) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://webapps.neurodesk.org/easy-mp2rage/' });
    const { window } = dom;
    const { document } = window;
    window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
    window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

    let infoMode = 'granted';
    let ownerCounter = 0;
    let exportCalls = 0;
    let confirmResult = false;
    const confirmPrompts = [];
    window.confirm = msg => {
      confirmPrompts.push(msg);
      return confirmResult;
    };

    let activeCancelFn = null;
    let retrievedCtx = null;
    let resolvePendingCancel = null;

    const createClient = options => ({
      baseUrl: options.baseUrl,
      token: options.token || '',
      clientId: options.clientId || '',
      async pair(code) {
        ownerCounter += 1;
        this.token = `tok-${scenario.name}-${ownerCounter}-${code}`;
        this.clientId = `owner-${scenario.name}-${ownerCounter}`;
        return { token: this.token, clientId: this.clientId };
      },
      async disconnect() {},
      async info() {
        if (infoMode === 'revoked-200') return { service: 'neurodesk-compute', version: '0.8.20261229', protocol: 1, auth: 'pairing' };
        if (infoMode === 'revoked-401') {
          const err = new Error('invalid or revoked client token');
          err.status = 401;
          throw err;
        }
        return {
          service: 'neurodesk-compute',
          ownership: 'pairing',
          tools: [],
          dicom: {
            version: 1,
            nodes: [{
              id: 'lab',
              profileRevision: 'r2',
              operations: ['search', 'retrieve', 'store'],
              outputFamilies: ['derivedMR'],
              verification: ['query', 'readBack'],
            }],
          },
        };
      },
      async dicomSearch() {
        return {
          searchId: 'srch-1',
          studies: [{
            studyHandle: 'study-1',
            reviewMetadata: { patientId: 'PAT001', patientName: 'DOE^JANE', studyDate: '20260101', studyDescription: 'MP2RAGE' },
            series: [{ seriesId: 'ser-uni', modality: 'MR', seriesDescription: 'MP2RAGE_UNI', instanceCount: 2 }],
          }],
        };
      },
      async dicomRetrieve() {
        return { transferId: 'tx-ret-1', retrievalId: 'ret-1' };
      },
      async dicomWatchTransfer(txId, { onState } = {}) {
        if (txId === 'tx-ret-1') {
          const ready = { transferId: txId, state: 'ready', counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 } };
          onState?.(ready);
          return ready;
        }
        const partial = { transferId: txId, nodeId: 'lab', state: 'partial', counts: { total: 2, accepted: 1, rejected: 1, unknown: 0 } };
        onState?.(partial);
        return partial;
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
            profileRevision: 'r2',
            destinationIdentity: 'lab-archive-1',
            patientId: 'PAT001',
            issuerOfPatientId: 'HOSP',
            studyInstanceUid: studyUid,
            originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
            inputs: [{
              role: 'uni',
              seriesInstanceUid: uniSeriesUid,
              expectedSopInstanceUids: sopUids,
              objects: [
                { objectId: 'obj-1', sopInstanceUid: sopUids[0], sha256: hashes[0] },
                { objectId: 'obj-2', sopInstanceUid: sopUids[1], sha256: hashes[1] },
              ],
            }],
          },
        };
      },
      async dicomInstance(_rid, objectId) {
        const bytes = objectId === 'obj-1' ? slices[0] : slices[1];
        return { async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } };
      },
      async dicomCreateExport(spec) {
        exportCalls += 1;
        return {
          exportId: `exp-${exportCalls}`,
          retrievalId: spec.retrievalId,
          nodeId: spec.nodeId,
          profileRevision: spec.profileRevision,
          status: 'open',
          seriesInstanceUid: `2.25.7190000000000000000000000000${exportCalls}`,
          slots: [
            { slot: 0, sopInstanceUid: `2.25.7190000000000000000000000${exportCalls}01` },
            { slot: 1, sopInstanceUid: `2.25.7190000000000000000000000${exportCalls}02` },
          ],
        };
      },
      async dicomUploadExportObject() { return { ok: true }; },
      async dicomSealExport(exportId) {
        return {
          exportId,
          status: 'sealed',
          retrievalId: 'ret-1',
          nodeId: 'lab',
          profileRevision: 'r2',
          seriesInstanceUid: '2.25.71900000000000000000000000001',
          objectCount: 2,
          manifestDigest: 'sha256:abc123',
          reviewMetadata: { patientId: 'PAT001', issuerOfPatientId: 'HOSP', patientName: 'DOE^JANE', studyInstanceUid: studyUid },
        };
      },
      async dicomCreateTransfer() {
        if (scenario.trigger === 'lost-create') {
          const err = new Error('gateway timeout');
          err.status = 502;
          throw err;
        }
        return { transferId: 'tx-send-1', nodeId: 'lab', state: 'queued', counts: { total: 2, accepted: 0, rejected: 0, unknown: 0 } };
      },
      async dicomRetryTransfer() {
        await new Promise(r => setTimeout(r, 15));
        const err = new Error('retry proxy timeout');
        err.status = 502;
        throw err;
      },
      async dicomCancelTransfer() {
        await new Promise(resolve => { resolvePendingCancel = resolve; });
        const err = new Error('cancel gateway timeout');
        err.status = 502;
        throw err;
      },
    });

    const storageKey = `test.pacs.${scenario.name}`;
    const panel = createPacsPanel({
      id: `panel-${scenario.name}`,
      storageKey,
      createClient,
      onCancelHandler: fn => { activeCancelFn = fn; },
      onRetrieved: ({ sourceContext }) => { retrievedCtx = sourceContext; },
    }, document);
    document.body.append(panel);

    panel.connection.address = baseUrl;
    panel.connection.token = 'code1';
    await panel.connection.connect();
    assert.equal(panel.archiveEnabled, true, `${scenario.name}: starts connected and granted`);

    // Search and retrieve study.
    panel.querySelector('input[id$="-patient-id"]').value = 'PAT001';
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Search PACS').click();
    await waitFor(() => Boolean(panel.querySelector('select[data-pacs-series-id]')));
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Load from PACS').click();
    await waitFor(() => Boolean(retrievedCtx));

    // Trigger an unresolved delivery.
    await panel.openSendReview({
      data: t1Data,
      dims: [4, 4, 2],
      affine: retrievedCtx.roles.uni.affine,
      sourceContext: retrievedCtx,
      spatialReferenceRole: 'uni',
    });
    document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();

    if (scenario.trigger === 'lost-create') {
      await waitFor(() => !panel.busy && panel.hasUnresolvedDelivery);
    } else {
      // Initial delivery finishes 'partial', then user triggers Retry + Stop while retry is ambiguous.
      await waitFor(() => !panel.busy && panel.activeDelivery?.state === 'partial');
      const retryBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Retry PACS delivery');
      assert.ok(retryBtn && !retryBtn.hidden);
      retryBtn.click();
      await waitFor(() => typeof activeCancelFn === 'function');
      const cancelPromise = activeCancelFn();
      await waitFor(() => Boolean(resolvePendingCancel));
      resolvePendingCancel();
      await cancelPromise;
      await waitFor(() => !panel.busy && panel.hasUnresolvedDelivery);
      assert.equal(panel.activeDelivery.cancelRequested, true, 'failed cancel during ambiguous retry keeps cancelRequested');
    }
    assert.equal(panel.hasUnresolvedDelivery, true, `${scenario.name}: unresolved before invalidation`);

    // Now invalidate the session via Refresh permissions.
    infoMode = scenario.invalidMode;
    await panel.refreshCapabilities();

    const setupBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Set up PACS gateway');
    const warning = panel.querySelector('[data-pacs-unresolved-warning]');
    assert.equal(window.sessionStorage.getItem(`${storageKey}.session.${baseUrl}`), null, `${scenario.name}: clears stored token`);
    assert.equal(window.sessionStorage.getItem(`${storageKey}.owner.${baseUrl}`), null, `${scenario.name}: clears stored owner ID`);
    assert.equal(panel.connection.client, null, `${scenario.name}: clears connection client`);
    assert.equal(panel.ownerId, '', `${scenario.name}: clears panel ownerId`);
    assert.equal(panel.archiveEnabled, false, `${scenario.name}: disables archive access`);
    assert.equal(setupBtn.hidden, false, `${scenario.name}: shows Set up PACS gateway`);
    assert.match(panel.connection.message.textContent, /pairing is no longer valid/i, `${scenario.name}: shows pairing error`);
    assert.equal(warning.hidden, false, `${scenario.name}: shows unresolved-delivery warning immediately on invalidation`);
    assert.match(warning.className, /\bwarning\b/, `${scenario.name}: warning uses warning tone`);
    assert.match(warning.textContent, /unknown result.*archive may already hold part of the series.*operator check it before sending again/i);
    if (scenario.trigger === 'retry-cancel') {
      assert.match(warning.textContent, /tx-send-1/, `${scenario.name}: includes known transferId in warning`);
    }
    assert.equal(panel.hasUnresolvedDelivery, true, `${scenario.name}: hasUnresolvedDelivery stays true after invalidation`);

    // Re-pair with a new owner and grant: warning MUST stay visible!
    infoMode = 'granted';
    panel.connection.token = 'code2';
    await panel.connection.connect();
    assert.equal(panel.archiveEnabled, true, `${scenario.name}: re-paired with new owner and grant`);
    assert.equal(warning.hidden, false, `${scenario.name}: warning stays visible after re-pairing`);
    assert.equal(panel.hasUnresolvedDelivery, true, `${scenario.name}: hasUnresolvedDelivery stays true after re-pairing`);

    // Attempting to send without confirming MUST be blocked before calling dicomCreateExport.
    const exportsBeforeDecline = exportCalls;
    confirmResult = false;
    await assert.rejects(
      panel.openSendReview({
        data: t1Data,
        dims: [4, 4, 2],
        affine: retrievedCtx.roles.uni.affine,
        sourceContext: retrievedCtx,
        spatialReferenceRole: 'uni',
      }),
      /operator check the earlier delivery/i,
    );
    assert.equal(exportCalls, exportsBeforeDecline, `${scenario.name}: declined confirmation blocks resend before dicomCreateExport`);
    assert.equal(confirmPrompts.length, 1, `${scenario.name}: prompted user before resend`);
    assert.equal(warning.hidden, false, `${scenario.name}: warning stays visible after declined resend`);
    assert.equal(panel.hasUnresolvedDelivery, true, `${scenario.name}: guard stays active after declined resend`);

    // Confirming that the operator checked the archive clears the warning and allows sending again.
    confirmResult = true;
    const sealed = await panel.openSendReview({
      data: t1Data,
      dims: [4, 4, 2],
      affine: retrievedCtx.roles.uni.affine,
      sourceContext: retrievedCtx,
      spatialReferenceRole: 'uni',
    });
    assert.ok(sealed?.exportId, `${scenario.name}: confirmed resend proceeds to export review`);
    assert.equal(exportCalls, exportsBeforeDecline + 1, `${scenario.name}: reserves new export after confirmation`);
    assert.equal(warning.hidden, true, `${scenario.name}: warning clears once confirmed`);
    assert.equal(panel.hasUnresolvedDelivery, false, `${scenario.name}: guard clears once confirmed`);
    assert.equal(window.sessionStorage.getItem(`${storageKey}.unresolved`), null, `${scenario.name}: removes unresolved marker once confirmed`);

    panel.remove();
    window.close();
  }
});

test('nd-pacs-panel failed cancel before or after accepted settles cleanly without blocking later sends, while unsettled invalidation still warns', async () => {
  const waitFor = async (predicate, timeoutMs = 2000) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
      await new Promise(r => setTimeout(r, 10));
    }
  };
  const studyUid = '1.2.826.0.1.3680043.8.498.72001';
  const uniSeriesUid = '1.2.826.0.1.3680043.8.498.72002';
  const sopUids = ['1.2.826.0.1.3680043.8.498.72003', '1.2.826.0.1.3680043.8.498.72004'];
  const slices = [
    makeMrSlice({ studyUid, seriesUid: uniSeriesUid, sopUid: sopUids[0], rows: 4, cols: 4, ipp: [0, 0, 0], instanceNumber: 1, seriesDescription: 'MP2RAGE_UNI' }),
    makeMrSlice({ studyUid, seriesUid: uniSeriesUid, sopUid: sopUids[1], rows: 4, cols: 4, ipp: [0, 0, 1], instanceNumber: 2, seriesDescription: 'MP2RAGE_UNI' }),
  ];
  const hashes = await Promise.all(slices.map(bytes => sha256Hex(bytes)));
  const t1Data1 = Float32Array.from({ length: 4 * 4 * 2 }, (_, idx) => 1100 + idx);
  const t1Data2 = Float32Array.from({ length: 4 * 4 * 2 }, (_, idx) => 1300 + idx);

  for (const order of ['cancel-before-accepted', 'cancel-after-accepted', 'unsettled-cancel-invalidation']) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://webapps.neurodesk.org/easy-mp2rage/' });
    const { window } = dom;
    const { document } = window;
    window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
    window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

    let infoMode = 'granted';
    let exportCalls = 0;
    let activeCancelFn = null;
    let retrievedCtx = null;
    let resolveWatch = null;
    let rejectWatch = null;
    let rejectCancel = null;

    const createClient = options => ({
      baseUrl: options.baseUrl,
      token: options.token || '',
      clientId: options.clientId || '',
      async pair() {
        this.token = `tok-${order}`;
        this.clientId = `owner-${order}`;
        return { token: this.token, clientId: this.clientId };
      },
      async disconnect() {},
      async info() {
        if (infoMode === 'revoked-200') return { service: 'neurodesk-compute', version: '0.8.20261229', protocol: 1, auth: 'pairing' };
        return {
          service: 'neurodesk-compute',
          ownership: 'pairing',
          tools: [],
          dicom: {
            version: 1,
            nodes: [{
              id: 'lab',
              profileRevision: 'r2',
              operations: ['search', 'retrieve', 'store'],
              outputFamilies: ['derivedMR'],
              verification: ['query'],
            }],
          },
        };
      },
      async dicomSearch() {
        return {
          searchId: 'srch-1',
          studies: [{
            studyHandle: 'study-1',
            reviewMetadata: { patientId: 'PAT001', patientName: 'DOE^JANE', studyDate: '20260101', studyDescription: 'MP2RAGE' },
            series: [{ seriesId: 'ser-uni', modality: 'MR', seriesDescription: 'MP2RAGE_UNI', instanceCount: 2 }],
          }],
        };
      },
      async dicomRetrieve() { return { transferId: 'tx-ret-1', retrievalId: 'ret-1' }; },
      async dicomWatchTransfer(txId, { onState } = {}) {
        if (txId === 'tx-ret-1') {
          const ready = { transferId: txId, state: 'ready', counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 } };
          onState?.(ready);
          return ready;
        }
        return await new Promise((resolve, reject) => {
          resolveWatch = resolve;
          rejectWatch = reject;
        });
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
            profileRevision: 'r2',
            destinationIdentity: 'lab-archive-1',
            patientId: 'PAT001',
            issuerOfPatientId: 'HOSP',
            studyInstanceUid: studyUid,
            originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
            inputs: [{
              role: 'uni',
              seriesInstanceUid: uniSeriesUid,
              expectedSopInstanceUids: sopUids,
              objects: [
                { objectId: 'obj-1', sopInstanceUid: sopUids[0], sha256: hashes[0] },
                { objectId: 'obj-2', sopInstanceUid: sopUids[1], sha256: hashes[1] },
              ],
            }],
          },
        };
      },
      async dicomInstance(_rid, objectId) {
        const bytes = objectId === 'obj-1' ? slices[0] : slices[1];
        return { async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } };
      },
      async dicomCreateExport(spec) {
        exportCalls += 1;
        return {
          exportId: `exp-${exportCalls}`,
          retrievalId: spec.retrievalId,
          nodeId: spec.nodeId,
          profileRevision: spec.profileRevision,
          status: 'open',
          seriesInstanceUid: `2.25.7290000000000000000000000000${exportCalls}`,
          slots: [
            { slot: 0, sopInstanceUid: `2.25.7290000000000000000000000${exportCalls}01` },
            { slot: 1, sopInstanceUid: `2.25.7290000000000000000000000${exportCalls}02` },
          ],
        };
      },
      async dicomUploadExportObject() { return { ok: true }; },
      async dicomSealExport(exportId) {
        return {
          exportId,
          status: 'sealed',
          retrievalId: 'ret-1',
          nodeId: 'lab',
          profileRevision: 'r2',
          seriesInstanceUid: `2.25.7290000000000000000000000000${exportCalls}`,
          objectCount: 2,
          manifestDigest: `sha256:digest-${exportCalls}`,
          reviewMetadata: { patientId: 'PAT001', issuerOfPatientId: 'HOSP', patientName: 'DOE^JANE', studyInstanceUid: studyUid },
        };
      },
      async dicomCreateTransfer() {
        return { transferId: 'tx-send-72', nodeId: 'lab', state: 'queued', counts: { total: 2, accepted: 0, rejected: 0, unknown: 0 } };
      },
      async dicomCancelTransfer() {
        return await new Promise((_resolve, reject) => { rejectCancel = reject; });
      },
    });

    const panel = createPacsPanel({
      id: `panel-${order}`,
      storageKey: `test.pacs.${order}`,
      createClient,
      onCancelHandler: fn => { activeCancelFn = fn; },
      onRetrieved: ({ sourceContext }) => { retrievedCtx = sourceContext; },
    }, document);
    document.body.append(panel);
    panel.connection.address = 'https://192.168.1.20:8765';
    panel.connection.token = 'code';
    await panel.connection.connect();

    panel.querySelector('input[id$="-patient-id"]').value = 'PAT001';
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Search PACS').click();
    await waitFor(() => Boolean(panel.querySelector('select[data-pacs-series-id]')));
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Load from PACS').click();
    await waitFor(() => Boolean(retrievedCtx));

    await panel.openSendReview({ data: t1Data1, dims: [4, 4, 2], affine: retrievedCtx.roles.uni.affine, sourceContext: retrievedCtx, spatialReferenceRole: 'uni' });
    document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
    await waitFor(() => Boolean(resolveWatch) && typeof activeCancelFn === 'function');

    const cancelPromise = activeCancelFn();
    await waitFor(() => Boolean(rejectCancel));

    const acceptedSnap = {
      transferId: 'tx-send-72',
      nodeId: 'lab',
      state: 'accepted',
      counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 },
      verification: { query: { found: 2, expected: 2 } },
    };

    if (order === 'cancel-before-accepted') {
      rejectCancel(new Error('cancel timed out'));
      await cancelPromise;
      resolveWatch(acceptedSnap);
      await waitFor(() => !panel.busy);
      assert.equal(panel.hasUnresolvedDelivery, false, 'accepted delivery clears unresolved guard even after earlier failed cancel');
      const nextSealed = await panel.openSendReview({ data: t1Data2, dims: [4, 4, 2], affine: retrievedCtx.roles.uni.affine, sourceContext: retrievedCtx, spatialReferenceRole: 'uni' });
      assert.equal(nextSealed.exportId, 'exp-2', 'different export can be sent after cancel-before-accepted');
    } else if (order === 'cancel-after-accepted') {
      resolveWatch(acceptedSnap);
      await waitFor(() => !panel.busy);
      assert.equal(panel.hasUnresolvedDelivery, false, 'accepted delivery clears unresolved guard even while stale cancel is still settling');
      rejectCancel(new Error('late cancel rejected'));
      await cancelPromise;
      assert.equal(panel.hasUnresolvedDelivery, false, 'late cancel failure does not re-arm unresolved guard after accepted');
      const nextSealed = await panel.openSendReview({ data: t1Data2, dims: [4, 4, 2], affine: retrievedCtx.roles.uni.affine, sourceContext: retrievedCtx, spatialReferenceRole: 'uni' });
      assert.equal(nextSealed.exportId, 'exp-2', 'different export can be sent after cancel-after-accepted');
    } else {
      // Unsettled delivery (watch drops while still queued and cancel is in flight) -> session invalidated -> warning appears.
      rejectWatch(new Error('stream dropped'));
      await waitFor(() => !panel.busy);
      assert.equal(panel.hasUnresolvedDelivery, true, 'unsettled queued delivery remains unresolved');
      infoMode = 'revoked-200';
      await panel.refreshCapabilities();
      const warn = panel.querySelector('[data-pacs-unresolved-warning]');
      assert.equal(warn.hidden, false, 'invalidation during unsettled delivery with in-flight cancel shows warning');
      assert.match(warn.textContent, /tx-send-72/);
      rejectCancel(new Error('cancel failed after invalidation'));
      await cancelPromise;
    }

    panel.remove();
    window.close();
  }
});

test('nd-pacs-panel persists unresolved-delivery warning across reload in tab sessionStorage and tolerates unavailable storage', async () => {
  const waitFor = async (predicate, timeoutMs = 2000) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
      await new Promise(r => setTimeout(r, 10));
    }
  };
  const studyUid = '1.2.826.0.1.3680043.8.498.73001';
  const uniSeriesUid = '1.2.826.0.1.3680043.8.498.73002';
  const sopUids = ['1.2.826.0.1.3680043.8.498.73003', '1.2.826.0.1.3680043.8.498.73004'];
  const slices = [
    makeMrSlice({ studyUid, seriesUid: uniSeriesUid, sopUid: sopUids[0], rows: 4, cols: 4, ipp: [0, 0, 0], instanceNumber: 1, seriesDescription: 'MP2RAGE_UNI' }),
    makeMrSlice({ studyUid, seriesUid: uniSeriesUid, sopUid: sopUids[1], rows: 4, cols: 4, ipp: [0, 0, 1], instanceNumber: 2, seriesDescription: 'MP2RAGE_UNI' }),
  ];
  const hashes = await Promise.all(slices.map(bytes => sha256Hex(bytes)));
  const t1Data = Float32Array.from({ length: 4 * 4 * 2 }, (_, idx) => 1100 + idx);
  const baseUrl = 'https://192.168.1.20:8765';
  const storageKey = 'test.pacs.reload-unresolved';

  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://webapps.neurodesk.org/easy-mp2rage/' });
  const { window } = dom;
  const { document } = window;
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };

  let infoMode = 'granted';
  let exportCalls = 0;
  let confirmResult = false;
  const confirmPrompts = [];
  window.confirm = msg => {
    confirmPrompts.push(msg);
    return confirmResult;
  };
  let retrievedCtx = null;
  let ownerCounter = 0;

  const createClient = options => ({
    baseUrl: options.baseUrl,
    token: options.token || '',
    clientId: options.clientId || '',
    async pair(code) {
      ownerCounter += 1;
      this.token = `tok-reload-${ownerCounter}-${code}`;
      this.clientId = `owner-reload-${ownerCounter}`;
      return { token: this.token, clientId: this.clientId };
    },
    async disconnect() {},
    async info() {
      if (infoMode === 'revoked-200') return { service: 'neurodesk-compute', version: '0.8.20261229', protocol: 1, auth: 'pairing' };
      return {
        service: 'neurodesk-compute',
        ownership: 'pairing',
        tools: [],
        dicom: {
          version: 1,
          nodes: [{ id: 'lab', profileRevision: 'r2', operations: ['search', 'retrieve', 'store'], outputFamilies: ['derivedMR'], verification: ['query'] }],
        },
      };
    },
    async dicomSearch() {
      return {
        searchId: 'srch-1',
        studies: [{
          studyHandle: 'study-1',
          reviewMetadata: { patientId: 'PAT001', patientName: 'DOE^JANE', studyDate: '20260101', studyDescription: 'MP2RAGE' },
          series: [{ seriesId: 'ser-uni', modality: 'MR', seriesDescription: 'MP2RAGE_UNI', instanceCount: 2 }],
        }],
      };
    },
    async dicomRetrieve() { return { transferId: 'tx-ret-1', retrievalId: 'ret-1' }; },
    async dicomWatchTransfer(txId, { onState } = {}) {
      if (txId === 'tx-ret-1') {
        const ready = { transferId: txId, state: 'ready', counts: { total: 2, accepted: 2, rejected: 0, unknown: 0 } };
        onState?.(ready);
        return ready;
      }
      throw new Error('watch connection lost');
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
          profileRevision: 'r2',
          destinationIdentity: 'lab-archive-1',
          patientId: 'PAT001',
          issuerOfPatientId: 'HOSP',
          studyInstanceUid: studyUid,
          originalAttributes: { patientName: 'DOE^JANE', patientBirthDate: '19800101', patientSex: 'F', accessionNumber: 'ACC100' },
          inputs: [{
            role: 'uni',
            seriesInstanceUid: uniSeriesUid,
            expectedSopInstanceUids: sopUids,
            objects: [
              { objectId: 'obj-1', sopInstanceUid: sopUids[0], sha256: hashes[0] },
              { objectId: 'obj-2', sopInstanceUid: sopUids[1], sha256: hashes[1] },
            ],
          }],
        },
      };
    },
    async dicomInstance(_rid, objectId) {
      const bytes = objectId === 'obj-1' ? slices[0] : slices[1];
      return { async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } };
    },
    async dicomCreateExport(spec) {
      exportCalls += 1;
      return {
        exportId: `exp-${exportCalls}`,
        retrievalId: spec.retrievalId,
        nodeId: spec.nodeId,
        profileRevision: spec.profileRevision,
        status: 'open',
        seriesInstanceUid: `2.25.7390000000000000000000000000${exportCalls}`,
        slots: [
          { slot: 0, sopInstanceUid: `2.25.7390000000000000000000000${exportCalls}01` },
          { slot: 1, sopInstanceUid: `2.25.7390000000000000000000000${exportCalls}02` },
        ],
      };
    },
    async dicomUploadExportObject() { return { ok: true }; },
    async dicomSealExport(exportId) {
      return {
        exportId,
        status: 'sealed',
        retrievalId: 'ret-1',
        nodeId: 'lab',
        profileRevision: 'r2',
        seriesInstanceUid: `2.25.7390000000000000000000000000${exportCalls}`,
        objectCount: 2,
        manifestDigest: `sha256:reload-${exportCalls}`,
        reviewMetadata: { patientId: 'PAT001', issuerOfPatientId: 'HOSP', patientName: 'DOE^JANE', studyInstanceUid: studyUid },
      };
    },
    async dicomCreateTransfer() {
      return { transferId: 'tx-reload-73', nodeId: 'lab', state: 'queued', counts: { total: 2, accepted: 0, rejected: 0, unknown: 0 } };
    },
  });

  // 1. Start a delivery whose watcher drops, then invalidate the session.
  const first = createPacsPanel({ id: 'reload-1', storageKey, createClient, onRetrieved: ({ sourceContext }) => { retrievedCtx = sourceContext; } }, document);
  document.body.append(first);
  first.connection.address = baseUrl;
  first.connection.token = 'code1';
  await first.connection.connect();
  first.querySelector('input[id$="-patient-id"]').value = 'PAT001';
  [...first.querySelectorAll('button')].find(b => b.textContent === 'Search PACS').click();
  await waitFor(() => Boolean(first.querySelector('select[data-pacs-series-id]')));
  [...first.querySelectorAll('button')].find(b => b.textContent === 'Load from PACS').click();
  await waitFor(() => Boolean(retrievedCtx));
  await first.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: retrievedCtx.roles.uni.affine, sourceContext: retrievedCtx, spatialReferenceRole: 'uni' });
  document.querySelector('dialog.nd-dialog[open] [data-pacs-confirm-send]').click();
  await waitFor(() => !first.busy && first.hasUnresolvedDelivery);

  infoMode = 'revoked-200';
  await first.refreshCapabilities();
  const storedMarker = window.sessionStorage.getItem(`${storageKey}.unresolved`);
  assert.equal(storedMarker, 'tx-reload-73', 'stores only opaque transfer ID marker (no patient or study data)');
  first.remove();

  // 2. Recreate the panel with the same tab sessionStorage (simulating page reload).
  retrievedCtx = null;
  infoMode = 'granted';
  const reloaded = createPacsPanel({ id: 'reload-2', storageKey, createClient, onRetrieved: ({ sourceContext }) => { retrievedCtx = sourceContext; } }, document);
  document.body.append(reloaded);
  const reloadWarn = reloaded.querySelector('[data-pacs-unresolved-warning]');
  assert.equal(reloadWarn.hidden, false, 'restored panel shows unresolved-delivery warning immediately on load');
  assert.match(reloadWarn.textContent, /tx-reload-73/);
  assert.equal(reloaded.hasUnresolvedDelivery, true);

  // Pair again and retrieve study: warning stays visible.
  reloaded.connection.address = baseUrl;
  reloaded.connection.token = 'code2';
  await reloaded.connection.connect();
  reloaded.querySelector('input[id$="-patient-id"]').value = 'PAT001';
  [...reloaded.querySelectorAll('button')].find(b => b.textContent === 'Search PACS').click();
  await waitFor(() => Boolean(reloaded.querySelector('select[data-pacs-series-id]')));
  [...reloaded.querySelectorAll('button')].find(b => b.textContent === 'Load from PACS').click();
  await waitFor(() => Boolean(retrievedCtx));
  assert.equal(reloadWarn.hidden, false, 'warning stays visible after re-pairing in reloaded panel');

  // Declined confirmation -> nothing sent and marker stays.
  const exportsBeforeDecline = exportCalls;
  confirmResult = false;
  await assert.rejects(
    reloaded.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: retrievedCtx.roles.uni.affine, sourceContext: retrievedCtx, spatialReferenceRole: 'uni' }),
    /operator check the earlier delivery/i,
  );
  assert.equal(exportCalls, exportsBeforeDecline, 'declined send does not call dicomCreateExport');
  assert.equal(confirmPrompts.length, 1);
  assert.equal(window.sessionStorage.getItem(`${storageKey}.unresolved`), 'tx-reload-73', 'marker stays when confirmation is declined');
  assert.equal(reloadWarn.hidden, false);

  // Confirmed -> export proceeds and marker is gone.
  confirmResult = true;
  const sealed = await reloaded.openSendReview({ data: t1Data, dims: [4, 4, 2], affine: retrievedCtx.roles.uni.affine, sourceContext: retrievedCtx, spatialReferenceRole: 'uni' });
  assert.ok(sealed?.exportId);
  assert.equal(exportCalls, exportsBeforeDecline + 1);
  assert.equal(window.sessionStorage.getItem(`${storageKey}.unresolved`), null, 'marker is removed once confirmed');
  assert.equal(reloadWarn.hidden, true);
  assert.equal(reloaded.hasUnresolvedDelivery, false);
  reloaded.remove();
  window.close();

  // 3. Unavailable sessionStorage must not break panel creation, invalidation or confirmation.
  const brokenDom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://webapps.neurodesk.org/easy-mp2rage/' });
  Object.defineProperty(brokenDom.window, 'sessionStorage', {
    get() { throw new Error('SecurityError: storage unavailable'); },
  });
  const brokenPanel = createPacsPanel({ id: 'broken-storage', storageKey: 'test.pacs.broken', createClient }, brokenDom.window.document);
  brokenDom.window.document.body.append(brokenPanel);
  assert.equal(brokenPanel.hasUnresolvedDelivery, false);
  brokenPanel.remove();
  brokenDom.window.close();
});
