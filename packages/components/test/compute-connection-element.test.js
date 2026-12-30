import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createComputeConnection, defineComputeConnection, isServedByComputeServer } from '../src/elements/compute-connection.js';

function setup(url = 'https://webapps.neurodesk.org/nesvor/') {
  const { window } = new JSDOM('<!doctype html><body></body>', { url, pretendToBeVisual: true });
  defineComputeConnection(window);
  return window;
}

function fakeClient(info, { reject } = {}) {
  const calls = [];
  const createClient = options => {
    calls.push(options);
    return {
      baseUrl: options.baseUrl,
      async pair(code) { options.code = code; },
      async disconnect() { options.revoked = true; },
      async info() {
        if (reject) throw reject;
        return typeof info === 'function' ? info(options) : info;
      },
    };
  };
  return { createClient, calls };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test('the element imports without browser globals', async () => {
  assert.equal(globalThis.window, undefined);
  const module = await import('../src/elements/compute-connection.js?node-import');
  assert.equal(typeof module.createComputeConnection, 'function');
});

test('the panel is built from the shared field, row, button and message vocabulary', () => {
  const window = setup();
  const panel = createComputeConnection({ storageKey: 'test', autodetect: false }, window.document);
  window.document.body.append(panel);
  assert.equal(panel.querySelectorAll('.nd-field').length, 2);
  assert.equal(panel.querySelector('.nd-field label').textContent, 'Server address');
  assert.equal(panel.addressInput.type, 'text');
  assert.equal(panel.tokenInput.type, 'password');
  assert.equal(panel.querySelector('.nd-row .nd-btn.nd-btn-secondary').textContent, 'Connect');
  assert.equal(panel.message.className, 'nd-message');
  assert.ok(panel.message.closest('[role="status"]'));
  assert.equal(panel.dataset.state, 'idle');
  assert.equal(panel.querySelectorAll('.nd-hint').length >= 1, true);
  for (const hint of panel.querySelectorAll('.nd-field .nd-hint')) assert.ok(hint.textContent.trim().length <= 90, `visible help keeps to 90 characters: ${hint.textContent}`);
});

test('connect validates the address, stores it, and exposes the client on success', async () => {
  const window = setup();
  const { createClient, calls } = fakeClient({ service: 'neurodesk-compute', tools: [{ id: 'nesvor', version: '0.5.0' }], runner: 'docker', gpu: { available: true, name: 'A6000' } });
  const panel = createComputeConnection({ storageKey: 'test', autodetect: false, createClient }, window.document);
  window.document.body.append(panel);
  const states = [];
  panel.addEventListener('nd-compute-change', event => states.push(event.detail.state));
  await panel.connect();
  assert.equal(panel.state, 'error');
  assert.match(panel.message.textContent, /Enter the address/);
  panel.address = '192.168.1.20:8765';
  panel.token = 'secret';
  const client = await panel.connect();
  assert.ok(client);
  assert.equal(calls.at(-1).baseUrl, 'https://192.168.1.20:8765');
  assert.equal(calls.at(-1).code, 'secret');
  assert.equal(panel.token, '');
  assert.equal(panel.state, 'connected');
  assert.equal(panel.client, client);
  assert.match(panel.message.textContent, /Connected to 192\.168\.1\.20:8765/);
  assert.match(panel.message.textContent, /nesvor 0\.5\.0/);
  assert.match(panel.message.textContent, /A6000/);
  assert.equal(panel.message.className, 'nd-message success');
  assert.equal(panel.addressInput.disabled, true);
  assert.equal(panel.querySelector('.nd-row button:not([hidden])').textContent, 'Disconnect');
  assert.deepEqual(JSON.parse(window.localStorage.getItem('test')), { address: 'https://192.168.1.20:8765' });
  assert.deepEqual(states, ['error', 'connecting', 'connected']);
  await panel.disconnect();
  assert.equal(calls.at(-1).revoked, true);
  assert.equal(panel.state, 'idle');
  assert.equal(panel.client, null);
  assert.equal(panel.addressInput.disabled, false);
});

test('a startup warning is visible before upload and clears on a healthy reconnect', async () => {
  const window = setup();
  const tool = { id: 'nesvor', version: '0.5.0', gpuRequired: true };
  const { createClient } = fakeClient({
    service: 'neurodesk-compute', runner: 'apptainer', cpu: true,
    tools: [{ id: 'other', startupWarning: 'failed' }, tool],
  });
  const panel = createComputeConnection({ tool: 'nesvor', autodetect: false, createClient }, window.document);
  window.document.body.append(panel);
  panel.address = 'http://localhost:19273';
  for (const [code, text] of [
    ['failed', /doctor before uploading/],
    ['unconfirmed', /timed out/],
    ['low-space', /disk space/],
    ['missing-image', /image was missing/],
  ]) {
    tool.startupWarning = code;
    await panel.connect();
    assert.equal(panel.state, 'connected');
    assert.ok(panel.client);
    const status = panel.message.closest('[role="status"]');
    const warning = status.querySelector('p.nd-message.warning');
    assert.notEqual(warning, panel.message);
    assert.match(warning.textContent, text);
    assert.ok(warning.textContent.length <= 90, warning.textContent);
    assert.ok(panel.message.textContent.length <= 90, panel.message.textContent);
    assert.match(panel.message.textContent, /Slower than a GPU/);
    await panel.disconnect();
    assert.equal(panel.startupWarning, '');
    assert.equal(status.querySelector('.warning'), null);
  }
  delete tool.startupWarning;
  await panel.connect();
  assert.equal(panel.message.className, 'nd-message success');
  assert.match(panel.message.textContent, /Slower than a GPU/);
  window.close();
});

test('a simulated server is labelled and a rejected pairing code is explained', async () => {
  const window = setup();
  const simulated = fakeClient({ service: 'neurodesk-compute', simulated: true, tools: [{ id: 'nesvor', version: '0.5.0' }], runner: 'simulate', gpu: { available: false, name: null } });
  const panel = createComputeConnection({ storageKey: 'a', autodetect: false, createClient: simulated.createClient }, window.document);
  window.document.body.append(panel);
  panel.address = 'http://localhost:8766';
  panel.token = 't';
  await panel.connect();
  assert.equal(panel.state, 'simulated');
  assert.ok(panel.client, 'a simulated server still yields a client');
  assert.match(panel.message.textContent, /Simulated mode/);
  assert.equal(panel.message.className, 'nd-message warning');
  const anonymous = fakeClient({ service: 'neurodesk-compute' });
  const other = createComputeConnection({ storageKey: 'b', autodetect: false, createClient: anonymous.createClient }, window.document);
  window.document.body.append(other);
  other.address = 'http://localhost:8766';
  await other.connect();
  assert.equal(other.state, 'error');
  assert.match(other.message.textContent, /Enter the pairing code.*“pair code:”/);
  other.token = 'wrong';
  await other.connect();
  assert.match(other.message.textContent, /rejected the pairing code.*“pair code:”/);
});

test('the panel leads to the setup steps until it is connected or served by the server itself', async () => {
  const window = setup();
  const { document } = window;
  let opened = 0;
  let focused;
  const standalone = document.createElement('button');
  standalone.dataset.neurodeskShellControl = 'standalone';
  standalone.addEventListener('click', () => { opened += 1; focused = document.activeElement; });
  const { createClient } = fakeClient({ service: 'neurodesk-compute', tools: [{ id: 'sct', version: '7.3', gpuRequired: false }], runner: 'docker' });
  const panel = createComputeConnection({ autodetect: false, createClient }, document);
  document.body.append(standalone, panel);
  const button = [...panel.querySelectorAll('button')].find(item => item.textContent === 'Download and set up compute server');
  assert.equal(button.hidden, false);
  assert.equal(button.classList.contains('nd-btn-primary'), false);
  // Like Safari, jsdom leaves focus where it was when a button is clicked. The dialog returns focus to what had it.
  panel.addressInput.focus();
  button.click();
  assert.equal(opened, 1);
  assert.equal(focused, button);
  panel.address = 'https://compute.example:8765';
  panel.token = 'code';
  await panel.connect();
  assert.equal(button.hidden, true);
  assert.equal(panel.tokenInput.closest('.nd-field').hidden, true, 'the code is spent once the tab is paired');
  await panel.disconnect();
  assert.equal(button.hidden, false);
  assert.equal(panel.tokenInput.closest('.nd-field').hidden, false);

  const served = setup('https://192.168.1.20:8765/nesvor/');
  const own = createComputeConnection({ createClient: fakeClient({ service: 'neurodesk-compute' }).createClient }, served.document);
  served.document.body.append(own);
  await tick();
  assert.equal([...own.querySelectorAll('button')].at(-1).hidden, true);
});

test('a connected panel says how results get lost, except where jobs outlive the tab', async () => {
  const window = setup();
  const connect = async (config, info) => {
    const { createClient } = fakeClient({ service: 'neurodesk-compute', tools: [{ id: 'nesvor', version: '0.5.0' }], runner: 'docker', gpu: { available: true }, ...info });
    const panel = createComputeConnection({ storageKey: Math.random().toString(36), autodetect: false, createClient, ...config }, window.document);
    window.document.body.append(panel);
    const note = [...panel.querySelectorAll('.nd-hint')].find(item => /save results/.test(item.textContent));
    assert.equal(note.hidden, true, 'nothing to lose before connecting');
    panel.address = 'https://compute.example:8765';
    panel.token = 'code';
    await panel.connect();
    return { panel, note };
  };
  const { panel, note } = await connect();
  assert.equal(note.hidden, false);
  const text = note.firstChild;
  assert.ok(text.textContent.trim().length <= 90, 'visible help keeps to 90 characters');
  assert.match(text.textContent, /Keep this tab open.*deleted after 1 hour by default/);
  // A button, so that a tap opens it on a phone, where the shared styles give it a 44 px target.
  const icon = note.querySelector('button.nd-info-icon');
  const help = note.querySelector('.nd-info-tooltip');
  assert.equal(icon.getAttribute('aria-label'), 'About keeping results');
  assert.equal(help.hidden, true);
  icon.click();
  assert.equal(help.hidden, false);
  assert.match(help.textContent, /close the tab or disconnect, you lose access.*still running.*Standalone dialog shows how/);
  await panel.disconnect();
  assert.equal(note.hidden, true);
  assert.equal((await connect({}, { ownership: 'single' })).note.hidden, true, 'a single-owner server keeps its projects');
  const gateway = await connect({ jobs: false });
  assert.equal(gateway.note.hidden, true, 'a connection that starts no jobs has none to lose');
  await gateway.panel.disconnect();
  assert.equal([...gateway.panel.querySelectorAll('button')].at(-1).hidden, true);
});

test('a missing GPU is a warning only for tools that need one', async () => {
  const window = setup();
  const tools = [
    { id: 'nesvor', version: '0.5.0', gpuRequired: true, gpuOptional: false },
    { id: 'sct', version: '7.3', gpuRequired: false, gpuOptional: false },
    { id: 'histo2mri', version: '0.2.0', gpuRequired: false, gpuOptional: true },
  ];
  const connect = async (tool, info = {}) => {
    const { createClient } = fakeClient({ service: 'neurodesk-compute', tools, runner: 'docker', gpu: { available: false, name: null }, ...info });
    const panel = createComputeConnection({ storageKey: Math.random().toString(36), autodetect: false, createClient, tool }, window.document);
    window.document.body.append(panel);
    panel.address = 'https://compute.example:8765';
    panel.token = 'code';
    await panel.connect();
    return panel;
  };
  const nesvor = await connect('nesvor');
  assert.equal(nesvor.state, 'connected');
  assert.equal(nesvor.missingGpu, true);
  assert.equal(nesvor.message.className, 'nd-message warning');
  assert.match(nesvor.message.textContent, /no GPU visible\. These jobs normally need an NVIDIA GPU\. Run \.\/neurodesk-compute doctor/);
  for (const [tool, words] of [['sct', /docker, no GPU needed$/], ['histo2mri', /no GPU visible, runs on the CPU$/]]) {
    const panel = await connect(tool);
    assert.equal(panel.missingGpu, false, tool);
    assert.equal(panel.message.className, 'nd-message success', tool);
    assert.match(panel.message.textContent, words);
  }
  assert.equal((await connect('nesvor', { gpu: { available: true, name: 'A6000' } })).missingGpu, false);
  assert.equal((await connect('nesvor', { simulated: true, runner: 'simulate' })).missingGpu, false);
  const cluster = await connect('nesvor', { runner: 'slurm' });
  assert.equal(cluster.missingGpu, false, 'Slurm jobs get their GPU from the cluster');
  assert.doesNotMatch(cluster.message.textContent, /GPU/);
});

test('a server started with --cpu explains processor execution without a GPU repair warning', async () => {
  const window = setup();
  const tools = [
    { id: 'nesvor', version: '0.5.0', gpuRequired: true, gpuOptional: false, gpu: { available: false, name: null } },
    { id: 'histo2mri', version: '0.2.0', gpuRequired: false, gpuOptional: true, gpu: { available: false, name: null } },
    { id: 'sct', version: '7.3', gpuRequired: false, gpuOptional: false },
  ];
  const connect = async (tool, info = {}) => {
    const { createClient } = fakeClient({
      service: 'neurodesk-compute',
      simulated: false,
      runner: 'docker',
      cpu: true,
      gpu: { available: false, name: null },
      tools,
      ...info,
    });
    const panel = createComputeConnection({ storageKey: Math.random().toString(36), autodetect: false, createClient, tool }, window.document);
    window.document.body.append(panel);
    panel.address = panel.addressInput.placeholder;
    panel.token = 'code';
    await panel.connect();
    return panel;
  };
  const nesvor = await connect('nesvor');
  assert.equal(nesvor.state, 'connected');
  assert.equal(nesvor.cpuOnly, true);
  assert.equal(nesvor.missingGpu, false);
  assert.equal(nesvor.message.className, 'nd-message success');
  assert.match(nesvor.message.textContent, /docker, CPU\. Slower than a GPU\.$/);
  assert.ok(nesvor.message.textContent.length <= 90, `status message stays within 90 characters (${nesvor.message.textContent.length}): ${nesvor.message.textContent}`);
  assert.doesNotMatch(nesvor.message.textContent, /no GPU|doctor|normally need/);

  const histo = await connect('histo2mri');
  assert.equal(histo.cpuOnly, true);
  assert.equal(histo.missingGpu, false);
  assert.equal(histo.message.className, 'nd-message success');
  assert.match(histo.message.textContent, /docker, CPU\. Slower than a GPU\.$/);
  assert.ok(histo.message.textContent.length <= 90, `status message stays within 90 characters (${histo.message.textContent.length}): ${histo.message.textContent}`);
  assert.doesNotMatch(histo.message.textContent, /no GPU visible/);

  const sct = await connect('sct');
  assert.equal(sct.cpuOnly, true);
  assert.equal(sct.missingGpu, false);
  assert.equal(sct.message.className, 'nd-message success');
  assert.match(sct.message.textContent, /docker, no GPU needed$/);
  assert.doesNotMatch(sct.message.textContent, /Slower/);

  // Simulated and Slurm servers do not report cpuOnly.
  assert.equal((await connect('nesvor', { simulated: true, runner: 'simulate' })).cpuOnly, false);
  assert.equal((await connect('nesvor', { runner: 'slurm' })).cpuOnly, false);

  // Older servers do not send `cpu`, so missing GPU keeps the existing repair warning.
  const older = await connect('nesvor', { cpu: undefined });
  assert.equal(older.cpuOnly, false);
  assert.equal(older.missingGpu, true);
  assert.equal(older.message.className, 'nd-message warning');
  assert.match(older.message.textContent, /no GPU visible\. These jobs normally need an NVIDIA GPU/);
});

test('the GPU shown is the one of the tool, which can differ from the one of the server', async () => {
  const window = setup();
  const name = 'NVIDIA A100';
  const connect = async (tool, histo2mriGpu, nesvorGpu) => {
    const { createClient } = fakeClient({
      service: 'neurodesk-compute',
      tools: [
        { id: 'nesvor', version: '0.5.0', gpuRequired: true, gpuOptional: false, gpu: nesvorGpu },
        { id: 'histo2mri', version: '0.2.0', gpuRequired: false, gpuOptional: true, gpu: histo2mriGpu },
        { id: 'sct', version: '7.3', gpuRequired: false, gpuOptional: false },
        { id: 'sct-of-an-older-server', version: '7.3', gpuRequired: false },
      ],
      runner: 'docker',
      gpu: { available: true, name },
    });
    const panel = createComputeConnection({ storageKey: Math.random().toString(36), autodetect: false, createClient, tool }, window.document);
    window.document.body.append(panel);
    panel.address = 'https://compute.example:8765';
    panel.token = 'code';
    await panel.connect();
    return panel;
  };
  const works = { available: true, name };
  const refused = { available: false, name };
  assert.match((await connect('histo2mri', refused, works)).message.textContent, /docker, cannot use NVIDIA A100, runs on the CPU$/);
  const nesvor = await connect('nesvor', refused, works);
  assert.match(nesvor.message.textContent, /docker, NVIDIA A100$/);
  assert.equal(nesvor.missingGpu, false);
  const without = await connect('nesvor', works, refused);
  assert.equal(without.missingGpu, true);
  assert.match(without.message.textContent, /docker, cannot use NVIDIA A100\. These jobs normally need an NVIDIA GPU/);
  assert.match((await connect('histo2mri')).message.textContent, /docker, NVIDIA A100$/, 'an older server reports one GPU for all tools');
  assert.match((await connect('sct')).message.textContent, /docker, no GPU needed$/);
  assert.match((await connect('sct-of-an-older-server')).message.textContent, /docker, NVIDIA A100$/);
});

test('a connection that starts no jobs says nothing about tools, jobs, simulated results or GPU in any state', async () => {
  const window = setup();
  // As the server lists them: NeSVoR, which needs a GPU, comes first.
  const realInfo = { service: 'neurodesk-compute', tools: [{ id: 'nesvor', version: '0.5.0', gpuRequired: true }], runner: 'docker', gpu: { available: false, name: null } };
  const simulatedInfo = { service: 'neurodesk-compute', simulated: true, tools: [{ id: 'nesvor', version: '0.5.0', gpuRequired: true }], runner: 'simulate', gpu: { available: false, name: null } };
  let mode = 'real';
  const createClient = options => ({
    baseUrl: options.baseUrl,
    token: options.token || '',
    async pair(code) {
      if (mode === 'wrong-code') throw Object.assign(new Error('Unauthorized'), { status: 401 });
      if (mode === 'offline') throw new TypeError('Failed to fetch');
      this.token = `tok-${code || 'empty'}`;
    },
    async disconnect() {},
    async info() {
      if (mode === 'offline') throw new TypeError('Failed to fetch');
      if (mode === 'anonymous') return { service: 'neurodesk-compute' };
      return mode === 'simulated' ? simulatedInfo : realInfo;
    },
  });
  const panel = createComputeConnection({ storageKey: 'pacs', autodetect: false, jobs: false, createClient }, window.document);
  window.document.body.append(panel);
  // Not connected (idle)
  assert.equal(panel.state, 'idle');
  assert.doesNotMatch(panel.message.textContent, /Processing runs|GPU|tool|job/i);
  // Wrong pairing code
  panel.address = 'https://gateway.example:8765';
  panel.token = 'wrong';
  mode = 'wrong-code';
  await panel.connect();
  assert.equal(panel.state, 'error');
  assert.match(panel.message.textContent, /rejected the pairing code/);
  assert.doesNotMatch(panel.message.textContent, /Processing|GPU|tool|job/i);
  // Connected to a real server
  mode = 'real';
  panel.token = 'code';
  await panel.connect();
  assert.equal(panel.state, 'connected');
  assert.equal(panel.missingGpu, false);
  assert.equal(panel.message.className, 'nd-message success');
  assert.equal(panel.message.textContent, 'Connected to gateway.example:8765');
  // Reload with a saved paired session
  panel.remove();
  const reloaded = createComputeConnection({ storageKey: 'pacs', autodetect: false, jobs: false, createClient }, window.document);
  window.document.body.append(reloaded);
  assert.match(reloaded.message.textContent, /paired session is available/i);
  assert.doesNotMatch(reloaded.message.textContent, /recover its jobs|Processing|GPU|tool/i);
  // Connected to a simulated gateway (compute runner is unused for PACS)
  mode = 'simulated';
  await reloaded.connect();
  assert.equal(reloaded.state, 'connected');
  assert.equal(reloaded.missingGpu, false);
  assert.equal(reloaded.message.className, 'nd-message success');
  assert.equal(reloaded.message.textContent, 'Connected to gateway.example:8765');
  assert.doesNotMatch(reloaded.message.textContent, /Simulated|placeholder|GPU|tool/i);
  // Disconnected
  await reloaded.disconnect();
  assert.equal(reloaded.state, 'idle');
  assert.doesNotMatch(reloaded.message.textContent, /Processing runs|GPU|tool|job/i);
  // Connection lost / unreachable
  mode = 'offline';
  reloaded.token = 'code';
  await reloaded.connect();
  assert.equal(reloaded.state, 'error');
  assert.match(reloaded.message.textContent, /Could not reach gateway\.example:8765/);
  assert.doesNotMatch(reloaded.message.textContent, /Download and set up compute server|GPU|tool|job/i);

  // Reconfiguring jobs on a clean idle panel updates its default message, but never overwrites a disconnect warning.
  const toggle = createComputeConnection({ storageKey: 'pacs-toggle', autodetect: false, createClient: options => ({
    baseUrl: options.baseUrl,
    token: options.token || '',
    async pair() { this.token = 'tok'; },
    async info() { return realInfo; },
    async disconnect() { throw new Error('revocation timed out'); },
  }) }, window.document);
  window.document.body.append(toggle);
  assert.match(toggle.message.textContent, /Processing runs/);
  toggle.configure({ jobs: false });
  assert.equal(toggle.message.textContent, 'Not connected. Start a PACS gateway, then enter its address and pairing code.');
  assert.ok(toggle.message.textContent.length <= 90, 'gateway idle message stays within 90 characters');
  toggle.address = 'https://gateway.example:8765';
  toggle.token = 'code';
  await toggle.connect();
  await toggle.disconnect();
  assert.equal(toggle.state, 'idle');
  assert.equal(toggle.message.className, 'nd-message warning');
  assert.match(toggle.message.textContent, /revocation timed out/);
  toggle.configure({ jobs: false });
  assert.equal(toggle.message.className, 'nd-message warning');
  assert.match(toggle.message.textContent, /revocation timed out/);
});

test('an expired pairing asks for the code again', async () => {
  const window = setup();
  const info = { service: 'neurodesk-compute' };
  const panel = createComputeConnection({ storageKey: 'expired', autodetect: false, createClient: fakeClient(info).createClient }, window.document);
  window.sessionStorage.setItem('expired.session.https://compute.example:8765', 'old');
  window.document.body.append(panel);
  panel.address = 'https://compute.example:8765';
  await panel.connect();
  assert.equal(panel.state, 'error');
  assert.match(panel.message.textContent, /no longer paired.*Enter the pairing code/);
  assert.equal(window.sessionStorage.length, 0);
});

test('network failures are explained from the two origins', async () => {
  const window = setup('https://webapps.neurodesk.org/nesvor/');
  const failing = fakeClient(null, { reject: new TypeError('Failed to fetch') });
  const panel = createComputeConnection({ storageKey: 'c', autodetect: false, createClient: failing.createClient }, window.document);
  window.document.body.append(panel);
  panel.address = 'http://192.168.1.20:8765';
  await panel.connect();
  assert.equal(panel.state, 'error');
  assert.match(panel.message.textContent, /HTTPS/);
  panel.address = 'https://192.168.1.20:8765';
  await panel.connect();
  assert.match(panel.message.textContent, /check and accept it first: “Download and set up compute server” shows how\. Clinical use/);
  const gateway = createComputeConnection({ storageKey: 'c-pacs', autodetect: false, jobs: false, setupSteps: 'Set up PACS gateway', createClient: failing.createClient }, window.document);
  window.document.body.append(gateway);
  gateway.address = 'https://192.168.1.20:8765';
  await gateway.connect();
  assert.match(gateway.message.textContent, /check and accept it first: “Set up PACS gateway” shows how\. Clinical use/);
  assert.doesNotMatch(gateway.message.textContent, /Download and set up compute server/);
});

test('a token in the page URL is discarded and removed from the address bar', async () => {
  const window = setup('http://192.168.1.20:8765/?token=abc123&x=1#top');
  const detected = fakeClient({ service: 'neurodesk-compute' });
  const panel = createComputeConnection({ storageKey: 'd', createClient: detected.createClient }, window.document);
  window.document.body.append(panel);
  await tick();
  assert.equal(panel.token, '');
  assert.equal(panel.address, 'http://192.168.1.20:8765');
  assert.equal(window.location.search, '?x=1');
  assert.equal(window.location.hash, '#top');
  assert.deepEqual(JSON.parse(window.localStorage.getItem('d')), { address: 'http://192.168.1.20:8765' });
});

test('a page served by a compute server adopts its own origin', async () => {
  const window = setup('http://192.168.1.20:8765/nesvor/');
  const detected = fakeClient({ service: 'neurodesk-compute' });
  const panel = createComputeConnection({ storageKey: 'e', createClient: detected.createClient }, window.document);
  window.document.body.append(panel);
  await tick();
  assert.equal(panel.address, 'http://192.168.1.20:8765');
  assert.equal(detected.calls[0].baseUrl, 'http://192.168.1.20:8765');
  assert.match(panel.message.textContent, /served by a compute server/);
  const hosted = setup('https://webapps.neurodesk.org/nesvor/');
  const probe = fakeClient({ service: 'other' });
  const other = createComputeConnection({ storageKey: 'f', createClient: probe.createClient }, hosted.document);
  hosted.document.body.append(other);
  await tick();
  assert.equal(other.address, '');
});

test('a page served by a compute server keeps the address of another server saved earlier', async () => {
  const window = setup('https://192.168.1.20:8765/nesvor/');
  window.localStorage.setItem('own', JSON.stringify({ address: 'https://192.168.1.30:8765' }));
  const { createClient, calls } = fakeClient({ service: 'neurodesk-compute' });
  const panel = createComputeConnection({ storageKey: 'own', createClient }, window.document);
  window.document.body.append(panel);
  await tick();
  // The Standalone dialog therefore names the address to expect (test/standalone.test.mjs).
  assert.equal(panel.address, 'https://192.168.1.30:8765');
  assert.equal(calls.length, 0);
});

test('saved connections are restored and disabled panels stay inert', async () => {
  const window = setup();
  window.localStorage.setItem('g', JSON.stringify({ address: 'https://a:8765', token: 'x' }));
  const panel = createComputeConnection({ storageKey: 'g', autodetect: false, disabled: true }, window.document);
  window.document.body.append(panel);
  await tick();
  assert.equal(panel.address, 'https://a:8765');
  assert.equal(panel.token, '');
  assert.equal(JSON.parse(window.localStorage.getItem('g')).token, undefined);
  assert.equal(panel.addressInput.disabled, true);
  assert.equal(panel.querySelector('.nd-row button').disabled, true);
  panel.setDisabled(false);
  assert.equal(panel.addressInput.disabled, false);
});

test('reload reuses a tab credential and disconnect removes it', async () => {
  const window = setup();
  let pairings = 0;
  let revoked = false;
  const createClient = options => ({
    baseUrl: options.baseUrl,
    token: options.token || '',
    async pair() { pairings += 1; this.token = 'tab-secret'; },
    async info() { return { service: 'neurodesk-compute', tools: [], gpu: {} }; },
    async disconnect() { revoked = true; },
  });
  const first = createComputeConnection({ storageKey: 'reload', autodetect: false, createClient }, window.document);
  window.document.body.append(first);
  first.address = 'https://clinic:8765';
  first.token = 'install';
  await first.connect();
  first.remove();
  const next = createComputeConnection({ storageKey: 'reload', autodetect: false, createClient }, window.document);
  window.document.body.append(next);
  await next.connect();
  assert.equal(pairings, 1);
  assert.equal(next.client.token, 'tab-secret');
  assert.equal(window.localStorage.getItem('reload').includes('secret'), false);
  await next.disconnect();
  assert.equal(window.sessionStorage.length, 0);
  assert.equal(revoked, true);
});

test('the tool option describes the requested tool in a multi-tool server', async () => {
  const window = setup();
  const { createClient } = fakeClient({ service: 'neurodesk-compute', tools: [{ id: 'nesvor', version: '0.5.0' }, { id: 'sct', version: '7.3' }], runner: 'docker' });
  const panel = createComputeConnection({ tool: 'sct', autodetect: false, createClient }, window.document);
  window.document.body.append(panel);
  assert.match(panel.message.textContent, /Processing runs/);
  panel.address = 'https://compute.example';
  panel.token = 'code';
  await panel.connect();
  assert.match(panel.message.textContent, /sct 7\.3/);
  assert.doesNotMatch(panel.message.textContent, /nesvor/);
});

test('isServedByComputeServer detects the packager marker and root-served pages without probing catalogue subpaths', async () => {
  assert.equal(isServedByComputeServer(null), false);

  const hosted = setup('https://microscopyapps.sciget.org/histo2mri/');
  assert.equal(isServedByComputeServer(hosted.document), false);
  const hostedProbe = fakeClient({ service: 'neurodesk-compute' });
  const hostedPanel = createComputeConnection({
    storageKey: 'hosted-histo',
    autodetect: isServedByComputeServer(hosted.document),
    createClient: hostedProbe.createClient,
  }, hosted.document);
  hosted.document.body.append(hostedPanel);
  await tick();
  assert.equal(hostedProbe.calls.length, 0);
  assert.equal(hostedPanel.address, '');
  hosted.close();

  const marked = new JSDOM(
    '<!doctype html><head><meta name="neurodesk-compute" content="same-origin"></head><body></body>',
    { url: 'https://compute.example:8765/histo2mri/', pretendToBeVisual: true },
  ).window;
  defineComputeConnection(marked);
  assert.equal(isServedByComputeServer(marked.document), true);
  const markedProbe = fakeClient({ service: 'neurodesk-compute' });
  const markedPanel = createComputeConnection({
    storageKey: 'marked-histo',
    autodetect: isServedByComputeServer(marked.document),
    createClient: markedProbe.createClient,
  }, marked.document);
  marked.document.body.append(markedPanel);
  await tick();
  assert.equal(markedProbe.calls.length, 1);
  assert.equal(markedPanel.address, 'https://compute.example:8765');
  assert.equal(markedPanel.token, '');
  assert.match(markedPanel.message.textContent, /served by a compute server/);
  marked.close();

  const rootServed = setup('https://compute.example:8765/');
  assert.equal(isServedByComputeServer(rootServed.document), true);
  rootServed.close();

  const rootIndex = setup('http://127.0.0.1:8765/index.html');
  assert.equal(isServedByComputeServer(rootIndex.document), true);
  rootIndex.close();

  const filePage = setup('file:///index.html');
  assert.equal(isServedByComputeServer(filePage.document), false);
  filePage.close();
});

test('slow same-origin autodetection does not overwrite user input, pairing code, active or finished connections, saved addresses, or disconnected panels', async () => {
  const origin = 'https://same-origin.example:8765';
  const other = 'https://other-server.example:8765';
  const readyInfo = { service: 'neurodesk-compute', tools: [{ id: 'histo2mri', version: '0.2.0' }], runner: 'docker', gpu: { available: true, name: 'L4' } };

  function startSlowDetect(storageKey, { savedAddress = '', onOther } = {}) {
    const window = setup(`${origin}/`);
    if (savedAddress) window.localStorage.setItem(storageKey, JSON.stringify({ address: savedAddress }));
    let resolveDetect;
    let detectSignal = null;
    const detectCalls = [];
    const createClient = options => {
      if (options.baseUrl === origin) {
        detectCalls.push(options);
        return {
          baseUrl: options.baseUrl,
          async info({ signal } = {}) {
            detectSignal = signal ?? null;
            return await new Promise(resolve => { resolveDetect = resolve; });
          },
        };
      }
      return onOther ? onOther(options) : {
        baseUrl: options.baseUrl,
        token: options.token || '',
        async pair(code) { this.token = `tok-${code}`; },
        async disconnect() {},
        async info() { return readyInfo; },
      };
    };
    const panel = createComputeConnection({ storageKey, createClient }, window.document);
    window.document.body.append(panel);
    return {
      window,
      panel,
      detectCalls,
      detectSignal: () => detectSignal,
      finishDetect: () => resolveDetect?.({ service: 'neurodesk-compute' }),
    };
  }

  // 1. User types another address and pairing code before the slow probe resolves.
  {
    const { window, panel, detectSignal, finishDetect } = startSlowDetect('slow-typed');
    assert.ok(detectSignal());
    panel.addressInput.value = other;
    panel.addressInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    panel.tokenInput.value = 'other-pair-code';
    panel.tokenInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(detectSignal().aborted, true);
    finishDetect();
    await tick();
    assert.equal(panel.address, other);
    assert.equal(panel.token, 'other-pair-code');
    assert.equal(JSON.parse(window.localStorage.getItem('slow-typed')).address, '');
    assert.doesNotMatch(panel.message.textContent, /served by a compute server/);
    window.close();
  }

  // 2. User types only a pairing code (address still empty) before the slow probe resolves.
  {
    const { window, panel, detectSignal, finishDetect } = startSlowDetect('slow-token-only');
    panel.tokenInput.value = 'my-secret-code';
    panel.tokenInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(detectSignal().aborted, true);
    finishDetect();
    await tick();
    assert.equal(panel.address, '');
    assert.equal(panel.token, 'my-secret-code');
    assert.equal(JSON.parse(window.localStorage.getItem('slow-token-only')).address, '');
    assert.doesNotMatch(panel.message.textContent, /served by a compute server/);
    window.close();
  }

  // 3. User starts connecting to another server while the slow probe is in flight.
  {
    let releaseConnect;
    const { window, panel, finishDetect } = startSlowDetect('slow-connecting', {
      onOther: options => ({
        baseUrl: options.baseUrl,
        token: options.token || '',
        async pair(code) { this.token = `tok-${code}`; },
        async disconnect() {},
        async info() { return await new Promise(resolve => { releaseConnect = () => resolve(readyInfo); }); },
      }),
    });
    panel.address = other;
    panel.token = 'code-1';
    const pendingConnect = panel.connect();
    assert.equal(panel.state, 'connecting');
    finishDetect();
    await tick();
    assert.equal(panel.address, other);
    assert.equal(panel.state, 'connecting');
    releaseConnect();
    await pendingConnect;
    assert.equal(panel.state, 'connected');
    assert.equal(panel.address, other);
    assert.equal(panel.client?.baseUrl, other);
    assert.equal(JSON.parse(window.localStorage.getItem('slow-connecting')).address, other);
    window.close();
  }

  // 4. User finishes connecting to another server before the slow probe resolves.
  {
    const { window, panel, finishDetect } = startSlowDetect('slow-connected');
    panel.address = other;
    panel.token = 'code-2';
    await panel.connect();
    assert.equal(panel.state, 'connected');
    finishDetect();
    await tick();
    assert.equal(panel.state, 'connected');
    assert.equal(panel.address, other);
    assert.equal(panel.client?.baseUrl, other);
    assert.equal(JSON.parse(window.localStorage.getItem('slow-connected')).address, other);
    assert.match(panel.message.textContent, /Connected to other-server\.example:8765/);
    window.close();
  }

  // 5. User connects to another server and disconnects before the slow probe resolves.
  {
    const { window, panel, finishDetect } = startSlowDetect('slow-disconnected');
    panel.address = other;
    panel.token = 'code-3';
    await panel.connect();
    await panel.disconnect();
    panel.addressInput.value = '';
    finishDetect();
    await tick();
    assert.equal(panel.state, 'idle');
    assert.equal(panel.address, '');
    assert.doesNotMatch(panel.message.textContent, /served by a compute server/);
    window.close();
  }

  // 6. Element is disconnected from the page before the slow probe resolves.
  {
    const { window, panel, detectSignal, finishDetect } = startSlowDetect('slow-removed');
    panel.remove();
    assert.equal(detectSignal().aborted, true);
    finishDetect();
    await tick();
    assert.equal(panel.address, '');
    assert.equal(JSON.parse(window.localStorage.getItem('slow-removed')).address, '');
    window.close();
  }

  // 7. Restored saved address blocks autodetection even if detect() is called after clearing.
  {
    const { window, panel, detectCalls } = startSlowDetect('slow-saved', { savedAddress: other });
    assert.equal(panel.address, other);
    assert.equal(detectCalls.length, 0);
    panel.addressInput.value = '';
    const adopted = await panel.detect();
    assert.equal(adopted, false);
    assert.equal(panel.address, '');
    assert.equal(detectCalls.length, 0);
    window.close();
  }
});
