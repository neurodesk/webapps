import assert from 'node:assert/strict';
import test from 'node:test';
import { bindSidecar, readQcReport, renderQc, validateScalar3dNiftiHeader } from '../src/qc.ts';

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

test('validateScalar3dNiftiHeader refuses 4D multi-volume and RGB images while accepting 3D and single-frame 4D', () => {
  assert.equal(validateScalar3dNiftiHeader({ dims: [3, 160, 192, 192, 1, 1, 1, 1], datatype: 16 }), null);
  assert.equal(validateScalar3dNiftiHeader({ dims: [4, 160, 192, 192, 1, 1, 1, 1], datatype: 16 }), null);
  assert.match(
    validateScalar3dNiftiHeader({ dims: [4, 64, 64, 33, 300, 1, 1, 1], datatype: 16 }) ?? '',
    /300 volumes.*3D T1-weighted/i,
  );
  assert.match(
    validateScalar3dNiftiHeader({ dims: [3, 64, 64, 33, 1, 1, 1, 1], datatype: 128 }) ?? '',
    /not a scalar 3D volume/i,
  );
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
