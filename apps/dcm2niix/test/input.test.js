import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { dicomSeries } from '../../../test-utils/dicom-fixture.mjs';
import { examinationFiles, expandInputs } from '../src/input.js';

const files = () => dicomSeries().map(({ name, buffer }) => new File([buffer], name));

test('folder and ZIP paths preserve colliding basenames and ignore ancillary files', async () => {
  const archive = new File([zipSync({ 'nested/a/IM0001': new Uint8Array(await files()[0].arrayBuffer()), 'nested/b/IM0001': new Uint8Array(await files()[1].arrayBuffer()) })], 'scanner.zip');
  const expanded = await expandInputs([archive]);
  assert.equal(expanded.length, 2);
  assert.notEqual(expanded[0]._webkitRelativePath, expanded[1]._webkitRelativePath);
  const result = await examinationFiles([...expanded, new File(['notes'], 'readme.txt')]);
  assert.equal(result.files.length, 2);
  assert.equal(result.skipped, 1);
});

test('mixed examinations are refused before conversion', async () => {
  const source = files();
  const changed = Buffer.from(await source[1].arrayBuffer());
  const uid = '1.2.826.0.1.3680043.10.543.99';
  const location = changed.indexOf(Buffer.from(uid), changed.indexOf(Buffer.from('Synthetic^Phantom')));
  assert.ok(location > 0);
  changed[location + uid.length - 1] = '8'.charCodeAt(0);
  await assert.rejects(examinationFiles([source[0], new File([changed], 'other.dcm')]), /one patient and one examination/);
});

test('unsafe archives, empty selections, invalid archives and aborted reads fail clearly', async () => {
  const unsafe = new File([zipSync({ '../outside.dcm': new Uint8Array([1]) })], 'unsafe.zip');
  await assert.rejects(expandInputs([unsafe]), /unsafe/);
  await assert.rejects(expandInputs([]), /Choose nonempty/);
  await assert.rejects(expandInputs([new File(['bad'], 'bad.zip')]));
  await assert.rejects(examinationFiles([new File(['notes'], 'notes.txt')]), /No MRI/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(expandInputs(files(), { signal: controller.signal }), { name: 'AbortError' });
});

test('folder paths and repeated imports are stable without mutating the source Files', async () => {
  const source = files()[0];
  Object.defineProperty(source, 'webkitRelativePath', { value: 'scanner/anat/IM0001' });
  const [first] = await expandInputs([source]);
  const [retry] = await expandInputs([source]);
  assert.equal(first._webkitRelativePath, 'input0/scanner/anat/IM0001');
  assert.equal(retry._webkitRelativePath, first._webkitRelativePath);
  assert.equal(source._webkitRelativePath, undefined);
});

test('non-MR secondary capture and empty or tiny .dcm files are skipped when MR images are present', async () => {
  const source = files();
  const otBytes = Buffer.from(await source[0].arrayBuffer());
  const mrPos = otBytes.indexOf(Buffer.from('MR'));
  assert.ok(mrPos > 0);
  otBytes.write('OT', mrPos, 'ascii');
  const screenSave = new File([otBytes], 'screensave.dcm');
  const empty = new File([], 'empty.dcm');
  const small = new File([new Uint8Array(60)], 'small.dcm');
  const truncatedNoExt = new File([new Uint8Array(60)], 'MR.1.2.840.9999.130');

  const mixed = await examinationFiles([...source, screenSave, empty, small, truncatedNoExt]);
  assert.equal(mixed.files.length, source.length);
  assert.equal(mixed.skipped, 4);
  assert.equal(mixed.unreadableCount, 3);
  assert.equal(mixed.totalFiles, source.length + 4);
  assert.deepEqual(
    mixed.skippedDetails.map(({ path, reason, kind }) => [path, reason, kind]),
    [
      ['screensave.dcm', 'non-MR modality (OT)', 'non-mr'],
      ['empty.dcm', 'File too small to be a DICOM image', 'unreadable'],
      ['small.dcm', 'File too small to be a DICOM image', 'unreadable'],
      ['MR.1.2.840.9999.130', 'File too small to be a DICOM image', 'unreadable'],
    ],
  );

  // When NO MR images remain, non-MR-only and unreadable-only selections are still refused.
  await assert.rejects(examinationFiles([screenSave]), /MRI examinations only/);
  await assert.rejects(examinationFiles([empty, small]), /No MRI DICOM images found \(empty\.dcm: File too small/);
});

test('truncated DICOM headers and pixel-less MR image SOPs count as unreadable while complete non-image DICOMs stay non-dicom', async () => {
  const source = dicomSeries({ series: 1, slices: 5 });
  const mrFiles = source.slice(0, 4).map(({ name, buffer }) => new File([buffer], name));
  // 256-byte truncated 5th slice keeps the DICM preamble but cuts before Rows/Columns.
  const truncatedSlice = new File([source[4].buffer.subarray(0, 256)], source[4].name);

  // Build complete DICOM objects without Rows/Columns for each SOP class case.
  const el = (group, elem, vr, text) => {
    const raw = Buffer.from(text, 'latin1');
    const pad = raw.length % 2 === 1 ? Buffer.concat([raw, Buffer.from([vr === 'UI' ? 0 : 0x20])]) : raw;
    const hdr = Buffer.alloc(8);
    hdr.writeUInt16LE(group, 0);
    hdr.writeUInt16LE(elem, 2);
    hdr.write(vr, 4, 2, 'ascii');
    hdr.writeUInt16LE(pad.length, 6);
    return Buffer.concat([hdr, pad]);
  };
  const makeCompleteHeaderlessPixels = (name, sopClassUid, modality) => {
    const preamble = Buffer.alloc(132);
    preamble.write('DICM', 128, 4, 'ascii');
    const metaBody = Buffer.concat([
      el(0x0002, 0x0002, 'UI', sopClassUid),
      el(0x0002, 0x0010, 'UI', '1.2.840.10008.1.2.1'),
    ]);
    const metaLen = Buffer.alloc(4);
    metaLen.writeUInt32LE(metaBody.length, 0);
    const metaLenHdr = Buffer.alloc(8);
    metaLenHdr.writeUInt16LE(0x0002, 0);
    metaLenHdr.writeUInt16LE(0x0000, 2);
    metaLenHdr.write('UL', 4, 2, 'ascii');
    metaLenHdr.writeUInt16LE(4, 6);
    return new File([Buffer.concat([
      preamble,
      metaLenHdr,
      metaLen,
      metaBody,
      el(0x0008, 0x0016, 'UI', sopClassUid),
      el(0x0008, 0x0060, 'CS', modality),
    ])], name);
  };

  const csaNonImage = makeCompleteHeaderlessPixels('phoenix_csa.dcm', '1.3.12.2.1107.5.9.1', 'MR');
  const rawPhysio = makeCompleteHeaderlessPixels('cmrr_physio.dcm', '1.2.840.10008.5.1.4.1.1.66', 'MR');
  const completeSr = makeCompleteHeaderlessPixels('report_sr.dcm', '1.2.840.10008.5.1.4.1.1.88.11', 'SR');
  const mrImageMissingDims = makeCompleteHeaderlessPixels('mr_no_dims.dcm', '1.2.840.10008.5.1.4.1.1.4', 'MR');
  const enhancedMrMissingDims = makeCompleteHeaderlessPixels('enh_mr_no_dims.dcm', '1.2.840.10008.5.1.4.1.1.4.1', 'MR');
  const enhancedColorMissingDims = makeCompleteHeaderlessPixels('enh_color_no_dims.dcm', '1.2.840.10008.5.1.4.1.1.4.3', 'MR');

  const res = await examinationFiles([
    ...mrFiles,
    truncatedSlice,
    csaNonImage,
    rawPhysio,
    completeSr,
    mrImageMissingDims,
    enhancedMrMissingDims,
    enhancedColorMissingDims,
  ]);
  assert.equal(res.files.length, 4);
  assert.equal(res.skipped, 7);
  assert.equal(res.unreadableCount, 4);
  assert.deepEqual(
    res.skippedDetails.map(({ path, kind }) => [path, kind]),
    [
      [source[4].name, 'unreadable'],
      ['phoenix_csa.dcm', 'non-dicom'],
      ['cmrr_physio.dcm', 'non-dicom'],
      ['report_sr.dcm', 'non-dicom'],
      ['mr_no_dims.dcm', 'unreadable'],
      ['enh_mr_no_dims.dcm', 'unreadable'],
      ['enh_color_no_dims.dcm', 'unreadable'],
    ],
  );
});
