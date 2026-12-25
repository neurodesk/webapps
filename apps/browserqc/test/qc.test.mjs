import assert from 'node:assert/strict';
import test from 'node:test';
import * as qc from '../src/qc.ts';
const { bindSidecar, readQcReport, renderQc } = qc;

test('malformed worker JSON rejects immediately', async () => {
  await assert.rejects(readQcReport(new Blob(['not-json'])), SyntaxError);
});

test('QC report validates its object and provenance before use', async () => {
  for (const value of [null, [], {}, { provenance: null }, { provenance: [] }]) {
    await assert.rejects(readQcReport(new Blob([JSON.stringify(value)])), /provenance/);
  }
  const report = { cnr: 1.5, snrd_total: null, provenance: { niimath: 'test' } };
  assert.deepEqual(await readQcReport(new Blob([JSON.stringify(report)])), report);
});

test('DICOM metadata is consumed by its scan and never leaks into the next NIfTI', () => {
  const metadata = { PatientName: 'Patient A' };
  for (const name of ['scan.dcm', 'IM000001', 'scan.nii.gz']) {
    const current = bindSidecar(metadata, null, [{ name }, { name: 'scan.json' }]);
    assert.deepEqual(current, { bind: metadata, staged: null });
    assert.deepEqual(bindSidecar(null, current.staged, [{ name: 'other.nii.gz' }]), {
      bind: null,
      staged: null,
    });
  }
});

test('separately selected JSON is consumed by either a NIfTI or a DICOM scan', () => {
  const metadata = { EchoTime: 0.003 };
  const staged = bindSidecar(metadata, null, [{ name: 'scan.JSON' }]);
  assert.deepEqual(staged, { bind: null, staged: metadata });
  for (const name of ['IM000001', 'scan.nii.gz']) {
    assert.deepEqual(bindSidecar(null, staged.staged, [{ name }]), {
      bind: metadata,
      staged: null,
    });
  }
});

test('scalar 3D NIfTI header check accepts 3D NIfTI-1, NIfTI-2 and single-frame 4D while refusing multi-volume and RGB', async () => {
  assert.equal(qc.validateScalar3dNiftiHeader({ dims: [3, 160, 192, 192, 1, 1, 1, 1], datatype: 16 }), null);
  assert.equal(qc.validateScalar3dNiftiHeader({ dims: [4, 160, 192, 192, 1, 1, 1, 1], datatype: 16 }), null);
  assert.match(
    qc.validateScalar3dNiftiHeader({ dims: [4, 64, 64, 33, 300, 1, 1, 1], datatype: 16 }) ?? '',
    /300 volumes.*3D T1-weighted/i,
  );
  assert.match(
    qc.validateScalar3dNiftiHeader({ dims: [3, 64, 64, 33, 1, 1, 1, 1], datatype: 128 }) ?? '',
    /not a scalar 3D volume/i,
  );
  // NIfTI-2 3D scalar header must be parsed and accepted without error.
  const n2 = new Uint8Array(544);
  const v2 = new DataView(n2.buffer);
  v2.setInt32(0, 540, true);
  v2.setInt16(12, 16, true);
  [3n, 64n, 64n, 48n, 1n, 1n, 1n, 1n].forEach((d, i) => v2.setBigInt64(16 + i * 8, d, true));
  const parsed2 = await qc.readScalar3dNiftiHeader(new Blob([n2]));
  assert.equal(qc.validateScalar3dNiftiHeader(parsed2), null);
  // NIfTI-2 4D multi-volume header must be refused.
  v2.setBigInt64(16, 4n, true);
  v2.setBigInt64(16 + 4 * 8, 12n, true);
  const parsed24d = await qc.readScalar3dNiftiHeader(new Blob([n2]));
  assert.match(qc.validateScalar3dNiftiHeader(parsed24d) ?? '', /12 volumes/);
});

test('renderQc explains that CSF in tissue composition is the brain-mask remainder while csf.nii exports ventricles only', () => {
  const body = { innerHTML: '' };
  renderQc(body, {
    cjv: 0.45,
    cnr: 3.2,
    snrd_total: 12.1,
    fber: 500,
    snr_total: 9.8,
    snr_gm: 8,
    snr_wm: 12,
    snr_csf: 5,
    wm2max: 0.72,
    efc_brain: 0.51,
    icvs_gm: 0.34,
    icvs_wm: 0.29,
    icvs_csf: 0.37,
    vol_gm_mm3: 514000,
    vol_wm_mm3: 443000,
    vol_csf_mm3: 572000,
  });
  assert.match(body.innerHTML, /CSF\*/);
  assert.match(body.innerHTML, /brain-mask remainder outside GM and WM; csf\.nii exports ventricles only/i);
});

test('non-finite float voxels are replaced with 0 while all-NaN images are refused', async () => {
  const buf = new Uint8Array(352 + 8 * 4);
  const view = new DataView(buf.buffer);
  view.setInt32(0, 348, true);
  [3, 2, 2, 2, 1, 1, 1, 1].forEach((d, i) => view.setInt16(40 + i * 2, d, true));
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  view.setFloat32(108, 352, true);
  [NaN, 10, 20, Infinity, 30, 40, 50, 60].forEach((v, i) => view.setFloat32(352 + i * 4, v, true));
  const result = await qc.sanitizeNiftiNonFinite(buf);
  assert.equal(result.nonFiniteCount, 2);
  assert.equal(new DataView(result.bytes.buffer, result.bytes.byteOffset).getFloat32(352, true), 0);
  assert.equal(new DataView(result.bytes.buffer, result.bytes.byteOffset).getFloat32(352 + 12, true), 0);
  assert.ok(Number.isNaN(view.getFloat32(352, true)));
  for (let i = 0; i < 8; i++) view.setFloat32(352 + i * 4, NaN, true);
  await assert.rejects(qc.sanitizeNiftiNonFinite(buf), /no finite voxels/i);
});
