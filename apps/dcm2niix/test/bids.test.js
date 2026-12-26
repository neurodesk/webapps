import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync, strFromU8, unzipSync } from 'fflate';
import { buildDataset, datasetPaths, datasetZip, exportMetadata, exportReadiness, seriesFromOutputs, validateDataset } from '../src/bids.js';

// A tiny independent NIfTI fixture makes voxel order and text removal observable.
function image(name = 'scan.nii', volumes = 1) {
  const bytes = new Uint8Array(352 + 8 * volumes);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  [volumes > 1 ? 4 : 3, 2, 2, 2, volumes, 1, 1, 1].forEach((value, index) => view.setInt16(40 + index * 2, value, true));
  view.setInt16(70, 2, true);
  view.setInt16(72, 8, true);
  view.setFloat32(108, 352, true);
  bytes.set(new TextEncoder().encode('PATIENT^IDENTIFIER'), 148);
  bytes.set(new TextEncoder().encode('n+1\0'), 344);
  for (let index = 352; index < bytes.length; index++) bytes[index] = index % 251;
  return new File([bytes], name);
}
async function acquisition(type, { metadata = {}, volumes = 1, name = 'scan', bval, bvec } = {}) {
  const files = [image(`${name}.nii`, volumes), new File([JSON.stringify({ Modality: 'MR', ...metadata })], `${name}.json`)];
  if (bval !== undefined) files.push(new File([bval], `${name}.bval`));
  if (bvec !== undefined) files.push(new File([bvec], `${name}.bvec`));
  const [item] = await seriesFromOutputs(files);
  return { ...item, type, reviewed: true };
}
const settings = { subject: '01', session: '01', name: 'Test MRI', privacy: 'omit' };
const json = (entries, name) => JSON.parse(strFromU8(entries[name]));

test('each anatomical contrast alone exports a complete dataset without requiring other scans', async () => {
  for (const type of ['T1w', 'T2w', 'FLAIR']) {
    const item = await acquisition(type);
    const { entries } = await buildDataset([item], settings);
    assert.equal(json(entries, 'dataset_description.json').BIDSVersion, '1.11.2');
    assert.ok(entries.README);
    assert.equal(strFromU8(entries['participants.tsv']), 'participant_id\nsub-01\n');
    assert.ok(entries[`sub-01/ses-01/anat/sub-01_ses-01_${type}.nii.gz`]);
    assert.deepEqual(validateDataset([item], settings), []);
  }
});

test('anatomical outputs never carry direction entities, including after a scan type edit', async () => {
  const [suggested] = await seriesFromOutputs([
    image(), new File([JSON.stringify({ SeriesDescription: 'MPRAGE', PhaseEncodingDirection: 'j-' })], 'scan.json'),
  ]);
  assert.equal(suggested.type, 'T1w');
  assert.equal(suggested.direction, '');
  const item = await acquisition('dwi', { metadata: { PhaseEncodingDirection: 'j-' }, bval: '0', bvec: '0\n0\n0' });
  assert.equal(item.direction, 'jminus');
  assert.match(datasetPaths([item], settings).get(item.id), /_dir-jminus_dwi$/);
  for (const type of ['T1w', 'T2w', 'FLAIR']) {
    item.type = type;
    item.bval = '';
    item.bvec = '';
    const { entries, paths } = await buildDataset([item], settings);
    const path = `sub-01/ses-01/anat/sub-01_ses-01_${type}`;
    assert.equal(paths.get(item.id), path);
    assert.ok(entries[`${path}.nii.gz`]);
    assert.equal(json(entries, `${path}.json`).PhaseEncodingDirection, 'j-');
  }
  const second = { ...item, id: 'series2', direction: 'other' };
  assert.deepEqual([...datasetPaths([item, second], settings).values()], [
    'sub-01/ses-01/anat/sub-01_ses-01_run-1_FLAIR',
    'sub-01/ses-01/anat/sub-01_ses-01_run-2_FLAIR',
  ]);
});

test('omit preserves slice timing orientation and technical encoding metadata without identifiers', async () => {
  const item = await acquisition('T1w', { metadata: {
    SliceTiming: [0.5, 0], SliceEncodingDirection: 'k-', EchoTrainLength: 16,
    InPlanePhaseEncodingDirectionDICOM: 'COL', PatientName: 'PRIVATE', InstitutionName: 'PRIVATE',
  } });
  const { entries, paths } = await buildDataset([item], settings);
  const metadata = json(entries, `${paths.get(item.id)}.json`);
  assert.deepEqual(metadata.SliceTiming, [0.5, 0]);
  assert.equal(metadata.SliceEncodingDirection, 'k-');
  assert.equal(metadata.EchoTrainLength, 16);
  assert.equal(metadata.InPlanePhaseEncodingDirectionDICOM, 'COL');
  assert.equal(metadata.PatientName, undefined);
  assert.equal(metadata.InstitutionName, undefined);
});

test('reassigning diffusion to anatomy refuses hidden gradient sidecars without deleting them', async () => {
  const item = await acquisition('dwi', { bval: '0', bvec: '0\n0\n0' });
  for (const type of ['T1w', 'T2w', 'FLAIR']) {
    item.type = type;
    assert.ok(validateDataset([item], settings).some(error => error.field === 'type' && /clear its gradients/.test(error.message)));
    await assert.rejects(buildDataset([item], settings), /highlighted/);
    assert.equal(item.bval, '0');
    assert.equal(item.bvec, '0\n0\n0');
  }
  item.type = 'dwi';
  assert.deepEqual(validateDataset([item], settings), []);
});

test('classic and enhanced non-magnitude components stay excluded and cannot be confirmed into anatomy', async () => {
  for (const metadata of [
    { ImageType: ['ORIGINAL', 'PRIMARY', 'P', 'ND'] },
    { ImageType: ['ORIGINAL', 'PRIMARY', 'PHASE'] },
    { ImageType: 'ORIGINAL\\PRIMARY\\P\\ND' },
    { ImageType: ['ORIGINAL', 'PRIMARY', 'R'] },
    { ImageType: ['ORIGINAL', 'PRIMARY', 'IMAGINARY'] },
    { ComplexImageComponent: 'PHASE' },
    { ComplexImageComponent: 'MAGNITUDE', ImageType: ['ORIGINAL', 'PRIMARY', 'P'] },
  ]) {
    const item = await acquisition('T1w', { metadata: { SeriesDescription: 'MPRAGE', ...metadata } });
    const [suggested] = await seriesFromOutputs([item.image, new File([JSON.stringify(item.metadata)], 'scan.json')]);
    assert.equal(suggested.type, 'exclude', JSON.stringify(metadata));
    assert.ok(validateDataset([item], settings).some(error => /Only magnitude/.test(error.message)), JSON.stringify(metadata));
  }
  const magnitude = await acquisition('T1w', { metadata: { ImageType: ['ORIGINAL', 'PRIMARY', 'M', 'ND'] } });
  assert.deepEqual(validateDataset([magnitude], settings), []);
});

test('pairing follows output stems rather than output order, preserving DWI voxel/gradient order', async () => {
  const files = [image('diffusion.nii', 2), new File(['0 1000'], 'diffusion.bval'), new File(['0 1\n0 0\n0 0'], 'diffusion.bvec'), new File(['{}'], 'diffusion.json')];
  const [item] = await seriesFromOutputs(files.reverse());
  assert.equal(item.type, 'dwi');
  const { entries } = await buildDataset([{ ...item, reviewed: true }], settings);
  const base = 'sub-01/ses-01/dwi/sub-01_ses-01_dwi';
  assert.equal(strFromU8(entries[`${base}.bval`]), '0 1000\n');
  assert.equal(strFromU8(entries[`${base}.bvec`]), '0 1\n0 0\n0 0\n');
  const pixels = gunzipSync(entries[`${base}.nii.gz`]).subarray(352);
  assert.deepEqual(pixels, new Uint8Array(await item.image.arrayBuffer()).subarray(352));
});

test('unknown scans start excluded, full reversed DWI stays dwi and reverse b0 suggests fmap', async () => {
  const [unknown] = await seriesFromOutputs([image(), new File(['{}'], 'scan.json')]);
  assert.equal(unknown.type, 'exclude');
  for (const [bval, expected] of [['0 1000', 'dwi'], ['0 0', 'epi']]) {
    const item = await acquisition('dwi', { metadata: { SeriesDescription: 'dwi_reverse' }, volumes: 2, bval, bvec: '0 1\n0 0\n0 0' });
    const files = [item.image, new File([JSON.stringify(item.metadata)], 'scan.json'), new File([bval], 'scan.bval'), new File([item.bvec], 'scan.bvec')];
    assert.equal((await seriesFromOutputs(files))[0].type, expected);
  }
});

test('missing, mismatched and invalid gradients require correction', async () => {
  const item = await acquisition('dwi', { volumes: 2 });
  assert.ok(validateDataset([item], settings).some((error) => error.field === 'gradients'));
  item.bval = '0 1000';
  item.bvec = '0 1\n0 0\n0 0';
  assert.deepEqual(validateDataset([item], settings), []);
  for (const bvec of ['0 1\n0 0', '0 NaN\n0 0\n0 0', '0 0\n0 0\n0 0']) {
    assert.ok(validateDataset([{ ...item, bvec }], settings).some((error) => error.field === 'gradients'));
  }
});

test('vectors allow rounding error, with zero vectors reserved for low-b volumes', async () => {
  const item = await acquisition('dwi', { volumes: 2, bval: '0 1000', bvec: '0 0.707107\n0 0.707107\n0 0' });
  assert.deepEqual(validateDataset([item], settings), []);
  for (const bvec of ['0 0.91\n0 0\n0 0', '0 1.09\n0 0\n0 0', '0.5 1\n0 0\n0 0', '2 1\n0 0\n0 0']) {
    assert.ok(validateDataset([{ ...item, bvec }], settings).some(error => error.field === 'gradients'), bvec);
  }
  assert.deepEqual(validateDataset([{ ...item, bvec: '1 1\n0 0\n0 0' }], settings), []);
});

test('reverse fieldmaps name actual DWI targets and identify both forward and reverse B0 sources', async () => {
  const dwi = { ...await acquisition('dwi', { volumes: 2, bval: '0 1000', bvec: '0 1\n0 0\n0 0', metadata: { PhaseEncodingDirection: 'j', TotalReadoutTime: 0.05 } }), id: 'dwi' };
  const reverse = { ...await acquisition('epi', { metadata: { PhaseEncodingDirection: 'j-', TotalReadoutTime: 0.05 } }), id: 'reverse', direction: 'jminus', targets: ['dwi'] };
  const { entries, paths } = await buildDataset([dwi, reverse], settings);
  assert.match(paths.get('reverse'), /\/fmap\/.*_dir-jminus_epi$/);
  const fmap = json(entries, `${paths.get('reverse')}.json`);
  const target = json(entries, `${paths.get('dwi')}.json`);
  assert.deepEqual(fmap.IntendedFor, [`bids::${paths.get('dwi')}.nii.gz`]);
  assert.deepEqual(target.B0FieldSource, [fmap.B0FieldIdentifier]);
  assert.deepEqual(target.B0FieldIdentifier, target.B0FieldSource);
  reverse.metadata.PhaseEncodingDirection = 'j';
  assert.ok(validateDataset([dwi, reverse], settings).some((error) => /opposing/.test(error.message)));
  delete reverse.metadata.TotalReadoutTime;
  assert.ok(validateDataset([dwi, reverse], settings).some((error) => error.field === 'TotalReadoutTime'));
  reverse.targets = ['unknown'];
  assert.ok(validateDataset([dwi, reverse], settings).some((error) => error.field === 'targets'));
});

test('separate repeated acquisitions receive unique run paths without merging', async () => {
  const one = await acquisition('T1w');
  const two = { ...one, id: 'series2' };
  const paths = datasetPaths([one, two], settings);
  assert.match(paths.get(one.id), /_run-1_T1w$/);
  assert.match(paths.get(two.id), /_run-2_T1w$/);
});

test('multi-echo anatomy receives echo entities, and repeated multi-echo runs keep both', async () => {
  const first = await acquisition('T1w', { metadata: { EchoNumber: 1 }, name: 'mprage_e1' });
  const second = { ...await acquisition('T1w', { metadata: { EchoNumber: 2 }, name: 'mprage_e2' }), id: 'series2' };
  assert.deepEqual([...datasetPaths([first, second], settings).values()], [
    'sub-01/ses-01/anat/sub-01_ses-01_echo-1_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_echo-2_T1w',
  ]);
  const repeat = [first, second].map((item, index) => ({
    ...item, id: `repeat${index}`, image: image(`mprage-repeat_e${index + 1}.nii`),
  }));
  assert.deepEqual([...datasetPaths([first, second, ...repeat], settings).values()], [
    'sub-01/ses-01/anat/sub-01_ses-01_run-1_echo-1_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-1_echo-2_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-2_echo-1_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-2_echo-2_T1w',
  ]);
  const unflagged = await acquisition('T1w', { name: 'memprage_e1' });
  const pair = [unflagged, { ...second, id: 'series3', image: image('memprage_e2.nii') }];
  assert.deepEqual([...datasetPaths(pair, settings).values()], [
    'sub-01/ses-01/anat/sub-01_ses-01_echo-1_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_echo-2_T1w',
  ]);
  const single = { ...first, id: 'single' };
  assert.deepEqual([...datasetPaths([first, single], settings).values()], [
    'sub-01/ses-01/anat/sub-01_ses-01_run-1_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-2_T1w',
  ]);
});

test('multi-echo runs follow converter identity across interleaved outputs and excluded echoes', async () => {
  const echo = async (run, number) => ({
    ...await acquisition('T1w', {
      name: `mprage${run}_e${number}`,
      metadata: { SeriesInstanceUID: `1.2.${run}`, SeriesNumber: run, EchoNumber: number, EchoTime: number * 0.003 },
    }),
    id: `run${run}echo${number}`,
  });
  const [a1, a2, b1, b2] = await Promise.all([echo(1, 1), echo(1, 2), echo(2, 1), echo(2, 2)]);
  const expected = (run, number) => `sub-01/ses-01/anat/sub-01_ses-01_run-${run}_echo-${number}_T1w`;
  assert.deepEqual([...datasetPaths([a1, b2, b1, a2], settings).values()], [
    expected(1, 1), expected(2, 2), expected(2, 1), expected(1, 2),
  ]);
  assert.deepEqual([...datasetPaths([b2, a2, b1, a1], settings).values()], [
    expected(2, 2), expected(1, 2), expected(2, 1), expected(1, 1),
  ]);
  assert.deepEqual([...datasetPaths([{ ...a1, type: 'exclude' }, b2, b1, a2], settings).values()], [
    expected(2, 2), expected(2, 1), expected(1, 2),
  ]);
  const localizer = { ...a1, id: 'localizer', image: image('localizer_e1.nii'), type: 'exclude' };
  assert.deepEqual([...datasetPaths([localizer, a1, b2, b1, a2], settings).values()], [
    expected(1, 1), expected(2, 2), expected(2, 1), expected(1, 2),
  ]);
  const { entries } = await buildDataset([a1, { ...a2, type: 'exclude' }, b1, b2], settings);
  assert.deepEqual(Object.keys(entries).filter(name => name.endsWith('_T1w.json')), [
    `${expected(1, 1)}.json`, `${expected(2, 1)}.json`, `${expected(2, 2)}.json`,
  ]);
  assert.equal(json(entries, `${expected(2, 2)}.json`).EchoTime, 0.006);
  assert.equal(json(entries, `${expected(2, 2)}.json`).SeriesInstanceUID, undefined);
});

test('converter split stems keep separate echo runs even when their series UID is shared', async () => {
  const series = [];
  for (const coil of ['c1', 'c2']) {
    for (const number of [1, 2]) {
      series.push({
        ...await acquisition('T1w', {
          name: `mprage_${coil}_e${number}`,
          metadata: { SeriesInstanceUID: '1.2.1', EchoNumber: number, EchoTime: number * 0.003 },
        }),
        id: `${coil}echo${number}`,
      });
    }
  }
  assert.deepEqual([...datasetPaths(series, settings).values()], [
    'sub-01/ses-01/anat/sub-01_ses-01_run-1_echo-1_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-1_echo-2_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-2_echo-1_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-2_echo-2_T1w',
  ]);
});

test('different converter series UIDs never become an inferred echo collection', async () => {
  const first = await acquisition('T1w', {
    name: 'mprage_e1', metadata: { SeriesInstanceUID: '1.2.1', EchoNumber: 1, EchoTime: 0.003 },
  });
  const second = {
    ...await acquisition('T1w', {
      name: 'mprage_e2', metadata: { SeriesInstanceUID: '1.2.2', EchoNumber: 2, EchoTime: 0.006 },
    }),
    id: 'series2',
  };
  assert.deepEqual([...datasetPaths([first, second], settings).values()], [
    'sub-01/ses-01/anat/sub-01_ses-01_run-1_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-2_T1w',
  ]);
});

test('run ordering uses the numeric converter series number before the opaque UID', async () => {
  const series = [];
  for (const [number, uid] of [[10, '1.2.1'], [2, '1.2.9']]) {
    for (const echo of [1, 2]) {
      series.push({
        ...await acquisition('T1w', {
          name: `mprage${number}_e${echo}`,
          metadata: { SeriesInstanceUID: uid, SeriesNumber: number, EchoNumber: echo, EchoTime: echo * 0.003 },
        }),
        id: `series${number}echo${echo}`,
      });
    }
  }
  assert.deepEqual([...datasetPaths(series, settings).values()], [
    'sub-01/ses-01/anat/sub-01_ses-01_run-2_echo-1_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-2_echo-2_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-1_echo-1_T1w',
    'sub-01/ses-01/anat/sub-01_ses-01_run-1_echo-2_T1w',
  ]);
});

test('ambiguous duplicate echoes require distinct acquisition labels instead of guessed runs', async () => {
  const first = await acquisition('T1w', {
    name: 'mprage_e1', metadata: { SeriesInstanceUID: '1.2.1', EchoNumber: 1, EchoTime: 0.003 },
  });
  const second = {
    ...await acquisition('T1w', {
      name: 'mprage_e2', metadata: { SeriesInstanceUID: '1.2.1', EchoNumber: 2, EchoTime: 0.006 },
    }),
    id: 'series2',
  };
  const duplicate = { ...first, id: 'duplicate', image: image('mprage_e1.nii.gz') };
  const series = [first, duplicate, second];
  assert.ok(validateDataset(series, settings).some(error => error.id === duplicate.id && error.field === 'acquisition'));
  await assert.rejects(buildDataset(series, settings), /Review the highlighted fields/);
});

test('echo-named outputs require positive finite echo times and preserve the supplied seconds', async () => {
  const first = await acquisition('T1w', { name: 'mprage_e1', metadata: { EchoNumber: 1, EchoTime: 0.003 } });
  const second = {
    ...await acquisition('T1w', { name: 'mprage_e2', metadata: { EchoNumber: 2, EchoTime: 0.006 } }),
    id: 'series2',
  };
  for (const value of [undefined, 0, -0.003, NaN, Infinity, '0.003']) {
    first.metadata.EchoTime = value;
    assert.ok(validateDataset([first, second], settings).some(error => error.id === first.id && error.field === 'EchoTime'));
    await assert.rejects(buildDataset([first, second], settings), /Review the highlighted fields/);
  }
  first.metadata.EchoTime = 0.003;
  const { entries } = await buildDataset([first, second], settings);
  assert.equal(json(entries, 'sub-01/ses-01/anat/sub-01_ses-01_echo-1_T1w.json').EchoTime, 0.003);
  assert.equal(json(entries, 'sub-01/ses-01/anat/sub-01_ses-01_echo-2_T1w.json').EchoTime, 0.006);
});

test('privacy is explicit and omit filters unknown text and NIfTI text without changing the source', async () => {
  const metadata = { PatientName: 'PRIVATE', PatientID: 'ID', AcquisitionDateTime: '2026-01-01', ProtocolName: 'PRIVATE', UnrecognizedPrivateField: 'PRIVATE', EchoTime: 0.003 };
  const item = await acquisition('T1w', { metadata });
  assert.ok(validateDataset([item], { ...settings, privacy: '' }).some((error) => error.field === 'privacy'));
  assert.equal(exportMetadata(metadata, 'omit').PatientName, undefined);
  assert.deepEqual(exportMetadata(metadata, 'retain'), metadata);
  for (const privacy of ['omit', 'retain']) {
    const { entries, paths } = await buildDataset([item], { ...settings, privacy });
    const base = paths.get(item.id);
    const output = json(entries, `${base}.json`);
    assert.equal(output.EchoTime, 0.003);
    assert.equal(output.PatientName, privacy === 'retain' ? 'PRIVATE' : undefined);
    assert.equal(gunzipSync(entries[`${base}.nii.gz`])[148] > 0, privacy === 'retain');
  }
  assert.notEqual(new Uint8Array(await item.image.arrayBuffer())[148], 0);
});

test('unreviewed scans and unsafe labels cannot produce an archive; excluded scans do not block', async () => {
  const item = await acquisition('T1w');
  await assert.rejects(buildDataset([{ ...item, reviewed: false }], settings), /highlighted/);
  assert.ok(validateDataset([item], { ...settings, subject: '../patient' }).length);
  assert.deepEqual(validateDataset([item, { ...item, id: 'excluded', type: 'exclude', reviewed: false }], settings), []);
  const dataset = await buildDataset([item], settings);
  const archive = unzipSync(await datasetZip(dataset.entries));
  assert.deepEqual(Object.keys(archive).sort(), Object.keys(dataset.entries).sort());
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(buildDataset([item], settings, { signal: controller.signal }), { name: 'AbortError' });
});

test('exportReadiness gates Download BIDS ZIP on labels, metadata policy and series confirmation with concise hints', async () => {
  assert.deepEqual(exportReadiness([], settings), { ready: false, missing: [], hint: '' });

  const unconfirmed = { ...await acquisition('T1w'), reviewed: false };
  const initial = exportReadiness([unconfirmed], { name: 'MRI examination', subject: '', session: '', privacy: '' });
  assert.equal(initial.ready, false);
  assert.deepEqual(initial.missing, ['subject', 'session', 'privacy', 'reviewed']);
  assert.ok(initial.hint.length > 0 && initial.hint.length <= 90, `hint too long: ${initial.hint}`);

  const worstCase = exportReadiness([{ ...unconfirmed, type: 'exclude' }], { name: '', subject: 'bad-id', session: '', privacy: '' });
  assert.equal(worstCase.ready, false);
  assert.deepEqual(worstCase.missing, ['name', 'subject', 'session', 'privacy', 'series']);
  assert.ok(worstCase.hint.length > 0 && worstCase.hint.length <= 90, `worst-case hint too long: ${worstCase.hint}`);

  const missingConfirm = exportReadiness([unconfirmed], settings);
  assert.equal(missingConfirm.ready, false);
  assert.deepEqual(missingConfirm.missing, ['reviewed']);
  assert.equal(missingConfirm.hint, 'Confirm a series.');

  const ready = exportReadiness([{ ...unconfirmed, reviewed: true }], settings);
  assert.deepEqual(ready, { ready: true, missing: [], hint: '' });
});

test('ISO 2022 control characters in sidecar JSON parse cleanly without aborting the examination', async () => {
  const rawJson = '{"Modality":"MR","SeriesDescription":"T1 MPRAGE","PatientName":"Yamada^Tarou=\x1b$B;3ED\x1b(B"}';
  const [item] = await seriesFromOutputs([image('t1.nii'), new File([rawJson], 't1.json')]);
  assert.equal(item.type, 'T1w');
  assert.equal(item.metadata.PatientName, 'Yamada^Tarou=\x1b$B;3ED\x1b(B');
});

test('REST1 4D fMRI is excluded rather than suggested as T1w, and 4D anatomical scans are refused', async () => {
  const [rest1] = await seriesFromOutputs([
    image('rest1.nii', 4),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'REST1 w SMS PF7-8', ProtocolName: 'rfMRI_REST1' })], 'rest1.json'),
  ]);
  assert.equal(rest1.volumes, 4);
  assert.equal(rest1.type, 'exclude');

  // Even a 4D series whose name contains T1 starts excluded and cannot be validated as T1w/T2w/FLAIR.
  const [t1FourD] = await seriesFromOutputs([
    image('t1_4d.nii', 4),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1_dynamic' })], 't1_4d.json'),
  ]);
  assert.equal(t1FourD.type, 'exclude');
  for (const type of ['T1w', 'T2w', 'FLAIR']) {
    const errors = validateDataset([{ ...rest1, type, reviewed: true }], settings);
    assert.ok(errors.some((error) => error.field === 'type' && /3D \(1 volume\)/.test(error.message)), type);
  }

  // Standard scanner names keep expected T1w/T2w/FLAIR/exclude suggestions, while words ending in t1/t2 stay excluded.
  for (const [desc, expected] of [
    ['t1_mprage_sag', 'T1w'],
    ['T2_space', 'T2w'],
    ['3D_FLAIR', 'FLAIR'],
    ['T1_FLAIR', 'FLAIR'],
    ['T2FLAIR', 'FLAIR'],
    ['t2flair_tra', 'FLAIR'],
    ['mp2rage_INV1', 'exclude'],
    ['mp2rage_INV2', 'exclude'],
    ['mp2rage_UNI', 'exclude'],
    ['Sag FSPGR', 'T1w'],
    ['FSPGR_3D', 'T1w'],
    ['sT1W_3D_TFE', 'T1w'],
    ['AXT1', 'T1w'],
    ['MEMPRAGE_4e_p2', 'T1w'],
    ['3DBRAVO', 'T1w'],
    ['sT2W_TSE', 'T2w'],
    ['AXT2', 'T2w'],
    ['05_3D_Ax_T1_MP_RAGE_R22', 'T1w'],
    ['AnatBrain_T1W3D', 'T1w'],
    ['t1_gre_fsp_3d_sag', 'T1w'],
    ['T2_SPACE_3D', 'T2w'],
    ['REST1', 'exclude'],
    ['rfMRI_REST1', 'exclude'],
    ['TEST1', 'exclude'],
    ['REST2', 'exclude'],
    ['contrast1', 'exclude'],
    ['FAST2_bold', 'exclude'],
  ]) {
    const [item] = await seriesFromOutputs([
      image('scan.nii', 1),
      new File([JSON.stringify({ Modality: 'MR', SeriesDescription: desc })], 'scan.json'),
    ]);
    assert.equal(item.type, expected, desc);
  }
});

test('equidistant-resampled _Eq companions attach missing-slice warnings to the series and exported README', async () => {
  const warnLines = [
    'Warning: Interslice distance varies in this volume (incompatible with NIfTI format).',
    'slices not equidistant: 1.19999 != 4.8',
  ];
  const converted = await seriesFromOutputs([
    image('t1_mprage_5.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesNumber: 5, SeriesDescription: '3D_Ax_T1_MP_RAGE' })], 't1_mprage_5.json'),
    image('t1_mprage_5_Eq_1.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesNumber: 5, SeriesDescription: '3D_Ax_T1_MP_RAGE' })], 't1_mprage_5_Eq_1.json'),
  ], { warnings: warnLines });
  assert.equal(converted.length, 2);
  const [main, eq] = converted;
  assert.equal(main.type, 'T1w');
  assert.equal(main.resampled, false);
  assert.ok(main.warnings.some((line) => /missing or unequal slices/i.test(line)));
  assert.ok(main.warnings.some((line) => /1\.19999 != 4\.8/.test(line)));
  assert.equal(eq.type, 'exclude');
  assert.equal(eq.resampled, true);
  assert.match(eq.description, /equidistant resample/);
  assert.ok(eq.warnings.length > 0);

  const { entries } = await buildDataset([{ ...main, reviewed: true }, eq], settings);
  const readme = strFromU8(entries.README);
  assert.match(readme, /Conversion warnings:/);
  assert.match(readme, /missing or unequal slices/i);
});
