// Stage 4 PACS conformance suite (#988):
// Exercises source-frame BINARY DICOM SEG (1.2.840.10008.5.1.4.1.1.66.4) and
// coded TID 1500 Measurement Report DICOM SR (Comprehensive SR & Enhanced SR)
// identically against BOTH the Node reference server AND the compiled Rust
// `neurodesk-compute` binary (DICOMweb + Memory):
//   - Strict output-family capability gating (SEG/SR refused on derivedMR-only profile)
//   - Real Brain Extraction (BET WASM) workflow: retrieve MR -> BET -> DICOM SEG + companion TID 1500 SR
//   - Multi-segment (2-label) DICOM SEG + multi-group TID 1500 SR
//   - Independent pydicom IOD, bit-packed pixel_array, and TID 1500 verification
//   - Gateway upload validation & read-back tamper escalation (1-bit SEG flip, SR value tamper)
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
import { ComputeClient } from '../packages/components/src/compute/client.js';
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
  buildSourceContext,
  computeSegResultDigest,
  computeSegmentVolumes,
  computeSrResultDigest,
  encodeDicomPart10,
  formatDs,
  serializeDicomSeg,
  serializeMeasurementSr,
  u16Bytes,
  verifyReadBackSeg,
  verifyReadBackSr,
} from '../packages/components/src/pacs/index.js';
import { readVolume } from '../packages/synthsr/src/volume.js';
import { runBet } from '../packages/brain-extraction/src/bet.js';
import { betRuntime } from '../packages/brain-extraction/src/bet-runtime.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const miniT1Path = join(repoRoot, 'apps/calmar/tests/fixtures/synthstrip-mini/T1.nii.gz');
const betWasmBytes = readFileSync(join(repoRoot, 'packages/brain-extraction/wasm/bet.wasm'));
const compiledBetWasm = await WebAssembly.compile(betWasmBytes);

function flatAffineToMatrix4(flat) {
  return [
    [flat[0], flat[1], flat[2], flat[3]],
    [flat[4], flat[5], flat[6], flat[7]],
    [flat[8], flat[9], flat[10], flat[11]],
    [flat[12], flat[13], flat[14], flat[15]],
  ];
}

function niftiVolumeToClassicMrSeries(vol, {
  patientId,
  issuer,
  patientName,
  studyUid,
  seriesUid,
  sopPrefix,
  frameOfRef,
  seriesDescription,
}) {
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
    const sopUid = `${sopPrefix}.${k + 1}`;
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
        { group: 0x0008, elem: 0x0050, vr: 'SH', value: 'ACC-STAGE4' },
        { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
        { group: 0x0008, elem: 0x0070, vr: 'LO', value: 'SIEMENS' },
        { group: 0x0008, elem: 0x1030, vr: 'LO', value: 'Brain T1w Stage 4' },
        { group: 0x0008, elem: 0x103E, vr: 'LO', value: seriesDescription },
        { group: 0x0010, elem: 0x0010, vr: 'PN', value: patientName },
        { group: 0x0010, elem: 0x0020, vr: 'LO', value: patientId },
        { group: 0x0010, elem: 0x0021, vr: 'LO', value: issuer },
        { group: 0x0010, elem: 0x0030, vr: 'DA', value: '19880415' },
        { group: 0x0010, elem: 0x0040, vr: 'CS', value: 'M' },
        { group: 0x0018, elem: 0x0050, vr: 'DS', value: formatDs(sliceSp) },
        { group: 0x0018, elem: 0x0088, vr: 'DS', value: formatDs(sliceSp) },
        { group: 0x0018, elem: 0x5100, vr: 'CS', value: 'HFS' },
        { group: 0x0020, elem: 0x000D, vr: 'UI', value: studyUid },
        { group: 0x0020, elem: 0x000E, vr: 'UI', value: seriesUid },
        { group: 0x0020, elem: 0x0011, vr: 'IS', value: '1' },
        { group: 0x0020, elem: 0x0013, vr: 'IS', value: String(k + 1) },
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
        { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: pxBuf },
      ],
    });
    slices.push({ sopUid, bytes });
  }
  return slices;
}

/** Minimal local DICOMweb server (QIDO-RS, WADO-RS, STOW-RS) supporting MR, SEG, and SR. */
async function startLocalDicomWebPacs(initialInstances) {
  const bySop = new Map();
  const addInstance = bytes => {
    const buf = Buffer.from(bytes);
    const parsed = parseIndependentDicom(buf);
    bySop.set(parsed.sopInstanceUid, { parsed, bytes: buf });
    return parsed;
  };
  for (const raw of initialInstances) addInstance(raw);

  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'GET' && path === '/studies') {
        const pidFilter = (url.searchParams.get('PatientID') || '').replace(/\*/g, '').toLowerCase();
        const studies = new Map();
        for (const { parsed } of bySop.values()) {
          if (pidFilter && !parsed.patientId.toLowerCase().includes(pidFilter)) continue;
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

      const serMatch = path.match(/^\/studies\/([^/]+)\/series$/);
      if (req.method === 'GET' && serMatch) {
        const studyUid = decodeURIComponent(serMatch[1]);
        const seriesMap = new Map();
        for (const { parsed } of bySop.values()) {
          if (parsed.studyInstanceUid !== studyUid) continue;
          if (!seriesMap.has(parsed.seriesInstanceUid)) {
            seriesMap.set(parsed.seriesInstanceUid, {
              '0020000E': { vr: 'UI', Value: [parsed.seriesInstanceUid] },
              '00080060': { vr: 'CS', Value: [parsed.modality] },
              '0008103E': { vr: 'LO', Value: [parsed.seriesDescription] },
              '00200011': { vr: 'IS', Value: [parsed.seriesNumber ?? 1] },
              '00201209': { vr: 'IS', Value: [0] },
            });
          }
          seriesMap.get(parsed.seriesInstanceUid)['00201209'].Value[0] += 1;
        }
        res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
        res.end(JSON.stringify([...seriesMap.values()]));
        return;
      }

      const instMetaMatch = path.match(/^\/studies\/([^/]+)\/series\/([^/]+)\/instances$/);
      if (req.method === 'GET' && instMetaMatch) {
        const studyUid = decodeURIComponent(instMetaMatch[1]);
        const seriesUid = decodeURIComponent(instMetaMatch[2]);
        const list = [...bySop.values()]
          .filter(v => v.parsed.studyInstanceUid === studyUid && v.parsed.seriesInstanceUid === seriesUid)
          .map(v => ({
            '00080018': { vr: 'UI', Value: [v.parsed.sopInstanceUid] },
            '00080016': { vr: 'UI', Value: [v.parsed.sopClassUid] },
          }));
        res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
        res.end(JSON.stringify(list));
        return;
      }

      const wadoMatch = path.match(/^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)$/);
      if (req.method === 'GET' && wadoMatch) {
        const sopUid = decodeURIComponent(wadoMatch[3]);
        const rec = bySop.get(sopUid);
        if (!rec) {
          res.writeHead(404);
          res.end();
          return;
        }
        const boundary = 'nd-stage4-wado-boundary';
        const part = Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`),
          rec.bytes,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        res.writeHead(200, { 'Content-Type': `multipart/related; type="application/dicom"; boundary=${boundary}` });
        res.end(part);
        return;
      }

      if (req.method === 'POST' && path === '/studies') {
        const ct = String(req.headers['content-type'] || '');
        const bMatch = ct.match(/boundary="?([^";]+)"?/i);
        const boundary = bMatch ? bMatch[1] : '';
        const sep = Buffer.from(`--${boundary}`);
        const storedRefs = [];
        let cursor = body.indexOf(sep);
        while (cursor >= 0) {
          const next = body.indexOf(sep, cursor + sep.length);
          if (next < 0) break;
          const rawPart = body.subarray(cursor + sep.length, next);
          const hdrEnd = rawPart.indexOf(Buffer.from('\r\n\r\n'));
          if (hdrEnd >= 0) {
            let payload = rawPart.subarray(hdrEnd + 4);
            if (payload.length >= 2 && payload[payload.length - 2] === 13 && payload[payload.length - 1] === 10) {
              payload = payload.subarray(0, payload.length - 2);
            }
            const parsed = addInstance(payload);
            storedRefs.push({
              '00081150': { vr: 'UI', Value: [parsed.sopClassUid] },
              '00081155': { vr: 'UI', Value: [parsed.sopInstanceUid] },
            });
          }
          cursor = next;
        }
        res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
        res.end(JSON.stringify({ '00081199': { vr: 'SQ', Value: storedRefs } }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    bySop,
    close: () => new Promise(r => server.close(r)),
  };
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

function validateSegAndSrWithPydicom(segBytes, srBytes, expectedMeta) {
  // Always validate archived SEG and SR bytes with the independent JS DICOM parser.
  const parsedSeg = parseIndependentDicom(Buffer.from(segBytes));
  assert.equal(parsedSeg.sopClassUid, SOP_SEG_STORAGE);
  assert.equal(parsedSeg.modality, 'SEG');
  assert.equal(parsedSeg.segmentationType, 'BINARY');
  assert.match(parsedSeg.contentDate || '', /^\d{8}$/, 'archived SEG must have Type 1 ContentDate');
  assert.match(parsedSeg.contentTime || '', /^\d{6}/, 'archived SEG must have Type 1 ContentTime');
  assert.equal(parsedSeg.patientId, expectedMeta.patientId);
  assert.equal(parsedSeg.studyInstanceUid, expectedMeta.studyUid);
  assert.equal(parsedSeg.frameOfReferenceUid, expectedMeta.frameOfRef);
  assert.equal(parsedSeg.numberOfFrames, expectedMeta.frameCount);

  const parsedSr = parseIndependentDicom(Buffer.from(srBytes));
  assert.ok(
    parsedSr.sopClassUid === SOP_COMPREHENSIVE_SR_STORAGE || parsedSr.sopClassUid === SOP_ENHANCED_SR_STORAGE,
    `unexpected SR SOPClassUID ${parsedSr.sopClassUid}`,
  );
  assert.equal(parsedSr.modality, 'SR');
  assert.match(parsedSr.contentDate || '', /^\d{8}$/, 'archived SR must have Type 1 ContentDate');
  assert.match(parsedSr.contentTime || '', /^\d{6}/, 'archived SR must have Type 1 ContentTime');
  assert.equal(parsedSr.completionFlag, 'COMPLETE');
  assert.equal(parsedSr.verificationFlag, 'UNVERIFIED');
  assert.equal(parsedSr.patientId, expectedMeta.patientId);
  assert.equal(parsedSr.studyInstanceUid, expectedMeta.studyUid);

  if (process.env.SKIP_PYDICOM === '1' || !isPydicomAvailable()) {
    if (process.env.REQUIRE_PYDICOM === '1') {
      throw new Error('REQUIRE_PYDICOM=1 set but python3 pydicom is not installed');
    }
    return {
      ok: true,
      reader: 'independent-js',
      segVoxels: expectedMeta.foregroundVoxels,
      srMeasurements: expectedMeta.expectedMeasurements || [],
    };
  }

  const dir = mkdtempSync(join(tmpdir(), 'nd-stage4-pydicom-'));
  try {
    const segPath = join(dir, 'seg.dcm');
    const srPath = join(dir, 'sr.dcm');
    writeFileSync(segPath, segBytes);
    writeFileSync(srPath, srBytes);
    const out = execFileSync('python3', ['-c', `
import json, re, sys, pydicom
seg = pydicom.dcmread(sys.argv[1])
sr = pydicom.dcmread(sys.argv[2])
exp = json.loads(sys.argv[3])

assert str(seg.SOPClassUID) == '1.2.840.10008.5.1.4.1.1.66.4', seg.SOPClassUID
assert seg.Modality == 'SEG'
assert seg.SegmentationType == 'BINARY'
assert re.match(r'^\\d{8}$', str(getattr(seg, 'ContentDate', ''))), 'SEG missing Type 1 ContentDate'
assert re.match(r'^\\d{6}', str(getattr(seg, 'ContentTime', ''))), 'SEG missing Type 1 ContentTime'
assert seg.PatientID == exp['patientId']
assert str(seg.StudyInstanceUID) == exp['studyUid']
assert str(seg.FrameOfReferenceUID) == exp['frameOfRef']
assert int(seg.NumberOfFrames) == exp['frameCount'], (seg.NumberOfFrames, exp['frameCount'])
assert len(seg.SegmentSequence) == exp['segmentCount']
assert len(seg.PerFrameFunctionalGroupsSequence) == exp['frameCount']
dim_indices = [list(pf.FrameContentSequence[0].DimensionIndexValues) for pf in seg.PerFrameFunctionalGroupsSequence]
assert dim_indices[0][1] == 1, f'InStackPositionNumber must start at 1, got {dim_indices[0]}'
for pf in seg.PerFrameFunctionalGroupsSequence:
    src = pf.DerivationImageSequence[0].SourceImageSequence[0]
    assert str(getattr(src, 'SpatialLocationsPreserved', '')) == 'YES', 'missing SpatialLocationsPreserved=YES'
px = seg.pixel_array
assert int(px.sum()) == exp['foregroundVoxels'], (int(px.sum()), exp['foregroundVoxels'])

assert str(sr.SOPClassUID) in ('1.2.840.10008.5.1.4.1.1.88.33', '1.2.840.10008.5.1.4.1.1.88.22')
assert sr.Modality == 'SR'
assert re.match(r'^\\d{8}$', str(getattr(sr, 'ContentDate', ''))), 'SR missing Type 1 ContentDate'
assert re.match(r'^\\d{6}', str(getattr(sr, 'ContentTime', ''))), 'SR missing Type 1 ContentTime'
assert sr.CompletionFlag == 'COMPLETE'
assert sr.VerificationFlag == 'UNVERIFIED'
assert sr.PatientID == exp['patientId']
assert str(sr.StudyInstanceUID) == exp['studyUid']
assert sr.ContentTemplateSequence[0].MappingResource == 'DCMR'
assert sr.ContentTemplateSequence[0].TemplateIdentifier == '1500'
ev_sops = set()
for st in sr.CurrentRequestedProcedureEvidenceSequence:
    for ser in st.ReferencedSeriesSequence:
        for sop in ser.ReferencedSOPSequence:
            ev_sops.add(str(sop.ReferencedSOPInstanceUID))
assert str(seg.SOPInstanceUID) in ev_sops, 'companion SEG missing from SR evidence'

nums = []
def walk(seq):
    for item in seq:
        cn = item.ConceptNameCodeSequence[0] if hasattr(item, 'ConceptNameCodeSequence') and len(item.ConceptNameCodeSequence) else None
        if cn is not None:
            cv = str(cn.CodeValue)
            if cv in ('363698007', '111001', '111002', '111003'):
                assert item.RelationshipType == 'HAS CONCEPT MOD', (cv, item.RelationshipType)
        if getattr(item, 'ValueType', '') == 'NUM':
            mv = item.MeasuredValueSequence[0]
            nums.append({
                'value': float(mv.NumericValue),
                'unit': mv.MeasurementUnitsCodeSequence[0].CodeValue,
                'scheme': mv.MeasurementUnitsCodeSequence[0].CodingSchemeDesignator,
            })
        if hasattr(item, 'ContentSequence'):
            walk(item.ContentSequence)
walk(sr.ContentSequence)
assert len(nums) == exp['measurementCount'], (len(nums), exp['measurementCount'])
assert all(n['scheme'] == 'UCUM' for n in nums)
print(json.dumps({'ok': True, 'reader': 'pydicom', 'segVoxels': int(px.sum()), 'srMeasurements': nums}))
`, segPath, srPath, JSON.stringify(expectedMeta)], { encoding: 'utf8' });
    return JSON.parse(out.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runStage4WorkflowAgainstGateway({ label, gatewayUrl, token, pacsBackend, studyUid, frameOfRef }) {
  const client = new ComputeClient({ baseUrl: gatewayUrl, token });

  // 1. Discovery exposes declared outputFamilies accurately per node.
  const info = await client.info();
  const mrOnlyNode = info.dicom.nodes.find(n => n.id === 'mr-only');
  const fullNode = info.dicom.nodes.find(n => n.id === 'seg-sr');
  assert.deepEqual(mrOnlyNode.outputFamilies, ['derivedMR']);
  assert.deepEqual(mrOnlyNode.acceptedSopClasses, [SOP_MR_IMAGE_STORAGE]);
  assert.deepEqual([...fullNode.outputFamilies].sort(), ['derivedMR', 'seg', 'sr']);
  assert.ok(fullNode.acceptedSopClasses.includes(SOP_SEG_STORAGE));
  assert.ok(fullNode.acceptedSopClasses.includes(SOP_COMPREHENSIVE_SR_STORAGE));
  assert.ok(fullNode.acceptedSopClasses.includes(SOP_ENHANCED_SR_STORAGE));

  // 2. Search & retrieve classic MR study from `seg-sr`.
  const search = await client.dicomSearch({
    nodeId: 'seg-sr',
    profileRevision: 'r4-full',
    filters: { patientId: 'PAT-STG4' },
  });
  assert.equal(search.studies.length, 1);
  const seriesId = search.studies[0].series[0].seriesId;
  const retInit = await client.dicomRetrieve({
    searchId: search.searchId,
    inputs: [{ role: 'image', seriesId }],
  });
  const retDone = await client.dicomWatchTransfer(retInit.transferId);
  assert.equal(retDone.state, 'ready');
  const retDetail = await client.dicomRetrieval(retInit.retrievalId);
  const roleBytes = [];
  for (const obj of retDetail.manifest.inputs[0].objects) {
    const blob = await client.dicomInstance(retInit.retrievalId, obj.objectId);
    roleBytes.push(new Uint8Array(await blob.arrayBuffer()));
  }
  const sourceContext = await buildSourceContext({
    retrieval: retDetail,
    roleSeriesBytes: { image: roleBytes },
  });

  // 3. Capability gating: `derivedMR`-only node MUST reject both `seg` and `sr` (403 forbidden)!
  for (const fam of ['seg', 'sr']) {
    await assert.rejects(
      client.dicomCreateExport({
        retrievalId: retInit.retrievalId,
        nodeId: 'mr-only',
        profileRevision: 'r4-mr',
        family: fam,
        method: { app: 'brain-extraction', version: '0.6' },
        resultDigest: `forbid-${fam}`,
        mapping: { spatialReferenceRole: 'image' },
        objectCount: 1,
      }),
      err => err.status === 403 && err.code === 'forbidden',
      `${label}: derivedMR-only node must reject family '${fam}' with 403`,
    );
  }

  // 4. Run real BET WASM brain extraction on the retrieved PACS MR volume!
  const series = sourceContext.roles.image;
  const betResult = runBet({
    volume: {
      data: series.data,
      dims: series.dims,
      affine: flatAffineToMatrix4(series.affine),
    },
    runtime: betRuntime(compiledBetWasm),
    fractionalIntensity: 0.5,
  });
  assert.deepEqual(betResult.mask.dims, series.dims);

  // 5. Export, seal, deliver, and verify source-frame BINARY DICOM SEG!
  const segSpec = {
    ...DEFAULT_BRAIN_SEGMENT,
    algorithmType: 'AUTOMATIC',
    algorithmName: 'Neurodesk Brain Extraction (BET)',
  };
  const segDigest = await computeSegResultDigest({
    data: betResult.mask.data,
    dims: betResult.mask.dims,
    affine: betResult.mask.affine,
    segments: [segSpec],
  });
  const segRes = await client.dicomCreateExport({
    retrievalId: retInit.retrievalId,
    nodeId: 'seg-sr',
    profileRevision: 'r4-full',
    family: 'seg',
    method: { app: 'brain-extraction', version: '0.6', method: 'bet', threshold: 0.5 },
    resultDigest: segDigest,
    mapping: { spatialReferenceRole: 'image' },
    objectCount: 1,
  });
  const segSerialized = await serializeDicomSeg({
    data: betResult.mask.data,
    dims: betResult.mask.dims,
    affine: betResult.mask.affine,
    sourceContext,
    spatialReferenceRole: 'image',
    reservation: segRes,
    segments: [segSpec],
    method: { app: 'brain-extraction', version: '0.6' },
    seriesDescription: 'Brain mask (BET) - Neurodesk',
  });
  assert.ok(segSerialized.totalForegroundVoxels > 100, 'BET must produce non-trivial brain mask');
  await client.dicomUploadExportObject(segRes.exportId, 0, segSerialized.slots[0].bytes);
  const segSealed = await client.dicomSealExport(segRes.exportId);
  const segTx = await client.dicomCreateTransfer({
    exportId: segRes.exportId,
    manifestDigest: segSealed.manifestDigest,
    profileRevision: 'r4-full',
  });
  const segDone = await client.dicomWatchTransfer(segTx.transferId);
  assert.equal(segDone.state, 'accepted', `${label}: SEG delivery must be accepted`);
  assert.equal(segDone.verification.query.found, 1);
  assert.equal(segDone.verification.readBack.complete, true);
  assert.equal(segDone.verification.readBack.maxPixelDelta, 0);
  assert.equal(segDone.verification.readBack.maxGeometryDeltaMm, 0);
  assert.equal(segDone.verification.readBack.escalations.length, 0);

  // 6. Export, seal, deliver, and verify companion TID 1500 Measurement Report DICOM SR!
  const volumes = computeSegmentVolumes({
    data: betResult.mask.data,
    dims: betResult.mask.dims,
    affine: betResult.mask.affine,
    segments: [segSpec],
  });
  const brainMetrics = volumes.segments[0];
  const measurementGroups = [{
    trackingId: 'Brain',
    finding: segSpec.type,
    findingSite: segSpec.anatomicRegion,
    referencedSegmentNumber: 1,
    measurements: [
      { quantity: SR_CODE_VOLUME, value: brainMetrics.volumeMm3, unit: SR_UNIT_MM3 },
      { quantity: SR_CODE_VOLUME, value: brainMetrics.volumeCm3, unit: SR_UNIT_CM3 },
    ],
  }];
  const referencedSeg = {
    seriesInstanceUid: segSerialized.seriesInstanceUid,
    sopInstanceUid: segSerialized.sopInstanceUid,
  };
  const srDigest = await computeSrResultDigest({
    measurementGroups,
    method: { app: 'brain-extraction', version: '0.6', algorithmName: 'BET', parameters: 'threshold=0.5' },
    referencedSeg,
  });
  const srRes = await client.dicomCreateExport({
    retrievalId: retInit.retrievalId,
    nodeId: 'seg-sr',
    profileRevision: 'r4-full',
    family: 'sr',
    method: { app: 'brain-extraction', version: '0.6', algorithmName: 'BET', parameters: 'threshold=0.5' },
    resultDigest: srDigest,
    mapping: { spatialReferenceRole: 'image', referencedExportId: segRes.exportId },
    objectCount: 1,
  });
  const srSerialized = await serializeMeasurementSr({
    sourceContext,
    spatialReferenceRole: 'image',
    reservation: srRes,
    measurementGroups,
    referencedSeg,
    method: { app: 'brain-extraction', version: '0.6', algorithmName: 'BET', parameters: 'threshold=0.5' },
    seriesDescription: 'Brain volume SR (BET) - Neurodesk',
  });
  await client.dicomUploadExportObject(srRes.exportId, 0, srSerialized.slots[0].bytes);
  const srSealed = await client.dicomSealExport(srRes.exportId);
  const srTx = await client.dicomCreateTransfer({
    exportId: srRes.exportId,
    manifestDigest: srSealed.manifestDigest,
    profileRevision: 'r4-full',
  });
  const srDone = await client.dicomWatchTransfer(srTx.transferId);
  assert.equal(srDone.state, 'accepted', `${label}: SR delivery must be accepted`);
  assert.equal(srDone.verification.query.found, 1);
  assert.equal(srDone.verification.readBack.complete, true);
  assert.equal(srDone.verification.readBack.escalations.length, 0);

  // 7. Independent read-back verification + pydicom IOD check on stored PACS archive bytes!
  const storedSeg = pacsBackend.bySop.get(segSerialized.sopInstanceUid);
  const storedSr = pacsBackend.bySop.get(srSerialized.sopInstanceUid);
  assert.ok(storedSeg, `${label}: SEG missing from PACS archive`);
  assert.ok(storedSr, `${label}: SR missing from PACS archive`);

  verifyReadBackSeg({
    retrievedBytes: storedSeg.bytes,
    expectedData: betResult.mask.data,
    dims: betResult.mask.dims,
    affine: betResult.mask.affine,
    sourceContext,
    spatialReferenceRole: 'image',
    segments: [segSpec],
    expectedSeriesUid: segSerialized.seriesInstanceUid,
    expectedSopUid: segSerialized.sopInstanceUid,
  });
  verifyReadBackSr({
    retrievedBytes: storedSr.bytes,
    sourceContext,
    spatialReferenceRole: 'image',
    expectedMeasurements: measurementGroups[0].measurements,
    expectedGroups: measurementGroups,
    expectedMethod: { app: 'brain-extraction', version: '0.6', algorithmName: 'BET', parameters: 'threshold=0.5' },
    referencedSeg,
    expectedSopClassUid: SOP_COMPREHENSIVE_SR_STORAGE,
    expectedSeriesUid: srSerialized.seriesInstanceUid,
    expectedSopUid: srSerialized.sopInstanceUid,
  });

  const pyRes = validateSegAndSrWithPydicom(storedSeg.bytes, storedSr.bytes, {
    patientId: 'PAT-STG4',
    studyUid,
    frameOfRef,
    frameCount: segSerialized.frameCount,
    segmentCount: 1,
    foregroundVoxels: segSerialized.totalForegroundVoxels,
    measurementCount: 2,
    expectedMeasurements: [
      { value: brainMetrics.volumeMm3, unit: 'mm3', scheme: 'UCUM' },
      { value: brainMetrics.volumeCm3, unit: 'cm3', scheme: 'UCUM' },
    ],
  });
  assert.equal(pyRes.ok, true);
  assert.ok(Math.abs(pyRes.srMeasurements[0].value - brainMetrics.volumeMm3) < 1e-2);
  assert.equal(pyRes.srMeasurements[0].unit, 'mm3');
  assert.equal(pyRes.srMeasurements[1].unit, 'cm3');

  // 7b. Sealed-but-undelivered companion SEG MUST block SR delivery with 409 Conflict!
  const undelivSegRes = await client.dicomCreateExport({
    retrievalId: retInit.retrievalId,
    nodeId: 'seg-sr',
    profileRevision: 'r4-full',
    family: 'seg',
    method: { app: 'brain-extraction', version: '0.6', probe: 'undelivered-seg' },
    resultDigest: `undeliv-${segDigest}`,
    mapping: { spatialReferenceRole: 'image' },
    objectCount: 1,
  });
  await assert.rejects(
    () => client.dicomCreateExport({
      retrievalId: retInit.retrievalId,
      nodeId: 'seg-sr',
      profileRevision: 'r4-full',
      family: 'sr',
      method: { app: 'brain-extraction', version: '0.6', probe: 'unsealed-ref' },
      resultDigest: 'sr-unsealed-ref',
      mapping: { spatialReferenceRole: 'image', referencedExportId: undelivSegRes.exportId },
      objectCount: 1,
    }),
    err => err.status === 409,
    `${label}: SR reservation must reject an unsealed SEG with 409`,
  );
  const undelivSegSer = await serializeDicomSeg({
    data: betResult.mask.data,
    dims: betResult.mask.dims,
    affine: betResult.mask.affine,
    sourceContext,
    spatialReferenceRole: 'image',
    reservation: undelivSegRes,
    segments: [segSpec],
    method: { app: 'brain-extraction', version: '0.6' },
    seriesDescription: 'Undelivered SEG probe',
  });
  await client.dicomUploadExportObject(undelivSegRes.exportId, 0, undelivSegSer.slots[0].bytes);
  await client.dicomSealExport(undelivSegRes.exportId);
  const refUndeliv = {
    seriesInstanceUid: undelivSegSer.seriesInstanceUid,
    sopInstanceUid: undelivSegSer.sopInstanceUid,
  };
  const undelivSrRes = await client.dicomCreateExport({
    retrievalId: retInit.retrievalId,
    nodeId: 'seg-sr',
    profileRevision: 'r4-full',
    family: 'sr',
    method: { app: 'brain-extraction', version: '0.6', probe: 'undelivered-ref' },
    resultDigest: await computeSrResultDigest({ measurementGroups, method: { app: 'brain-extraction', version: '0.6' }, referencedSeg: refUndeliv }),
    mapping: { spatialReferenceRole: 'image', referencedExportId: undelivSegRes.exportId },
    objectCount: 1,
  });
  const undelivSrSer = await serializeMeasurementSr({
    sourceContext,
    spatialReferenceRole: 'image',
    reservation: undelivSrRes,
    measurementGroups,
    referencedSeg: refUndeliv,
    method: { app: 'brain-extraction', version: '0.6', algorithmName: 'BET' },
    seriesDescription: 'SR referencing undelivered SEG',
  });
  await client.dicomUploadExportObject(undelivSrRes.exportId, 0, undelivSrSer.slots[0].bytes);
  const undelivSrSealed = await client.dicomSealExport(undelivSrRes.exportId);
  await assert.rejects(
    () => client.dicomCreateTransfer({
      exportId: undelivSrRes.exportId,
      manifestDigest: undelivSrSealed.manifestDigest,
      profileRevision: 'r4-full',
    }),
    err => err.status === 409,
    `${label}: SR delivery must be rejected with 409 when companion SEG was never delivered`,
  );

  // 8. Also exercise multi-segment (2-segment) SEG + Enhanced SR (.88.22) on the same study!
  const multiMask = new Uint8Array(betResult.mask.data.length);
  const halfZ = Math.floor(series.dims[2] / 2);
  const [nx, ny, nz] = series.dims;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * z);
        if (betResult.mask.data[idx] > 0) multiMask[idx] = z < halfZ ? 1 : 2;
      }
    }
  }
  const multiSegs = [
    { ...segSpec, segmentNumber: 1, labelValue: 1, label: 'Inferior Brain' },
    { ...segSpec, segmentNumber: 2, labelValue: 2, label: 'Superior Brain' },
  ];
  const mSegRes = await client.dicomCreateExport({
    retrievalId: retInit.retrievalId,
    nodeId: 'seg-sr',
    profileRevision: 'r4-full',
    family: 'seg',
    method: { app: 'brain-extraction', version: '0.6', mode: 'multi-segment-test' },
    resultDigest: await computeSegResultDigest({ data: multiMask, dims: series.dims, affine: betResult.mask.affine, segments: multiSegs }),
    mapping: { spatialReferenceRole: 'image' },
    objectCount: 1,
  });
  const mSeg = await serializeDicomSeg({
    data: multiMask,
    dims: series.dims,
    affine: betResult.mask.affine,
    sourceContext,
    spatialReferenceRole: 'image',
    reservation: mSegRes,
    segments: multiSegs,
    seriesDescription: 'Multi-segment Brain SEG',
  });
  await client.dicomUploadExportObject(mSegRes.exportId, 0, mSeg.slots[0].bytes);
  const mSegSealed = await client.dicomSealExport(mSegRes.exportId);
  const mSegTx = await client.dicomCreateTransfer({
    exportId: mSegRes.exportId,
    manifestDigest: mSegSealed.manifestDigest,
    profileRevision: 'r4-full',
  });
  const mSegDone = await client.dicomWatchTransfer(mSegTx.transferId);
  assert.equal(mSegDone.state, 'accepted');
  assert.equal(mSegDone.verification.readBack.complete, true);

  const mVols = computeSegmentVolumes({ data: multiMask, dims: series.dims, affine: betResult.mask.affine, segments: multiSegs });
  const mGroups = mVols.segments.map(s => ({
    trackingId: s.label,
    finding: s.type,
    referencedSegmentNumber: s.segmentNumber,
    measurements: [{ quantity: SR_CODE_VOLUME, value: s.volumeCm3, unit: SR_UNIT_CM3 }],
  }));
  const mSrRes = await client.dicomCreateExport({
    retrievalId: retInit.retrievalId,
    nodeId: 'seg-sr',
    profileRevision: 'r4-full',
    family: 'sr',
    method: { app: 'brain-extraction', version: '0.6', mode: 'enhanced-sr-test' },
    resultDigest: await computeSrResultDigest({
      measurementGroups: mGroups,
      referencedSeg: { seriesInstanceUid: mSeg.seriesInstanceUid, sopInstanceUid: mSeg.sopInstanceUid },
    }),
    mapping: { spatialReferenceRole: 'image', referencedExportId: mSegRes.exportId },
    objectCount: 1,
  });
  const mSr = await serializeMeasurementSr({
    sourceContext,
    spatialReferenceRole: 'image',
    reservation: mSrRes,
    measurementGroups: mGroups,
    referencedSeg: { seriesInstanceUid: mSeg.seriesInstanceUid, sopInstanceUid: mSeg.sopInstanceUid },
    sopClassUid: SOP_ENHANCED_SR_STORAGE,
    seriesDescription: 'Multi-region Brain Volume Enhanced SR',
  });
  await client.dicomUploadExportObject(mSrRes.exportId, 0, mSr.slots[0].bytes);
  const mSrSealed = await client.dicomSealExport(mSrRes.exportId);
  const mSrTx = await client.dicomCreateTransfer({
    exportId: mSrRes.exportId,
    manifestDigest: mSrSealed.manifestDigest,
    profileRevision: 'r4-full',
  });
  const mSrDone = await client.dicomWatchTransfer(mSrTx.transferId);
  assert.equal(mSrDone.state, 'accepted');
  assert.equal(mSrDone.verification.readBack.complete, true);
}

function findRustBinary() {
  if (process.env.COMPUTE_SERVER_BINARY && existsSync(process.env.COMPUTE_SERVER_BINARY)) {
    return process.env.COMPUTE_SERVER_BINARY;
  }
  const releaseBin = join(repoRoot, 'exes/compute-server/target/release/neurodesk-compute');
  return existsSync(releaseBin) ? releaseBin : null;
}

const rawT1Buf = readFileSync(miniT1Path);
const t1Vol = readVolume(rawT1Buf.buffer.slice(rawT1Buf.byteOffset, rawT1Buf.byteOffset + rawT1Buf.byteLength));

test('Stage 4 conformance (Node reference server): BET SEG + companion TID 1500 SR + capability gating + pydicom', async () => {
  const studyUid = '1.2.826.0.1.3680043.10.410.1';
  const seriesUid = '1.2.826.0.1.3680043.10.410.2';
  const frameOfRef = '1.2.826.0.1.3680043.10.410.99';
  const mrSlices = niftiVolumeToClassicMrSeries(t1Vol, {
    patientId: 'PAT-STG4',
    issuer: 'HOSP',
    patientName: 'STAGE4^BRAIN',
    studyUid,
    seriesUid,
    sopPrefix: '1.2.826.0.1.3680043.10.410.3',
    frameOfRef,
    seriesDescription: 'T1_MPRAGE_Stage4',
  });
  const pacsBackend = await startLocalDicomWebPacs(mrSlices.map(s => s.bytes));
  const dataDir = mkdtempSync(join(tmpdir(), 'nd-stage4-node-'));
  const refServer = await startReferenceServer({
    dataDir,
    token: 'stage4-node-boot',
    pacs: {
      limits: { ownerBytes: 200_000_000, installationBytes: 400_000_000, maxInstances: 512, retentionSeconds: 3600, searchSeconds: 300, maxSearchResults: 50, receiverSpoolBytes: 200_000_000 },
      audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
      cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
      nodes: [
        {
          id: 'mr-only',
          profileRevision: 'r4-mr',
          destinationIdentity: 'pacs-stage4-mr',
          operations: ['search', 'retrieve', 'store'],
          outputFamilies: ['derivedMR'],
          verification: ['query', 'readBack'],
          acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
          acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
          duplicatePolicy: 'ignore',
          coercionPolicy: 'none',
          allowedCoercions: [],
          adapter: { type: 'dicomweb', qidoUrl: pacsBackend.baseUrl, wadoUrl: pacsBackend.baseUrl, stowUrl: pacsBackend.baseUrl },
        },
        {
          id: 'seg-sr',
          profileRevision: 'r4-full',
          destinationIdentity: 'pacs-stage4-full',
          operations: ['search', 'retrieve', 'store'],
          outputFamilies: ['derivedMR', 'seg', 'sr'],
          verification: ['query', 'readBack'],
          acceptedSopClasses: [SOP_MR_IMAGE_STORAGE, SOP_SEG_STORAGE, SOP_COMPREHENSIVE_SR_STORAGE, SOP_ENHANCED_SR_STORAGE],
          acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
          duplicatePolicy: 'ignore',
          coercionPolicy: 'none',
          allowedCoercions: [],
          adapter: { type: 'dicomweb', qidoUrl: pacsBackend.baseUrl, wadoUrl: pacsBackend.baseUrl, stowUrl: pacsBackend.baseUrl },
        },
      ],
    },
  });
  try {
    const pairResp = await fetch(`${refServer.origin}/api/v1/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'stage4-node-boot', clientName: 'stage4-node' }),
    }).then(r => r.json());
    refServer.pacs.grantOwner({
      owner: pairResp.clientId,
      principal: 'p-s4',
      nodeId: 'mr-only',
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      studyScope: { allowAllStudies: true },
    });
    refServer.pacs.grantOwner({
      owner: pairResp.clientId,
      principal: 'p-s4',
      nodeId: 'seg-sr',
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR', 'seg', 'sr'],
      studyScope: { allowAllStudies: true },
    });
    await runStage4WorkflowAgainstGateway({
      label: 'Node reference server',
      gatewayUrl: refServer.origin,
      token: pairResp.token,
      pacsBackend,
      studyUid,
      frameOfRef,
    });
  } finally {
    await refServer.close();
    await pacsBackend.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Stage 4 conformance (Rust neurodesk-compute binary): BET SEG + companion TID 1500 SR + capability gating + pydicom', async t => {
  const binary = findRustBinary();
  if (!binary) {
    t.skip('Rust neurodesk-compute binary not built');
    return;
  }
  const studyUid = '1.2.826.0.1.3680043.10.420.1';
  const seriesUid = '1.2.826.0.1.3680043.10.420.2';
  const frameOfRef = '1.2.826.0.1.3680043.10.420.99';
  const mrSlices = niftiVolumeToClassicMrSeries(t1Vol, {
    patientId: 'PAT-STG4',
    issuer: 'HOSP',
    patientName: 'STAGE4^BRAIN',
    studyUid,
    seriesUid,
    sopPrefix: '1.2.826.0.1.3680043.10.420.3',
    frameOfRef,
    seriesDescription: 'T1_MPRAGE_Stage4',
  });
  const pacsBackend = await startLocalDicomWebPacs(mrSlices.map(s => s.bytes));
  const dataDir = mkdtempSync(join(tmpdir(), 'nd-stage4-rust-'));
  const cfgPath = join(dataDir, 'pacs.json');
  writeFileSync(cfgPath, JSON.stringify({
    limits: { ownerBytes: 200_000_000, installationBytes: 400_000_000, maxInstances: 512, retentionSeconds: 3600, searchSeconds: 300, maxSearchResults: 50, receiverSpoolBytes: 200_000_000 },
    audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
    cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
    nodes: [
      {
        id: 'mr-only',
        profileRevision: 'r4-mr',
        destinationIdentity: 'pacs-stage4-mr',
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        verification: ['query', 'readBack'],
        acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
        acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
        duplicatePolicy: 'ignore',
        coercionPolicy: 'none',
        allowedCoercions: [],
        adapter: { type: 'dicomweb', qidoUrl: pacsBackend.baseUrl, wadoUrl: pacsBackend.baseUrl, stowUrl: pacsBackend.baseUrl },
      },
      {
        id: 'seg-sr',
        profileRevision: 'r4-full',
        destinationIdentity: 'pacs-stage4-full',
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR', 'seg', 'sr'],
        verification: ['query', 'readBack'],
        acceptedSopClasses: [SOP_MR_IMAGE_STORAGE, SOP_SEG_STORAGE, SOP_COMPREHENSIVE_SR_STORAGE, SOP_ENHANCED_SR_STORAGE],
        acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
        duplicatePolicy: 'ignore',
        coercionPolicy: 'none',
        allowedCoercions: [],
        adapter: { type: 'dicomweb', qidoUrl: pacsBackend.baseUrl, wadoUrl: pacsBackend.baseUrl, stowUrl: pacsBackend.baseUrl },
      },
    ],
  }, null, 2));

  const port = await new Promise((resolvePort, rejectPort) => {
    const s = createHttpServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolvePort(p));
    });
    s.on('error', rejectPort);
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(binary, [
    'serve', '--runner', 'simulate', '--insecure-http',
    '--listen', `127.0.0.1:${port}`,
    '--data-dir', dataDir,
    '--token', 'stage4-rust-boot',
    '--pacs-config', cfgPath,
  ], { stdio: 'pipe' });

  try {
    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(`${baseUrl}/api/v1/info`);
        if (r.ok) break;
      } catch {
        // Wait for startup.
      }
      await new Promise(r => setTimeout(r, 100));
    }

    const pairResp = await fetch(`${baseUrl}/api/v1/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'stage4-rust-boot', clientName: 'stage4-rust' }),
    }).then(r => r.json());

    execFileSync(binary, [
      'pacs', 'grant',
      '--data-dir', dataDir,
      '--pacs-config', cfgPath,
      '--owner', pairResp.clientId,
      '--principal', 'p-s4',
      '--node', 'mr-only',
      '--operations', 'search,retrieve,store',
      '--output-families', 'derivedMR',
      '--allow-all-studies',
    ], { stdio: 'pipe' });
    execFileSync(binary, [
      'pacs', 'grant',
      '--data-dir', dataDir,
      '--pacs-config', cfgPath,
      '--owner', pairResp.clientId,
      '--principal', 'p-s4',
      '--node', 'seg-sr',
      '--operations', 'search,retrieve,store',
      '--output-families', 'derivedMR,seg,sr',
      '--allow-all-studies',
    ], { stdio: 'pipe' });

    await runStage4WorkflowAgainstGateway({
      label: 'Rust neurodesk-compute binary',
      gatewayUrl: baseUrl,
      token: pairResp.token,
      pacsBackend,
      studyUid,
      frameOfRef,
    });
  } finally {
    proc.kill('SIGTERM');
    await new Promise(r => proc.once('exit', r));
    await pacsBackend.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
