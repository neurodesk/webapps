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
    userParams: new Set(),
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
