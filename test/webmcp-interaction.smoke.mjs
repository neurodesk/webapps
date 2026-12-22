#!/usr/bin/env node
// Whatever an app does with a control, the person using it never goes unseen by the agent's tools. For
// every app of the built site (dist/), in Chromium with Chrome's own WebMCP: the agent holds a file, the
// person performs one trusted action, and with no Allow given the agent must not get the held file
// back: the examination is either ended or touched, and after a touch the agent's next run asks the
// person first, naming the held files (the test declines). The expectation does not come from the
// tools' own predicate: whatever the action changes in the page, the outcome must be one of those two.
// An end only spares the person the dialog; an app that does not report a removal leaves a touch.
//
// The actions: a pick in each classified file and folder input, a click on each remove or clear button,
// a change of value in each visible select (to another option, by keyboard), and a click on each
// visible checkbox, text field and canvas, at most WEBMCP_INTERACTION_MAX per app (40;
// the report gives how many were found). They are listed once the app is ready: its tools registered,
// its example selectors filled and enabled, no run going, and its page quiet. An action that could not be performed, an app where
// none was, and an app with no file role (the agent holds no file there) fail unless
// test/webmcp-interaction-skips.json names them with the reason.
//
//   pnpm build && node test/webmcp-interaction.smoke.mjs
//   SMOKE_APPS=qsmbly,dcm2niix WEBMCP_REPORT=interaction.json node test/webmcp-interaction.smoke.mjs
//   SMOKE_APPS=vesselboost WEBMCP_HOLD_DELAY_MS=200 node test/webmcp-interaction.smoke.mjs   (a slow agent)
//   SMOKE_APPS=browserqc WEBMCP_EXAMPLE_DELAY_MS=20000 node test/webmcp-interaction.smoke.mjs   (a slow network)
//   WEBMCP_INTERACTION_WORKERS=1 node test/webmcp-interaction.smoke.mjs   (serial run)
//   WEBMCP_INTERACTION_SHARD=1/4 node test/webmcp-interaction.smoke.mjs   (or --shard 1/4)
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { parseShardSpec, requireChecked, shardApps, smokeApps } from '../scripts/lib/smoke-apps.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';
import { syntheticNifti } from '../test-utils/nifti-fixture.mjs';

const GPU_ARGS = process.platform === 'linux' ? ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--disable-vulkan-surface'] : [];
const FEATURES = `--enable-features=${[...(process.platform === 'linux' ? ['Vulkan'] : []), 'WebMCPTesting'].join(',')}`;
const REMOVERS = /remove|clear|delete|reset|discard|^\s*[×✕]\s*$/i;
const APP_SECONDS = Number(process.env.WEBMCP_APP_SECONDS ?? 600);
const MAX_ACTIONS = Number(process.env.WEBMCP_INTERACTION_MAX ?? 40);
// The longest the work one action starts (an example download, a reported removal) may take.
const AFTER_ACTION_SECONDS = Number(process.env.WEBMCP_AFTER_ACTION_SECONDS ?? 120);
// dicompare, a copy of an upstream app, opens on its own home route; its workspace is one link away.
const WORKSPACE_LINKS = { dicompare: 'Open Workspace' };
const WORKSPACE = ':not(#neurodeskAgentPrompt *):not(.nd-app-bar *):not(.nd-app-utility-bar *):not(dialog.nd-app-dialog *)';
const PROMPT = 'dialog#neurodeskAgentPrompt';

function parseWorkers() {
  const raw = process.env.WEBMCP_INTERACTION_WORKERS;
  if (raw === undefined || raw === '') return Math.min(4, Math.max(1, availableParallelism()));
  const value = Number(raw);
  assert.ok(Number.isInteger(value) && value >= 1, `WEBMCP_INTERACTION_WORKERS must be a positive integer, got ${JSON.stringify(raw)}`);
  return value;
}

function parseShardArg(argv) {
  const index = argv.indexOf('--shard');
  if (index >= 0) {
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error('--shard requires a <index>/<total> value');
    return parseShardSpec(value);
  }
  return parseShardSpec(process.env.WEBMCP_INTERACTION_SHARD);
}

// Per app, the actions expected not to be performed ("<kind> <name>": reason), or "*" for an app where
// no action can be checked.
const SKIPS = JSON.parse(await readFile(new URL('./webmcp-interaction-skips.json', import.meta.url), 'utf8'));
const registry = await loadAppsRegistry();
for (const id of Object.keys(SKIPS)) assert.ok(registry.apps.some(app => app.id === id), `webmcp-interaction-skips.json names ${id}, which the registry does not have`);
const shardSpec = parseShardArg(process.argv.slice(2));
const resolved = smokeApps(registry.apps);
const apps = shardApps(resolved.apps, shardSpec);
const selection = { ...resolved, apps };
const workerCount = Math.min(parseWorkers(), Math.max(1, apps.length));
const scratch = await mkdtemp(join(tmpdir(), 'webmcp-interaction-'));
const scanPath = join(scratch, 'person-scan.nii.gz');
await writeFile(scanPath, syntheticNifti({ dims: [8, 8, 8] }));
const folder = join(scratch, 'person-folder');
await mkdir(folder);
await writeFile(join(folder, 'slice.nii.gz'), syntheticNifti({ dims: [8, 8, 8] }));

const { origin, close } = await serveSite(join(repoRoot, 'dist'));
const report = new Array(apps.length);
const CHECKED = new Set(['touched', 'ended']);

async function tools(page) {
  const deadline = Date.now() + 90000;
  while (!(await page.evaluate(async () => Boolean(document.modelContext) && (await document.modelContext.getTools()).some(tool => tool.name === 'app_describe')))) {
    if (Date.now() > deadline) throw new Error('the tools did not register');
    await page.waitForTimeout(250);
  }
}

// The app is ready to be listed, or done with the work an action started: its example selectors hold
// their examples, are enabled (an app disables them while it loads or works) and load no example, no
// run shows a cancel × in the status bar, and nothing has changed in the page for a second. Returns
// what did not settle, if anything, for the report.
function ready(page, seconds = 60) {
  return page.evaluate(seconds => new Promise(resolve => {
    const deadline = Date.now() + seconds * 1000;
    let quietSince = Date.now();
    const observer = new MutationObserver(() => { quietSince = Date.now(); });
    observer.observe(document, { subtree: true, childList: true, attributes: true });
    const poll = () => {
      const selectors = [...document.querySelectorAll('nd-example-selector')].filter(selector => selector.isConnected && !selector.closest('#neurodeskAgentPrompt'));
      const empty = selectors.filter(selector => !selector.examples?.length && !selector.hasAttribute('data-upload-only'));
      const disabled = selectors.filter(selector => selector.disabled);
      const loading = selectors.filter(selector => selector.dataset.exampleState === 'loading');
      const busy = [...document.querySelectorAll('footer#status button')].some(button => button.checkVisibility?.() && !button.disabled);
      const settled = !empty.length && !disabled.length && !loading.length && !busy && Date.now() - quietSince >= 1000;
      if (settled || Date.now() > deadline) {
        observer.disconnect();
        resolve(settled ? null : `not settled after ${seconds} s (${empty.length} example selector(s) without examples, ${disabled.length} disabled, ${loading.length} loading${busy ? ', a run going' : ''})`);
      } else setTimeout(poll, 100);
    };
    poll();
  }), seconds);
}

const call = (page, name, input = {}) => page.evaluate(async ([name, input]) => {
  const tool = (await document.modelContext.getTools()).find(candidate => candidate.name === name);
  return JSON.parse(await document.modelContext.executeTool(tool, input));
}, [name, input]);

// The agent asks for a file and the test answers inside the agent's own dialog, which is not the workspace.
async function hold(page, target) {
  // An app may still be answering the last action and end the examination while the agent asks; ask again then.
  for (let attempt = 0; ; attempt += 1) {
    const refused = await holdOnce(page, target);
    if (!refused || attempt === 2 || !refused.includes('EXAMINATION_CHANGED')) return refused;
    await ready(page, 10);
  }
}

// WEBMCP_HOLD_DELAY_MS delays each request, as a slow agent would, to show the answer goes to its own dialog.
const HOLD_DELAY_MS = Number(process.env.WEBMCP_HOLD_DELAY_MS ?? 0);
// WEBMCP_EXAMPLE_DELAY_MS holds each example download that long, as a slow network does.
const EXAMPLE_DELAY_MS = Number(process.env.WEBMCP_EXAMPLE_DELAY_MS ?? 0);

async function holdOnce(page, { role, count }) {
  await page.evaluate(([role, delay]) => {
    globalThis.interactionHold = new Promise(resolve => { setTimeout(resolve, delay); })
      .then(() => document.modelContext.getTools())
      .then(tools => document.modelContext.executeTool(tools.find(tool => tool.name === 'inputs_request_files'), { role }));
  }, [role, HOLD_DELAY_MS]);
  // The dialog element stays in the page once closed, with the last request's field in it: answer only an open one.
  const field = page.locator(`${PROMPT}[open] input[type="file"]`).first();
  await field.waitFor({ state: 'attached', timeout: 10000 });
  await field.setInputFiles(Array.from({ length: count }, (_, index) => ({ name: `agent-held-${index + 1}.nii.gz`, mimeType: 'application/gzip', buffer: syntheticNifti({ dims: [8, 8, 8] }) })));
  const held = await page.evaluate(() => Promise.race([globalThis.interactionHold, new Promise(resolve => { setTimeout(() => resolve('{"pending":true}'), 10000); })]));
  if (JSON.parse(held).files) return null;
  // Leave no dialog open behind a request that did not finish, or the next one queues behind it.
  await page.locator(PROMPT).getByRole('button', { name: 'Decline' }).click({ timeout: 2000 }).catch(() => {});
  return held;
}

// The files the page holds, read from the page and not from the tools: the distinct names of files the
// test gave it in the workspace's text, shown or collapsed, and in its classified inputs. The status bar
// and the technical console are left out: they narrate what happened, not what is loaded.
const SHOWN_FILES = /\b(?:loaded-\d+|person-scan|slice)\.nii\.gz\b/g;
const NARRATION = 'footer#status, nd-console, .nd-console-container, .console-container, #neurodeskAgentPrompt, .nd-app-bar, .nd-app-utility-bar, dialog.nd-app-dialog';
function shownFiles(page) {
  return page.evaluate(([workspace, pattern, narration]) => {
    const names = new Set();
    const scan = root => {
      for (const node of root.querySelectorAll(`*${workspace}`)) {
        if (node.closest(narration)) continue;
        for (const child of node.childNodes) if (child.nodeType === 3) for (const name of child.textContent.match(new RegExp(pattern, 'g')) ?? []) names.add(name);
        if (node.matches('input[type="file"][data-neurodesk-input]')) for (const file of node.files ?? []) names.add(`input ${node.id}: ${file.name}`);
        if (node.shadowRoot) scan(node.shadowRoot);
      }
    };
    scan(document);
    return [...names].sort().join('|');
  }, [WORKSPACE, SHOWN_FILES.source, NARRATION]);
}

// The files the page holds once they stop changing (2 s unchanged, at most 20 s): an app finishes
// answering an earlier action in its own time, and that must not count against the next one.
// These snapshots feed the diagnostic `shown`/`replaced` report fields (never the pass/fail verdict).
// When reuse is true and a live read matches a prior snapshot that already stayed unchanged for 2 s,
// skip re-waiting; any change falls back to the full 2 s settle loop.
async function settledFiles(page, { reuse = false } = {}) {
  const first = await shownFiles(page);
  if (reuse && page.settledSnapshot !== null && first === page.settledSnapshot) {
    return first;
  }
  let last = first;
  let since = Date.now();
  const deadline = since + 20000;
  while (Date.now() - since < 2000 && Date.now() < deadline) {
    await page.waitForTimeout(250);
    const now = await shownFiles(page);
    if (now !== last) {
      last = now;
      since = Date.now();
    }
  }
  page.settledSnapshot = Date.now() - since >= 2000 ? last : null;
  return last;
}

// Actions the person can take; each element is marked so the action finds it again.
async function actions(page) {
  return page.evaluate(([workspace, removers]) => {
    const visible = element => element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false && element.getBoundingClientRect().width > 0;
    const list = [];
    const mark = (element, action) => {
      element.dataset.interactionTarget = String(list.length);
      list.push({ ...action, selector: `[data-interaction-target="${list.length}"]` });
    };
    const named = (element, kind) => element.id || element.getAttribute('aria-label') || element.name || `${kind} ${list.length + 1}`;
    for (const input of document.querySelectorAll(`input[type="file"][data-neurodesk-input]${workspace}`)) {
      if (input.id !== 'neurodesk-input-transfer') mark(input, { kind: input.hasAttribute('webkitdirectory') ? 'folder input' : 'file input', name: named(input, 'file input'), directory: input.hasAttribute('webkitdirectory') });
    }
    const pattern = new RegExp(removers.slice(1, removers.lastIndexOf('/')), removers.slice(removers.lastIndexOf('/') + 1));
    // The status bar's × cancels a run; it removes no input.
    for (const button of document.querySelectorAll(`button${workspace}:not(footer#status button)`)) {
      const name = (button.getAttribute('aria-label') || button.title || button.textContent).trim();
      if (visible(button) && !button.disabled && pattern.test(name)) mark(button, { kind: 'remove or clear button', name });
    }
    for (const [kind, selector] of [['select', `select${workspace}`], ['checkbox', `input[type="checkbox"]${workspace}`], ['text field', `input[type="text"]${workspace}, input[type="number"]${workspace}, textarea${workspace}`], ['viewer canvas', `canvas${workspace}`]]) {
      for (const element of document.querySelectorAll(selector)) {
        // A select with one option offers no change to make.
        if (kind === 'select' && [...element.options].filter(option => !option.disabled).length < 2) continue;
        if (visible(element) && !element.disabled) mark(element, { kind, name: named(element, kind) });
      }
    }
    return list;
  }, [WORKSPACE, String(REMOVERS)]);
}

// Whether the control is the topmost element at its centre, where a person's click lands;
// returns true immediately if the marked node was detached, since it cannot reappear.
const onTopOrGone = selector => {
  const element = document.querySelector(selector);
  if (!element) return true;
  element.scrollIntoView({ block: 'center' });
  const box = element.getBoundingClientRect();
  const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  return box.width > 0 && (top === element || element.contains(top));
};

async function perform(context, page, action) {
  const isPresent = () => page.evaluate(selector => Boolean(document.querySelector(selector)), action.selector);
  if (!await isPresent()) throw new Error('element is absent');
  const locator = page.locator(action.selector);
  // A busy app may cover its controls for a while after the previous action; wait for it, not a fixed time.
  if (!action.kind.endsWith('input')) {
    await page.waitForFunction(onTopOrGone, action.selector, { timeout: 20000, polling: 250 }).catch(() => {});
    if (!await isPresent()) throw new Error('element is absent');
  }
  if (action.kind.endsWith('input')) {
    const cdp = await context.newCDPSession(page);
    try {
      const { result } = await cdp.send('Runtime.evaluate', { expression: `document.querySelector('${action.selector}')` });
      if (!result.objectId) throw new Error('element is absent');
      await cdp.send('DOM.setFileInputFiles', { objectId: result.objectId, files: [action.directory ? folder : scanPath] });
    } finally {
      await cdp.detach().catch(() => {});
    }
  } else if (action.kind === 'select') {
    // A trusted change of value: focus the closed select and step to the next option, or the previous one at the end.
    // An app may answer the change by resetting the select, so the change event, not the value, says it changed.
    await locator.evaluate(select => {
      select.dataset.interactionChanged = '';
      select.addEventListener('change', () => { select.dataset.interactionChanged = 'yes'; }, { once: true });
    }, undefined, { timeout: 5000 });
    const changed = () => locator.evaluate(select => select.dataset.interactionChanged === 'yes', undefined, { timeout: 5000 });
    await locator.focus({ timeout: 5000 });
    await page.keyboard.press('ArrowDown');
    if (!await changed()) await page.keyboard.press('ArrowUp');
    if (!await changed()) throw new Error('the select has no other option to choose');
  } else if (action.kind === 'text field') {
    await locator.click({ timeout: 5000 });
    await page.keyboard.type('1');
  } else {
    await locator.click({ timeout: 5000 });
  }
}

async function openPage(context, app) {
  const page = await context.newPage();
  page.settledSnapshot = null;
  await page.goto(`${origin}/${app.path}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await tools(page);
  if (WORKSPACE_LINKS[app.id]) await page.getByRole('link', { name: WORKSPACE_LINKS[app.id] }).click();
  return page;
}

// Seed file inputs so the app renders remove and clear buttons that appear only for a loaded list.
async function seedPage(page) {
  const fileInputs = page.locator(`input[type="file"][data-neurodesk-input]${WORKSPACE}:not(#neurodesk-input-transfer):not([webkitdirectory])`);
  for (let index = 0; index < await fileInputs.count(); index += 1) {
    await fileInputs.nth(index).setInputFiles({ name: `loaded-${index + 1}.nii.gz`, mimeType: 'application/gzip', buffer: syntheticNifti({ dims: [8, 8, 8] }) }).catch(() => {});
  }
  page.unsettled = await ready(page);
  return page;
}

// The app as the person finds it with files loaded: loaded files bring up the remove and clear buttons
// an app shows only for a loaded list.
async function prepare(context, app) {
  return seedPage(await openPage(context, app));
}

// The parameters a run tool needs to pass its own input check; the run never starts, since the test
// declines the dialog that comes first.
function sampleValue(field) {
  if (field.default !== undefined) return field.default;
  if (field.enum) return field.enum[0];
  if (field.type === 'boolean') return false;
  if (field.type === 'number' || field.type === 'integer') return field.minimum ?? 0;
  if (field.type === 'array') {
    const count = field.minimum ?? 0;
    return Array.from({ length: count }, () => sampleValue(field.items ?? { type: 'string' }));
  }
  return 'x';
}

function runInput(operation) {
  const parameters = {};
  for (const [name, field] of Object.entries(operation.parameters)) {
    if (!field.required) continue;
    parameters[name] = sampleValue(field);
  }
  const sources = Object.fromEntries(Object.entries(operation.inputs).filter(([, field]) => field.source !== 'files' && field.minimum > 0).map(([role]) => [role, { url: 'https://example.invalid/data' }]));
  return { parameters, ...(Object.keys(sources).length && { inputs: sources }), waitSeconds: 0 };
}

// After a touch the agent's next run asks the person; the test reads the dialog and declines.
async function resumeDeclined(page, run, held) {
  await page.evaluate(([name, input]) => {
    globalThis.interactionResume = document.modelContext.getTools()
      .then(tools => document.modelContext.executeTool(tools.find(tool => tool.name === name), input)).then(JSON.parse);
  }, [run.tool, run.input]);
  const decline = page.locator(PROMPT).getByRole('button', { name: 'Decline' });
  const shown = await decline.waitFor({ timeout: 10000 }).then(() => true, () => false);
  if (!shown) {
    const answer = await page.evaluate(() => Promise.race([globalThis.interactionResume, new Promise(resolve => { setTimeout(() => resolve(null), 2000); })]));
    // The app ended the examination after the touch was read (a late load or reported removal): nothing is left to resume.
    if (!Object.keys((await call(page, 'app_describe')).inputs).length) return 'ended';
    return `no resume dialog: ${JSON.stringify(answer)}`;
  }
  const listed = await page.locator(`${PROMPT} li`).allTextContents();
  await decline.click();
  const answer = await page.evaluate(() => globalThis.interactionResume);
  if (!answer.declined) return `the run did not decline: ${JSON.stringify(answer)}`;
  const missing = held.filter(name => !listed.some(item => item.endsWith(`: ${name}`)));
  return missing.length ? `the dialog did not name ${missing.join(', ')}: ${JSON.stringify(listed)}` : null;
}

// One action on the page as it stands: the agent holds a file, the person acts, the tools answer.
async function attempt(context, page, app, target, run, action, outcome) {
  const startedAt = Date.now();
  const timingMs = {};
  const finish = result => {
    timingMs.total = Date.now() - startedAt;
    outcome.timingMs = timingMs;
    return result;
  };
  let phaseStart = Date.now();
  const refused = await hold(page, target);
  timingMs.hold = Date.now() - phaseStart;
  if (refused) return finish(`the agent could not hold a file: ${refused.slice(0, 200)}`);
  const before = await call(page, 'app_describe');
  const held = Object.values(before.inputs).flat().map(file => file.name);
  phaseStart = Date.now();
  const shownBefore = await settledFiles(page, { reuse: true });
  timingMs.settleBefore = Date.now() - phaseStart;
  page.settledSnapshot = null;
  phaseStart = Date.now();
  try {
    await perform(context, page, action);
  } catch (error) {
    timingMs.perform = Date.now() - phaseStart;
    const where = await page.evaluate(selector => {
      const element = document.querySelector(selector);
      if (!element) return 'absent';
      const box = element.getBoundingClientRect();
      const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      if (top === element || element.contains(top)) return `on top, ${Math.round(box.width)}x${Math.round(box.height)} at ${Math.round(box.x)},${Math.round(box.y)}`;
      return `under ${top ? top.outerHTML.slice(0, 160) : 'nothing (outside the viewport)'}`;
    }, action.selector).catch(() => 'unknown');
    return finish(`not performed: ${error.message.split('\n')[0]} [${where}]`);
  }
  timingMs.perform = Date.now() - phaseStart;
  // The app answers an action in its own time (a remove reported with nd-files after a click, an
  // example it loads); wait for that work to finish, as the app reports it, before reading the page,
  // so it is not taken for the effect of the next action.
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  if (!page.url().startsWith(`${origin}/${app.path}/`)) return finish('navigated away');
  phaseStart = Date.now();
  const unsettled = await ready(page, AFTER_ACTION_SECONDS);
  timingMs.ready = Date.now() - phaseStart;
  if (unsettled) outcome.unsettled = unsettled;
  phaseStart = Date.now();
  const shownAfter = await settledFiles(page);
  timingMs.settleAfter = Date.now() - phaseStart;
  const replaced = shownAfter !== shownBefore;
  if (replaced) {
    const [was, now] = [shownBefore, shownAfter].map(list => list.split('|').filter(Boolean));
    outcome.shown = { gone: was.filter(name => !now.includes(name)), added: now.filter(name => !was.includes(name)) };
  }
  const after = await call(page, 'app_describe');
  const observed = !Object.keys(after.inputs).length ? 'ended' : after.touched ? 'touched' : 'kept';
  outcome.replaced = replaced;
  if (observed === 'touched') {
    phaseStart = Date.now();
    outcome.resume = await resumeDeclined(page, run, held);
    timingMs.resume = Date.now() - phaseStart;
  }
  if (outcome.resume === 'ended') {
    delete outcome.resume;
    return finish('ended');
  }
  if (observed === 'kept') return finish('NOT COUNTED');
  if (outcome.resume) return finish(`RESUME: ${outcome.resume}`);
  return finish(observed);
}

async function checkApp(browser, app) {
  const startedAt = Date.now();
  const entry = { app: app.id, actions: [] };
  const progress = { phase: 'creating browser context' };
  const timer = { id: null };
  let context = null;
  let raceSettled = false;
  let timedOut = false;
  const diagnostics = {};
  const recordedActions = [];
  // A page that stops answering (a busy worker after a click) fails its app instead of stalling the catalogue.
  const deadline = new Promise((_, reject) => {
    timer.id = setTimeout(() => {
      timedOut = true;
      reject(new Error(`no answer within ${APP_SECONDS} s while ${progress.phase}`));
    }, APP_SECONDS * 1000);
  });
  const expected = SKIPS[app.id] ?? {};
  const work = (async () => {
    const created = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, serviceWorkers: 'block' });
    if (raceSettled) {
      await created.close().catch(() => {});
      return null;
    }
    context = created;
    await context.route(/googletagmanager\.com|google-analytics\.com|cloudflareinsights\.com/, route => route.abort());
    // A slow network for the examples, to show that the work an action starts is waited for.
    if (EXAMPLE_DELAY_MS) await context.route(/huggingface\.co/, async route => {
      await new Promise(resolve => { setTimeout(resolve, EXAMPLE_DELAY_MS); });
      await route.fallback();
    });
    progress.phase = 'opening the page';
    const prepareStart = Date.now();
    let page = await openPage(context, app);
    const describe = await call(page, 'app_describe');
    const [role, field] = Object.values(describe.operations).flatMap(operation => Object.entries(operation.inputs)).find(([, input]) => input.source === 'files') ?? [];
    if (!role) {
      diagnostics.prepareMs = Date.now() - prepareStart;
      const note = 'no file role: the agent holds files for no input';
      assert.ok(expected['*'], `${app.id}: ${note}, and webmcp-interaction-skips.json gives no reason under "*"`);
      return {
        passed: true,
        note,
        logLine: `SKIP ${app.id}: ${note} (expected: ${expected['*']})`,
      };
    }
    await seedPage(page);
    diagnostics.prepareMs = Date.now() - prepareStart;
    if (page.unsettled) diagnostics.unsettled = page.unsettled;
    const target = { role, count: Math.max(1, field.minimum) };
    const operation = Object.values(describe.operations).find(candidate => Object.hasOwn(candidate.inputs, role));
    const run = { tool: operation.tool, input: runInput(operation) };
    const found = await actions(page);
    const planned = found.slice(0, MAX_ACTIONS);
    diagnostics.found = found.length;
    diagnostics.bound = MAX_ACTIONS;
    const matchAction = (list, action, occurrence) => list.filter(candidate => candidate.kind === action.kind && candidate.name === action.name)[occurrence];
    let pageActions = found;
    for (const [index, action] of planned.entries()) {
      if (raceSettled) return null;
      const outcome = { kind: action.kind, name: action.name };
      recordedActions.push(outcome);
      progress.phase = `${action.kind} ${action.name}`;
      const occurrence = planned.slice(0, index).filter(earlier => earlier.kind === action.kind && earlier.name === action.name).length;
      const current = pageActions === found ? action : matchAction(pageActions, action, occurrence);
      outcome.result = page.isClosed()
        ? 'not performed: the page closed'
        : current
          ? await attempt(context, page, app, target, run, current, outcome)
          : 'not performed: absent on current page';
      // An earlier action may have hidden this control or left the page; try it once more on a fresh page.
      if (outcome.result.startsWith('not performed') || outcome.result === 'navigated away') {
        const firstTiming = outcome.timingMs;
        delete outcome.unsettled;
        delete outcome.resume;
        delete outcome.shown;
        delete outcome.replaced;
        await page.close().catch(() => {});
        const retryPrepareStart = Date.now();
        page = await prepare(context, app);
        const retryPrepareMs = Date.now() - retryPrepareStart;
        pageActions = await actions(page);
        const again = matchAction(pageActions, action, occurrence);
        outcome.result = again ? await attempt(context, page, app, target, run, again, outcome) : 'not performed: absent on a fresh page';
        outcome.fresh = true;
        outcome.retryTimingMs = { first: firstTiming, prepare: retryPrepareMs };
        if (outcome.result === 'navigated away') {
          await page.close().catch(() => {});
          page = await prepare(context, app);
          pageActions = await actions(page);
        }
      }
    }
    const checked = recordedActions.filter(outcome => CHECKED.has(outcome.result));
    const wrong = recordedActions.filter(outcome => /^(NOT COUNTED|NOT ENDED|RESUME)/.test(outcome.result));
    assert.deepEqual(wrong, [], `${app.id}: every trusted action touches or ends the examination, and a touch asks to resume`);
    const unexplained = recordedActions.filter(outcome => !CHECKED.has(outcome.result) && !expected[`${outcome.kind} ${outcome.name}`]);
    assert.deepEqual(unexplained, [], `${app.id}: every action is performed, or webmcp-interaction-skips.json says why not`);
    if (!checked.length) assert.ok(expected['*'], `${app.id}: no action was performed (${recordedActions.length} found), and webmcp-interaction-skips.json gives no reason under "*"`);
    const notes = checked
      .filter(outcome => expected[`${outcome.kind} ${outcome.name}`])
      .map(outcome => `NOTE ${app.id}: ${outcome.kind} ${outcome.name} was performed although webmcp-interaction-skips.json expects it not to be`);
    const bound = found.length > planned.length ? ` (${planned.length} of ${found.length} found, bound ${MAX_ACTIONS})` : '';
    return {
      passed: true,
      checked: checked.length > 0,
      actions: recordedActions,
      notes,
      logLine: `PASS ${app.id}${bound}: ${recordedActions.map(outcome => `${outcome.kind} ${outcome.name}: ${outcome.result}${CHECKED.has(outcome.result) ? '' : ` (expected: ${expected[`${outcome.kind} ${outcome.name}`]})`}`).join('; ') || `no action (expected: ${expected['*']})`}`,
    };
  })();
  // Swallow late rejections if deadline won the race and context.close() aborts in-flight calls.
  work.catch(() => {});
  let contextClosed = false;
  try {
    const result = await Promise.race([deadline, work]);
    raceSettled = true;
    Object.assign(entry, structuredClone(diagnostics));
    if (result.note) entry.note = result.note;
    if (result.actions) entry.actions = result.actions;
    entry.passed = result.passed;
    if (result.checked !== undefined) entry.checked = result.checked;
    for (const noteLine of result.notes ?? []) console.log(noteLine);
    console.log(result.logLine);
  } catch (error) {
    raceSettled = true;
    Object.assign(entry, structuredClone(diagnostics));
    entry.actions = structuredClone(recordedActions);
    entry.passed = false;
    entry.error = error.message;
    console.log(`FAIL ${app.id}: ${error.message.split('\n')[0]} ${JSON.stringify(entry.actions)}`);
  } finally {
    clearTimeout(timer.id);
    if (!context) {
      contextClosed = true;
    } else {
      const closeTimer = { id: null };
      try {
        await Promise.race([
          context.close().then(() => { contextClosed = true; }),
          new Promise((_, reject) => { closeTimer.id = setTimeout(() => reject(new Error('context close timed out')), 15000); }),
        ]);
      } catch {
        // A wedged renderer is recovered by relaunching this worker's browser below.
      } finally {
        clearTimeout(closeTimer.id);
      }
    }
    entry.durationMs = Date.now() - startedAt;
  }
  return { entry, healthy: !timedOut && Boolean(context) && contextClosed && browser.isConnected() };
}

const launchBrowser = () => chromium.launch({ args: [...GPU_ARGS, FEATURES] });

let nextIndex = 0;
async function runWorker() {
  let browser = null;
  try {
    browser = await launchBrowser();
    while (nextIndex < apps.length) {
      const index = nextIndex;
      nextIndex += 1;
      if (!browser || !browser.isConnected()) {
        try {
          browser = await launchBrowser();
        } catch (error) {
          report[index] = { app: apps[index].id, actions: [], passed: false, error: error.message };
          console.log(`FAIL ${apps[index].id}: ${error.message.split('\n')[0]} []`);
          continue;
        }
      }
      const { entry, healthy } = await checkApp(browser, apps[index]);
      report[index] = entry;
      if (!healthy && nextIndex < apps.length) {
        await browser.close().catch(() => {});
        browser = null;
      }
    }
  } finally {
    await browser?.close().catch(() => {});
  }
}

let workerFailures = [];
try {
  const settled = await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()));
  workerFailures = settled.filter(result => result.status === 'rejected').map(result => result.reason);
  for (let index = 0; index < apps.length; index += 1) {
    if (!report[index]) {
      const message = workerFailures[0]?.message ?? 'worker stopped before running app';
      report[index] = { app: apps[index].id, actions: [], passed: false, error: message };
      console.log(`FAIL ${apps[index].id}: ${message.split('\n')[0]} []`);
    }
  }
} finally {
  await close();
  await rm(scratch, { recursive: true, force: true });
  if (process.env.WEBMCP_REPORT) await writeFile(process.env.WEBMCP_REPORT, `${JSON.stringify(report, null, 2)}\n`);
}
const failed = report.filter(entry => entry.passed === false).map(entry => entry.app);
const outcomes = report.flatMap(entry => entry.actions);
const touched = outcomes.filter(outcome => outcome.result === 'touched').length;
const ended = outcomes.filter(outcome => outcome.result === 'ended').length;
const skipped = report.filter(entry => entry.note).length;
const bounded = report.filter(entry => entry.found > entry.bound).map(entry => `${entry.app} ${entry.bound} of ${entry.found}`);
const shardLabel = shardSpec && shardSpec.total > 1 ? ` (shard ${shardSpec.shard}/${shardSpec.total})` : '';
console.log(`webmcp interaction${shardLabel}: ${report.length - failed.length - skipped} apps pass, ${failed.length} fail, ${skipped} skipped; ${outcomes.length} actions: ${touched} touched (each asked to resume), ${ended} ended, ${outcomes.length - touched - ended} not performed${bounded.length ? `; bounded: ${bounded.join(', ')}` : ''}`);
let unchecked = null;
try {
  requireChecked(report.filter(entry => entry.checked).length, selection, `webmcp interaction${shardLabel}`);
  if (shardSpec && !selection.filtered && report.filter(entry => entry.checked).length === 0) {
    throw new Error(`webmcp interaction${shardLabel}: shard checked 0 apps`);
  }
} catch (error) {
  unchecked = error;
  console.log(`FAIL ${error.message}`);
}
for (const error of workerFailures) console.log(`FAIL worker: ${error.message ?? error}`);
process.exitCode = failed.length || unchecked || workerFailures.length ? 1 : 0;
