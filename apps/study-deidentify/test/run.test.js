import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync, unzipSync } from 'fflate';
import {
  buildPlan, createFolderSink, createZipSink, runStudy, createLedger, buildPrivateNamingKeyCsv, scanResidual,
} from '../src/core/index.js';
import { image } from './fixtures.js';

const decode = bytes => new TextDecoder().decode(bytes);
class Directory {
  kind = 'directory';
  children = new Map();
  constructor(name) {
    this.name = name;
  }
  async getDirectoryHandle(name, { create = false } = {}) {
    if (!this.children.has(name) && create) this.children.set(name, new Directory(name));
    if (!this.children.has(name)) throw new DOMException('Missing', 'NotFoundError');
    return this.children.get(name);
  }
  async getFileHandle(name, { create = false } = {}) {
    if (!this.children.has(name) && create) {
      const handle = {
        kind: 'file', history: [],
        getFile: async () => new File([handle.history.at(-1)], name),
        createWritable: async () => ({
          write: async bytes => handle.history.push(bytes),
          close: async () => {},
        }),
      };
      this.children.set(name, handle);
    }
    return this.children.get(name);
  }
  entries() {
    return this.children.entries();
  }
  async removeEntry(name) {
    this.children.delete(name);
  }
}

test('ZIP sets local and central DOS timestamps, empty extras/comments and correct compression modes', async () => {
  const sink = createZipSink();
  await sink.write('sub-01/x.nii.gz', image());
  await sink.write('sub-01/x.json', '{}');
  await assert.rejects(sink.write('SUB-01/X.JSON', '{}'), /Duplicate/);
  const blob = await sink.close();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  assert.deepEqual(unzipSync(bytes)['sub-01/x.nii.gz'], image());
  assert.equal(decode(await sink.read('sub-01/x.json')), '{}');
  assert.deepEqual(await sink.read('sub-01/x.nii.gz'), image());
  await assert.rejects(sink.read('missing'), /Missing/);
  let central = view.getUint32(bytes.length - 6, true);
  assert.equal(view.getUint16(bytes.length - 2, true), 0);
  for (const method of [0, 8]) {
    const local = view.getUint32(central + 42, true);
    assert.equal(view.getUint16(local + 8, true), method);
    for (const position of [local + 10, central + 12]) {
      assert.equal(view.getUint16(position, true), 0);
      assert.equal(view.getUint16(position + 2, true), 33);
    }
    assert.equal(view.getUint16(local + 28, true), 0);
    assert.equal(view.getUint32(central + 30, true), 0);
    central += 46 + view.getUint16(central + 28, true);
  }
});

test('folder sink creates fresh directories, permits QC reads and removes .crswap only within its new folder', async () => {
  const parent = new Directory('parent');
  const options = { now: new Date('2026-12-15T12:00:00Z') };
  const first = await createFolderSink(parent, options);
  const next = await createFolderSink(parent, options);
  assert.match(first.name, /^study-deidentify-20261215-120000-[0-9a-f]{8}$/);
  assert.match(next.name, /^study-deidentify-20261215-120000-[0-9a-f]{8}$/);
  assert.notEqual(first.name, next.name);
  await first.write('sub-01/data.json', '{}');
  assert.equal(decode(await first.read('sub-01/data.json')), '{}');
  const subdir = await first.root.getDirectoryHandle('sub-01');
  await subdir.getFileHandle('data.json.crswap', { create: true });
  await first.abort();
  assert.deepEqual(first.cleanup, { cleaned: true, folderName: first.name, savedCount: 1 });
  assert.equal(parent.children.has(first.name), false);
  assert.equal(parent.children.has(next.name), true);
  assert.equal(subdir.children.size, 1);
  assert.ok(subdir.children.has('data.json'));
});

function planOf(count) {
  return buildPlan({ series: Array.from({ length: count }, (_, i) => ({
    id: 's' + i, patientId: 'UR850' + i, patientName: 'Example^Alice', studyUid: '1.2.840.2000',
    seriesUid: '1.2.840.300' + i, defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', isAnatomical3D: true,
    dicomDates: { StudyDate: '2024-06-01' },
  })) });
}
const convert = async () => ({ nifti: image(), json: { DeviceSerialNumber: 'secret', StudyTime: '111222' } });
const deface = async ({ input }) => {
  input[368] = 0;
  return { image: { bytes: input } };
};

test('runStudy isolates failed conversion, unchanged deface and residual hits, disposes workers and exports only checked data', async () => {
  const plan = planOf(4);
  const workers = [];
  const result = await runStudy({
    plan, policy: 'clinical_research',
    createWorker(item) {
      workers.push('start');
      return {
        async convert() {
          if (item.id === 's0') throw new Error('private worker error UR8500');
          if (item.id === 's2') return { nifti: image(), json: { Manufacturer: 'Alice' } };
          return convert();
        },
        deface: item.id === 's1' ? async ({ input }) => input : deface,
        dispose() { workers.push('end'); },
      };
    },
  });
  assert.deepEqual(workers, Array(4).fill(['start', 'end']).flat());
  assert.deepEqual(result.report.series.map(row => row.reasonCode),
    ['conversion-failed', 'defacing-unchanged', 'residual-identifier', null]);
  assert.equal(result.report.failed, 2);
  assert.equal(result.report.blocked, 1);
  assert.equal(result.report.series[3].reviewRequired, false);
  assert.deepEqual(result.results.map(row => row.status), ['failed', 'failed', 'blocked', 'completed']);
  const files = unzipSync(new Uint8Array(await result.output.arrayBuffer()));
  assert.equal(Object.keys(files).filter(path => path.endsWith('.nii.gz')).length, 1);
  assert.ok(!Object.keys(files).some(path => path.endsWith('.csv')));
  for (const [path, bytes] of Object.entries(files)) {
    assert.doesNotMatch(path + decode(bytes), /Alice|UR850|secret|private worker/);
  }
  const base = plan.items[3].basePath;
  const nifti = gunzipSync(files[base + '.nii.gz']);
  assert.equal(nifti[368], 0);
  assert.equal(nifti[148], 0);
  const sidecar = JSON.parse(decode(files[base + '.json']));
  assert.equal(sidecar.PatientID, '04');
  assert.equal(sidecar.StudyDate, '2024-06-01');
  assert.match(buildPrivateNamingKeyCsv(plan, result.results), /UR8503/);
});

test('one rejected split prevents writes from other echoes, and cancellation aborts and disposes immediately', async () => {
  const plan = planOf(1);
  const writes = [];
  let aborted = false;
  let disposed = false;
  const sink = { async write(path) { writes.push(path); }, async abort() { aborted = true; } };
  const split = await runStudy({ plan, sink, convert: async () => [await convert(), { ...await convert(), suffix: '_private' }], deface });
  assert.equal(split.report.series[0].reasonCode, 'unsupported-suffix');
  assert.ok(!writes.some(path => path.endsWith('.nii.gz')));
  writes.length = 0;
  const controller = new AbortController();
  await assert.rejects(runStudy({
    plan, sink, signal: controller.signal, createWorker: () => ({
      convert() {
        controller.abort();
        return convert();
      },
      deface,
      dispose() { disposed = true; },
    }),
  }), { name: 'AbortError' });
  assert.ok(aborted && disposed);
  assert.deepEqual(writes, []);
});

test('report checkpoints are rewritten per participant, sink errors abort the run', async () => {
  const plan = planOf(2);
  const sink = await createFolderSink(new Directory('output'));
  await runStudy({ plan, sink, convert, deface });
  const reports = sink.root.children.get('deidentification_report.json').history;
  assert.deepEqual(reports.map(bytes => JSON.parse(decode(bytes)).completed), [1, 2]);
  assert.deepEqual(reports.map(bytes => JSON.parse(decode(bytes)).status), ['incomplete', 'complete']);
  let aborted = false;
  await assert.rejects(runStudy({ plan, convert, deface, sink: {
    async write() { throw new Error('Out of space'); },
    async abort() { aborted = true; },
  } }), /Out of space/);
  assert.equal(aborted, true);
  await assert.rejects(runStudy({ plan, convert, deface, ledger: createLedger(['deidentification_report']) }),
    { name: 'ResidualIdentifierError' });
});

test('a sidecar value that spells one of the report\'s own words does not stop the export', async () => {
  // dcm2niix writes InstitutionalDepartmentName "None", which the report's method "none" would match.
  const plan = planOf(2);
  plan.items[0].deface = 'none';
  const sidecar = { InstitutionalDepartmentName: 'None', InstitutionName: 'Completed', StationName: 'failed' };
  const { report, output } = await runStudy({
    plan, allowUndefaced: true, deface,
    createWorker: item => ({
      async convert() {
        if (item.id === 's1') throw new Error('unreadable');
        return { nifti: image(), json: sidecar };
      },
      terminate() {},
    }),
  });
  assert.deepEqual(report.series.map(row => [row.status, row.method, row.reasonCode]),
    [['completed', 'none', null], ['failed', 'allineate', 'conversion-failed']]);
  const files = unzipSync(new Uint8Array(await output.arrayBuffer()));
  assert.equal(JSON.parse(decode(files['deidentification_report.json'])).series[0].method, 'none');
  assert.match(decode(files['deidentification_report.tsv']), /\tcompleted\tfalse\t/);
  for (const [path, bytes] of Object.entries(files)) {
    if (path.endsWith('.json') && !path.startsWith('deidentification_report')) assert.doesNotMatch(decode(bytes), /None|Completed|failed/, path);
  }
});

test('cancelling a pending worker releases it even if the conversion promise never settles', { timeout: 2000 }, async () => {
  const controller = new AbortController();
  let terminated = false;
  const promise = runStudy({
    plan: planOf(1), signal: controller.signal, createWorker: () => ({
      convert() {
        queueMicrotask(() => controller.abort());
        return new Promise(() => {});
      },
      terminate() { terminated = true; },
    }),
  });
  await assert.rejects(promise, { name: 'AbortError' });
  assert.equal(terminated, true);
});

test('metadata-only selection cannot pass an undefaced volume through the export path', async () => {
  const plan = planOf(1);
  plan.items[0].deface = 'none';
  const { report, output } = await runStudy({ plan, convert });
  assert.equal(report.failed, 1);
  const files = unzipSync(new Uint8Array(await output.arrayBuffer()));
  assert.ok(!Object.keys(files).some(path => path.endsWith('.nii.gz')));
});

test('clinical export verifies the mapping, keeps the date once and preserves the study link across series', async () => {
  const { indexStudy, filesToEntries, readMapping } = await import('../src/core/index.js');
  const files = ['a.dcm', 'b.dcm'].map((name, id) => new File([String(id)], name));
  const study = await indexStudy(filesToEntries(files), { parseDicomHeader(buffer) {
    const id = new TextDecoder().decode(buffer);
    const map = new Map([
      [0x00080018, { str: '1.2.840.12345.' + id }],
      [0x00080020, { str: '20240620' }], [0x00080021, { str: '20240620' }], [0x00080022, { str: '20240620' }],
      [0x00080032, { str: '121314' }], [0x00080060, { str: 'MR' }],
      [0x0008103e, { str: id === '0' ? 'MPRAGE' : 'dark fluid' }],
      [0x00100010, { str: 'Example^Joan' }], [0x00100020, { str: 'UR9801' }], [0x00100030, { str: '19800229' }],
      [0x0020000d, { str: '1.2.840.5501' }], [0x0020000e, { str: '1.2.840.5501.' + id }],
      [0x00280008, { str: '64' }],
    ]);
    return { map, complete: true };
  } });
  const mapping = readMapping('patient name,DOB,UR number,research ID\nJoan Example,29/02/1980,UR9801,R901');
  const plan = buildPlan(study, mapping);
  assert.deepEqual(plan.errors, []);
  const result = await runStudy({
    plan, policy: 'clinical_research', tools: {
      convert: async () => [{ nifti: image(), json: { PatientID: 'UR9801', AcquisitionDateTime: '2024-06-20T12:13:14' } }],
      deface,
    },
  });
  assert.equal(result.report.completed, 2);
  const archive = unzipSync(new Uint8Array(await result.output.arrayBuffer()));
  const metadata = plan.items.map(item => JSON.parse(decode(archive[item.basePath + '.json'])));
  for (const sidecar of metadata) {
    assert.equal(sidecar.PatientID, 'R901');
    assert.equal(sidecar.AcquisitionDate, '2024-06-20');
    assert.equal(sidecar.AcquisitionDateTime, undefined);
    assert.doesNotMatch(JSON.stringify(sidecar), /UR9801|Joan|Example|1980-02-29|12:13:14/);
  }
  assert.equal(metadata[0].StudyInstanceUID, metadata[1].StudyInstanceUID);
  assert.notEqual(metadata[0].SeriesInstanceUID, metadata[1].SeriesInstanceUID);
});

test('metadata-only export requires explicit consent for every series and still scrubs every volume', async () => {
  for (const anatomical of [true, false]) {
    const plan = planOf(1);
    plan.items[0].series.isAnatomical3D = anatomical;
    plan.items[0].deface = 'none';
    const refused = await runStudy({ plan, convert });
    assert.equal(refused.report.series[0].reasonCode, 'undefaced-not-allowed');
    const { report, output } = await runStudy({
      plan, allowUndefaced: true,
      convert: async () => [await convert(), { ...await convert(), suffix: '_e2' }],
    });
    assert.equal(report.completed, 1);
    assert.equal(report.series[0].defaced, false);
    const files = unzipSync(new Uint8Array(await output.arrayBuffer()));
    assert.equal(report.series[0].outputs.length, 4);
    for (const path of report.series[0].outputs) {
      if (path.endsWith('.json')) assert.deepEqual(JSON.parse(decode(files[path])), {});
      else {
        const bytes = gunzipSync(files[path]);
        assert.equal(bytes[368], 25);
        assert.ok(bytes.slice(148, 252).every(v => v === 0));
      }
    }
  }
});

test('dataset names reach the description only after residual checks', async () => {
  const plan = planOf(1);
  plan.datasetName = 'Research cohort';
  const { output } = await runStudy({ plan, convert, deface });
  const files = unzipSync(new Uint8Array(await output.arrayBuffer()));
  assert.equal(JSON.parse(decode(files['dataset_description.json'])).Name, plan.datasetName);
  plan.datasetName = 'Alice cohort';
  await assert.rejects(runStudy({ plan, convert, deface }), /residual identifier/);
});

test('clinical export allows an explicit PatientID code without exempting any other identifiers', async () => {
  const { indexStudy, filesToEntries, readMapping } = await import('../src/core/index.js');
  const json = {
    PatientID: 'UR123456', PatientName: 'Sensitive^Example', PatientBirthDate: '19800321', PatientWeight: 70,
    StudyID: '1', StudyInstanceUID: '1.2.3.456', AccessionNumber: '2001', FlipAngle: 70,
    ConversionSoftware: 'dcm2niix', ScanningSequence: 'GR', SeriesDescription: 'MPRAGE',
  };
  const study = await indexStudy(filesToEntries([
    new File([image()], 'img.nii'), new File([JSON.stringify(json)], 'img.json'),
  ]));
  const ledger = createLedger(study);
  const mapping = readMapping('ur,sub,include,suffix,deface\nUR123456,UR123456,yes,T1w,default');
  const plan = buildPlan(study, mapping, { ledger, allowPatientIdAsCode: true });
  assert.deepEqual(plan.errors, []);
  assert.ok(!plan.ledgerSeeds.some(seed => seed.key === 'PatientID'));
  const options = { plan, ledger, deface, policy: 'clinical_research', appVersion: '0.1.20261215' };
  const { sink, report } = await runStudy(options);
  assert.equal(report.completed, 1);
  assert.ok(report.allowPatientIdAsCode);
  assert.ok(report.series[0].reviewRequired);
  assert.equal(report.series[0].participant, 'UR123456');
  const exported = JSON.parse(decode(await sink.read(plan.items[0].basePath + '.json')));
  assert.equal(exported.PatientID, 'UR123456');
  assert.equal(exported.FlipAngle, 70);
  assert.equal(exported.ConversionSoftware, 'dcm2niix');
  assert.doesNotMatch(JSON.stringify([report, exported]), /Sensitive|19800321/);
  assert.ok(ledger.contains('UR123456'), 'the original UI ledger still redacts the ID');
  plan.items[0].series.sidecar.Manufacturer = 'Sensitive';
  assert.equal((await runStudy(options)).report.blocked, 1);
  await assert.rejects(runStudy({ ...options, allowPatientIdAsCode: false }), /residual identifier/);
});

test('reports describe the effective policy, safe text and unique fields across split volumes', async () => {
  const plan = planOf(1);
  const policy = { preset: 'selective', actions: { freeText: 'clean' } };
  const json = {
    ImageComments: 'Dr Private', SeriesDescription: 'T1w 3D Dr Jones',
    PatientName: 'Example^Alice', ProtocolName: 'MPRAGE', VendorPrivate: 'secret',
  };
  const { report, sink } = await runStudy({
    plan, deface, policy, appVersion: '0.1.20261215',
    convert: async () => ['_e1', '_e2'].map(suffix => ({ nifti: image(), json, suffix })),
  });
  assert.deepEqual(JSON.parse(decode(await sink.read('deidentification_report.json'))), report);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.appVersion, '0.1.20261215');
  assert.match(report.packageVersion, /^\d+\.\d+\.\d{8}$/);
  assert.equal(report.status, 'complete');
  assert.equal(report.policyActions.freeText, 'clean');
  assert.equal(report.allowUndefaced, false);
  assert.equal(report.allowPatientIdAsCode, false);
  assert.equal(report.completed, 1);
  const [row] = report.series;
  assert.equal(row.method, 'allineate');
  assert.equal(row.id, 's0');
  assert.equal(row.reviewRequired, true);
  assert.deepEqual(row.keptFreeTextTokens, ['T1w', '3D', 'MPRAGE']);
  assert.deepEqual(row.keptExemptFields, ['ProtocolName', 'SeriesDescription']);
  assert.deepEqual(row.removedFields, ['ImageComments', 'PatientName', 'SeriesDescription']);
  assert.equal(row.removedCount, 4);
  assert.equal(row.keptExemptCount, 2);
  assert.doesNotMatch(JSON.stringify(report), /Alice|secret|Jones|Private/);
});

test('defacing counts whole voxels and requires at least half of changes to zero them', async () => {
  const data = new Uint8Array(368 + 50 * 50 * 40 * 2);
  data.set(image());
  const view = new DataView(data.buffer);
  for (const [i, n] of [3, 50, 50, 40].entries()) view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, 4, true);
  view.setInt16(72, 16, true);
  data.fill(1, 368);
  for (const [zeros, altered, pass] of [[1, 0, false], [49, 0, false], [24, 26, false], [25, 25, true]]) {
    const { report } = await runStudy({
      plan: planOf(1), convert: async () => ({ nifti: data }),
      deface({ input }) {
        input.fill(0, 368, 368 + 2 * zeros);
        input.fill(2, 368 + 2 * zeros, 368 + 2 * (zeros + altered));
        return input;
      },
    });
    assert.equal(report.series[0].reasonCode, pass ? null : 'defacing-unchanged');
  }
});

test('a crop alone cannot pass as defacing and incompatible output geometry fails closed', async () => {
  const plan = planOf(1);
  const crop = ({ input }) => {
    new DataView(input.buffer).setInt16(46, 1, true);
    return input;
  };
  const options = { plan, convert, deface: crop };
  assert.equal((await runStudy(options)).report.series[0].reasonCode, 'defacing-geometry');
  assert.equal((await runStudy({ ...options, method: 'allineate_robustfov' })).report.series[0].reasonCode, 'defacing-unchanged');
});

test('retained NIfTI header identifiers block an otherwise valid export', async () => {
  const { indexStudy, filesToEntries } = await import('../src/core/index.js');
  const study = await indexStudy(filesToEntries([new File([image()], 'T1w.nii')]));
  const plan = buildPlan(study, null, { overrides: { s1: { include: true, deface: 'default' } } });
  const { report } = await runStudy({ plan, deface, policy: { actions: { niftiHeader: false } } });
  assert.equal(report.blocked, 1);
  assert.equal(report.series[0].reasonCode, 'residual-identifier');
});

test('cancellation reports whether partial files were removed, even when permission was revoked', async () => {
  for (const permitted of [true, false]) {
    const parent = new Directory('parent');
    if (!permitted) parent.removeEntry = async () => { throw new Error('denied'); };
    const controller = new AbortController();
    const sink = await createFolderSink(parent, { signal: controller.signal });
    await assert.rejects(runStudy({
      plan: planOf(2), sink, convert, deface, signal: controller.signal,
      onResult() { controller.abort(); },
    }), { name: 'AbortError' });
    assert.deepEqual(sink.cleanup, { cleaned: permitted, folderName: sink.name, savedCount: 2 });
    assert.equal(parent.children.has(sink.name), !permitted);
  }
});

test('keeping institution fields and rescaled zeroed voxels succeed end to end', async () => {
  const data = new Uint8Array(368 + 50 * 50 * 40 * 2);
  data.set(image());
  const view = new DataView(data.buffer);
  for (const [i, n] of [3, 50, 50, 40].entries()) view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, 4, true);
  view.setInt16(72, 16, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, -1024, true);
  data.fill(1, 368);
  const plan = planOf(1);
  const { report, sink } = await runStudy({
    plan,
    policy: { preset: 'selective', actions: { institution: false } },
    convert: async () => ({
      nifti: data,
      json: { InstitutionName: 'General Hospital', StationName: 'MR01', DeviceSerialNumber: 'SN9911', Modality: 'MR' },
    }),
    deface({ input }) {
      input.fill(0, 368, 368 + 2 * 60);
      return input;
    },
  });
  assert.equal(report.completed, 1);
  const sidecar = JSON.parse(decode(await sink.read(plan.items[0].basePath + '.json')));
  assert.equal(sidecar.InstitutionName, 'General Hospital');
  assert.equal(sidecar.StationName, 'MR01');
  assert.equal(sidecar.DeviceSerialNumber, 'SN9911');
});

test('scaling-only changes on background zeros and 4D single-frame edits fail defacing verification', async () => {
  const makeVolume = (dims) => {
    const voxels = dims.reduce((a, b) => a * b, 1);
    const bytes = new Uint8Array(368 + voxels * 2);
    bytes.set(image().subarray(0, 368));
    const view = new DataView(bytes.buffer);
    view.setInt16(40, dims.length, true);
    dims.forEach((n, i) => view.setInt16(42 + 2 * i, n, true));
    view.setInt16(70, 4, true);
    view.setInt16(72, 16, true);
    view.setFloat32(112, 1, true);
    view.setFloat32(116, 0, true);
    return bytes;
  };
  // 32^3 volume with 17,000 zero background voxels and non-zero foreground.
  const vol3d = makeVolume([32, 32, 32]);
  const v3 = new DataView(vol3d.buffer);
  for (let i = 17000; i < 32 * 32 * 32; i++) v3.setInt16(368 + i * 2, 100, true);
  const scaleOnly = ({ input }) => {
    const out = input.slice();
    const view = new DataView(out.buffer);
    view.setFloat32(112, 2, true);
    view.setFloat32(116, 5, true);
    return out;
  };
  const res3d = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: vol3d, json: { Modality: 'MR' } }),
    deface: scaleOnly,
  });
  assert.equal(res3d.report.completed, 0);
  assert.equal(res3d.report.series[0].reasonCode, 'defacing-unchanged');

  // 4D volume where frame 1 is defaced and frame 2 is untouched.
  const vol4d = makeVolume([16, 16, 16, 2]);
  const v4 = new DataView(vol4d.buffer);
  for (let i = 0; i < 16 * 16 * 16 * 2; i++) v4.setInt16(368 + i * 2, 50, true);
  const firstFrameOnly = ({ input }) => {
    const out = input.slice();
    const view = new DataView(out.buffer);
    for (let i = 0; i < 200; i++) view.setInt16(368 + i * 2, 0, true);
    return out;
  };
  const res4d = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: vol4d, json: { Modality: 'MR' } }),
    deface: firstFrameOnly,
  });
  assert.equal(res4d.report.completed, 0);
  assert.equal(res4d.report.series[0].reasonCode, 'defacing-unchanged');

  // Rescaled volume (slope 1, inter -1024): editing physically zero background voxels (raw 1024 -> 0)
  // while foreground voxels remain untouched must fail verification.
  const volRescaled = makeVolume([32, 32, 32]);
  const vr = new DataView(volRescaled.buffer);
  vr.setFloat32(112, 1, true);
  vr.setFloat32(116, -1024, true);
  for (let i = 0; i < 1000; i++) vr.setInt16(368 + i * 2, 1024, true); // physical 0 background
  for (let i = 1000; i < 32 * 32 * 32; i++) vr.setInt16(368 + i * 2, 1200, true); // foreground
  const backgroundOnly = ({ input }) => {
    const out = input.slice();
    const view = new DataView(out.buffer);
    for (let i = 0; i < 60; i++) view.setInt16(368 + i * 2, 0, true);
    return out;
  };
  const resBg = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: volRescaled, json: { Modality: 'MR' } }),
    deface: backgroundOnly,
  });
  assert.equal(resBg.report.completed, 0);
  assert.equal(resBg.report.series[0].reasonCode, 'defacing-unchanged');

  // Float32 slope 0.1, intercept -100, raw background 1000 (~0 physical) -> 0 must also fail.
  const volFloatBg = makeVolume([32, 32, 32]);
  const vfb = new DataView(volFloatBg.buffer);
  vfb.setFloat32(112, 0.1, true);
  vfb.setFloat32(116, -100, true);
  for (let i = 0; i < 1000; i++) vfb.setInt16(368 + i * 2, 1000, true);
  for (let i = 1000; i < 32 * 32 * 32; i++) vfb.setInt16(368 + i * 2, 1500, true);
  const resFloatBg = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: volFloatBg, json: { Modality: 'MR' } }),
    deface: backgroundOnly,
  });
  assert.equal(resFloatBg.report.completed, 0);
  assert.equal(resFloatBg.report.series[0].reasonCode, 'defacing-unchanged');

  // Float32 slope 0.3, intercept -9000, raw background 30000 (~0 physical) -> 0 must also fail.
  const volSlope03 = makeVolume([32, 32, 32]);
  const v03 = new DataView(volSlope03.buffer);
  v03.setFloat32(112, 0.3, true);
  v03.setFloat32(116, -9000, true);
  for (let i = 0; i < 1000; i++) v03.setInt16(368 + i * 2, 30000, true);
  for (let i = 1000; i < 32 * 32 * 32; i++) v03.setInt16(368 + i * 2, 31000, true);
  const resSlope03 = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: volSlope03, json: { Modality: 'MR' } }),
    deface: backgroundOnly,
  });
  assert.equal(resSlope03.report.completed, 0);
  assert.equal(resSlope03.report.series[0].reasonCode, 'defacing-unchanged');

  // Entirely blank output fails defacing verification.
  const resBlank = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: vol3d, json: { Modality: 'MR' } }),
    deface: ({ input }) => {
      const out = input.slice();
      out.fill(0, 368);
      return out;
    },
  });
  assert.equal(resBlank.report.completed, 0);
  assert.equal(resBlank.report.series[0].reasonCode, 'defacing-failed');

  // Changing spatial units (xyzt_units) fails geometry verification.
  const resUnits = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: vol3d, json: { Modality: 'MR' } }),
    deface: ({ input }) => {
      const out = input.slice();
      const view = new DataView(out.buffer);
      for (let i = 17000; i < 17100; i++) view.setInt16(368 + i * 2, 0, true);
      out[123] = 1; // metres instead of mm/unspecified
      return out;
    },
  });
  assert.equal(resUnits.report.completed, 0);
  assert.equal(resUnits.report.series[0].reasonCode, 'defacing-geometry');
});

test('late-discovered identifiers in later echoes or later series block previously approved files on ZIP and folder sinks', async () => {
  // Multi-echo: echo 2 reveals Siemens that appeared in echo 1's valid Manufacturer.
  const multiEcho = await runStudy({
    plan: planOf(1),
    convert: async () => [
      { suffix: '_e1', nifti: image(), json: { Modality: 'MR', Manufacturer: 'Siemens' } },
      { suffix: '_e2', nifti: image(), json: { Modality: 'MR', PatientName: 'Siemens' } },
    ],
    deface,
  });
  assert.equal(multiEcho.report.completed, 0);
  assert.equal(multiEcho.report.blocked, 1);
  assert.equal(multiEcho.report.series[0].reasonCode, 'residual-identifier');

  // Cross-series with constant ledger.size but incremented ledger.revision:
  // series 0 keeps InstitutionName: Smith under institution: false, series 1 reveals PatientName: Smith.
  const crossInstitutionConvert = async item => ({
    nifti: image(),
    json: item.id === 's0'
      ? { Modality: 'MR', InstitutionName: 'Smith' }
      : { Modality: 'MR', PatientName: 'Smith' },
  });
  const keepInst = { preset: 'selective', actions: { institution: false } };
  await assert.rejects(runStudy({ plan: planOf(2), policy: keepInst, convert: crossInstitutionConvert, deface }), /residual identifier/i);

  // Cross-series on folder sink cleans up partial directory on late discovery.
  const crossSeriesConvert = async item => ({
    nifti: image(),
    json: item.id === 's0'
      ? { Modality: 'MR', Manufacturer: 'Siemens' }
      : { Modality: 'MR', PatientName: 'Siemens' },
  });
  const parent = new Directory('parent');
  const folderSink = await createFolderSink(parent);
  await assert.rejects(runStudy({ plan: planOf(2), sink: folderSink, convert: crossSeriesConvert, deface }), /residual identifier/i);
  assert.equal(folderSink.cleanup.cleaned, true);
  assert.equal(parent.children.size, 0);

  // A non-readable sink, a sink returning null, or a sink substituting altered bytes fails closed.
  const writeOnlySink = { kind: 'custom', write: async () => {}, close: async () => ({}), abort: async () => {} };
  await assert.rejects(runStudy({ plan: planOf(2), sink: writeOnlySink, convert: crossSeriesConvert, deface }), /not readable/i);
  const nullReadSink = { kind: 'custom', write: async () => {}, read: async () => null, close: async () => ({}), abort: async () => {} };
  await assert.rejects(runStudy({ plan: planOf(2), sink: nullReadSink, convert: crossSeriesConvert, deface }), /unreadable bytes/i);
  const spoofReadSink = { kind: 'custom', write: async () => {}, read: async () => new TextEncoder().encode('{}'), close: async () => ({}), abort: async () => {} };
  await assert.rejects(runStudy({ plan: planOf(2), sink: spoofReadSink, convert: crossSeriesConvert, deface }), /did not match written bytes/i);

  // Converted sidecar declaring BurnedInAnnotation: YES or an array-wrapped sidecar is held as unsafe/invalid.
  const burnedConvert = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: image(), json: { Modality: 'MR', BurnedInAnnotation: 'YES' } }),
    deface,
  });
  assert.equal(burnedConvert.report.completed, 0);
  assert.equal(burnedConvert.report.series[0].reasonCode, 'unsafe-source');
  const arraySidecarConvert = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: image(), json: [{ Modality: 'MR', BurnedInAnnotation: 'YES' }] }),
    deface,
  });
  assert.equal(arraySidecarConvert.report.completed, 0);
  assert.equal(arraySidecarConvert.report.series[0].reasonCode, 'unsafe-source');

  // allowPatientIdAsCode waives only exact approved participant codes, never datasetName or software versions.
  const codePlan = buildPlan({
    series: [{ id: 's0', patientId: 'ABC123456', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true, dicomDates: { StudyDate: '2024-06-01' } }],
  }, { rows: [{ rowNumber: 2, source_id: 'ABC123456', participant: 'ABC123456', include: true, deface: 'default' }] }, {
    allowPatientIdAsCode: true,
    datasetName: 'Project-123456',
  });
  await assert.rejects(runStudy({ plan: codePlan, allowPatientIdAsCode: true, convert, deface }), /residual identifier/i);
  const versionPlan = buildPlan({
    series: [{ id: 's0', patientId: 'ABC123456', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true, dicomDates: { StudyDate: '2024-06-01' } }],
  }, { rows: [{ rowNumber: 2, source_id: 'ABC123456', participant: 'ABC123456', include: true, deface: 'default' }] }, { allowPatientIdAsCode: true });
  const versionRes = await runStudy({
    plan: versionPlan,
    allowPatientIdAsCode: true,
    convert: async () => ({ nifti: image(), json: { Modality: 'MR', ConversionSoftware: 'dcm2niix', ConversionSoftwareVersion: '1.2.123456' } }),
    deface,
  });
  assert.equal(versionRes.report.completed, 0);
  assert.equal(versionRes.report.series[0].reasonCode, 'residual-identifier');
});

test('short numeric PatientIDs succeed across BIDS dataset_description, clinical flat export, physics values, version strings and repeated runs', async () => {
  const technicalConvert = async () => ({
    nifti: image(),
    json: {
      Modality: 'MR',
      SeriesNumber: 1,
      SliceThickness: 1,
      PixelSpacing: [1, 1],
      SliceTiming: [0, 1, 2],
      EffectiveEchoSpacing: 0.0005,
      AcquisitionDuration: 10,
      ConversionSoftware: 'dcm2niix',
      ConversionSoftwareVersion: 'v1.0.20241211',
    },
  });
  for (const shortId of ['0', '1', '10']) {
    const plan = buildPlan({
      series: [
        { id: 's0', patientId: shortId, studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', seriesNumber: 1, defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true, dicomDates: { StudyDate: '2024-06-01' } },
        { id: 's1', patientId: shortId, studyUid: '1.2.840.2000', seriesUid: '1.2.840.3001', seriesNumber: 2, defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true, dicomDates: { StudyDate: '2024-06-01' } },
      ],
    });
    assert.deepEqual(plan.errors, []);
    const bidsRes = await runStudy({ plan, convert: technicalConvert, deface });
    assert.equal(bidsRes.report.completed, 2, `BIDS export failed for PatientID ${shortId}`);
  }
  const flatPlan = buildPlan({
    series: [{ id: 's0', patientId: '1', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true, dicomDates: { StudyDate: '2024-06-01' } }],
  }, null, { layout: 'flat' });
  const flatRes = await runStudy({ plan: flatPlan, policy: 'clinical_research', convert, deface });
  assert.equal(flatRes.report.completed, 1);
});

test('concurrent folder sinks allocate distinct directories, check ownership on abort and count created files on failed writes', async () => {
  const parent = new Directory('parent');
  const now = new Date('2026-12-15T12:00:00Z');
  const [a, b] = await Promise.all([createFolderSink(parent, { now }), createFolderSink(parent, { now })]);
  assert.notEqual(a.name, b.name);
  await b.write('sub-01/data.json', '{}');
  await a.abort();
  assert.equal(parent.children.has(a.name), false);
  assert.equal(parent.children.has(b.name), true);
  assert.equal(decode(await b.read('sub-01/data.json')), '{}');

  // A replaced directory handle is never removed by an earlier sink's abort.
  const sinkOwned = await createFolderSink(parent, { now });
  const intruder = new Directory(sinkOwned.name);
  parent.children.set(sinkOwned.name, intruder);
  await sinkOwned.abort();
  assert.equal(sinkOwned.cleanup.cleaned, false);
  assert.equal(parent.children.get(sinkOwned.name), intruder);

  // An I/O error during ownership verification fails closed and deletes neither inner .crswap files nor the folder.
  const sinkErr = await createFolderSink(parent, { now });
  await sinkErr.root.getFileHandle('foreign.crswap', { create: true });
  const origGetDir = parent.getDirectoryHandle.bind(parent);
  parent.getDirectoryHandle = async (name, opts) => {
    const dir = await origGetDir(name, opts);
    return name === sinkErr.name ? { ...dir, kind: 'directory', name } : dir;
  };
  sinkErr.root.isSameEntry = async () => { throw new Error('I/O failure'); };
  let removedErr = false;
  const origRemove = parent.removeEntry.bind(parent);
  parent.removeEntry = async (name, opts) => {
    if (name === sinkErr.name) removedErr = true;
    return origRemove(name, opts);
  };
  await sinkErr.abort();
  assert.equal(removedErr, false);
  assert.equal(sinkErr.root.children.has('foreign.crswap'), true);
  assert.equal(sinkErr.cleanup.cleaned, false);
  parent.getDirectoryHandle = origGetDir;
  parent.removeEntry = origRemove;

  // Replacing the directory during async .crswap traversal prevents recursive removal of the replacement.
  const sinkSwapRace = await createFolderSink(parent, { now });
  const swapped = new Directory(sinkSwapRace.name);
  sinkSwapRace.root.entries = async function* () {
    parent.children.set(sinkSwapRace.name, swapped);
    yield ['tmp.crswap', { kind: 'file' }];
  };
  await sinkSwapRace.abort();
  assert.equal(sinkSwapRace.cleanup.cleaned, false);
  assert.equal(parent.children.get(sinkSwapRace.name), swapped);

  // A write that fails after file creation counts the created file and reports uncertain swap cleanup.
  const parentFail = new Directory('parentFail');
  parentFail.removeEntry = async () => { throw new Error('denied'); };
  const sinkFail = await createFolderSink(parentFail, { now });
  const origGetFile = sinkFail.root.getFileHandle.bind(sinkFail.root);
  sinkFail.root.getFileHandle = async (name, opts) => {
    const handle = await origGetFile(name, opts);
    return {
      ...handle,
      createWritable: async () => ({
        write: async () => { throw new Error('disk full'); },
        close: async () => {},
        abort: async () => {},
      }),
    };
  };
  sinkFail.root.entries = () => ({
    [Symbol.asyncIterator]: () => ({
      async next() { throw new Error('cannot list'); },
    }),
  });
  await assert.rejects(sinkFail.write('bad.json', '{}'), /disk full/);
  const cleanup = await sinkFail.abort();
  assert.deepEqual(cleanup, { cleaned: false, folderName: sinkFail.name, savedCount: 1, uncertain: true });
});

test('scaling re-encoding with identical physical intensities fails defacing verification', async () => {
  const buildScaled = (slope, inter, low, high) => {
    const count = 32 * 32 * 32;
    const bytes = new Uint8Array(352 + count * 2);
    const view = new DataView(bytes.buffer);
    view.setInt32(0, 348, true);
    for (const [i, n] of [3, 32, 32, 32].entries()) view.setInt16(40 + 2 * i, n, true);
    view.setInt16(70, 4, true);
    view.setInt16(72, 16, true);
    view.setFloat32(108, 352, true);
    view.setFloat32(112, slope, true);
    view.setFloat32(116, inter, true);
    bytes.set([110, 43, 49, 0], 344);
    for (let i = 0; i < count; i++) view.setInt16(352 + i * 2, i % 2 === 0 ? low : high, true);
    return bytes;
  };
  const src = buildScaled(0.3, 0, 1000, 2000);
  const samePhysical = buildScaled(0.3, 300, 0, 1000);
  const plan = planOf(1);
  const res = await runStudy({
    plan,
    convert: async () => ({ nifti: src, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: samePhysical }),
  });
  assert.equal(res.report.completed, 0);
  assert.equal(res.report.series[0].reasonCode, 'defacing-unchanged');
});

test('converted unapproved PatientIDs, zero-padded numeric variants, physics IDs, .bval codes, unsafe-echo names and mutable sinks are all blocked', async () => {
  // 1. Unapproved PatientID in a converted sidecar is harvested even when allowPatientIdAsCode is true for primary ID.
  const primaryPlan = buildPlan({
    series: [{ id: 's0', patientId: 'ABC123456', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
  }, { rows: [{ source_id: 'ABC123456', participant: 'ABC123456', include: 'yes', deface: 'default' }] }, { allowPatientIdAsCode: true });
  assert.deepEqual(primaryPlan.errors, []);
  const unapprovedVer = await runStudy({
    plan: primaryPlan,
    convert: async () => ({ nifti: image(), json: { Modality: 'MR', PatientID: '765432', ConversionSoftwareVersion: '1.2.765432' } }),
    deface,
  });
  assert.equal(unapprovedVer.report.completed, 0);
  assert.equal(unapprovedVer.report.series[0].reasonCode, 'residual-identifier');
  const unapprovedDescPlan = buildPlan({
    series: [{ id: 's0', patientId: 'ABC123456', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
  }, { rows: [{ source_id: 'ABC123456', participant: 'ABC123456', include: 'yes', deface: 'default' }] }, { allowPatientIdAsCode: true, datasetName: 'Project-765432' });
  await assert.rejects(
    runStudy({
      plan: unapprovedDescPlan,
      convert: async () => ({ nifti: image(), json: { Modality: 'MR', PatientID: '765432' } }),
      deface,
    }),
    /residual identifier/i,
  );

  // 2. Zero-padded numeric variants are blocked in strict datasetName, version strings, and waived participants.
  const paddedDescPlan = buildPlan({
    series: [{ id: 's0', patientId: '123456', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
  }, null, { datasetName: 'Project-00123456' });
  await assert.rejects(
    runStudy({ plan: paddedDescPlan, convert, deface }),
    /residual identifier/i,
  );
  const paddedVerPlan = buildPlan({
    series: [{ id: 's0', patientId: '123456', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
  });
  const paddedVerRes = await runStudy({
    plan: paddedVerPlan,
    convert: async () => ({ nifti: image(), json: { Modality: 'MR', ConversionSoftwareVersion: '1.2.00123456' } }),
    deface,
  });
  assert.equal(paddedVerRes.report.completed, 0);
  assert.equal(paddedVerRes.report.series[0].reasonCode, 'residual-identifier');
  const paddedWaivedPlan = buildPlan({
    series: [{ id: 's0', patientId: '123456', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
  }, { rows: [{ source_id: '123456', participant: '0123456', include: 'yes', deface: 'default' }] }, { allowPatientIdAsCode: true });
  assert.ok(paddedWaivedPlan.items[0].errors.length > 0);

  // 3. Known 4+ digit identifiers in physics fields (integers and 5+ digit fractions) are blocked.
  for (const [pid, field] of [
    ['12345', { PixelBandwidth: 12345 }],
    ['5678', { SeriesNumber: 5678 }],
    ['6543', { VolumeTiming: [0, 6543] }],
    ['123456', { EchoTime: 0.123456 }],
  ]) {
    const p = buildPlan({
      series: [{ id: 's0', patientId: pid, studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
    });
    const r = await runStudy({
      plan: p,
      convert: async () => ({ nifti: image(), json: { Modality: 'MR', ...field } }),
      deface,
    });
    assert.equal(r.report.completed, 0, `expected physics leak blocked for ${pid} / ${JSON.stringify(field)}`);
    assert.equal(r.report.series[0].reasonCode, 'residual-identifier');
  }

  // 4. Approved PatientID code exemption never applies to .bval/.bvec gradient content.
  const dwi4d = new Uint8Array(352 + 2 * 2 * 2 * 2);
  const dwiView = new DataView(dwi4d.buffer);
  dwiView.setInt32(0, 348, true);
  for (const [i, n] of [4, 2, 2, 2, 2].entries()) dwiView.setInt16(40 + 2 * i, n, true);
  dwiView.setInt16(70, 2, true);
  dwiView.setInt16(72, 8, true);
  dwiView.setFloat32(108, 352, true);
  dwi4d.set([110, 43, 49, 0], 344);
  dwi4d.fill(10, 352);
  const bvalPlan = buildPlan({
    series: [{ id: 's0', patientId: '123456', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'none', suffix: 'dwi', datatype: 'dwi', isAnatomical3D: false }],
  }, { rows: [{ source_id: '123456', participant: '123456', include: 'yes', deface: 'none' }] }, { allowPatientIdAsCode: true });
  const bvalRes = await runStudy({
    plan: bvalPlan,
    allowUndefaced: true,
    convert: async () => ({
      nifti: dwi4d,
      json: { Modality: 'MR' },
      bval: '0 123456\n',
      bvec: '0 1\n0 0\n0 0\n',
    }),
  });
  assert.equal(bvalRes.report.completed, 0);
  assert.equal(bvalRes.report.series[0].reasonCode, 'residual-identifier');

  // 5. An unsafe earlier echo never suppresses harvesting a patient name from a later echo in the same series.
  const multiSeriesPlan = buildPlan({
    series: [
      { id: 's0', patientId: 'P0001', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true },
      { id: 's1', patientId: 'P0002', studyUid: '1.2.840.2001', seriesUid: '1.2.840.3001', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true },
    ],
  }, {
    rows: [
      { source_id: 'P0001', participant: 'JaneDoe', include: 'yes', deface: 'default' },
      { source_id: 'P0002', participant: 'R02', include: 'yes', deface: 'default' },
    ],
  });
  await assert.rejects(
    runStudy({
      plan: multiSeriesPlan,
      convert: async item => item.id === 's0'
        ? { nifti: image(), json: { Modality: 'MR' } }
        : [
          { nifti: image(), json: { Modality: 'MR', BurnedInAnnotation: 'YES' } },
          { nifti: image(), json: { Modality: 'MR', PatientName: 'JaneDoe' } },
        ],
      deface,
    }),
    /residual identifier/i,
  );

  // 6. A custom sink that mutates its supplied write() buffer cannot defeat final digest verification.
  const mutatingFiles = new Map();
  const mutatingSink = {
    kind: 'custom',
    async write(path, bytes) {
      if (path.endsWith('.json')) {
        bytes.fill(0x20);
        bytes[0] = 0x7b;
        bytes[bytes.length - 1] = 0x7d;
      }
      mutatingFiles.set(path, new Uint8Array(bytes));
    },
    async read(path) { return mutatingFiles.get(path); },
    async close() { return mutatingFiles; },
    async abort() { mutatingFiles.clear(); },
  };
  const mutPlan = buildPlan({
    series: [
      { id: 's0', patientId: 'P0001', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true },
      { id: 's1', patientId: 'P0002', studyUid: '1.2.840.2001', seriesUid: '1.2.840.3001', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true },
    ],
  });
  await assert.rejects(
    runStudy({
      plan: mutPlan,
      policy: { preset: 'selective', actions: { institution: false } },
      sink: mutatingSink,
      convert: async item => item.id === 's0'
        ? { nifti: image(), json: { Modality: 'MR', InstitutionName: 'Smith' } }
        : { nifti: image(), json: { Modality: 'MR', PatientName: 'Smith' } },
      deface,
    }),
    /did not match written bytes/i,
  );
});

test('header-only scl_inter shifts and global rescaled shifts fail defacing verification', async () => {
  const count = 32 * 32 * 32;
  const src = new Uint8Array(352 + count * 2);
  const srcView = new DataView(src.buffer);
  srcView.setInt32(0, 348, true);
  for (const [i, n] of [3, 32, 32, 32].entries()) srcView.setInt16(40 + 2 * i, n, true);
  srcView.setInt16(70, 4, true);
  srcView.setInt16(72, 16, true);
  srcView.setFloat32(108, 352, true);
  srcView.setFloat32(112, 1, true);
  srcView.setFloat32(116, 0, true);
  src.set([110, 43, 49, 0], 344);
  for (let i = 0; i < count; i++) {
    srcView.setInt16(352 + i * 2, i < 18000 ? 1000 : 1000 + (i % 500), true);
  }
  // Header-only scl_inter change: byte-identical voxel payload.
  const headerOnly = src.slice();
  new DataView(headerOnly.buffer).setFloat32(116, -1000, true);
  const r1 = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: src, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: headerOnly }),
  });
  assert.equal(r1.report.completed, 0);
  assert.equal(r1.report.series[0].reasonCode, 'defacing-unchanged');

  // Global intensity shift via doubled raw values + slope 0.5 + inter -1000 (zero preserved brain voxels).
  const globalShift = src.slice();
  const gsView = new DataView(globalShift.buffer);
  gsView.setFloat32(112, 0.5, true);
  gsView.setFloat32(116, -1000, true);
  for (let i = 0; i < count; i++) {
    gsView.setInt16(352 + i * 2, srcView.getInt16(352 + i * 2, true) * 2, true);
  }
  const r2 = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: src, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: globalShift }),
  });
  assert.equal(r2.report.completed, 0);
  assert.equal(r2.report.series[0].reasonCode, 'defacing-unchanged');
});

test('four-digit numeric identifiers in direct NIfTI sidecars block versions and dataset names', async () => {
  const { indexStudy, filesToEntries } = await import('../src/core/index.js');
  const count = 32 * 32 * 32;
  const vol = new Uint8Array(352 + count);
  const view = new DataView(vol.buffer);
  view.setInt32(0, 348, true);
  for (const [i, n] of [3, 32, 32, 32].entries()) view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, 2, true);
  view.setInt16(72, 8, true);
  view.setFloat32(108, 352, true);
  vol.set([110, 43, 49, 0], 344);
  vol.fill(25, 352);
  const deface32 = ({ input }) => {
    const out = input.slice();
    out.fill(0, 352, 352 + 100);
    return out;
  };
  for (const field of [{ MedicalRecordNumber: 5678 }, { LocalID: 5678 }]) {
    const study = await indexStudy(filesToEntries([
      new File([vol], 'T1w.nii'),
      new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', ...field, ConversionSoftwareVersion: '1.2.5678' })], 'T1w.json'),
    ]));
    const plan = buildPlan(study);
    assert.equal(plan.items[0].include, true);
    const verRes = await runStudy({ plan, deface: deface32 });
    assert.equal(verRes.report.completed, 0, JSON.stringify(field));
    assert.equal(verRes.report.series[0].reasonCode, 'residual-identifier');

    const descStudy = await indexStudy(filesToEntries([
      new File([vol], 'T1w.nii'),
      new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', ...field })], 'T1w.json'),
    ]));
    const descPlan = buildPlan(descStudy, null, { datasetName: 'Trial-5678' });
    assert.equal(descPlan.items[0].include, true);
    await assert.rejects(runStudy({ plan: descPlan, deface: deface32 }), /residual identifier/i);
  }
});

test('reversible tiny global float32 shift, unsafe integer IDs, duplicate JSON keys and zero-padded numeric targets are blocked', async () => {
  const { indexStudy, filesToEntries, scrubSidecar, defaultPolicy } = await import('../src/core/index.js');
  // B1: 32^3 float32 volume with 18,000 voxels at 1/512 and foreground 1000..1499 shifted by -1/512.
  const count = 32 * 32 * 32;
  const f32 = new Uint8Array(352 + count * 4);
  const f32View = new DataView(f32.buffer);
  f32View.setInt32(0, 348, true);
  for (const [i, n] of [3, 32, 32, 32].entries()) f32View.setInt16(40 + 2 * i, n, true);
  f32View.setInt16(70, 16, true);
  f32View.setInt16(72, 32, true);
  f32View.setFloat32(108, 352, true);
  f32View.setFloat32(112, 1, true);
  f32View.setFloat32(116, 0, true);
  f32.set([110, 43, 49, 0], 344);
  const shift = 1 / 512;
  const shifted = f32.slice();
  const shiftedView = new DataView(shifted.buffer);
  const rescaledShifted = f32.slice();
  const rsView = new DataView(rescaledShifted.buffer);
  rsView.setFloat32(112, 2, true);
  for (let i = 0; i < count; i++) {
    const val = i < 18000 ? shift : 1000 + (i % 500);
    f32View.setFloat32(352 + i * 4, val, true);
    shiftedView.setFloat32(352 + i * 4, val - shift, true);
    rsView.setFloat32(352 + i * 4, (val - shift) / 2, true);
  }
  for (const cand of [shifted, rescaledShifted]) {
    const res = await runStudy({
      plan: planOf(1),
      convert: async () => ({ nifti: f32, json: { Modality: 'MR' } }),
      deface: async () => ({ bytes: cand }),
    });
    assert.equal(res.report.completed, 0);
    assert.equal(res.report.series[0].reasonCode, 'defacing-unchanged');
  }

  // B2: Large numeric PatientIDs (> Number.MAX_SAFE_INTEGER) preserve exact digits and never merge.
  const vol8 = new Uint8Array(352 + count);
  const v8 = new DataView(vol8.buffer);
  v8.setInt32(0, 348, true);
  for (const [i, n] of [3, 32, 32, 32].entries()) v8.setInt16(40 + 2 * i, n, true);
  v8.setInt16(70, 2, true);
  v8.setInt16(72, 8, true);
  v8.setFloat32(108, 352, true);
  vol8.set([110, 43, 49, 0], 344);
  vol8.fill(25, 352);
  const deface32 = ({ input }) => {
    const out = input.slice();
    out.fill(0, 352, 352 + 100);
    return out;
  };
  const bigDirect = await indexStudy(filesToEntries([
    new File([vol8], 'a.nii'),
    new File(['{"Modality":"MR","SeriesDescription":"T1w","PatientID":123456789012345678,"ConversionSoftwareVersion":"1.2.123456789012345678"}'], 'a.json'),
    new File([vol8], 'b.nii'),
    new File(['{"Modality":"MR","SeriesDescription":"T1w","PatientID":123456789012345679}'], 'b.json'),
  ]));
  assert.equal(bigDirect.participants.length, 2);
  assert.deepEqual(bigDirect.series.map(s => s.patientId), ['123456789012345678', '123456789012345679']);
  const bigVerPlan = buildPlan(bigDirect);
  const bigVerRes = await runStudy({ plan: bigVerPlan, deface: deface32 });
  assert.equal(bigVerRes.report.series[0].reasonCode, 'residual-identifier');
  await assert.rejects(
    runStudy({
      plan: buildPlan(bigDirect, null, { datasetName: 'Trial-123456789012345678' }),
      deface: deface32,
    }),
    /residual identifier/i,
  );
  // Converted sidecar string also preserves large numeric PatientID lexemes.
  const bigConvRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({
      nifti: image(),
      json: '{"Modality":"MR","PatientID":123456789012345678,"ConversionSoftwareVersion":"1.2.123456789012345678"}',
    }),
    deface,
  });
  assert.equal(bigConvRes.report.completed, 0);
  assert.equal(bigConvRes.report.series[0].reasonCode, 'residual-identifier');

  // B3: Duplicate JSON keys fail closed and harvest earlier BurnedInAnnotation and PatientName declarations.
  const dupJson = '{"SeriesDescription":"T1w","BurnedInAnnotation":"YES","BurnedInAnnotation":"NO","PatientName":"CanarySmith","PatientName":"OtherName"}';
  const dupDirect = await indexStudy(filesToEntries([
    new File([vol8], 'dup.nii'),
    new File([dupJson], 'dup.json'),
    new File([vol8], 'clean.nii'),
    new File(['{"Modality":"MR","SeriesDescription":"T1w","PatientID":"CLEAN99"}'], 'clean.json'),
  ]));
  const dupSeries = dupDirect.series.find(s => s.files[0].name === 'dup.nii');
  assert.equal(dupSeries.isBurnedIn, true);
  assert.equal(dupSeries.defaultInclude, false);
  assert.ok(dupSeries.errors.some(e => /Duplicate sidecar/.test(e)));
  assert.ok(createLedger(dupDirect.ledgerSeeds).contains('CanarySmith'));
  await assert.rejects(
    runStudy({ plan: buildPlan(dupDirect, null, { datasetName: 'Trial-CanarySmith' }), deface: deface32 }),
    /residual identifier/i,
  );
  await assert.rejects(
    runStudy({
      plan: buildPlan({
        series: [
          { id: 's0', patientId: 'P0001', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true },
          { id: 's1', patientId: 'P0002', studyUid: '1.2.840.2001', seriesUid: '1.2.840.3001', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true },
        ],
      }, null, { datasetName: 'Trial-CanarySmith' }),
      convert: async item => item.id === 's0'
        ? { nifti: image(), json: '{"Modality":"MR"}' }
        : { nifti: image(), json: dupJson },
      deface,
    }),
    /residual identifier/i,
  );

  // B4: Symmetric zero-padding normalization for PatientID "000123" -> "0123",
  // while preserving exact padded detection in versions and unseparated names.
  const padLedger = createLedger([['PatientID', '000123']]);
  assert.equal(padLedger.contains('0123'), true);
  assert.equal(padLedger.contains('sub-0123'), true);
  assert.equal(padLedger.contains('Trial000123'), true);
  assert.equal(padLedger.redactor()('sub-0123'), 'sub-[REDACTED]');
  assert.equal(padLedger.redactor()('Trial000123'), 'Trial[REDACTED]');
  const padPlan = buildPlan({
    series: [{ id: 's0', patientId: '000123', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
  }, { rows: [{ source_id: '000123', participant: '0123', include: 'yes', deface: 'default' }] });
  assert.ok(padPlan.items[0].errors.length > 0);
  const padExactVer = await runStudy({
    plan: buildPlan({
      series: [{ id: 's0', patientId: '000123', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
    }),
    convert: async () => ({ nifti: image(), json: { Modality: 'MR', ConversionSoftwareVersion: '1.2.000123' } }),
    deface,
  });
  assert.equal(padExactVer.report.completed, 0);
  assert.equal(padExactVer.report.series[0].reasonCode, 'residual-identifier');
  await assert.rejects(
    runStudy({
      plan: buildPlan({
        series: [{ id: 's0', patientId: '000123', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
      }, null, { datasetName: 'Trial000123' }),
      convert,
      deface,
    }),
    /residual identifier/i,
  );
  assert.throws(
    () => scrubSidecar({ Modality: 'MR', PatientID: '000123' }, defaultPolicy('clinical_research'), { researchId: '0123', item: { patientId: '000123' } }),
    /unsafe or original research ID/i,
  );

  // B1 (slope-inflated zero tolerance) and B2 (scientific notation unsafe integers).
  const slopeSrc = f32.slice();
  const sSrcView = new DataView(slopeSrc.buffer);
  const slopeOut = f32.slice();
  const sOutView = new DataView(slopeOut.buffer);
  sOutView.setFloat32(112, 16384, true);
  sOutView.setFloat32(116, 0, true);
  for (let i = 0; i < count; i++) {
    const val = i < 18000 ? 16 : 1000 + (i % 500);
    sSrcView.setFloat32(352 + i * 4, val, true);
    sOutView.setFloat32(352 + i * 4, (val - shift) / 16384, true);
  }
  const slopeRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: slopeSrc, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: slopeOut }),
  });
  assert.equal(slopeRes.report.completed, 0);
  assert.equal(slopeRes.report.series[0].reasonCode, 'defacing-unchanged');

  const sciDirect = await indexStudy(filesToEntries([
    new File([vol8], 'sci1.nii'),
    new File(['{"Modality":"MR","SeriesDescription":"T1w","PatientID":123456789012345678e0,"ConversionSoftwareVersion":"1.2.123456789012345678"}'], 'sci1.json'),
    new File([vol8], 'sci2.nii'),
    new File(['{"Modality":"MR","SeriesDescription":"T1w","PatientID":123456789012345679e0}'], 'sci2.json'),
  ]));
  assert.equal(sciDirect.participants.length, 2);
  assert.deepEqual(sciDirect.series.map(s => s.patientId), ['123456789012345678', '123456789012345679']);
  const sciVer = await runStudy({ plan: buildPlan(sciDirect), deface: deface32 });
  assert.equal(sciVer.report.series[0].reasonCode, 'residual-identifier');

  // Round 9 B1: large intercept (-3999250) cannot inflate diffEps to hide a global -16 shift.
  const interOut = f32.slice();
  const iOutView = new DataView(interOut.buffer);
  iOutView.setFloat32(112, 1, true);
  iOutView.setFloat32(116, -3999250, true);
  for (let i = 0; i < count; i++) {
    const val = i < 18000 ? 16 : 1000 + (i % 500);
    iOutView.setFloat32(352 + i * 4, val - 16 + 3999250, true);
  }
  const interRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: slopeSrc, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: interOut }),
  });
  assert.equal(interRes.report.completed, 0);
  assert.equal(interRes.report.series[0].reasonCode, 'defacing-unchanged');

  // Round 9 B3: structured FrameOfReferenceUID / StudyID fail closed instead of sharing pseudonyms.
  for (const field of [
    { FrameOfReferenceUID: { vr: 'UI', Value: ['1.2.3.1'] } },
    { StudyID: { vr: 'SH', Value: ['S001'] } },
  ]) {
    assert.throws(
      () => scrubSidecar({ Modality: 'MR', ...field }, defaultPolicy('clinical_research'), { researchId: 'R01' }),
      /Unsupported structured identifier/i,
    );
  }

  // Round 9 B4: structured DICOM-JSON PatientName preserves component-level expansion for CanarySmith.
  const pnStudy = await indexStudy(filesToEntries([
    new File([vol8], 'held.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', PatientName: { vr: 'PN', Value: [{ Alphabetic: 'CanarySmith^Alice' }] } })], 'held.json'),
    new File([vol8], 'clean.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', PatientID: 'CLEAN42' })], 'clean.json'),
  ]));
  assert.ok(createLedger(pnStudy.ledgerSeeds).contains('CanarySmith'));
  await assert.rejects(
    runStudy({ plan: buildPlan(pnStudy, null, { datasetName: 'Trial-CanarySmith' }), deface: deface32 }),
    /residual identifier/i,
  );

  // Round 9 Additional 3: PatientID 000123 blocks 1.2.0123 and PatientID 0123 blocks EchoTime 0.0123.
  const shortPadVer = await runStudy({
    plan: buildPlan({
      series: [{ id: 's0', patientId: '000123', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
    }),
    convert: async () => ({ nifti: image(), json: { Modality: 'MR', ConversionSoftwareVersion: '1.2.0123' } }),
    deface,
  });
  assert.equal(shortPadVer.report.completed, 0);
  assert.equal(shortPadVer.report.series[0].reasonCode, 'residual-identifier');
  const padEcho = await runStudy({
    plan: buildPlan({
      series: [{ id: 's0', patientId: '0123', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
    }),
    convert: async () => ({ nifti: image(), json: { Modality: 'MR', EchoTime: 0.0123 } }),
    deface,
  });
  assert.equal(padEcho.report.completed, 0);
  assert.equal(padEcho.report.series[0].reasonCode, 'residual-identifier');

  // Round 10 B1: global affine 2*x - 1024 and pointwise LUT (x===512 ? 0 : x) fail defacing verification.
  const affSrc = new Uint8Array(352 + count * 2);
  const affSrcView = new DataView(affSrc.buffer);
  affSrcView.setInt32(0, 348, true);
  for (const [i, n] of [3, 32, 32, 32].entries()) affSrcView.setInt16(40 + 2 * i, n, true);
  affSrcView.setInt16(70, 4, true);
  affSrcView.setInt16(72, 16, true);
  affSrcView.setFloat32(108, 352, true);
  affSrcView.setFloat32(112, 1, true);
  affSrcView.setFloat32(116, 0, true);
  affSrc.set([110, 43, 49, 0], 344);
  const affOut = affSrc.slice();
  const affOutView = new DataView(affOut.buffer);
  const lutOut = affSrc.slice();
  const lutOutView = new DataView(lutOut.buffer);
  for (let i = 0; i < count; i++) {
    const val = i < 18000 ? 512 : i < 26000 ? 1024 : 600 + (i % 800);
    affSrcView.setInt16(352 + i * 2, val, true);
    affOutView.setInt16(352 + i * 2, 2 * val - 1024, true);
    lutOutView.setInt16(352 + i * 2, val === 512 ? 0 : val, true);
  }
  for (const cand of [affOut, lutOut]) {
    const res = await runStudy({
      plan: planOf(1),
      convert: async () => ({ nifti: affSrc, json: { Modality: 'MR' } }),
      deface: async () => ({ bytes: cand }),
    });
    assert.equal(res.report.completed, 0);
    assert.equal(res.report.series[0].reasonCode, 'defacing-unchanged');
  }

  // Round 10 B3: duplicate nested DICOM-JSON Value keys still preserve PatientName component protection.
  const dupNestedPn = '{"00100010":{"vr":"PN","Value":[{"Alphabetic":"CanarySmith^Alice"}],"Value":[{"Alphabetic":"Other^Bob"}]}}';
  const dupPnStudy = await indexStudy(filesToEntries([
    new File([vol8], 'dup-pn.nii'),
    new File([dupNestedPn], 'dup-pn.json'),
    new File([vol8], 'ok.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', PatientID: 'OK111' })], 'ok.json'),
  ]));
  assert.ok(createLedger(dupPnStudy.ledgerSeeds).contains('CanarySmith'));
  await assert.rejects(
    runStudy({ plan: buildPlan(dupPnStudy, null, { datasetName: 'Trial-CanarySmith' }), deface: deface32 }),
    /residual identifier/i,
  );
  await assert.rejects(
    runStudy({
      plan: buildPlan({
        series: [
          { id: 's0', patientId: 'P0001', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true },
          { id: 's1', patientId: 'P0002', studyUid: '1.2.840.2001', seriesUid: '1.2.840.3001', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true },
        ],
      }, null, { datasetName: 'Trial-CanarySmith' }),
      convert: async item => item.id === 's0'
        ? { nifti: image(), json: '{"Modality":"MR"}' }
        : { nifti: image(), json: dupNestedPn },
      deface,
    }),
    /residual identifier/i,
  );

  // Round 10 B4: shortened padded identifiers in prefixed codes, rc versions and EchoTime are blocked.
  for (const [srcId, badTarget] of [['000123', 'Trial0123'], ['000012', 'Trial0012'], ['000001', 'Trial0001']]) {
    const l = createLedger([['PatientID', srcId]]);
    assert.equal(l.contains(badTarget), true, `${srcId} should match ${badTarget}`);
    assert.equal(l.redactor()(badTarget), 'Trial[REDACTED]', `${srcId} should redact ${badTarget}`);
    const p = buildPlan({
      series: [{ id: 's0', patientId: srcId, studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
    }, { rows: [{ source_id: srcId, participant: badTarget, include: 'yes', deface: 'default' }] });
    assert.ok(p.items[0].errors.length > 0, `${srcId} -> ${badTarget} should block at plan time`);
  }
  for (const field of [{ ConversionSoftwareVersion: '1.2-rc0123' }, { EchoTime: 0.0123 }]) {
    const r = await runStudy({
      plan: buildPlan({
        series: [{ id: 's0', patientId: '000123', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
      }),
      convert: async () => ({ nifti: image(), json: { Modality: 'MR', ...field } }),
      deface,
    });
    assert.equal(r.report.completed, 0, JSON.stringify(field));
    assert.equal(r.report.series[0].reasonCode, 'residual-identifier', JSON.stringify(field));
  }

  // Round 11 B1: 64^3 int16 volume across 4095 levels with pointwise a===512 ? 0 : a fails exact-intensity overlap.
  const n64 = 64 * 64 * 64;
  const wideSrc = new Uint8Array(352 + n64 * 2);
  const wSrcView = new DataView(wideSrc.buffer);
  wSrcView.setInt32(0, 348, true);
  for (const [i, n] of [3, 64, 64, 64].entries()) wSrcView.setInt16(40 + 2 * i, n, true);
  wSrcView.setInt16(70, 4, true);
  wSrcView.setInt16(72, 16, true);
  wSrcView.setFloat32(108, 352, true);
  wSrcView.setFloat32(112, 1, true);
  wSrcView.setFloat32(116, 0, true);
  wideSrc.set([110, 43, 49, 0], 344);
  const wideLut = wideSrc.slice();
  const wLutView = new DataView(wideLut.buffer);
  for (let i = 0; i < n64; i++) {
    const val = 1 + (i % 4095);
    wSrcView.setInt16(352 + i * 2, val, true);
    wLutView.setInt16(352 + i * 2, val === 512 ? 0 : val, true);
  }
  const wideRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: wideSrc, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: wideLut }),
  });
  assert.equal(wideRes.report.completed, 0);
  assert.equal(wideRes.report.series[0].reasonCode, 'defacing-unchanged');

  // Round 11 B2: nested identifiers inside BidsGuess, Manufacturer, and ImageType are harvested on both direct and converted paths.
  for (const nestedPayload of [
    '{"BidsGuess":[{"PatientName":"CanarySmith^Alice","PatientName":"Other^Bob"}]}',
    '{"Manufacturer":{"PatientName":"CanarySmith^Alice"}}',
    '{"ImageType":[{"PatientName":"CanarySmith^Alice"}]}',
  ]) {
    const nestedStudy = await indexStudy(filesToEntries([
      new File([vol8], 'nest.nii'),
      new File([nestedPayload], 'nest.json'),
      new File([vol8], 'clean.nii'),
      new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', PatientID: 'OK222' })], 'clean.json'),
    ]));
    assert.ok(createLedger(nestedStudy.ledgerSeeds).contains('CanarySmith'), nestedPayload);
    await assert.rejects(
      runStudy({ plan: buildPlan(nestedStudy, null, { datasetName: 'Trial-CanarySmith' }), deface: deface32 }),
      /residual identifier/i,
    );
    await assert.rejects(
      runStudy({
        plan: buildPlan({
          series: [
            { id: 's0', patientId: 'P0001', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true },
            { id: 's1', patientId: 'P0002', studyUid: '1.2.840.2001', seriesUid: '1.2.840.3001', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true },
          ],
        }, null, { datasetName: 'Trial-CanarySmith' }),
        convert: async item => item.id === 's0'
          ? { nifti: image(), json: '{"Modality":"MR"}' }
          : { nifti: image(), json: nestedPayload },
        deface,
      }),
      /residual identifier/i,
    );
  }

  // Round 11 B3 + Round 12 B2 + Round 13 B2 + Round 14 B2: symmetric per-component normalization
  // across separators and numeric padding (including pure numeric 1 <-> 01 and 2 <-> 02), preserving EP2D.
  for (const [srcPid, badTargets] of [
    ['UR000123', ['UR123', 'UR0123', 'UR00123', 'Trial0123']],
    ['P0002', ['P002', 'P02', 'P2', 'P00002', 'P-02']],
    ['SITE01P0002', ['SITE01P2', 'SITE01P02', 'SITE1P0002', 'SITE1P2', 'SITE-01-P02']],
    ['SITE01/P0002', ['SITE01P02', 'SITE-01-P02']],
    ['A001-B002', ['A01B2', 'A1B02', 'A1B2']],
    ['A001.B002', ['A01B2', 'A1B2']],
    ['P1', ['P01', 'P-01']],
    ['2', ['02', '002']],
  ]) {
    const padLedger = createLedger([['PatientID', srcPid]]);
    for (const target of badTargets) {
      assert.equal(padLedger.contains(target), true, `${srcPid} ledger should match ${target}`);
      assert.equal(padLedger.redactor()(`sub-${target}`), target.startsWith('Trial') ? 'sub-Trial[REDACTED]' : 'sub-[REDACTED]', `${srcPid} redactor for ${target}`);
      const isFilename = target.includes('-');
      const row = isFilename
        ? { source_id: srcPid, participant: 'R123', filename: target, include: 'yes', deface: 'default' }
        : { source_id: srcPid, participant: target, include: 'yes', deface: 'default' };
      const p = buildPlan({
        series: [{ id: 's0', patientId: srcPid, studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
      }, { rows: [row] });
      assert.ok(p.items[0].errors.length > 0, `${srcPid} -> ${target} should block`);
      if (!isFilename) {
        assert.throws(
          () => scrubSidecar({ Modality: 'MR', PatientID: srcPid }, defaultPolicy('clinical_research'), { researchId: target, item: { patientId: srcPid } }),
          /unsafe or original research ID/i,
        );
      }
    }
  }
  // Ensure P0002/P2 do not false-positive on EP2D, auto-numbering avoids 1 -> 01, and S001 does not collide with report id s1.
  for (const pid of ['P2', 'P0002']) {
    const l = createLedger([['PatientID', pid]]);
    assert.equal(l.contains('EP2D'), false);
    assert.equal(l.contains('sub-P002'), true);
  }
  for (const [pid, expected] of [['1', '02'], ['2', '01'], ['01', '02'], ['001', '02'], ['0001', '02']]) {
    const autoPlan = buildPlan({
      series: [{ id: 's1', patientId: pid, studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
    });
    assert.deepEqual(autoPlan.errors, []);
    assert.equal(autoPlan.items[0].participant, expected, `auto numbering for PatientID ${pid}`);
  }
  for (const pid of ['S001', 'S002']) {
    const sPlan = buildPlan({
      series: [{ id: 's1', patientId: pid, studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
    });
    const sRes = await runStudy({ plan: sPlan, convert: async () => ({ nifti: image(), json: { Modality: 'MR' } }), deface });
    assert.equal(sRes.report.completed, 1, `report id s1 should not collide with PatientID ${pid}`);
  }
  for (const field of [{ ConversionSoftwareVersion: '1.2-rc0123' }, { EchoTime: 0.0123 }]) {
    const r = await runStudy({
      plan: buildPlan({
        series: [{ id: 's0', patientId: 'UR000123', studyUid: '1.2.840.2000', seriesUid: '1.2.840.3000', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
      }),
      convert: async () => ({ nifti: image(), json: { Modality: 'MR', ...field } }),
      deface,
    });
    assert.equal(r.report.completed, 0, JSON.stringify(field));
    assert.equal(r.report.series[0].reasonCode, 'residual-identifier', JSON.stringify(field));
  }

  // Round 12 B1 + Round 13 B1: 64^3 float32 volumes with >=104 changed voxels reject single-level LUTs,
  // 80,000-level discrete LUTs (>65,536 zeroed levels), single/multi-band continuous LUTs, and smooth
  // two-shell continuous LUTs, while accepting genuine spatial defacing.
  const f32Wide = new Uint8Array(352 + n64 * 4);
  const fwView = new DataView(f32Wide.buffer);
  fwView.setInt32(0, 348, true);
  for (const [i, n] of [3, 64, 64, 64].entries()) fwView.setInt16(40 + 2 * i, n, true);
  fwView.setInt16(70, 16, true);
  fwView.setInt16(72, 32, true);
  fwView.setFloat32(108, 352, true);
  fwView.setFloat32(112, 1, true);
  fwView.setFloat32(116, 0, true);
  f32Wide.set([110, 43, 49, 0], 344);
  for (const frac of [0, 0.1]) {
    const lutIn = f32Wide.slice();
    const lutOut = f32Wide.slice();
    const inV = new DataView(lutIn.buffer);
    const outV = new DataView(lutOut.buffer);
    const target = Math.fround(10000 + frac);
    for (let i = 0; i < n64; i++) {
      const val = Math.fround(i < 200 ? 10000 + frac : 1 + (i % 70000) + frac);
      inV.setFloat32(352 + i * 4, val, true);
      outV.setFloat32(352 + i * 4, val === target ? 0 : val, true);
    }
    const res = await runStudy({
      plan: planOf(1),
      convert: async () => ({ nifti: lutIn, json: { Modality: 'MR' } }),
      deface: async () => ({ bytes: lutOut }),
    });
    assert.equal(res.report.completed, 0, `single-level frac=${frac}`);
    assert.equal(res.report.series[0].reasonCode, 'defacing-unchanged', `single-level frac=${frac}`);
  }

  // Round 13 B1b: 80,000 discrete float32 levels zeroing floor(x) % 8 !== 0 (70,000 unique zeroed levels, 229,376 changed voxels).
  const f32DiscIn = f32Wide.slice();
  const f32DiscOut = f32Wide.slice();
  const fdIn = new DataView(f32DiscIn.buffer);
  const fdOut = new DataView(f32DiscOut.buffer);
  for (let i = 0; i < n64; i++) {
    const val = Math.fround(1.1 + (i % 80000));
    fdIn.setFloat32(352 + i * 4, val, true);
    fdOut.setFloat32(352 + i * 4, Math.floor(val) % 8 !== 0 ? 0 : val, true);
  }
  const f32DiscRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: f32DiscIn, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: f32DiscOut }),
  });
  assert.equal(f32DiscRes.report.completed, 0);
  assert.equal(f32DiscRes.report.series[0].reasonCode, 'defacing-unchanged');

  // Round 13 B1a: continuous float32 single-band, two-band ([50,50.08] || [150,150.002]), and spatially coherent smooth two-shell LUTs all fail,
  // while legitimate spatial defacing passes.
  const f32ContIn = f32Wide.slice();
  const f32ContBandOut = f32Wide.slice();
  const f32ContTwoBandOut = f32Wide.slice();
  const f32ContSpatialOut = f32Wide.slice();
  const fcIn = new DataView(f32ContIn.buffer);
  const fcBand = new DataView(f32ContBandOut.buffer);
  const fcTwoBand = new DataView(f32ContTwoBandOut.buffer);
  const fcSpat = new DataView(f32ContSpatialOut.buffer);
  for (let i = 0; i < n64; i++) {
    const val = 10 + ((i * 0.6180339887) % 1) * 200;
    fcIn.setFloat32(352 + i * 4, val, true);
    const inBand1 = val >= 50 && val <= 50.08;
    const inBand2 = val >= 150 && val <= 150.002;
    fcBand.setFloat32(352 + i * 4, inBand1 ? 0 : val, true);
    fcTwoBand.setFloat32(352 + i * 4, inBand1 || inBand2 ? 0 : val, true);
    fcSpat.setFloat32(352 + i * 4, i < 1000 ? 0 : val, true);
  }
  for (const [label, outBuf] of [['single-band', f32ContBandOut], ['two-band', f32ContTwoBandOut]]) {
    const res = await runStudy({
      plan: planOf(1),
      convert: async () => ({ nifti: f32ContIn, json: { Modality: 'MR' } }),
      deface: async () => ({ bytes: outBuf }),
    });
    assert.equal(res.report.completed, 0, label);
    assert.equal(res.report.series[0].reasonCode, 'defacing-unchanged', label);
  }

  // Smooth radial field with two spatially contiguous intensity shells: rank-order interleaving still rejects it.
  const f32ShellIn = f32Wide.slice();
  const f32ShellOut = f32Wide.slice();
  const fsIn = new DataView(f32ShellIn.buffer);
  const fsOut = new DataView(f32ShellOut.buffer);
  for (let z = 0; z < 64; z++) {
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const i = x + 64 * (y + 64 * z);
        const r = Math.hypot(x - 31.5, y - 31.5, z - 31.5);
        const val = 10 + r * 4 + (i % 997) * 1e-4;
        fsIn.setFloat32(352 + i * 4, val, true);
        const drop = (val >= 50 && val <= 54) || (val >= 150 && val <= 150.2);
        fsOut.setFloat32(352 + i * 4, drop ? 0 : val, true);
      }
    }
  }
  const f32ShellRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: f32ShellIn, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: f32ShellOut }),
  });
  assert.equal(f32ShellRes.report.completed, 0);
  assert.equal(f32ShellRes.report.series[0].reasonCode, 'defacing-unchanged');

  const f32SpatialRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: f32ContIn, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: f32ContSpatialOut }),
  });
  assert.equal(f32SpatialRes.report.completed, 1);
  assert.equal(f32SpatialRes.report.series[0].defaced, true);

  // Round 14 B1a: reversible attenuation (voxels[i] /= 2**22) fails, while legitimate rescaling (slope 0.5, raw*2, 4096 zeroed) succeeds.
  const f32AttenOut = f32ContIn.slice();
  const f32RescaleOut = f32ContIn.slice();
  const faOut = new DataView(f32AttenOut.buffer);
  const frOut = new DataView(f32RescaleOut.buffer);
  frOut.setFloat32(112, 0.5, true);
  for (let i = 0; i < n64; i++) {
    const val = fcIn.getFloat32(352 + i * 4, true);
    if (i < 4096) {
      faOut.setFloat32(352 + i * 4, val / (2 ** 22), true);
      frOut.setFloat32(352 + i * 4, 0, true);
    } else {
      frOut.setFloat32(352 + i * 4, val * 2, true);
    }
  }
  const f32AttenRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: f32ContIn, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: f32AttenOut }),
  });
  assert.equal(f32AttenRes.report.completed, 0);
  assert.equal(f32AttenRes.report.series[0].reasonCode, 'defacing-unchanged');

  const f32RescaleRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: f32ContIn, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: f32RescaleOut }),
  });
  assert.equal(f32RescaleRes.report.completed, 1);
  assert.equal(f32RescaleRes.report.series[0].defaced, true);

  // Round 14 B1b: two-band plateau LUT (x === 50 || x >= 100) fails rank-order interleaving.
  const f32PlatIn = f32Wide.slice();
  const f32PlatOut = f32Wide.slice();
  const fpIn = new DataView(f32PlatIn.buffer);
  const fpOut = new DataView(f32PlatOut.buffer);
  for (let i = 0; i < n64; i++) {
    const val = i < 4096 ? 50 : i < 8192 ? 100 + (i - 4096) / 128 : 50.01 + (i % 4998) / 100;
    fpIn.setFloat32(352 + i * 4, val, true);
    fpOut.setFloat32(352 + i * 4, val === 50 || val >= 100 ? 0 : val, true);
  }
  const f32PlatRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: f32PlatIn, json: { Modality: 'MR' } }),
    deface: async () => ({ bytes: f32PlatOut }),
  });
  assert.equal(f32PlatRes.report.completed, 0);
  assert.equal(f32PlatRes.report.series[0].reasonCode, 'defacing-unchanged');

  // Round 15 B1: padded IDs (P0001..P0012) succeed across approved clinical ISO dates while coincident DOB still blocks.
  const monthlySeries = Array.from({ length: 12 }, (_, i) => ({
    id: `s${i + 1}`, patientId: `P${String(i + 1).padStart(4, '0')}`,
    studyUid: `1.2.840.2100.${i}`, seriesUid: `1.2.840.3100.${i}`,
    defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true,
  }));
  const monthlyPlan = buildPlan({ series: monthlySeries });
  assert.deepEqual(monthlyPlan.errors, []);
  const monthlyClinical = await runStudy({
    plan: monthlyPlan,
    policy: defaultPolicy('clinical_research'),
    convert: async ({ series: { patientId } }) => ({
      nifti: image(),
      json: { Modality: 'MR', PatientID: patientId, StudyDate: `2024${patientId.slice(-2)}27` },
    }),
    deface,
  });
  assert.equal(monthlyClinical.report.completed, 12);
  assert.equal(monthlyClinical.report.blocked, 0);
  const dobCollisionLedger = createLedger([['PatientID', 'P0001'], ['StudyDate', '20240601'], ['PatientBirthDate', '20240601']]);
  assert.ok(scanResidual({ StudyDate: '2024-06-01' }, dobCollisionLedger, { keptDates: { StudyDate: '2024-06-01' }, policy: defaultPolicy('clinical_research') }).length > 0);

  // Round 15 B2: valid DWI gradients (0/1/1000) succeed for padded short IDs while 4+ digit gradient leaks still block.
  const dwi3 = image();
  const dwi3View = new DataView(dwi3.buffer);
  dwi3View.setInt16(40, 4, true);
  dwi3View.setInt16(48, 3, true);
  dwi3.fill(25, 368, 392);
  for (const pid of ['01', '001', '0001', 'P0001', 'P0002', 'S001']) {
    const dwiPlan = buildPlan({
      series: [{ id: 's1', patientId: pid, studyUid: '1.2.840.2200', seriesUid: '1.2.840.3200', defaultInclude: true, defaultDeface: 'none', suffix: 'dwi', datatype: 'dwi' }],
    }, null, { allowUndefaced: true });
    const dwiRes = await runStudy({
      plan: dwiPlan,
      allowUndefaced: true,
      policy: defaultPolicy('strict'),
      convert: async () => ({ nifti: dwi3, json: { Modality: 'MR', PatientID: pid }, bval: '0 1000 1000', bvec: '0 1 0\n0 0 1\n0 0 0\n' }),
    });
    assert.equal(dwiRes.report.completed, 1, `DWI unit gradients should pass for PatientID ${pid}`);
  }
  const bvalLeakPlan = buildPlan({
    series: [{ id: 's1', patientId: 'P1234', studyUid: '1.2.840.2201', seriesUid: '1.2.840.3201', defaultInclude: true, defaultDeface: 'none', suffix: 'dwi', datatype: 'dwi' }],
  }, null, { allowUndefaced: true });
  const bvalLeakRes = await runStudy({
    plan: bvalLeakPlan,
    allowUndefaced: true,
    policy: defaultPolicy('strict'),
    convert: async () => ({ nifti: dwi3, json: { Modality: 'MR', PatientID: 'P1234' }, bval: '0 1234 1000', bvec: '0 1 0\n0 0 1\n0 0 0\n' }),
  });
  assert.equal(bvalLeakRes.report.completed, 0);
  assert.equal(bvalLeakRes.report.series[0].reasonCode, 'residual-identifier');
  assert.ok(scanResidual({ path: 'sub-02_dwi.bval', text: '0 0001 1000\n' }, createLedger([['PatientID', 'P0001']])).length > 0);

  // Round 16 B1: multi-token gradient leaks (phone / spaced ID) and pre-normalization padded gradient lexemes block end-to-end.
  for (const [key, id, bval] of [
    ['PatientTelephoneNumbers', '2125551234', '212 555 1234'],
    ['PatientID', '123 456 789', '123 456 789'],
    ['PatientID', 'P0001', '0 0001 1000'],
    ['PatientID', '0123', '0 0123 1000'],
    ['PatientID', 'P0001', '0 0.0001 1000'],
  ]) {
    const gradStudy = await indexStudy(filesToEntries([
      new File([dwi3], 'dwi.nii'),
      new File([JSON.stringify({ Modality: 'MR', [key]: id })], 'dwi.json'),
      new File([bval], 'dwi.bval'),
      new File(['1 0 0\n0 1 0\n0 0 1\n'], 'dwi.bvec'),
    ]));
    const gradPlan = buildPlan(gradStudy, null, { allowUndefaced: true, overrides: { s1: { include: true } } });
    const gradRes = await runStudy({ plan: gradPlan, allowUndefaced: true, policy: defaultPolicy('strict') });
    assert.equal(gradRes.report.completed, 0, `${key}=${id} bval=${bval} should block`);
    assert.equal(gradRes.report.series[0].reasonCode, 'residual-identifier', `${key}=${id} bval=${bval}`);
  }

  // Round 16 B3: compact YYYYMMDD identifiers (PatientID / AccessionNumber) coinciding with a retained ISO date block export.
  for (const field of ['PatientID', 'AccessionNumber']) {
    const compactDateLedger = createLedger([[field, '20240601'], ['StudyDate', '20240601']]);
    assert.ok(
      scanResidual({ StudyDate: '2024-06-01' }, compactDateLedger, { keptDates: { StudyDate: '2024-06-01' }, policy: defaultPolicy('clinical_research') }).length > 0,
      `compact ${field} matching StudyDate should block`,
    );
    const compactPlan = buildPlan({
      series: [{ id: 's1', [field === 'PatientID' ? 'patientId' : 'accessionNumber']: '20240601', studyUid: '1.2.840.2300', seriesUid: '1.2.840.3300', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat', isAnatomical3D: true }],
    });
    const compactRes = await runStudy({
      plan: compactPlan,
      policy: defaultPolicy('clinical_research'),
      convert: async () => ({ nifti: image(), json: { Modality: 'MR', StudyDate: '20240601', [field]: '20240601' } }),
      deface,
    });
    assert.equal(compactRes.report.completed, 0, `${field}=20240601 clinical export should block`);
    assert.equal(compactRes.report.series[0].reasonCode, 'residual-identifier', `${field}=20240601`);
  }

  // Round 17 B1: raw gradient lexeme scanning is order-independent (dwi-first vs id-first).
  for (const [key, id, bval] of [
    ['AccessionNumber', '0123', '0 0123 1000'],
    ['PatientID', '0123', '0 0123 1000'],
    ['PatientID', 'P0001', '0 0001 1000'],
  ]) {
    const first = { id: 's1', patientId: 'UR9988', defaultInclude: true, defaultDeface: 'none', suffix: 'dwi', datatype: 'dwi' };
    const second = { id: 's2', patientId: 'UR9977', defaultInclude: true, defaultDeface: 'none', suffix: 'T1w', datatype: 'anat' };
    const dwiFirstPlan = buildPlan({ series: [first, second] }, {
      rows: [{ source_id: 'UR9988', participant: 'RXA' }, { source_id: 'UR9977', participant: 'RXB' }],
    }, { allowUndefaced: true });
    await assert.rejects(
      runStudy({
        plan: dwiFirstPlan,
        allowUndefaced: true,
        policy: defaultPolicy('strict'),
        convert: async item => item.id === 's1'
          ? { nifti: dwi3, json: { Modality: 'MR' }, bval, bvec: '0 1 0\n0 0 1\n0 0 0\n' }
          : { nifti: image(), json: { Modality: 'MR', [key]: id } },
      }),
      /residual identifier/i,
      `dwi-first ${key}=${id} bval=${bval}`,
    );
  }
});

test('clinical dates allow incidental UID date and year components while blocking real identifier collisions, and TECHNICAL_FIELDS is consolidated', async () => {
  const { defaultPolicy, indexStudy, filesToEntries } = await import('../src/core/index.js');
  // Compact/ISO date-only AcquisitionDateTime, UID date/year components
  // (including MediaStorageSOPInstanceUID and ReferencedSOPInstanceUID) and session-date filenames succeed under clinical_research,
  // while independent PatientID/AccessionNumber year collisions still block.
  for (const [stem, fields] of [
    ['T1w', { AcquisitionDateTime: '20240601' }],
    ['T1w', { AcquisitionDateTime: '2024-06-01' }],
    ['T1w', { StudyDate: '20240601', AcquisitionDateTime: '20240601' }],
    ['T1w', { StudyDate: '20240601', StudyInstanceUID: '1.2.840.20240601.2.133' }],
    ['T1w', { StudyDate: '20240601', StudyInstanceUID: '1.2.840.2024.6.1.2.133' }],
    ['T1w', { StudyDate: '20240601', MediaStorageSOPInstanceUID: '1.2.840.20240601.2.1', ReferencedSOPInstanceUID: '1.2.840.20240601.2.2' }],
    ['T1w', { StudyDate: '20240601', MediaStorageSOPInstanceUID: '1.2.840.2024.6.1.2.1', SOPInstanceUID: '1.2.840.2024.6.1.2.1', ReferencedSOPInstanceUID: '1.2.840.2024.6.1.2.2' }],
    ['sub-XY_ses-20240601_T1w', { StudyDate: '20240601' }],
  ]) {
    const dtStudy = await indexStudy(filesToEntries([
      new File([image()], `${stem}.nii`),
      new File([JSON.stringify({ Modality: 'MR', ...fields })], `${stem}.json`),
    ]));
    const dtLedger = createLedger(dtStudy.ledgerSeeds);
    const dtPlan = buildPlan(dtStudy, null, { ledger: dtLedger, overrides: { s1: { include: true, deface: 'default' } } });
    const dtRes = await runStudy({ plan: dtPlan, ledger: dtLedger, policy: defaultPolicy('clinical_research'), deface });
    assert.equal(dtRes.report.completed, 1, `${stem} ${JSON.stringify(fields)} should succeed`);
  }
  // Real synthetic explicit-VR 32-instance DICOM series with dotted year component in UID passes clinical_research (keep & year_only),
  // whereas an independent PatientID or AccessionNumber equal to the year 2024 still blocks.
  const explicitTag = (tag, vr, str) => {
    const payload = Buffer.from(str.length % 2 ? str + (vr === 'UI' ? '\0' : ' ') : str, 'latin1');
    const out = Buffer.alloc(8 + payload.length);
    out.writeUInt16LE(tag >>> 16, 0);
    out.writeUInt16LE(tag & 0xffff, 2);
    out.write(vr, 4, 2, 'ascii');
    out.writeUInt16LE(payload.length, 6);
    payload.copy(out, 8);
    return out;
  };
  const dicom32 = Array.from({ length: 32 }, (_, i) => new File([
    Buffer.alloc(128), 'DICM',
    explicitTag(0x00020002, 'UI', '1.2.840.10008.5.1.4.1.1.4'),
    explicitTag(0x00020003, 'UI', `1.2.840.2024.6.1.2.${i + 1}`),
    explicitTag(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
    explicitTag(0x00080016, 'UI', '1.2.840.10008.5.1.4.1.1.4'),
    explicitTag(0x00080018, 'UI', `1.2.840.2024.6.1.2.${i + 1}`),
    explicitTag(0x00080020, 'DA', '20240601'),
    explicitTag(0x00080060, 'CS', 'MR'),
    explicitTag(0x0008103e, 'LO', 'MPRAGE'),
    explicitTag(0x00100020, 'LO', 'CODE4567'),
    explicitTag(0x0020000d, 'UI', '1.2.840.2024.6.1.1'),
    explicitTag(0x0020000e, 'UI', '1.2.840.2024.6.1.2'),
    Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
  ], `im${i}.dcm`));
  const dicomYearStudy = await indexStudy(filesToEntries(dicom32));
  assert.equal(dicomYearStudy.series[0].defaultInclude, true);
  for (const datesMode of ['keep', 'year_only']) {
    const yLedger = createLedger(dicomYearStudy.ledgerSeeds);
    const yPlan = buildPlan(dicomYearStudy, null, { ledger: yLedger });
    const yRes = await runStudy({
      plan: yPlan,
      ledger: yLedger,
      policy: defaultPolicy({ preset: 'clinical_research', actions: { dates: datesMode } }),
      convert: async () => ({ nifti: image(), json: { Modality: 'MR', StudyDate: '20240601' } }),
      deface,
    });
    assert.equal(yRes.report.completed, 1, `32-DICOM UID year component under dates=${datesMode}`);
  }
  for (const idKey of ['PatientID', 'AccessionNumber']) {
    const clashLedger = createLedger([
      [idKey, '2024'],
      ['SOPInstanceUID', '1.2.840.2024.6.1.2.1'],
      ['StudyDate', '20240601'],
    ]);
    assert.ok(
      scanResidual({ StudyDate: '2024-06-01' }, clashLedger, { keptDates: { StudyDate: '2024-06-01' }, policy: defaultPolicy('clinical_research') }).length > 0,
      `${idKey}=2024 must still block StudyDate even when UID also contains 2024`,
    );
    assert.ok(
      scanResidual({ StudyDate: '2024' }, clashLedger, { keptDates: { StudyDate: '2024' }, policy: defaultPolicy({ preset: 'clinical_research', actions: { dates: 'year_only' } }) }).length > 0,
      `${idKey}=2024 must still block year_only StudyDate`,
    );
  }
  const { TECHNICAL_FIELDS: metaTech } = await import('../src/core/metadata.js');
  const { TECHNICAL_FIELDS: scrubTech } = await import('../src/core/scrub.js');
  assert.strictEqual(metaTech, scrubTech);
});

test('standard DICOM instance and procedure dates repeating StudyDate allow clinical export while private or distinct dates still block', async () => {
  const { defaultPolicy, indexStudy, filesToEntries } = await import('../src/core/index.js');
  const implicitTag = (tag, str) => {
    const payload = Buffer.from(str.length % 2 ? str + ' ' : str, 'latin1');
    const out = Buffer.alloc(8 + payload.length);
    out.writeUInt16LE(tag >>> 16, 0);
    out.writeUInt16LE(tag & 0xffff, 2);
    out.writeUInt32LE(payload.length, 4);
    payload.copy(out, 8);
    return out;
  };
  const makeDicom = (extraTags = [], sliceCount = 32) => Array.from({ length: sliceCount }, (_, i) => new File([
    Buffer.alloc(128), 'DICM',
    // Explicit VR file meta with Implicit VR Little Endian transfer syntax (1.2.840.10008.1.2)
    Buffer.from([0x02, 0x00, 0x10, 0x00, 0x55, 0x49, 18, 0]), Buffer.from('1.2.840.10008.1.2\0', 'latin1'),
    implicitTag(0x00080016, '1.2.840.10008.5.1.4.1.1.4'),
    implicitTag(0x00080018, `1.2.840.113619.2.1.2.${i + 1}`),
    implicitTag(0x00080020, '19940904'), // StudyDate
    implicitTag(0x00080021, '19940904'), // SeriesDate
    implicitTag(0x00080022, '19940904'), // AcquisitionDate
    implicitTag(0x00080023, '19940904'), // ContentDate
    implicitTag(0x00080060, 'MR'),
    implicitTag(0x0008103e, 't1_mpr_tra'),
    implicitTag(0x00100020, 'VS-SEG-001'),
    implicitTag(0x0020000d, '1.2.840.113619.2.1.1'),
    implicitTag(0x0020000e, '1.2.840.113619.2.1.2'),
    ...extraTags,
    Buffer.from([0xe0, 0x7f, 0x10, 0x00, 64, 0, 0, 0]), Buffer.alloc(64),
  ], `im${i}.dcm`));

  const auxiliaryDateSpecs = [
    [0x00080012, 'InstanceCreationDate'],
    [0x00080024, 'OverlayDate'],
    [0x00080025, 'CurveDate'],
    [0x00400002, 'ScheduledProcedureStepStartDate'],
    [0x00400004, 'ScheduledProcedureStepEndDate'],
    [0x00400244, 'PerformedProcedureStepStartDate'],
    [0x00400250, 'PerformedProcedureStepEndDate'],
  ];
  const auxiliaryTimeSpecs = [
    [0x00080013, 'InstanceCreationTime'],
    [0x00400003, 'ScheduledProcedureStepStartTime'],
    [0x00400005, 'ScheduledProcedureStepEndTime'],
    [0x00400245, 'PerformedProcedureStepStartTime'],
    [0x00400251, 'PerformedProcedureStepEndTime'],
  ];

  // End-to-end clinical export with both InstanceCreationDate and PerformedProcedureStepStartDate (vs-seg-t1-dicom shape).
  const study = await indexStudy(filesToEntries(makeDicom([
    implicitTag(0x00080012, '19940904'),
    implicitTag(0x00080013, '085349.562000'),
    implicitTag(0x00400244, '19940904'),
    implicitTag(0x00400245, '084200.468000'),
  ])));
  assert.equal(study.series[0].defaultInclude, true);
  for (const datesMode of ['keep', 'year_only']) {
    const ledger = createLedger(study.ledgerSeeds);
    const plan = buildPlan(study, null, { ledger });
    const res = await runStudy({
      plan,
      ledger,
      policy: defaultPolicy({ preset: 'clinical_research', actions: { dates: datesMode } }),
      convert: async () => ({ nifti: image(), json: { Modality: 'MR', StudyDate: '19940904', SeriesDate: '19940904', AcquisitionDate: '19940904' } }),
      deface,
    });
    assert.equal(res.report.completed, 1, `clinical export should succeed with standard instance/procedure dates under dates=${datesMode}`);
  }

  // Every newly registered auxiliary date tag repeats StudyDate without falsely blocking,
  // blocks both ISO and compact forms when distinct, and never authorizes an output date on its own.
  const kept = { StudyDate: '1994-09-04' };
  const opts = { keptDates: kept, policy: defaultPolicy('clinical_research') };
  for (const [tag, keyword] of auxiliaryDateSpecs) {
    const tagStudy = await indexStudy(filesToEntries(makeDicom([implicitTag(tag, '19940904')], 1)));
    const tagLedger = createLedger(tagStudy.ledgerSeeds);
    assert.deepEqual(scanResidual(kept, tagLedger, opts), [], `${keyword} repeating StudyDate should pass`);
    assert.ok(scanResidual({ [keyword]: '1994-09-04' }, tagLedger, opts).length > 0, `${keyword} must not be allowed as an output key`);

    const distinctStudy = await indexStudy(filesToEntries(makeDicom([implicitTag(tag, '19940905')], 1)));
    const distinctLedger = createLedger(distinctStudy.ledgerSeeds);
    assert.ok(scanResidual({ StudyDate: '1994-09-04', Note: '1994-09-05' }, distinctLedger, opts).length > 0, `distinct ${keyword} ISO date must block`);
    assert.ok(scanResidual({ StudyDate: '1994-09-04', Note: '19940905' }, distinctLedger, opts).length > 0, `distinct ${keyword} compact date must block`);
  }
  for (const keyword of ['ContentDate', ...auxiliaryDateSpecs.map(([, name]) => name)]) {
    const soloLedger = createLedger([[keyword, '19940904']]);
    assert.equal(soloLedger.contains('1994-09-04', { date: '1994-09-04' }), true, `${keyword} alone must never authorize an allowedDate`);
    assert.ok(scanResidual(kept, soloLedger, opts).length > 0, `${keyword} alone must still block StudyDate`);
  }

  // Every newly registered time tag is harvested as a recognized time key so both HHMMSS and HH:MM:SS block.
  for (const [tag, keyword] of auxiliaryTimeSpecs) {
    const timeStudy = await indexStudy(filesToEntries(makeDicom([implicitTag(tag, '085349.562000')], 1)));
    const timeLedger = createLedger(timeStudy.ledgerSeeds);
    assert.equal(timeLedger.contains('085349'), true, `${keyword} should block compact HHMMSS`);
    assert.equal(timeLedger.contains('08:53:49'), true, `${keyword} should block colon-formatted HH:MM:SS`);
  }

  // A private vendor tag holding the same compact date still fails closed.
  const privateStudy = await indexStudy(filesToEntries(makeDicom([implicitTag(0x00191010, '19940904')])));
  const privateLedger = createLedger(privateStudy.ledgerSeeds);
  const privatePlan = buildPlan(privateStudy, null, { ledger: privateLedger });
  const privateRes = await runStudy({
    plan: privatePlan,
    ledger: privateLedger,
    policy: defaultPolicy('clinical_research'),
    convert: async () => ({ nifti: image(), json: { Modality: 'MR', StudyDate: '19940904' } }),
    deface,
  });
  assert.equal(privateRes.report.completed, 0);
  assert.equal(privateRes.report.series[0].reasonCode, 'residual-identifier');
});

test('CT series with SN^FN^Middle DICOM name matches FN SN + DOB CSV and exports safely when undefaced export is allowed', async () => {
  const { indexStudy, filesToEntries, readMapping, parseDelimited } = await import('../src/core/index.js');
  const ctSop = '1.2.840.10008.5.1.4.1.1.2';
  const explicitTag = (tag, vr, value) => {
    const raw = Buffer.from(value);
    const len = raw.length + (raw.length % 2);
    const bytes = Buffer.alloc(8 + len, vr === 'UI' ? 0 : 32);
    bytes.writeUInt16LE(tag >>> 16, 0);
    bytes.writeUInt16LE(tag & 0xffff, 2);
    bytes.write(vr, 4);
    bytes.writeUInt16LE(len, 6);
    raw.copy(bytes, 8);
    return bytes;
  };
  const files = Array.from({ length: 16 }, (_, i) => new File([
    Buffer.alloc(128), 'DICM',
    explicitTag(0x00020002, 'UI', ctSop),
    explicitTag(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
    explicitTag(0x00080016, 'UI', ctSop),
    explicitTag(0x00080018, 'UI', `1.2.3.50.${i}`),
    explicitTag(0x00080060, 'CS', 'CT'),
    explicitTag(0x0008103e, 'LO', 'Head 5.0'),
    explicitTag(0x00100010, 'PN', 'Quillfeather^Zenobia^Marie'),
    explicitTag(0x00100030, 'DA', '19630917'),
    explicitTag(0x00180060, 'DS', '120'),
    explicitTag(0x00181110, 'DS', '1085.6'),
    explicitTag(0x00181150, 'IS', '1000'),
    explicitTag(0x00181151, 'IS', '250'),
    explicitTag(0x00181210, 'SH', 'H31s'),
    explicitTag(0x0020000d, 'UI', '1.2.3.50'),
    explicitTag(0x0020000e, 'UI', '1.2.3.50.1'),
    explicitTag(0x00281052, 'DS', '-1024'),
    explicitTag(0x00281053, 'DS', '1'),
    Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
  ], `ct_${i}.dcm`));
  const study = await indexStudy(filesToEntries(files));
  const ledger = createLedger(study.ledgerSeeds);
  const mapping = readMapping(parseDelimited('patient name,DOB,UR number,research ID\nZenobia Quillfeather,17-Sep-1963,,RES-101\n'));
  const plan = buildPlan(study, mapping, { ledger });
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.items[0].path, 'sub-RES101/anat/sub-RES101_CT.nii.gz');

  const convertCt = async () => ({
    nifti: image(),
    json: {
      Modality: 'CT',
      Manufacturer: 'Siemens',
      ManufacturerModelName: 'SOMATOM Definition AS',
      KVP: 120,
      XRayTubeCurrent: 250,
      ExposureTime: 1000,
      DistanceSourceToDetector: 1085.6,
      ConvolutionKernel: 'H31s',
      RescaleIntercept: -1024,
      RescaleSlope: 1,
      PatientName: 'Quillfeather^Zenobia^Marie',
      PatientBirthDate: '19630917',
    },
  });
  const blocked = await runStudy({ plan, ledger, convert: convertCt });
  assert.equal(blocked.report.completed, 0);
  assert.equal(blocked.report.series[0].reasonCode, 'undefaced-not-allowed');

  const res = await runStudy({ plan, ledger, allowUndefaced: true, convert: convertCt });
  assert.equal(res.report.completed, 1);
  assert.equal(res.report.series[0].defaced, false);
  assert.equal(res.report.series[0].reviewRequired, true);
  assert.ok(res.report.series[0].removedFields.includes('ConvolutionKernel'));
  const entries = unzipSync(new Uint8Array(await res.output.arrayBuffer()));
  const sidecar = JSON.parse(decode(entries['sub-RES101/anat/sub-RES101_CT.json']));
  assert.equal(sidecar.Modality, 'CT');
  assert.equal(sidecar.KVP, 120);
  assert.equal(sidecar.ConvolutionKernel, undefined);
  for (const [path, bytes] of Object.entries(entries)) {
    const content = path.endsWith('.nii.gz') ? decode(gunzipSync(bytes)) : decode(bytes);
    assert.doesNotMatch(path + content, /Quillfeather|Zenobia|Marie|19630917|1963-09-17/);
  }

  // Defense-in-depth: runStudy refuses unsupported modalities and non-MRI defacing even if a plan is modified directly.
  const xaPlan = planOf(1);
  xaPlan.items[0].series.isUnsupportedModality = true;
  const xaRun = await runStudy({ plan: xaPlan, convert: convertCt, allowUndefaced: true });
  assert.equal(xaRun.report.completed, 0);
  assert.equal(xaRun.report.series[0].reasonCode, 'unsafe-source');

  const ctForcedPlan = planOf(1);
  ctForcedPlan.items[0].series.modality = 'CT';
  ctForcedPlan.items[0].deface = 'allineate';
  let defaceCalled = false;
  const ctForcedRun = await runStudy({
    plan: ctForcedPlan,
    convert: convertCt,
    deface: async args => { defaceCalled = true; return deface(args); },
  });
  assert.equal(defaceCalled, false);
  assert.equal(ctForcedRun.report.completed, 0);
  assert.equal(ctForcedRun.report.series[0].reasonCode, 'defacing-failed');
});

test('Philips rescaled int16 MRI promoted to float32 by niimath passes defacing verification, while unscaled datatype mismatch gets defacing-datatype', async () => {
  const nx = 16;
  const ny = 16;
  const nz = 16;
  const count = nx * ny * nz;
  const buildInt16 = (slope, inter) => {
    const bytes = new Uint8Array(352 + count * 2);
    const view = new DataView(bytes.buffer);
    view.setInt32(0, 348, true);
    for (const [i, n] of [3, nx, ny, nz].entries()) view.setInt16(40 + 2 * i, n, true);
    view.setInt16(70, 4, true);
    view.setInt16(72, 16, true);
    view.setFloat32(108, 352, true);
    view.setFloat32(112, slope, true);
    view.setFloat32(116, inter, true);
    view.setInt16(252, 1, true);
    view.setInt16(254, 1, true);
    view.setFloat32(280, 1, true);
    view.setFloat32(300, 1, true);
    view.setFloat32(320, 1, true);
    bytes.set([110, 43, 49, 0], 344);
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const i = x + nx * (y + ny * z);
          view.setInt16(352 + i * 2, 100 + ((x + y + z) % 20) * 10, true);
        }
      }
    }
    return bytes;
  };
  const defaceToFloat32 = ({ input }) => {
    const srcView = new DataView(input.buffer, input.byteOffset, input.byteLength);
    const slope = srcView.getFloat32(112, true) || 1;
    const inter = srcView.getFloat32(116, true);
    const out = new Uint8Array(352 + count * 4);
    out.set(input.subarray(0, 352));
    const outView = new DataView(out.buffer);
    outView.setInt16(70, 16, true);
    outView.setInt16(72, 32, true);
    outView.setFloat32(112, 1, true);
    outView.setFloat32(116, 0, true);
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const i = x + nx * (y + ny * z);
          const inFace = x < 6 && y < 6 && z < 6;
          const val = inFace ? 0 : srcView.getInt16(352 + i * 2, true) * slope + inter;
          outView.setFloat32(352 + i * 4, val, true);
        }
      }
    }
    return out;
  };

  for (const slope of [2.4425, 118362.3]) {
    const src = buildInt16(slope, 0);
    const res = await runStudy({
      plan: planOf(1),
      convert: async () => ({ nifti: src, json: { Modality: 'MR', Manufacturer: 'Philips Medical Systems' } }),
      deface: defaceToFloat32,
    });
    assert.equal(res.report.completed, 1, `Philips slope ${slope} should succeed`);
    assert.equal(res.report.series[0].defaced, true);
  }

  // An unscaled input (slope=1, inter=0) that unexpectedly changes datatype gets defacing-datatype.
  const unscaled = buildInt16(1, 0);
  const mismatch = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: unscaled, json: { Modality: 'MR' } }),
    deface: defaceToFloat32,
  });
  assert.equal(mismatch.report.completed, 0);
  assert.equal(mismatch.report.series[0].reasonCode, 'defacing-datatype');
});

test('ISO 2022 sidecars with raw ESC bytes parse, scrub and seed both raw and decoded identifiers', async () => {
  const rawSidecar = '{"Modality":"MR","Manufacturer":"Siemens","PatientName":"Yamada^Tarou=\x1b$B;3ED\x1b(B^\x1b$BB@O:\x1b(B"}';
  const res = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: image(), json: rawSidecar }),
    deface,
  });
  assert.equal(res.report.completed, 1);
  const files = unzipSync(new Uint8Array(await res.output.arrayBuffer()));
  const sidecar = JSON.parse(decode(files[planOf(1).items[0].basePath + '.json']));
  assert.equal(sidecar.Modality, 'MR');
  assert.equal(sidecar.PatientName, undefined);
  assert.doesNotMatch(JSON.stringify(sidecar), /Yamada|山田|Tarou/);
  assert.equal(JSON.stringify(sidecar).includes('\u001b'), false);
});

test('converter _ROI overlays are dropped, CT _Tilt is exported cleanly, and _Eq reports unequal-slice-spacing', async () => {
  // MRI with _ROI overlay: main image saved, _ROI dropped (while still harvesting _ROI sidecar PHI).
  const roiRes = await runStudy({
    plan: planOf(1),
    convert: async () => [
      { suffix: '', nifti: image(), json: { Modality: 'MR', Manufacturer: 'GE Healthcare' } },
      { suffix: '_ROI', nifti: image(), json: { Modality: 'MR', PatientName: 'Overlay^Secret' } },
    ],
    deface,
  });
  assert.equal(roiRes.report.completed, 1);
  assert.equal(roiRes.report.series[0].outputs.length, 2);
  assert.deepEqual(roiRes.report.series[0].notes, ['dropped-roi-overlay']);

  // CT with plain gantry tilt (_Tilt_1): tilt-corrected volume exported under clean CT path and noted in report.
  const ctPlan = planOf(1);
  ctPlan.items[0].series.modality = 'CT';
  ctPlan.items[0].deface = 'none';
  ctPlan.items[0].suffix = 'CT';
  ctPlan.items[0].basePath = 'sub-01/anat/sub-01_CT';
  const tiltImg = image();
  tiltImg[368] = 99;
  const tiltRes = await runStudy({
    plan: ctPlan,
    allowUndefaced: true,
    convert: async () => [
      { suffix: '', nifti: image(), json: { Modality: 'CT', Manufacturer: 'GE Healthcare' } },
      { suffix: '_Tilt_1', nifti: tiltImg },
    ],
  });
  assert.equal(tiltRes.report.completed, 1);
  assert.deepEqual(tiltRes.report.series[0].outputs, ['sub-01/anat/sub-01_CT.nii.gz', 'sub-01/anat/sub-01_CT.json']);
  assert.deepEqual(tiltRes.report.series[0].notes, ['used-tilt-corrected-image']);
  const tiltZip = unzipSync(new Uint8Array(await tiltRes.output.arrayBuffer()));
  assert.equal(gunzipSync(tiltZip['sub-01/anat/sub-01_CT.nii.gz'])[368], 99);
  const tiltSidecar = JSON.parse(decode(tiltZip['sub-01/anat/sub-01_CT.json']));
  assert.equal(tiltSidecar.Modality, 'CT');
  assert.equal(tiltSidecar.Manufacturer, 'GE Healthcare');

  // CT with interpolated _Tilt_Eq_1 (or _Eq_1 alongside _Tilt_1): refused as unequal-slice-spacing, never silently exported.
  for (const outputs of [
    [
      { suffix: '', nifti: image(), json: { Modality: 'CT' } },
      { suffix: '_Tilt_Eq_1', nifti: tiltImg, json: { Modality: 'CT' } },
    ],
    [
      { suffix: '', nifti: image(), json: { Modality: 'CT' } },
      { suffix: '_Eq_1', nifti: image(), json: { Modality: 'CT' } },
      { suffix: '_Tilt_1', nifti: tiltImg, json: { Modality: 'CT' } },
    ],
  ]) {
    const tiltEqRes = await runStudy({
      plan: ctPlan,
      allowUndefaced: true,
      convert: async () => outputs,
    });
    assert.equal(tiltEqRes.report.completed, 0);
    assert.equal(tiltEqRes.report.series[0].reasonCode, 'unequal-slice-spacing');
  }

  // Missing / unequal slices (_Eq_1): refused with dedicated unequal-slice-spacing reasonCode.
  const eqRes = await runStudy({
    plan: planOf(1),
    convert: async () => [
      { suffix: '', nifti: image(), json: { Modality: 'MR' } },
      { suffix: '_Eq_1', nifti: image(), json: { Modality: 'MR' } },
    ],
    deface,
  });
  assert.equal(eqRes.report.completed, 0);
  assert.equal(eqRes.report.series[0].reasonCode, 'unequal-slice-spacing');
});

test('United Imaging InstitutionName=UIH does not block Manufacturer=UIH, while real residual blocks name the colliding field', async () => {
  const { indexStudy, filesToEntries } = await import('../src/core/index.js');
  const explicitTag = (tag, vr, value) => {
    const raw = Buffer.from(value, 'latin1');
    const len = raw.length + (raw.length % 2);
    const bytes = Buffer.alloc(8 + len, vr === 'UI' ? 0 : 32);
    bytes.writeUInt16LE(tag >>> 16, 0);
    bytes.writeUInt16LE(tag & 0xffff, 2);
    bytes.write(vr, 4);
    bytes.writeUInt16LE(len, 6);
    raw.copy(bytes, 8);
    return bytes;
  };
  const uihFiles = Array.from({ length: 32 }, (_, i) => new File([
    Buffer.alloc(128), 'DICM',
    explicitTag(0x00020002, 'UI', '1.2.840.10008.5.1.4.1.1.4'),
    explicitTag(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
    explicitTag(0x00080016, 'UI', '1.2.840.10008.5.1.4.1.1.4'),
    explicitTag(0x00080018, 'UI', `1.2.840.9999.1.${i}`),
    explicitTag(0x00080060, 'CS', 'MR'),
    explicitTag(0x00080070, 'LO', 'UIH'),
    explicitTag(0x00080080, 'LO', 'UIH'),
    explicitTag(0x00080081, 'ST', 'UIH'),
    explicitTag(0x0008103e, 'LO', 't1_gre_fsp_3d_sag'),
    explicitTag(0x00100010, 'PN', 'Volunteer^One'),
    explicitTag(0x00100020, 'LO', 'UIH-SUB-01'),
    explicitTag(0x0020000d, 'UI', '1.2.840.9999.1'),
    explicitTag(0x0020000e, 'UI', '1.2.840.9999.1.1'),
    Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
  ], `uih_${i}.dcm`));
  const study = await indexStudy(filesToEntries(uihFiles));
  const ledger = createLedger(study.ledgerSeeds);
  const plan = buildPlan(study, null, { ledger });
  const res = await runStudy({
    plan,
    ledger,
    convert: async () => ({
      nifti: image(),
      json: {
        Modality: 'MR',
        Manufacturer: 'UIH',
        ManufacturersModelName: 'uMR 770',
        InstitutionName: 'UIH',
        InstitutionAddress: 'UIH',
        InstitutionalDepartmentName: 'None',
        SequenceVariant: 'NONE',
        PatientName: 'Volunteer^One',
      },
    }),
    deface,
  });
  assert.equal(res.report.completed, 1);
  const entries = unzipSync(new Uint8Array(await res.output.arrayBuffer()));
  const saved = JSON.parse(decode(entries[plan.items[0].basePath + '.json']));
  assert.equal(saved.Manufacturer, 'UIH');
  assert.equal(saved.ManufacturersModelName, 'uMR 770');
  assert.equal(saved.SequenceVariant, 'NONE');
  assert.equal(saved.InstitutionName, undefined);
  assert.equal(saved.InstitutionAddress, undefined);
  assert.equal(saved.InstitutionalDepartmentName, undefined);

  // When a real identifier collides with a retained field (e.g. PatientName='Siemens' vs Manufacturer='Siemens'),
  // the blocked series records the colliding standard field name (never the value).
  const blockedRes = await runStudy({
    plan: planOf(1),
    convert: async () => ({ nifti: image(), json: { Modality: 'MR', Manufacturer: 'Siemens', PatientName: 'Siemens' } }),
    deface,
  });
  assert.equal(blockedRes.report.blocked, 1);
  assert.equal(blockedRes.report.series[0].reasonCode, 'residual-identifier');
  assert.deepEqual(blockedRes.report.series[0].residualFields, ['Manufacturer']);
});

test('exported study ZIP contains no patient ID, dates, times, names or UIDs in any path or decompressed file bytes', async () => {
  const { indexStudy, filesToEntries } = await import('../src/core/index.js');
  const explicitTag = (tag, vr, value) => {
    const raw = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'latin1');
    const len = raw.length + (raw.length % 2);
    const bytes = Buffer.alloc(8 + len, vr === 'UI' ? 0 : 32);
    bytes.writeUInt16LE(tag >>> 16, 0);
    bytes.writeUInt16LE(tag & 0xffff, 2);
    bytes.write(vr, 4);
    bytes.writeUInt16LE(len, 6);
    raw.copy(bytes, 8);
    return bytes;
  };
  const studyUid = '1.2.840.9999.7719001';
  const seriesUid = '1.2.840.9999.7719002';
  const sopPrefix = '1.2.840.9999.7719003.';
  const cnNameBytes = Buffer.from([
    0x5a, 0x71, 0x6c, 0x61, 0x73, 0x74, 0x3d,
    0x1b, 0x24, 0x29, 0x41, 0xd5, 0xc5, 0x5e,
    0x1b, 0x24, 0x29, 0x41, 0xd0, 0xa1, 0xb6, 0xab,
  ]);
  const dcmFiles = Array.from({ length: 32 }, (_, i) => new File([
    Buffer.alloc(128), 'DICM',
    explicitTag(0x00020002, 'UI', '1.2.840.10008.5.1.4.1.1.4'),
    explicitTag(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
    explicitTag(0x00080005, 'CS', '\\ISO 2022 IR 58'),
    explicitTag(0x00080016, 'UI', '1.2.840.10008.5.1.4.1.1.4'),
    explicitTag(0x00080018, 'UI', `${sopPrefix}${i}`),
    explicitTag(0x00080020, 'DA', '20170823'),
    explicitTag(0x00080030, 'TM', '131415'),
    explicitTag(0x00080060, 'CS', 'MR'),
    explicitTag(0x00080070, 'LO', 'UIH'),
    explicitTag(0x00080080, 'LO', 'UIH'),
    explicitTag(0x0008103e, 'LO', 't1_mprage'),
    explicitTag(0x00100010, 'PN', cnNameBytes),
    explicitTag(0x00100020, 'LO', 'ZQPID7719'),
    explicitTag(0x00100030, 'DA', '19430712'),
    explicitTag(0x0020000d, 'UI', studyUid),
    explicitTag(0x0020000e, 'UI', seriesUid),
    Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
  ], `ZQPID7719_20170823_${i}.dcm`));
  const study = await indexStudy(filesToEntries(dcmFiles));
  assert.equal(study.participants[0].patientName, 'Zqlast=张^小东');
  assert.deepEqual(study.warnings, []);
  const ledger = createLedger(study.ledgerSeeds);
  const plan = buildPlan(study, null, { ledger });
  const rawSidecar = '{"Modality":"MR","Manufacturer":"UIH","InstitutionName":"UIH","InstitutionalDepartmentName":"None","SequenceVariant":"NONE","PatientName":"Zqlast=\x1b$)A\u00d5\u00c5^\x1b$)A\u00d0\u00a1\u00b6\u00ab","PatientID":"ZQPID7719","StudyDate":"20170823","AcquisitionDateTime":"2017-08-23T13:45:27","StudyInstanceUID":"1.2.840.9999.7719001","SeriesInstanceUID":"1.2.840.9999.7719002","CMRRMeasurementUUID":"50cc7664-f743-42b0-89be-eb786be3ce7d"}';
  const res = await runStudy({
    plan,
    ledger,
    convert: async () => [
      { suffix: '', nifti: image(), json: rawSidecar },
      { suffix: '_ROI', nifti: image(), json: rawSidecar },
    ],
    deface,
  });
  assert.equal(res.report.completed, 1);
  assert.deepEqual(res.report.series[0].notes, ['dropped-roi-overlay']);
  const entries = unzipSync(new Uint8Array(await res.output.arrayBuffer()));
  const forbidden = [
    'zqpid7719', 'zqlast', '张', '小东', '20170823', '2017-08-23', '19430712', '1943-07-12',
    '131415', '13:14:15', '134527', '13:45:27', studyUid, seriesUid, sopPrefix,
    '50cc7664-f743-42b0-89be-eb786be3ce7d', '\u001b',
  ];
  for (const [path, bytes] of Object.entries(entries)) {
    const raw = path.endsWith('.gz') ? gunzipSync(bytes) : bytes;
    const text = decode(raw).toLowerCase();
    const pathLower = path.toLowerCase();
    for (const needle of forbidden) {
      assert.equal(pathLower.includes(needle), false, `path ${path} leaked ${needle}`);
      assert.equal(text.includes(needle), false, `file ${path} leaked ${needle}`);
    }
  }
});
