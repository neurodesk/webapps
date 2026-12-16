import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startReferenceServer } from '../test-utils/compute-reference-server.mjs';
import { parseDicom as parseIndependentDicom } from '../test-utils/pacs-dicom.mjs';
import { ComputeClient, hasDicomCapability } from '../packages/components/src/compute/client.js';
import {
  SOP_MR_IMAGE_STORAGE,
  TS_EXPLICIT_VR_LE,
  TS_IMPLICIT_VR_LE,
  buildSourceContext,
  computeResultDigest,
  encodeDicomPart10,
  formatDs,
  parseDicomInstance,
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

/**
 * Convert a 3D or 4D NIfTI volume (from the synthetic MP2RAGE phantom) into
 * classic single-frame uncompressed Explicit-VR-LE MR DICOM slices with exact
 * RAS->LPS geometry.
 */
function niftiVolumeToClassicDicomSeries(nii, {
  patientId,
  issuer,
  patientName,
  studyUid,
  seriesUid,
  sopPrefix,
  frameOfRef,
  seriesDescription,
  seriesNumber,
  imageType,
  ascconvText = '',
}) {
  const nx = nii.dims[0];
  const ny = nii.dims[1];
  const nz = nii.dims[2];
  const nt = nii.dims[3] || 1;
  const aff = Array.from(nii.affine);

  // RAS affine columns -> LPS vectors (negate x and y).
  const colVecLps = [-aff[0], -aff[4], aff[8]];
  const rowVecLps = [-aff[1], -aff[5], aff[9]];
  const sliceVecLps = [-aff[2], -aff[6], aff[10]];
  const originLps = [-aff[3], -aff[7], aff[11]];

  const colSp = Math.hypot(...colVecLps);
  const rowSp = Math.hypot(...rowVecLps);
  const sliceSp = Math.hypot(...sliceVecLps);
  const rowCos = colVecLps.map(v => v / colSp);
  const colCos = rowVecLps.map(v => v / rowSp);
  const iop = [...rowCos, ...colCos];

  const slices = [];
  let instNum = 1;
  for (let t = 0; t < nt; t += 1) {
    for (let k = 0; k < nz; k += 1) {
      const ipp = [
        originLps[0] + sliceVecLps[0] * k,
        originLps[1] + sliceVecLps[1] * k,
        originLps[2] + sliceVecLps[2] * k,
      ];
      const sopUid = `${sopPrefix}.${instNum}`;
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
          { group: 0x0008, elem: 0x0008, vr: 'CS', value: imageType },
          { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
          { group: 0x0008, elem: 0x0018, vr: 'UI', value: sopUid },
          { group: 0x0008, elem: 0x0020, vr: 'DA', value: '20260115' },
          { group: 0x0008, elem: 0x0030, vr: 'TM', value: '101500' },
          { group: 0x0008, elem: 0x0050, vr: 'SH', value: 'ACC-MP2RAGE' },
          { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
          { group: 0x0008, elem: 0x0070, vr: 'LO', value: 'SIEMENS' },
          { group: 0x0008, elem: 0x1030, vr: 'LO', value: 'MP2RAGE Phantom Study' },
          { group: 0x0008, elem: 0x103E, vr: 'LO', value: seriesDescription },
          { group: 0x0010, elem: 0x0010, vr: 'PN', value: patientName },
          { group: 0x0010, elem: 0x0020, vr: 'LO', value: patientId },
          { group: 0x0010, elem: 0x0021, vr: 'LO', value: issuer },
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
          { group: 0x0020, elem: 0x000D, vr: 'UI', value: studyUid },
          { group: 0x0020, elem: 0x000E, vr: 'UI', value: seriesUid },
          { group: 0x0020, elem: 0x0011, vr: 'IS', value: String(seriesNumber) },
          { group: 0x0020, elem: 0x0013, vr: 'IS', value: String(instNum) },
          { group: 0x0020, elem: 0x0032, vr: 'DS', value: ipp.map(formatDs).join('\\') },
          { group: 0x0020, elem: 0x0037, vr: 'DS', value: iop.map(formatDs).join('\\') },
          { group: 0x0020, elem: 0x0052, vr: 'UI', value: frameOfRef },
          { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
          { group: 0x0028, elem: 0x0004, vr: 'CS', value: 'MONOCHROME2' },
          { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(ny) },
          { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(nx) },
          { group: 0x0028, elem: 0x0030, vr: 'DS', value: `${formatDs(rowSp)}\\${formatDs(colSp)}` },
          { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
          { group: 0x0028, elem: 0x0101, vr: 'US', value: u16Bytes(16) },
          { group: 0x0028, elem: 0x0102, vr: 'US', value: u16Bytes(15) },
          { group: 0x0028, elem: 0x0103, vr: 'US', value: u16Bytes(0) },
          ...(ascconvText ? [{ group: 0x0029, elem: 0x1020, vr: 'OB', value: new TextEncoder().encode(ascconvText) }] : []),
          { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: pxBuf },
        ],
      });
      slices.push({ sopUid, bytes });
      instNum += 1;
    }
  }
  return slices;
}

let pydicomAvailable = null;
function isPydicomAvailable() {
  if (pydicomAvailable !== null) return pydicomAvailable;
  try {
    execFileSync('python3', ['-c', 'import pydicom'], { stdio: 'ignore' });
    pydicomAvailable = true;
  } catch {
    pydicomAvailable = false;
  }
  return pydicomAvailable;
}

/** Validate derived MR DICOM files using independent parsers (Stage-1 JS parser always + Python pydicom when installed or REQUIRE_PYDICOM=1). */
function validateWithPydicom(files, expected) {
  // 1. Always validate every slice with the independent Stage-1 protocol parser.
  const seenSopsJs = new Set();
  for (const file of files) {
    const parsed = parseIndependentDicom(Buffer.from(file));
    assert.equal(parsed.transferSyntaxUid, TS_EXPLICIT_VR_LE);
    assert.equal(parsed.sopClassUid, SOP_MR_IMAGE_STORAGE);
    assert.equal(parsed.studyInstanceUid, expected.studyUid);
    assert.equal(parsed.seriesInstanceUid, expected.seriesUid);
    assert.equal(parsed.patientId, expected.patientId);
    assert.equal(parsed.issuerOfPatientId, expected.issuer);
    assert.equal(parsed.frameOfReferenceUid, expected.frameOfRef);
    assert.equal(parsed.modality, 'MR');
    assert.equal(parsed.hasPrivateTags, false);
    assert.equal(parsed.rows, expected.rows);
    assert.equal(parsed.columns, expected.cols);
    assert.ok(!seenSopsJs.has(parsed.sopInstanceUid));
    seenSopsJs.add(parsed.sopInstanceUid);
  }
  if (process.env.SKIP_PYDICOM === '1' || !isPydicomAvailable()) {
    if (process.env.REQUIRE_PYDICOM === '1') {
      throw new Error('REQUIRE_PYDICOM=1 set but python3 pydicom is not installed');
    }
    const landmarkSlice = parseDicomInstance(files[expected.landmark.slot]);
    const val = landmarkSlice.pixels[expected.landmark.row * expected.cols + expected.landmark.col];
    return { count: files.length, landmark: { center: val }, reader: 'independent-js' };
  }

  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'pacs-stage2-pydicom-'));
  try {
    const paths = [];
    for (let i = 0; i < files.length; i += 1) {
      const p = join(dir, `slice_${String(i).padStart(4, '0')}.dcm`);
      writeFileSync(p, files[i]);
      paths.push(p);
    }
    const script = `
import json, sys, pydicom
from pydicom.uid import MRImageStorage, ExplicitVRLittleEndian

paths = json.loads(sys.argv[1])
exp = json.loads(sys.argv[2])
seen_sops = set()
seen_ipps = set()
landmark_values = {}

for idx, p in enumerate(paths):
    ds = pydicom.dcmread(p, force=False)
    assert ds.file_meta.TransferSyntaxUID == ExplicitVRLittleEndian, f"bad TS {ds.file_meta.TransferSyntaxUID}"
    assert ds.file_meta.MediaStorageSOPClassUID == MRImageStorage
    assert ds.SOPClassUID == MRImageStorage
    assert str(ds.SOPInstanceUID) == str(ds.file_meta.MediaStorageSOPInstanceUID)
    assert str(ds.StudyInstanceUID) == exp["studyUid"]
    assert str(ds.SeriesInstanceUID) == exp["seriesUid"]
    assert str(ds.PatientID) == exp["patientId"]
    assert str(ds.IssuerOfPatientID) == exp["issuer"]
    assert str(ds.PatientName) == exp["patientName"]
    assert str(ds.FrameOfReferenceUID) == exp["frameOfRef"]
    assert str(ds.Modality) == "MR"
    assert list(ds.ImageType)[0] == "DERIVED"
    assert list(ds.ImageType)[2] == "T1 MAP"
    assert len(str(ds.DerivationDescription).strip()) > 0
    assert len(ds.SourceImageSequence) >= 4, f"must reference UNI, INV2, and both SA2RAGE echoes (got {len(ds.SourceImageSequence)})"
    assert float(ds.RescaleIntercept) == 0.0
    assert float(ds.RescaleSlope) == 1.0
    assert str(ds.RescaleType) == "ms"
    assert int(ds.SamplesPerPixel) == 1
    assert str(ds.PhotometricInterpretation) == "MONOCHROME2"
    assert int(ds.BitsAllocated) == 16 and int(ds.BitsStored) == 16 and int(ds.HighBit) == 15 and int(ds.PixelRepresentation) == 0
    # Zero private tags allowed
    priv = [el.tag for el in ds if el.tag.is_private]
    assert len(priv) == 0, f"unexpected private tags {priv}"
    # No invented ContentDate
    assert str(getattr(ds, "ContentDate", "")) != "20260101"
    # Verify required MR Image IOD Type 1/2/2C tags present
    for kw in [
        "ScanningSequence", "SequenceVariant", "MRAcquisitionType",
        "RepetitionTime", "EchoTime", "InversionTime", "EchoTrainLength",
        "PatientPosition", "PositionReferenceIndicator",
        "PatientBirthDate", "PatientSex", "StudyDate", "StudyTime", "AccessionNumber",
    ]:
        assert kw in ds, f"missing MR IOD tag {kw}"
    sop = str(ds.SOPInstanceUID)
    assert sop not in seen_sops
    seen_sops.add(sop)
    ipp = tuple(round(float(x), 3) for x in ds.ImagePositionPatient)
    assert ipp not in seen_ipps
    seen_ipps.add(ipp)
    arr = ds.pixel_array
    assert arr.shape == (exp["rows"], exp["cols"])
    if idx == exp["landmark"]["slot"]:
        landmark_values["center"] = float(arr[exp["landmark"]["row"], exp["landmark"]["col"]])

print(json.dumps({"count": len(paths), "landmark": landmark_values}))
`;
    const out = execFileSync('python3', ['-c', script, JSON.stringify(paths), JSON.stringify(expected)], {
      encoding: 'utf8',
    });
    return JSON.parse(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Stage 2 Easy-MP2RAGE workflow: retrieve UNI+INV2+SA2RAGE, compute T1, export derivedMR, pydicom IOD check, retries, restarts, cancel, expiry & read-back', async () => {
  const ab = p => {
    const b = readFileSync(p);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  const uniNii = await readNifti(ab(join(phantomDir, 'phantom_UNI.nii.gz')));
  const inv2Nii = await readNifti(ab(join(phantomDir, 'phantom_INV2.nii.gz')));
  const saNii = await readNifti(ab(join(phantomDir, 'phantom_SA2RAGE.nii.gz')));

  const studyUid = '1.2.826.0.1.3680043.10.900.1';
  const frameOfRef = '1.2.826.0.1.3680043.10.900.99';
  const uniSeriesUid = '1.2.826.0.1.3680043.10.900.10';
  const inv2SeriesUid = '1.2.826.0.1.3680043.10.900.11';
  const saSeriesUid = '1.2.826.0.1.3680043.10.900.12';

  const uniSlices = niftiVolumeToClassicDicomSeries(uniNii, {
    patientId: 'MP2-PAT01', issuer: 'HOSP-A', patientName: 'PHANTOM^MP2RAGE',
    studyUid, seriesUid: uniSeriesUid, sopPrefix: '1.2.826.0.1.3680043.10.900.100',
    frameOfRef, seriesDescription: 'MP2RAGE_UNI', seriesNumber: 1, imageType: 'ORIGINAL\\PRIMARY\\M\\UNI',
  });
  const inv2Slices = niftiVolumeToClassicDicomSeries(inv2Nii, {
    patientId: 'MP2-PAT01', issuer: 'HOSP-A', patientName: 'PHANTOM^MP2RAGE',
    studyUid, seriesUid: inv2SeriesUid, sopPrefix: '1.2.826.0.1.3680043.10.900.200',
    frameOfRef, seriesDescription: 'MP2RAGE_INV2', seriesNumber: 2, imageType: 'ORIGINAL\\PRIMARY\\M\\ND',
  });
  const saSlices = niftiVolumeToClassicDicomSeries(saNii, {
    patientId: 'MP2-PAT01', issuer: 'HOSP-A', patientName: 'PHANTOM^MP2RAGE',
    studyUid, seriesUid: saSeriesUid, sopPrefix: '1.2.826.0.1.3680043.10.900.300',
    frameOfRef, seriesDescription: 'SA2RAGE_B1', seriesNumber: 3, imageType: 'ORIGINAL\\PRIMARY\\M',
  });

  // Record original hashes so we prove originals remain untouched in the PACS!
  const originalHashes = new Map();
  for (const s of [...uniSlices, ...inv2Slices, ...saSlices]) {
    originalHashes.set(s.sopUid, await sha256Hex(s.bytes));
  }

  const dataDir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'pacs-stage2-node-'));
  let nowMs = Date.now();
  const pacsConfig = {
    limits: {
      ownerBytes: 64 * 1024 * 1024,
      installationBytes: 128 * 1024 * 1024,
      maxInstances: 512,
      retentionSeconds: 3600,
      searchSeconds: 300,
      maxSearchResults: 10,
      receiverSpoolBytes: 64 * 1024 * 1024,
    },
    audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
    cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
    nodes: [{
      id: 'lab',
      profileRevision: 'r1',
      destinationIdentity: 'pacs-lab-1',
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      verification: ['query'],
      adapter: { type: 'memory', name: 'lab' },
    }],
  };

  let server = await startReferenceServer({
    token: 'stage2-secret',
    dataDir,
    pacs: pacsConfig,
    clock: () => nowMs,
  });

  try {
    const mem = server.pacs.memoryBackend('lab');
    for (const s of [...uniSlices, ...inv2Slices, ...saSlices]) {
      mem.insertRemote(Buffer.from(s.bytes));
    }

    // Pair Owner A + Owner B (to verify owner isolation).
    const clientA = new ComputeClient({ baseUrl: server.origin });
    const sessA = await clientA.pair('stage2-secret');
    const clientB = new ComputeClient({ baseUrl: server.origin });
    await clientB.pair('stage2-secret');

    // Before grant, discovery omits `dicom`.
    assert.equal(hasDicomCapability(await clientA.info()), false);

    server.pacs.grantOwner({
      owner: sessA.clientId,
      principal: 'dr-stage2',
      nodeId: 'lab',
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      studyScope: { allowAllStudies: true },
    });

    const infoA = await clientA.info();
    assert.equal(hasDicomCapability(infoA), true);
    assert.equal(hasDicomCapability(await clientB.info()), false);

    // 1. Search and retrieve all 3 series (UNI, INV2 on identical grid + SA2RAGE).
    const search = await clientA.dicomSearch({
      nodeId: 'lab',
      profileRevision: 'r1',
      filters: { patientId: 'MP2-PAT01' },
    });
    assert.equal(search.studies.length, 1);
    const bySeriesUid = new Map(search.studies[0].series.map(s => [s.seriesInstanceUid, s.seriesId]));
    assert.equal(bySeriesUid.size, 3);

    const retCreated = await clientA.dicomRetrieve({
      searchId: search.searchId,
      inputs: [
        { role: 'uni', seriesId: bySeriesUid.get(uniSeriesUid) },
        { role: 'inv2', seriesId: bySeriesUid.get(inv2SeriesUid) },
        { role: 'sa2rage', seriesId: bySeriesUid.get(saSeriesUid) },
      ],
    });
    const retDone = await clientA.dicomWatchTransfer(retCreated.transferId);
    assert.equal(retDone.state, 'ready');

    // Cross-owner denial check.
    await assert.rejects(() => clientB.dicomRetrieval(retCreated.retrievalId), { code: 'not-found', status: 404 });

    const detail = await clientA.dicomRetrieval(retCreated.retrievalId);
    const roleSeriesBytes = {};
    for (const inp of detail.manifest.inputs) {
      roleSeriesBytes[inp.role] = [];
      for (const obj of inp.objects) {
        const blob = await clientA.dicomInstance(retCreated.retrievalId, obj.objectId);
        roleSeriesBytes[inp.role].push(new Uint8Array(await blob.arrayBuffer()));
      }
    }

    // 2. Build validated SourceContext (same-grid UNI & INV2 stay distinct!).
    const sourceContext = await buildSourceContext({ retrieval: detail, roleSeriesBytes });
    assert.notEqual(sourceContext.roles.uni.seriesInstanceUid, sourceContext.roles.inv2.seriesInstanceUid);
    assert.deepEqual(sourceContext.roles.uni.dims, sourceContext.roles.inv2.dims);
    assert.equal(sourceContext.roles.sa2rage.dims[3], 2);

    // 3. Compute quantitative T1 map (ms) via REAL Easy-MP2RAGE WASM core!
    const uni = sourceContext.roles.uni;
    const inv2 = sourceContext.roles.inv2;
    const sa = sourceContext.roles.sa2rage;
    const t1Res = mp2rageWasm.t1map_sa2rage(
      uni.data,
      inv2.data,
      sa.data,
      Uint32Array.from(uni.dims.slice(0, 3)),
      uni.affine,
      Uint32Array.from(sa.dims.slice(0, 3)),
      sa.affine,
      MP_PARAMS,
      SA_PARAMS,
      false,
    );
    const t1Data = t1Res.t1;
    const t1Dims = Array.from(t1Res.dims);
    assert.deepEqual(t1Dims, uni.dims.slice(0, 3));

    // Find a non-zero interior landmark voxel in the phantom brain!
    const midK = Math.floor(t1Dims[2] / 2);
    const midJ = Math.floor(t1Dims[1] / 2);
    const midI = Math.floor(t1Dims[0] / 2);
    const centerExpectedMs = t1Data[midI + t1Dims[0] * (midJ + t1Dims[1] * midK)];
    assert.ok(centerExpectedMs > 300 && centerExpectedMs < 5000, `expected physiological phantom T1, got ${centerExpectedMs} ms`);

    // 4. Reserve export, serialize pure derivedMR with pixel self-check, upload & seal!
    const resultDigest = await computeResultDigest({ data: t1Data, dims: t1Dims, affine: uni.affine, unit: 'ms' });
    const exportSpec = {
      retrievalId: sourceContext.retrievalId,
      nodeId: 'lab',
      profileRevision: 'r1',
      family: 'derivedMR',
      method: { app: 'easy-mp2rage', version: '0.8', mode: 'sa2rage' },
      resultDigest,
      mapping: { spatialReferenceRole: 'uni', contributingRoles: ['inv2', 'sa2rage'] },
      objectCount: uni.slices.length,
    };
    const reservation = await clientA.dicomCreateExport(exportSpec);

    // Natural-key retry under a NEW idempotency key MUST reuse the exact same exportId & UIDs!
    const reservationReplay = await clientA.dicomCreateExport(exportSpec);
    assert.equal(reservationReplay.exportId, reservation.exportId);
    assert.equal(reservationReplay.seriesInstanceUid, reservation.seriesInstanceUid);
    assert.deepEqual(reservationReplay.slots, reservation.slots);

    const serialized = await serializeDerivedMrSeries({
      data: t1Data,
      dims: t1Dims,
      affine: uni.affine,
      sourceContext,
      spatialReferenceRole: 'uni',
      contributingRoles: ['inv2', 'sa2rage'],
      reservation,
      method: exportSpec.method,
      seriesDescription: 'T1 map (ms) - Easy-MP2RAGE',
      rescaleType: 'ms',
    });
    assert.equal(serialized.slots.length, uni.slices.length);
    assert.ok(serialized.worstPixelError <= 0.5);

    // 5. Independent pydicom IOD + pixel validation!
    const pydicomReport = validateWithPydicom(serialized.slots.map(s => s.bytes), {
      studyUid,
      seriesUid: reservation.seriesInstanceUid,
      patientId: 'MP2-PAT01',
      issuer: 'HOSP-A',
      patientName: 'PHANTOM^MP2RAGE',
      frameOfRef,
      rows: t1Dims[1],
      cols: t1Dims[0],
      landmark: { slot: midK, row: midJ, col: midI },
    });
    assert.equal(pydicomReport.count, uni.slices.length);
    assert.ok(Math.abs(pydicomReport.landmark.center - centerExpectedMs) <= 0.5);

    for (const slotObj of serialized.slots) {
      await clientA.dicomUploadExportObject(reservation.exportId, slotObj.slot, slotObj.bytes);
    }
    const sealed = await clientA.dicomSealExport(reservation.exportId);
    assert.equal(sealed.status, 'sealed');

    // 6. Partial failure (reject slot 1) -> retry reuses exact same UIDs and finishes accepted!
    mem.setStoreBehavior({ type: 'reject_slot', slot: 1 });
    const tx1 = await clientA.dicomCreateTransfer({
      exportId: sealed.exportId,
      manifestDigest: sealed.manifestDigest,
      profileRevision: 'r1',
    });
    const partial = await clientA.dicomWatchTransfer(tx1.transferId);
    assert.equal(partial.state, 'partial');
    assert.equal(partial.counts.rejected, 1);

    // Repeating POST /transfers under a new key returns the SAME transferId (no duplicate series!).
    const txSame = await clientA.dicomCreateTransfer({
      exportId: sealed.exportId,
      manifestDigest: sealed.manifestDigest,
      profileRevision: 'r1',
    });
    assert.equal(txSame.transferId, tx1.transferId);

    // Retry rejected slot -> accepted!
    mem.setStoreBehavior({ type: 'accept_all' });
    await clientA.dicomRetryTransfer(tx1.transferId);
    const accepted = await clientA.dicomWatchTransfer(tx1.transferId);
    assert.equal(accepted.state, 'accepted');
    assert.equal(accepted.counts.accepted, uni.slices.length);
    assert.equal(accepted.verification.query.complete, true);

    // 7. Retrieve stored derived T1 series back from the PACS and verify pixels, landmarks, geometry & units!
    const storedSeries = [...mem.remote.values()]
      .filter(buf => parseDicomInstance(buf).seriesInstanceUid === reservation.seriesInstanceUid);
    assert.equal(storedSeries.length, uni.slices.length, 'exactly one derived result series stored in PACS');
    const readBack = verifyReadBackSeries({
      retrievedInstancesBytes: storedSeries.map(buf => new Uint8Array(buf)),
      expectedData: t1Data,
      dims: t1Dims,
      affine: uni.affine,
      sourceContext,
      spatialReferenceRole: 'uni',
      expectedSeriesUid: reservation.seriesInstanceUid,
      expectedSopUids: reservation.slots.map(s => s.sopInstanceUid),
      landmarks: [{ name: 'phantom-center', slot: midK, row: midJ, col: midI }],
    });
    assert.equal(readBack.verifiedCount, uni.slices.length);
    assert.ok(readBack.worstPixelError <= 0.5);
    assert.equal(readBack.unit, 'ms');
    assert.ok(Math.abs(readBack.landmarks[0].readBackValue - centerExpectedMs) <= 0.5);

    // 8. Verify EVERY original UNI/INV2/SA2RAGE instance in PACS is completely unchanged!
    for (const [sopUid, expectedHash] of originalHashes.entries()) {
      const buf = mem.remote.get(sopUid);
      assert.ok(buf, `original SOP ${sopUid} must still exist in PACS`);
      assert.equal(await sha256Hex(buf), expectedHash, `original SOP ${sopUid} must be byte-for-byte unchanged`);
    }

    // 9. Lost acknowledgement (`unknown` blocks resend until operator evidence) + gateway restart + cancel + expiry!
    const mutatedT1 = t1Data.slice();
    mutatedT1[0] = 42;
    const exp2Spec = {
      ...exportSpec,
      resultDigest: await computeResultDigest({ data: mutatedT1, dims: t1Dims, affine: uni.affine, unit: 'ms' }),
    };
    const res2 = await clientA.dicomCreateExport(exp2Spec);
    const ser2 = await serializeDerivedMrSeries({
      data: mutatedT1,
      dims: t1Dims,
      affine: uni.affine,
      sourceContext,
      spatialReferenceRole: 'uni',
      contributingRoles: ['inv2', 'sa2rage'],
      reservation: res2,
      method: exp2Spec.method,
    });
    for (const s of ser2.slots) await clientA.dicomUploadExportObject(res2.exportId, s.slot, s.bytes);
    const sealed2 = await clientA.dicomSealExport(res2.exportId);
    assert.ok(sealed2.priorDeliveries.length >= 1, 'review must surface prior delivery for same source inventory');

    mem.setStoreBehavior({ type: 'unknown_slot', slot: 0 });
    const tx2 = await clientA.dicomCreateTransfer({
      exportId: sealed2.exportId,
      manifestDigest: sealed2.manifestDigest,
      profileRevision: 'r1',
    });
    const unk = await clientA.dicomWatchTransfer(tx2.transferId);
    assert.equal(unk.state, 'unknown');
    await assert.rejects(() => clientA.dicomRetryTransfer(tx2.transferId), { code: 'conflict', status: 409 });

    // Operator records non-delivery evidence on slot 0 -> cancel works cleanly!
    server.pacs.recordSlotEvidence(tx2.transferId, 0, 'rejected', 'op-1', 'confirmed absent on archive');
    await clientA.dicomCancelTransfer(tx2.transferId);

    // Restart gateway cleanly and confirm state persists & delete removes staged data!
    const savedTokA = clientA.token;
    await server.close();
    server = await startReferenceServer({
      token: 'stage2-secret',
      dataDir,
      pacs: pacsConfig,
      clock: () => nowMs,
    });
    const clientAAfterRestart = new ComputeClient({ baseUrl: server.origin, token: savedTokA });
    const afterRestartSnap = await clientAAfterRestart.dicomTransfer(tx1.transferId);
    assert.equal(afterRestartSnap.state, 'accepted');

    // Expiry removes staged data & returns 410 expired (while preserving protected delivery record!).
    nowMs += 4000 * 1000;
    await server.pacs.sweepExpired();
    await assert.rejects(() => clientAAfterRestart.dicomRetrieval(retCreated.retrievalId), { code: 'expired', status: 410 });
    assert.ok(server.pacs.protectedDeliveries().length >= 1);

    // Revocation immediately invalidates credentials (401).
    await server.pacs.revokeOwner(sessA.clientId, 'op-1');
    await assert.rejects(() => clientAAfterRestart.dicomSearch({
      nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'MP2-PAT01' },
    }), { status: 401 });
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function extractMultipartFirstPart(contentType, bodyBuf) {
  const m = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m) return bodyBuf;
  const delim = Buffer.from(`--${m[1] || m[2]}`);
  let pos = bodyBuf.indexOf(delim);
  while (pos >= 0) {
    pos += delim.length;
    if (bodyBuf.subarray(pos, pos + 2).equals(Buffer.from('--'))) break;
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2;
    else if (bodyBuf[pos] === 0x0a) pos += 1;
    let sep = bodyBuf.indexOf(Buffer.from('\r\n\r\n'), pos);
    let sepLen = 4;
    if (sep < 0) {
      sep = bodyBuf.indexOf(Buffer.from('\n\n'), pos);
      sepLen = 2;
    }
    if (sep < 0) break;
    const partStart = sep + sepLen;
    const next = bodyBuf.indexOf(delim, partStart);
    if (next < 0) break;
    let partEnd = next;
    if (partEnd >= 2 && bodyBuf[partEnd - 2] === 0x0d && bodyBuf[partEnd - 1] === 0x0a) partEnd -= 2;
    else if (partEnd >= 1 && bodyBuf[partEnd - 1] === 0x0a) partEnd -= 1;
    const part = bodyBuf.subarray(partStart, partEnd);
    if (part.length > 0) return Buffer.from(part);
    pos = next;
  }
  return bodyBuf;
}

async function startInProcessDicomWebPacs() {
  const instances = new Map(); // sopUid -> { bytes, parsed }
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const q = url.searchParams;

    if (req.method === 'GET' && path === '/studies') {
      const studies = new Map();
      for (const { parsed } of instances.values()) {
        if (q.get('PatientID') && q.get('PatientID') !== parsed.patientId) continue;
        if (q.get('StudyInstanceUID') && q.get('StudyInstanceUID') !== parsed.studyInstanceUid) continue;
        if (!studies.has(parsed.studyInstanceUid)) {
          studies.set(parsed.studyInstanceUid, {
            '0020000D': { vr: 'UI', Value: [parsed.studyInstanceUid] },
            '00100020': { vr: 'LO', Value: [parsed.patientId] },
            '00100021': { vr: 'LO', Value: [parsed.issuerOfPatientId] },
            '00100010': { vr: 'PN', Value: [{ Alphabetic: parsed.originalAttributes.patientName }] },
            '00100030': { vr: 'DA', Value: [parsed.originalAttributes.patientBirthDate] },
            '00100040': { vr: 'CS', Value: [parsed.originalAttributes.patientSex] },
            '00080050': { vr: 'SH', Value: [parsed.originalAttributes.accessionNumber] },
            '00080020': { vr: 'DA', Value: [parsed.studyDate] },
            '00081030': { vr: 'LO', Value: [parsed.studyDescription] },
          });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify([...studies.values()]));
      return;
    }

    const seriesMatch = path.match(/^\/studies\/([^/]+)\/series$/);
    if (req.method === 'GET' && seriesMatch) {
      const studyUid = decodeURIComponent(seriesMatch[1]);
      const series = new Map();
      for (const { parsed } of instances.values()) {
        if (parsed.studyInstanceUid !== studyUid) continue;
        if (!series.has(parsed.seriesInstanceUid)) {
          series.set(parsed.seriesInstanceUid, {
            '0020000E': { vr: 'UI', Value: [parsed.seriesInstanceUid] },
            '00080060': { vr: 'CS', Value: [parsed.modality] },
            '0008103E': { vr: 'LO', Value: [parsed.seriesDescription] },
            '00200011': { vr: 'IS', Value: [parsed.seriesNumber ?? 1] },
            '00201209': { vr: 'IS', Value: [0] },
          });
        }
        series.get(parsed.seriesInstanceUid)['00201209'].Value[0] += 1;
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify([...series.values()]));
      return;
    }

    const instMatch = path.match(/^\/studies\/([^/]+)\/series\/([^/]+)\/instances$/);
    if (req.method === 'GET' && instMatch) {
      const studyUid = decodeURIComponent(instMatch[1]);
      const seriesUid = decodeURIComponent(instMatch[2]);
      const filterSop = q.get('SOPInstanceUID');
      const items = [];
      for (const { parsed } of instances.values()) {
        if (parsed.studyInstanceUid !== studyUid || parsed.seriesInstanceUid !== seriesUid) continue;
        if (filterSop && parsed.sopInstanceUid !== filterSop) continue;
        items.push({ '00080018': { vr: 'UI', Value: [parsed.sopInstanceUid] } });
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify(items));
      return;
    }

    const wadoMatch = path.match(/^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)$/);
    if (req.method === 'GET' && wadoMatch) {
      const sopUid = decodeURIComponent(wadoMatch[3]);
      const rec = instances.get(sopUid);
      if (!rec) {
        res.writeHead(404);
        res.end();
        return;
      }
      const boundary = 'nd-dicomweb-boundary';
      const head = Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`);
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
      res.writeHead(200, { 'Content-Type': `multipart/related; type="application/dicom"; boundary=${boundary}` });
      res.end(Buffer.concat([head, rec.bytes, tail]));
      return;
    }

    if (req.method === 'POST' && path === '/studies') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = extractMultipartFirstPart(req.headers['content-type'], Buffer.concat(chunks));
      const parsed = parseDicomInstance(raw);
      instances.set(parsed.sopInstanceUid, { bytes: Buffer.from(raw), parsed });
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify({
        '00081199': {
          vr: 'SQ',
          Value: [{
            '00081150': { vr: 'UI', Value: [parsed.sopClassUid] },
            '00081155': { vr: 'UI', Value: [parsed.sopInstanceUid] },
          }],
        },
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    insertInstance(buf) {
      const parsed = parseDicomInstance(buf);
      instances.set(parsed.sopInstanceUid, { bytes: Buffer.from(buf), parsed });
    },
    listSeriesInstances(seriesUid) {
      return [...instances.values()]
        .filter(rec => rec.parsed.seriesInstanceUid === seriesUid)
        .map(rec => new Uint8Array(rec.bytes));
    },
    close() {
      return new Promise(r => server.close(() => r()));
    },
  };
}

// Optional: run the exact same Stage 2 Easy-MP2RAGE workflow against the compiled Rust binary when present!
const rustBinary = process.env.COMPUTE_SERVER_BINARY
  || join(repoRoot, 'exes/compute-server/target/release/neurodesk-compute');

test('Stage 2 Easy-MP2RAGE workflow against compiled Rust neurodesk-compute binary (DICOMweb + pydicom)', {
  skip: !existsSync(rustBinary) ? `Rust binary not built at ${rustBinary}` : false,
}, async () => {
  const ab = p => {
    const b = readFileSync(p);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  const uniNii = await readNifti(ab(join(phantomDir, 'phantom_UNI.nii.gz')));
  const inv2Nii = await readNifti(ab(join(phantomDir, 'phantom_INV2.nii.gz')));
  const saNii = await readNifti(ab(join(phantomDir, 'phantom_SA2RAGE.nii.gz')));

  const studyUid = '1.2.826.0.1.3680043.10.950.1';
  const frameOfRef = '1.2.826.0.1.3680043.10.950.99';
  const uniSeriesUid = '1.2.826.0.1.3680043.10.950.10';
  const inv2SeriesUid = '1.2.826.0.1.3680043.10.950.11';
  const saSeriesUid = '1.2.826.0.1.3680043.10.950.12';

  const uniSlices = niftiVolumeToClassicDicomSeries(uniNii, {
    patientId: 'RUST-PAT01', issuer: 'HOSP-R', patientName: 'RUST^PHANTOM',
    studyUid, seriesUid: uniSeriesUid, sopPrefix: '1.2.826.0.1.3680043.10.950.100',
    frameOfRef, seriesDescription: 'MP2RAGE_UNI', seriesNumber: 1, imageType: 'ORIGINAL\\PRIMARY\\M\\UNI',
  });
  const inv2Slices = niftiVolumeToClassicDicomSeries(inv2Nii, {
    patientId: 'RUST-PAT01', issuer: 'HOSP-R', patientName: 'RUST^PHANTOM',
    studyUid, seriesUid: inv2SeriesUid, sopPrefix: '1.2.826.0.1.3680043.10.950.200',
    frameOfRef, seriesDescription: 'MP2RAGE_INV2', seriesNumber: 2, imageType: 'ORIGINAL\\PRIMARY\\M\\ND',
  });
  const saSlices = niftiVolumeToClassicDicomSeries(saNii, {
    patientId: 'RUST-PAT01', issuer: 'HOSP-R', patientName: 'RUST^PHANTOM',
    studyUid, seriesUid: saSeriesUid, sopPrefix: '1.2.826.0.1.3680043.10.950.300',
    frameOfRef, seriesDescription: 'SA2RAGE_B1', seriesNumber: 3, imageType: 'ORIGINAL\\PRIMARY\\M',
  });

  const mockPacs = await startInProcessDicomWebPacs();
  for (const s of [...uniSlices, ...inv2Slices, ...saSlices]) {
    mockPacs.insertInstance(Buffer.from(s.bytes));
  }

  const dataDir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'pacs-stage2-rust-'));
  const cfgPath = join(dataDir, 'pacs.json');
  writeFileSync(cfgPath, JSON.stringify({
    limits: {
      ownerBytes: 64 * 1024 * 1024,
      installationBytes: 128 * 1024 * 1024,
      maxInstances: 512,
      retentionSeconds: 3600,
      searchSeconds: 300,
      maxSearchResults: 10,
      receiverSpoolBytes: 64 * 1024 * 1024,
    },
    audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
    cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
    nodes: [{
      id: 'lab',
      profileRevision: 'r1',
      destinationIdentity: 'dicomweb-lab-1',
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      verification: ['query'],
      acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
      acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
      duplicatePolicy: 'reject',
      coercionPolicy: 'none',
      adapter: {
        type: 'dicomweb',
        qidoUrl: mockPacs.url,
        wadoUrl: mockPacs.url,
        stowUrl: mockPacs.url,
      },
    }],
  }, null, 2));

  const { createServer: createNetServer } = await import('node:net');
  const port = await new Promise((resolvePort, rejectPort) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolvePort(p));
    });
    s.on('error', rejectPort);
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(rustBinary, [
    'serve',
    '--data-dir', dataDir,
    '--listen', `127.0.0.1:${port}`,
    '--token', 'rust-stage2-secret',
    '--allow-origin', 'https://webapps.neurodesk.org',
    '--runner', 'simulate',
    '--insecure-http',
    '--pacs-config', cfgPath,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  try {
    let logs = '';
    child.stdout.on('data', c => { logs += c.toString('utf8'); });
    child.stderr.on('data', c => { logs += c.toString('utf8'); });
    const deadline = Date.now() + 15000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/api/v1/info`);
        if (res.ok) { ready = true; break; }
      } catch { /* retry */ }
      await new Promise(r => setTimeout(r, 80));
    }
    if (!ready) throw new Error(`Rust server did not become ready: ${logs}`);

    const client = new ComputeClient({ baseUrl });
    const sess = await client.pair('rust-stage2-secret');

    // Grant via live operator.sock CLI!
    execFileSync(rustBinary, [
      'pacs', 'grant',
      '--data-dir', dataDir,
      '--pacs-config', cfgPath,
      '--owner', sess.clientId,
      '--principal', 'dr-rust',
      '--node', 'lab',
      '--operations', 'search,retrieve,store',
      '--output-families', 'derivedMR',
      '--allow-all-studies',
    ], { stdio: 'pipe' });

    const info = await client.info();
    assert.equal(hasDicomCapability(info), true);

    const search = await client.dicomSearch({
      nodeId: 'lab',
      profileRevision: 'r1',
      filters: { patientId: 'RUST-PAT01' },
    });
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
      nodeId: 'lab',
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
    const done = await client.dicomWatchTransfer(tx.transferId);
    assert.equal(done.state, 'accepted');
    assert.equal(done.verification.query.complete, true);

    // Read-back + independent pydicom verification from the DICOMweb PACS!
    const stored = mockPacs.listSeriesInstances(reservation.seriesInstanceUid);
    assert.equal(stored.length, uni.slices.length);
    const midK = Math.floor(t1Dims[2] / 2);
    const midJ = Math.floor(t1Dims[1] / 2);
    const midI = Math.floor(t1Dims[0] / 2);
    const py = validateWithPydicom(stored, {
      studyUid, seriesUid: reservation.seriesInstanceUid,
      patientId: 'RUST-PAT01', issuer: 'HOSP-R', patientName: 'RUST^PHANTOM',
      frameOfRef, rows: t1Dims[1], cols: t1Dims[0],
      landmark: { slot: midK, row: midJ, col: midI },
    });
    assert.equal(py.count, uni.slices.length);
    const rb = verifyReadBackSeries({
      retrievedInstancesBytes: stored,
      expectedData: t1Data, dims: t1Dims, affine: uni.affine,
      sourceContext, spatialReferenceRole: 'uni',
      expectedSeriesUid: reservation.seriesInstanceUid,
      expectedSopUids: reservation.slots.map(s => s.sopInstanceUid),
      landmarks: [{ name: 'center', slot: midK, row: midJ, col: midI }],
    });
    assert.equal(rb.verifiedCount, uni.slices.length);
    assert.ok(rb.worstPixelError <= 0.5);
  } finally {
    child.kill('SIGTERM');
    await mockPacs.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
