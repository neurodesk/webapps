import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const refresh = source.slice(source.indexOf('function refreshRunState()'), source.indexOf('$("#taskSel").onchange'));
function state(task, roles) {
  const elements = new Map();
  const $ = selector => {
    if (!elements.has(selector)) elements.set(selector, {});
    return elements.get(selector);
  };
  $('#taskSel').value = task;
  vm.runInNewContext(`${refresh}\nrefreshRunState();`, { $, state: { files: roles.map(role => ({ role })) }, running: false, byRole: role => roles.includes(role) ? {} : null });
  return { button: $('#run'), status: $('#statusText').textContent };
}

test('names only missing inputs for each task and restores the action when ready', () => {
  for (const [task, roles, missing] of [
    ['denoise', ['UNI', 'INV2'], 'INV1'],
    ['b1only', ['UNI', 'SA2RAGE'], 'INV2'],
    ['t1', ['UNI'], 'SA2RAGE or B1 map'],
    ['t1', ['B1 map'], 'UNI'],
    ['t1', ['(ignore)'], 'UNI, SA2RAGE or B1 map'],
    ['denoise', ['(ignore)'], 'UNI, INV1, INV2'],
    ['b1only', ['(ignore)'], 'UNI, INV2, SA2RAGE'],
  ]) {
    const result = state(task, roles);
    assert.equal(result.button.textContent, `Missing: ${missing}`);
    assert.equal(result.status, `Load or assign ${missing} to continue.`);
    assert.equal(result.button.disabled, true);
  }
  for (const roles of [['UNI', 'B1 map'], ['UNI', 'SA2RAGE']]) {
    const result = state('t1', roles);
    assert.equal(result.button.disabled, false);
    assert.equal(result.button.textContent, 'Compute T1 map');
  }
  for (const [task, label] of [['t1', 'Compute T1 map'], ['denoise', 'Denoise UNI'], ['b1only', 'Compute B1 map']]) {
    const result = state(task, []);
    assert.equal(result.status, 'Drag and drop files');
    assert.equal(result.button.textContent, label);
    assert.equal(result.button.disabled, true);
  }
});

test('hand-typed MP2RAGE parameters survive adding a B1 file and reset only on explicit reload or preset', async () => {
  const {
    extractSidecarParams,
    filterMatchingSidecars,
    formatSidecarSourceNote,
  } = await import('../../../../packages/easy-mp2rage/src/outputs.js');

  // Extract the parameter-form and sidecar helpers from app.js so this test exercises the real UI logic.
  const mpSpecSrc = source.slice(source.indexOf('const MP_SPEC = ['), source.indexOf('function buildForm('));
  const presetSrc = source.slice(source.indexOf('function applyPreset('), source.indexOf('buildForm($("#mpGrid")'));
  const sidecarSrc = source.slice(
    source.indexOf('function activeMp2rageNames()'),
    source.indexOf('$("#reloadJson").onclick'),
  );
  const listenersSrc = source.slice(
    source.indexOf('for (const [key] of MP_SPEC)'),
    source.indexOf('for (const [key] of SA_SPEC)'),
  );

  const elements = new Map();
  const getEl = (sel) => {
    if (!elements.has(sel)) {
      const listeners = new Map();
      elements.set(sel, {
        value: '',
        textContent: '',
        addEventListener(type, fn) {
          (listeners.get(type) ?? listeners.set(type, []).get(type)).push(fn);
        },
        dispatchChange() {
          for (const fn of listeners.get('change') || []) fn();
        },
      });
    }
    return elements.get(sel);
  };
  for (const key of ['tr', 'ti1', 'ti2', 'fa1', 'fa2', 'nz1', 'nz2', 'trflash', 'inveff']) getEl(`#mp_${key}`);
  for (const key of ['tr', 'ti1', 'ti2', 'fa1', 'fa2', 'nz1', 'nz2', 'trflash', 'avgt1']) getEl(`#sa_${key}`);
  getEl('#paramSource').value = 'json';
  getEl('#paramSrcNote');

  const st = {
    files: [
      { name: 'sub-01_UNIT1.nii.gz', role: 'UNI' },
      { name: 'sub-01_inv-2_MP2RAGE.nii.gz', role: 'INV2' },
    ],
    jsons: [
      { name: 'sub-01_inv-1_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 0.7, FlipAngle: 4 } },
      { name: 'sub-01_inv-2_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 2.5, FlipAngle: 5 } },
    ],
    presetParams: new Set(),
    assumedParams: new Set(),
    userParams: new Map(),
    sidecarParamCount: 0,
  };
  const ctx = {
    $: getEl,
    state: st,
    log: () => {},
    renderWarnings: () => {},
    invalidatePacsResult: () => {},
    extractSidecarParams,
    filterMatchingSidecars,
    formatSidecarSourceNote,
  };
  vm.runInNewContext(`${mpSpecSrc}\n${presetSrc}\n${sidecarSrc}\n${listenersSrc}`, ctx);

  // 1. Load sidecars into form.
  ctx.resetAndApplySidecars(st.jsons);
  assert.equal(getEl('#mp_tr').value, 5);
  assert.equal(getEl('#paramSource').value, 'json');

  // 2. User edits TR by hand, then adds a B1 map file (which triggers resetAndApplySidecars).
  getEl('#mp_tr').value = '6.2';
  getEl('#mp_tr').dispatchChange();
  st.files.push({ name: 'sub-01_TB1map.nii.gz', role: 'B1 map' });
  ctx.resetAndApplySidecars(st.jsons);
  assert.equal(String(getEl('#mp_tr').value), '6.2', 'hand-typed TR must survive adding a B1 file');
  assert.equal(getEl('#paramSource').value, 'json');

  // 3. Explicit reload from JSON resets the hand-typed override back to sidecar value.
  ctx.reloadFromJsons();
  assert.equal(getEl('#mp_tr').value, 5);

  // 4. Explicit preset button resets hand-typed override too.
  getEl('#mp_tr').value = '6.2';
  getEl('#mp_tr').dispatchChange();
  ctx.applyPreset('7T');
  assert.equal(getEl('#mp_tr').value, 4.3);
});

// A top-level function of app.js, by name.
const cut = name => source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'))[0];
// Elements that keep what is set on them.
const page = (values = {}) => {
  const elements = new Map(Object.entries(values).map(([key, value]) => [key, { value }]));
  return selector => {
    if (!elements.has(selector)) elements.set(selector, { value: '' });
    return elements.get(selector);
  };
};

test('sidecars of other scans set nothing, and SA2RAGE values come from its own two sidecars', async () => {
  const { extractSidecarParams, filterMatchingSidecars } = await import('../../../../packages/easy-mp2rage/src/outputs.js');
  const json = (name, tr, ti, fa) => ({ name, json: { RepetitionTimePreparation: tr, InversionTime: ti, FlipAngle: fa } });
  const own = [json('sub-uni01_inv-1_MP2RAGE.json', 5, 0.7, 4), json('sub-uni01_inv-2_MP2RAGE.json', 5, 2.5, 5)];
  const other = [
    { name: 'sub-uni01_task-unimanual_bold.json', json: { RepetitionTime: 2 } },
    json('sub-uni01_acq-bbb_inv-2_MP2RAGE.json', 9, 3, 9),
  ];
  const images = ['sub-uni01_UNIT1.nii.gz', 'sub-uni01_inv-1_MP2RAGE.nii.gz', 'sub-uni01_inv-2_MP2RAGE.nii.gz'];
  const { values } = extractSidecarParams(filterMatchingSidecars(images, [...other, ...own]));
  assert.equal(values.tr, 5);
  assert.equal(values.ti2, 2.5);

  const sa = [json('sub-01_inv-1_TB1SRGE.json', 2.4, 0.115, 4), json('sub-01_inv-2_TB1SRGE.json', 2.4, 1.8, 11)];
  const read = extractSidecarParams(sa, { sa2rage: true }).values;
  assert.deepEqual([read.tr, read.ti1, read.ti2, read.fa1, read.fa2], [2.4, 0.115, 1.8, 4, 11]);
  assert.equal(extractSidecarParams(sa).fromSidecar.length, 0, 'not read as MP2RAGE');
});

test('only the header of the UNI fills the MP2RAGE values', () => {
  const $ = page({ '#mp_tr': 4.3 });
  const uni = { role: 'UNI', params: [5, 0.7, 2.5, 4, 5, 64, 128] };
  const MP_SPEC = ['tr', 'ti1', 'ti2', 'fa1', 'fa2', 'nz1', 'nz2', 'trflash', 'inveff'].map(key => [key]);
  const ctx = { $, MP_SPEC, log() {}, byRole: role => (role === 'UNI' ? uni : null) };
  vm.runInNewContext(cut('applyDicomParams'), ctx);
  ctx.applyDicomParams({ role: 'SA2RAGE', params: [2.4, 0.15, 1.5, 4, 11, 22, 38] });
  assert.equal($('#mp_tr').value, 4.3);
  ctx.applyDicomParams(uni);
  assert.equal($('#mp_tr').value, 5);
  assert.equal($('#paramSource').value, 'dicom');
});

test('a B1 map takes its nominal flip angle from its header, unless one was typed', () => {
  const $ = page(), state = { files: [], jsons: [{ name: 'famp.json', json: { FlipAngle: 90 } }], userParams: new Map() };
  const ctx = { $, state, byRole: role => state.files.find(f => f.role === role) };
  vm.runInNewContext(['sidecar', 'b1Angle', 'fillB1Angle'].map(cut).join('\n'), ctx);
  const angle = file => { state.files = [{ role: 'B1 map', ...file }]; ctx.fillB1Angle(); return $('#b1_refangle').value; };
  assert.equal(angle({ name: 'famp.nii.gz' }), 90);
  assert.equal(angle({ name: 'other.nii.gz' }), 80);
  assert.equal(angle({ name: 'dicom', flip: 60 }), 60);
  assert.equal(angle({ name: 'dicom', flip: 6 }), 80, "a readout's flip angle");
  state.userParams.set('b1_refangle', '70');
  $('#b1_refangle').value = '70';
  assert.equal(angle({ name: 'famp.nii.gz' }), '70');
});

test("takes B1 to the MP2RAGE's reference voltage when both scans give theirs", async () => {
  const { b1VoltageFactor } = await import('../../../../packages/easy-mp2rage/src/outputs.js');
  const state = { files: [], jsons: [{ name: 'uni.json', json: { TxRefAmp: 200 } }, { name: 'sa.json', json: { TxRefAmp: 250 } }] };
  const ctx = { state, b1VoltageFactor, byRole: role => state.files.find(f => f.role === role) };
  vm.runInNewContext(['sidecar', 'b1Factor'].map(cut).join('\n'), ctx);
  const uni = { name: 'uni.nii', role: 'UNI' };
  const factor = (...files) => { state.files = files; return ctx.b1Factor().factor; };
  assert.equal(factor(uni, { name: 'sa.nii', role: 'SA2RAGE' }), 0.8);
  assert.match(ctx.b1Factor().text, /multiplied by 0\.800: .* 200 V and the B1 scan at 250 V/);
  assert.equal(factor(uni, { name: 'famp', role: 'B1 map', volts: 160 }), 1.25);
  assert.equal(factor(uni, { name: 'famp', role: 'B1 map', volts: 0 }), 1);
  assert.equal(factor(uni), 1);
  state.b1Scale = 0.9;
  assert.equal(factor(uni), 0.9, 'given by an automation request');
});

test('two DICOM folders with one SA2RAGE image each become one pair', async () => {
  const $ = page(), state = { files: [], jsons: [], userParams: new Map() }, sizes = [];
  const quiet = ['log', 'applyDicomParams', 'fillB1Angle', 'renderTable', 'refreshRunState', 'autoPreviewAddedInputs'];
  const ctx = {
    ...Object.fromEntries(quiet.map(name => [name, () => {}])), $, state, appMode: 'single', ensureWasm: async () => {},
    parse_dicom_series(bytes, offsets) {
      sizes.push([bytes.length, ...offsets]);
      return { role: bytes[0] === 9 ? 'B1 map?' : 'SA2RAGE', dims: [1, 1, 1, offsets.length - 1], params: [] };
    },
  };
  vm.runInNewContext(cut('addDicomFolder'), ctx);
  const add = (name, ...bytes) => ctx.addDicomFolder(name, [{ arrayBuffer: async () => Uint8Array.from(bytes).buffer }]);
  await add('own map', 9);
  await add('first', 1, 1);
  await add('first', 1, 1);
  assert.equal(state.files.length, 3, 'the same folder twice is no pair');
  state.files.pop();
  await add('second', 2, 2, 2);
  assert.deepEqual(sizes.at(-1), [5, 0, 2, 5]);
  assert.equal(state.files.map(f => `${f.name}: ${f.role} ${f.dims[3]}`).join(', '), 'own map: (ignore) 1, first + second: SA2RAGE 2');
});

function bidsPage(ses, extra = {}) {
  const messages = [];
  const $ = page();
  let clicks = 0;
  $('#run').click = () => clicks++;
  const names = ['loadBidsEntry', 'calculateBidsEntry', 'bidsAssignRole', 'bidsRunComplete', 'roleFits'];
  const quiet = [
    'updateBidsStatus', 'updateBidsActions', 'revokeDownloadUrls', 'clearOutputs', 'bidsShowPlaceholder', 'renderTable',
    'previewInput', 'applyBidsSessionOptions', 'bidsRecomputeRunnable', 'rerenderBidsSession', 'buildForm', 'deferRevoke',
    'fillB1Angle',
  ];
  const ctx = {
    ...Object.fromEntries(quiet.map(name => [name, () => {}])),
    $, B1_SPEC: [], MP_SPEC: ['tr', 'ti1'].map(key => [key]), URL: { createObjectURL: () => 'blob:', revokeObjectURL() {} }, Blob,
    log: message => messages.push(message),
    state: { files: [], jsons: [], userParams: new Map(), sidecarParamCount: 0 },
    running: false, bidsLoading: false, bidsCurrent: null, bidsIndex: { _flat: [] }, pendingRun: {}, outputs: {}, lastViews: null,
    entryLabel: s => s.id, baseName: path => path.split('/').pop(), roleLabel: role => role, bidsOutName: () => 'T1map.nii.gz',
    readNifti: async () => ({ dims: [1, 1, 1, 1], affine: [], data: new Float32Array(1) }),
    applyPreset: () => { $('#mp_tr').value = 4.3; },
    applySidecars() {},
    refreshRunState: () => ({ task: 't1' }),
    validateBeforeRun: () => null,
    confirm: () => false,
    ...extra,
  };
  vm.runInNewContext(names.map(cut).join('\n'), ctx);
  return { ctx, $, messages, clicks: () => clicks, ses };
}
const session = id => ({
  id, sidecars: [], runnable: { t1: true }, status: {}, b1kind: 'b1map', _state: 'pending',
  _roles: { UNI: { path: `${id}_UNIT1.nii.gz`, file: { size: 1, arrayBuffer: async () => new ArrayBuffer(0) } } },
});

test('a BIDS session keeps its own typed values, and asks for them when it has no sidecar', async () => {
  const one = session('one'), two = session('two');
  const { ctx, $, messages, clicks } = bidsPage(one);
  await ctx.calculateBidsEntry(one);
  assert.equal(one._state, 'error');
  assert.match(messages.at(-1), /no MP2RAGE sidecar/);
  assert.equal(clicks(), 0);

  ctx.state.userParams.set('tr', '6.2');
  await ctx.calculateBidsEntry(one);
  assert.equal($('#mp_tr').value, '6.2');
  assert.equal(clicks(), 1);

  await ctx.loadBidsEntry(two);
  assert.equal($('#mp_tr').value, 4.3, 'the next session does not take them over');
});

test('a result that was not downloaded leaves its session to be calculated again', async () => {
  const done = { ...session('done'), _state: 'done', _dlUrl: 'blob:', _dlName: 'T1map.nii.gz', _downloaded: false };
  const { ctx } = bidsPage(done);
  ctx.bidsCurrent = done;
  await ctx.loadBidsEntry(session('next'));
  assert.equal(done._state, 'pending');
});

test('roles of a session cannot change while it runs', () => {
  const ses = { ...session('one'), _state: 'running' };
  const { ctx } = bidsPage(ses);
  const before = ses._roles.UNI;
  ctx.bidsAssignRole(ses, 'UNI', { path: 'other_UNIT1.nii.gz' });
  assert.equal(ses._roles.UNI, before);
  ses._state = 'loaded';
  ctx.bidsAssignRole(ses, 'UNI', { path: 'other_UNIT1.nii.gz' });
  assert.equal(ses._roles.UNI.path, 'other_UNIT1.nii.gz');
});

test('a run stopped while its result is packed does not finish the session', async () => {
  for (const stopped of [true, false]) {
    const ses = { ...session('one'), _state: 'running' };
    const { ctx, $ } = bidsPage(ses, { outputs: { t1: { data: [], dims: [], affine: [] } } });
    $('#viewerWrap').scrollIntoView = () => {};
    ctx.bidsCurrent = ses;
    ctx.writeNiftiGz = async () => {
      if (stopped) ctx.pendingRun = null;
      return new Uint8Array(1);
    };
    await ctx.bidsRunComplete('t1');
    assert.equal(ses._state, stopped ? 'running' : 'done');
    assert.equal(Boolean(ses._dlUrl), !stopped);
  }
});
