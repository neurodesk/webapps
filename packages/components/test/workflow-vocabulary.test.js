import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createConsole } from '../src/elements/console.js';
import { createInfoDialog, renderCommand } from '../src/ui/renderInfoDialog.js';
import { createFileField } from '../src/elements/file-field.js';
import { bindFileDrop } from '../src/ui/bindFileDrop.js';
import { bindInfoTooltips, renderInfoIcon } from '../src/ui/bindInfoTooltips.js';
import { createViewerToolbar } from '../src/elements/viewer-toolbar.js';
import { createResultList } from '../src/elements/result-list.js';
import { LabelLegend } from '../src/ui/LabelLegend.js';
import { readFile } from 'node:fs/promises';

test('a presentation keeps the lecturer controls touch sized and bounds long question lists', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-class-feedback button\s*\{[^}]*min-height: 44px;/);
  assert.match(css, /\.nd-class-pace\s*\{[^}]*repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.nd-desk-views button\s*\{[^}]*min-height: 44px;/);
  assert.match(css, /\.nd-question-tray:not\(\[hidden\]\)\s*\{[^}]*max-height:[^}]*overflow: auto;/);
});

test('reading workspaces can hide their controls and keep text tabs touch sized', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-imaging-controls\[hidden\] ~ \.nd-imaging-viewer\s*\{[^}]*grid-column: 1 \/ -1;/);
  assert.match(css, /:has\(\.nd-reading-toolbar\[hidden\]\)[^{]+\{[^}]*grid-template-rows: auto auto 1fr auto;/);
  assert.match(css, /\.nd-reading-toolbar \.nd-view-tab\s*\{[^}]*min-width: 44px; min-height: 44px;/);
  assert.match(css, /:has\(\.nd-reading-toolbar\) details > summary\s*\{[^}]*min-height: 44px;/);
});

function dom(html = '<!doctype html><body></body>') {
  const instance = new JSDOM(html, { pretendToBeVisual: true });
  return instance.window.document;
}

test('reorder controls keep indentation and offer a touch-sized drop target', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-btn\.nd-order-piece\s*\{[^}]*min-height: 44px;[^}]*white-space: pre-wrap;/);
  assert.match(css, /\.nd-btn\.nd-order-piece:is\(\[aria-pressed="true"\], \[data-drop\]\)\s*\{[^}]*outline:/);
});

test('execution traces, QR panels and progress rows fit narrow reports', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-trace-lines\s*\{[^}]*overflow: auto/);
  assert.match(css, /\.nd-trace-lines \[aria-current="step"\]\s*\{[^}]*outline:/);
  assert.match(css, /\.nd-trace-slider\s*\{[^}]*width: 100%/);
  assert.match(css, /\.nd-stat-card\[data-changed="true"\]\s*\{[^}]*border-color:/);
  assert.match(css, /\.nd-qr-panel img\s*\{[^}]*image-rendering: pixelated;[^}]*width: min\(100%,/);
  assert.match(css, /\.nd-qr-code\s*\{[^}]*clamp\(/);
  assert.match(css, /\.nd-metric-row\s*\{[^}]*grid-template-columns: auto minmax\(0, 1fr\) auto/);
});

test('sidebar grids let long result labels shrink within their available width', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-imaging-controls \.nd-section-content\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

test('flowing reports use the page scroll on phones and keep status actions accessible', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-viewer-report\.nd-report-flow\s*\{[^}]*position:\s*relative/);
  assert.match(css, /\.nd-report-flow\) \.nd-imaging-status\s*\{[^}]*position:\s*sticky/);
});

test('numeric table cells keep each number on one line and scroll instead', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-data-table \.nd-numeric \{[^}]*white-space: nowrap/);
  assert.match(css, /\.nd-table-scroll \{[^}]*overflow-x: auto/);
});

test('createFileField produces the shared scan picker contract', () => {
  const document = dom();
  const field = createFileField({ id: 'imageInput', text: 'Drop NIfTI or DICOM files' }, document);
  document.body.append(field);
  assert.equal(field.querySelector('label').className, 'nd-file');
  assert.equal(field.input.type, 'file');
  assert.equal(field.input.multiple, true);
  assert.equal(field.input.getAttribute('accept'), null, 'scan pickers must not filter filenames');
  assert.equal(field.input.dataset.neurodeskInput, 'image');
  assert.equal(field.querySelector('svg').namespaceURI, 'http://www.w3.org/2000/svg');
  assert.equal(field.text.textContent, 'Drop NIfTI or DICOM files');
  const model = createFileField({ id: 'modelInput', kind: 'model', accept: '.onnx', multiple: false }, document);
  assert.equal(model.input.dataset.neurodeskInput, 'model');
  assert.equal(model.input.getAttribute('accept'), '.onnx');
  assert.equal(model.input.multiple, false);
});

test('bindFileDrop toggles the dragover state and forwards dropped files', async () => {
  const document = dom();
  const target = document.createElement('label');
  const received = [];
  bindFileDrop(target, (files) => received.push(files), document);
  const Event = document.defaultView.Event;
  const dragover = new Event('dragover', { cancelable: true });
  target.dispatchEvent(dragover);
  assert.equal(target.classList.contains('dragover'), true);
  assert.equal(dragover.defaultPrevented, true);
  target.dispatchEvent(new Event('dragleave'));
  assert.equal(target.classList.contains('dragover'), false);
  const file = new document.defaultView.File(['x'], 'scan.nii');
  const drop = new Event('drop', { cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: { items: [], files: [file] } });
  target.dispatchEvent(drop);
  assert.equal(received.length, 1);
  assert.deepEqual(await received[0], [file]);
});

test('createConsole builds a collapsed, keyboard-accessible technical log with Copy and Clear', () => {
  const document = dom();
  const log = createConsole({ id: 'technicalLog' }, document);
  document.body.append(log);
  assert.equal(log.className, 'nd-console-container collapsed');
  assert.ok(log.hasAttribute('data-disclosure'));
  const toggle = log.querySelector('.nd-console-title');
  assert.equal(toggle.tagName, 'BUTTON');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(log.output.hidden, true);
  assert.deepEqual([...log.querySelectorAll('.nd-console-clear')].map((button) => button.textContent), ['Copy', 'Clear']);
  toggle.click();
  assert.equal(log.classList.contains('collapsed'), false);
  log.log('hello');
  assert.match(log.output.textContent, /hello/);
  log.querySelector('#technicalLogClear').click();
  assert.equal(log.output.textContent, '');
  log.close();
  log.log('failure', 'error');
  assert.equal(log.classList.contains('collapsed'), false, 'errors reveal the log');
});

test('createInfoDialog renders one centered dialog frame and swaps content', () => {
  const document = dom('<!doctype html><body><template id="about"><p>About text</p></template></body>');
  document.defaultView.HTMLDialogElement.prototype.showModal ??= function showModal() { this.setAttribute('open', ''); };
  document.defaultView.HTMLDialogElement.prototype.close ??= function close() { this.removeAttribute('open'); };
  const info = createInfoDialog({ id: 'info' }, document);
  assert.equal(info.root.parentElement, document.body);
  assert.equal(info.root.className, 'nd-dialog');
  assert.equal(info.root.getAttribute('aria-labelledby'), 'infoTitle');
  info.open('About', document.getElementById('about'));
  assert.equal(info.title.textContent, 'About');
  assert.equal(info.body.innerHTML.trim(), '<p>About text</p>');
  assert.equal(info.root.hasAttribute('open'), true);
  info.open('Standalone', '<pre>cmd</pre>', { wide: true });
  assert.equal(info.root.classList.contains('nd-dialog-wide'), true);
  assert.equal(info.body.querySelector('pre').textContent, 'cmd');
  info.root.querySelector('.nd-dialog-close').click();
  assert.equal(info.root.hasAttribute('open'), false);
  assert.equal(document.getElementById('about').content.querySelector('p').textContent, 'About text', 'templates are cloned, not consumed');
});

test('renderCommand exposes a copy button bound to its command', () => {
  const document = dom();
  const command = renderCommand({ id: 'run', command: 'synthsr in.nii out.nii' }, document);
  assert.equal(command.root.className, 'nd-command');
  assert.equal(command.code.textContent, 'synthsr in.nii out.nii');
  assert.equal(command.button.dataset.copyTarget, 'run');
});

test('bindInfoTooltips shows tooltips on focus and hides them on blur', () => {
  const document = dom();
  const icon = renderInfoIcon('Why this matters', { label: 'About the setting' }, document);
  document.body.append(icon);
  bindInfoTooltips(document);
  const tooltip = icon.querySelector('.nd-info-tooltip');
  assert.equal(tooltip.getAttribute('role'), 'tooltip');
  assert.equal(tooltip.hidden, true);
  assert.equal(icon.getAttribute('aria-describedby'), tooltip.id);
  icon.dispatchEvent(new document.defaultView.FocusEvent('focus'));
  assert.equal(tooltip.hidden, false);
  icon.dispatchEvent(new document.defaultView.FocusEvent('blur'));
  assert.equal(tooltip.hidden, true);
});

test('button info icons toggle on click, dismiss outside, reposition on scroll and omit tabindex', () => {
  const document = dom();
  const win = document.defaultView;
  const first = renderInfoIcon('The deformation input', { button: true, label: 'About the map' }, document);
  const second = renderInfoIcon('Second explanation', { button: true, label: 'About second' }, document);
  const outside = document.createElement('p');
  outside.textContent = 'Non-focusable copy';
  document.body.append(first, second, outside);
  bindInfoTooltips(document);
  bindInfoTooltips(document);
  const button = first.querySelector('button');
  const tooltip = first.querySelector('[role="tooltip"]');
  const button2 = second.querySelector('button');
  const tooltip2 = second.querySelector('[role="tooltip"]');
  assert.equal(button.hasAttribute('tabindex'), false);
  assert.equal(button.getAttribute('aria-describedby'), tooltip.id);

  // Hover opens and closes when not pinned.
  button.dispatchEvent(new win.MouseEvent('mouseenter'));
  assert.equal(tooltip.hidden, false);
  button.dispatchEvent(new win.MouseEvent('mouseleave'));
  assert.equal(tooltip.hidden, true);

  // Focus followed by click pins open; mouseleave keeps it open; second click dismisses.
  button.focus();
  assert.equal(tooltip.hidden, false);
  button.click();
  button.dispatchEvent(new win.MouseEvent('mouseleave'));
  assert.equal(tooltip.hidden, false);
  button.click();
  assert.equal(tooltip.hidden, true);

  // Clicking while focused reopens; Escape dismisses; clicking reopens again.
  button.click();
  assert.equal(tooltip.hidden, false);
  button.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(tooltip.hidden, true);
  button.click();
  assert.equal(tooltip.hidden, false);

  // Scroll repositions while visible in viewport, and hides if scrolled out of viewport.
  let top = 120;
  button.getBoundingClientRect = () => ({ top, bottom: top + 14, left: 40, right: 54, width: 14, height: 14 });
  tooltip.getBoundingClientRect = () => ({ top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20 });
  document.dispatchEvent(new win.Event('scroll'));
  assert.equal(tooltip.hidden, false);
  assert.equal(tooltip.style.top, '94px');
  top = -30;
  document.dispatchEvent(new win.Event('scroll'));
  assert.equal(tooltip.hidden, true);
  top = 120;

  // Outside pointerdown on non-focusable copy dismisses without requiring blur.
  button.click();
  assert.equal(tooltip.hidden, false);
  outside.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
  assert.equal(tooltip.hidden, true);

  // Hovering an icon while another button has focus still dismisses on Escape.
  const other = document.createElement('button');
  other.type = 'button';
  document.body.append(other);
  other.focus();
  button.dispatchEvent(new win.MouseEvent('mouseenter'));
  assert.equal(tooltip.hidden, false);
  other.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(tooltip.hidden, true);

  // Inside both open and closed shadow roots, a second pointer-driven click closes rather than reopening,
  // and pressing either a shadow sibling or light-DOM outside dismisses the tooltip.
  const pointerClick = (el) => {
    el.dispatchEvent(new win.Event('pointerdown', { bubbles: true, composed: true }));
    el.click();
  };
  for (const mode of ['open', 'closed']) {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode });
    const shadowIcon = renderInfoIcon(`Shadow help (${mode})`, { button: true, label: `About ${mode} shadow` }, document);
    const sibling = document.createElement('p');
    sibling.textContent = 'Shadow sibling';
    shadow.append(shadowIcon, sibling);
    document.body.append(host);
    bindInfoTooltips(shadow);
    const shadowBtn = shadow.querySelector('button');
    const shadowTip = shadow.querySelector('[role="tooltip"]');
    pointerClick(shadowBtn);
    assert.equal(shadowTip.hidden, false);
    pointerClick(shadowBtn);
    assert.equal(shadowTip.hidden, true);
    pointerClick(shadowBtn);
    assert.equal(shadowTip.hidden, false);
    sibling.dispatchEvent(new win.Event('pointerdown', { bubbles: true, composed: true }));
    assert.equal(shadowTip.hidden, true);
    pointerClick(shadowBtn);
    assert.equal(shadowTip.hidden, false);
    outside.dispatchEvent(new win.Event('pointerdown', { bubbles: true, composed: true }));
    assert.equal(shadowTip.hidden, true);
  }

  // Opening a second button dismisses the first.
  button.click();
  assert.equal(tooltip.hidden, false);
  button2.click();
  assert.equal(tooltip.hidden, true);
  assert.equal(tooltip2.hidden, false);
  button2.blur();
  assert.equal(tooltip2.hidden, true);
});

test('info tooltips stay open while the pointer moves onto the tooltip and close on Escape', () => {
  const document = dom();
  const root = renderInfoIcon('Hoverable explanation', { button: true, label: 'About this' }, document);
  document.body.append(root);
  bindInfoTooltips(document);
  const button = root.querySelector('button');
  const tooltip = root.querySelector('[role="tooltip"]');
  const MouseEvent = document.defaultView.MouseEvent;
  const KeyboardEvent = document.defaultView.KeyboardEvent;

  button.dispatchEvent(new MouseEvent('mouseenter'));
  assert.equal(tooltip.hidden, false);
  button.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: tooltip }));
  assert.equal(tooltip.hidden, false, 'pointer moving into tooltip keeps it open');
  tooltip.dispatchEvent(new MouseEvent('mouseenter'));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(tooltip.hidden, true, 'Escape dismisses a hovered tooltip');

  button.dispatchEvent(new MouseEvent('mouseenter'));
  button.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: tooltip }));
  tooltip.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: document.body }));
  assert.equal(tooltip.hidden, true, 'leaving the tooltip hides it');
});

test('info tooltips dismiss when their anchor scrolls outside a clipping ancestor', () => {
  const document = dom();
  document.body.innerHTML = `<div id="scroller" style="overflow-y: auto">
    <span class="nd-info-icon" tabindex="0" aria-label="About row">i<span class="nd-info-tooltip">Details.</span></span>
  </div>`;
  const scroller = document.getElementById('scroller');
  const icon = document.querySelector('.nd-info-icon');
  const tooltip = icon.querySelector('.nd-info-tooltip');
  let iconTop = 140;
  scroller.getBoundingClientRect = () => ({ top: 100, bottom: 300, left: 0, right: 320, width: 320, height: 200 });
  icon.getBoundingClientRect = () => ({ top: iconTop, bottom: iconTop + 14, left: 20, right: 34, width: 14, height: 14 });
  bindInfoTooltips(document);
  icon.focus();
  assert.equal(tooltip.hidden, false);
  iconTop = 70;
  scroller.dispatchEvent(new document.defaultView.Event('scroll'));
  assert.equal(tooltip.hidden, true, 'tooltip hides once its anchor scrolls above the scroller');
});

test('clicking an info icon inside a checkbox label opens help without toggling the checkbox', () => {
  const document = dom();
  document.body.innerHTML = `<label class="nd-check"><input id="flag" type="checkbox" checked> Show contours
    <span class="nd-info-icon" tabindex="0" aria-label="About contours">i<span class="nd-info-tooltip">Crossing lines.</span></span></label>`;
  bindInfoTooltips(document);
  const checkbox = document.getElementById('flag');
  const icon = document.querySelector('.nd-info-icon');
  const tooltip = icon.querySelector('.nd-info-tooltip');
  icon.click();
  assert.equal(checkbox.checked, true, 'clicking the help icon must not toggle the checkbox');
  assert.equal(tooltip.hidden, false);
});

test('keepControlName ignores aria-hidden live value readouts inside a label', () => {
  const document = dom();
  document.body.innerHTML = `<label for="width">Width <small aria-hidden="true">2.5 px</small>
    <span class="nd-info-icon" tabindex="0" aria-label="About width">i<span class="nd-info-tooltip">Capped at 1.5 mm.</span></span></label>
    <input id="width" type="range">`;
  bindInfoTooltips(document);
  assert.equal(document.getElementById('width').getAttribute('aria-label'), 'Width');
});

test('an info icon inside a label does not join the control name', () => {
  const document = dom();
  document.body.innerHTML = `<label for="zoom">Zoom level <small>L0–L3</small>
    <span class="nd-info-icon" tabindex="0" aria-label="About zoom levels">i<span class="nd-info-tooltip">L0 is finest.</span></span></label>
    <input id="zoom" type="range">
    <label class="nd-check"><input id="share" type="checkbox"> Share overlays
    <span class="nd-info-icon" tabindex="0" aria-label="About sharing">i<span class="nd-info-tooltip">Same subject only.</span></span></label>
    <label for="named">Named <span class="nd-info-icon" tabindex="0">i<span class="nd-info-tooltip">x</span></span></label>
    <input id="named" aria-label="Kept">`;
  bindInfoTooltips(document);
  assert.equal(document.getElementById('zoom').getAttribute('aria-label'), 'Zoom level L0–L3');
  assert.equal(document.getElementById('share').getAttribute('aria-label'), 'Share overlays');
  assert.equal(document.getElementById('named').getAttribute('aria-label'), 'Kept', 'an existing name is kept');
});

test('createViewerToolbar renders only the requested controls', () => {
  const document = dom();
  const toolbar = createViewerToolbar({ window: false, overlay: false, colormap: false, download: false, screenshot: false }, document);
  assert.deepEqual([...toolbar.viewTabs.querySelectorAll('.nd-view-tab')].map((tab) => tab.textContent), ['3-Plane', 'Axial', 'Coronal', 'Sagittal', '3D']);
  assert.equal(toolbar.actions.children.length, 0);
  toolbar.setActive('axial');
  assert.deepEqual([...toolbar.viewTabs.querySelectorAll('.active')].map((tab) => tab.dataset.view), ['axial']);
  const full = createViewerToolbar({}, document);
  for (const id of ['windowMin', 'rangeMin', 'overlayOpacity', 'colormapSelect', 'downloadCurrentVolume', 'screenshotViewer']) {
    assert.ok(full.control(id), `${id} rendered by default`);
  }
  const custom = createViewerToolbar({ screenshotLabel: 'Screenshot', screenshotAriaLabel: 'Save viewer PNG' }, document);
  const shot = custom.control('screenshotViewer');
  assert.equal(shot.textContent, 'Screenshot');
  assert.equal(shot.getAttribute('aria-label'), 'Save viewer PNG');
  assert.equal(shot.classList.contains('nd-btn-secondary'), true);
});

test('shared stylesheet provides hoverable tooltips, colour swatch rows and phone info-bar wrapping', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-info-tooltip\s*\{[^}]*pointer-events:\s*auto;/);
  assert.match(css, /\.nd-color-list\s*\{/);
  assert.match(css, /\.nd-color-row\s*\{/);
  assert.match(css, /input\[type="color"\]\.nd-color-swatch\s*\{/);
  const touchRules = css.slice(css.indexOf('@media (pointer: coarse), (max-width: 780px)'));
  assert.match(touchRules, /input\[type="color"\]\.nd-color-swatch\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;/);
  assert.match(css, /@media \(max-width: 780px\)\s*\{[\s\S]*\.nd-viewer-info\s*\{\s*flex-wrap:\s*wrap;/);
});

test('createResultList uses visibility checkboxes only for toggleable results', () => {
  const document = dom('<!doctype html><body><div id="results"></div></body>');
  const changes = [];
  const results = createResultList({
    element: document.getElementById('results'),
    stageLabels: { surface: 'Left pial surface' },
    onVisibilityChange: (stage, visible) => changes.push([stage, visible]),
  });
  results.render({ surface: { visible: true }, report: {} });

  const checkbox = document.querySelector('input[type="checkbox"]');
  assert.equal(checkbox.checked, true);
  assert.equal(checkbox.getAttribute('aria-label'), 'Show Left pial surface');
  checkbox.click();
  assert.deepEqual(changes, [['surface', false]]);
  assert.equal(document.querySelectorAll('.nd-view-btn').length, 1);
});

test('imaging workspace provides a reusable three-panel viewer layout', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-viewer-panel-grid\s*\{/);
  assert.match(css, /\.nd-viewer-panel-title\s*\{/);
  // Phones: the panels size the viewer (page scrolls) and switch to three columns in landscape.
  assert.match(css, /\.nd-viewer-canvas-wrapper \{ flex: none; min-height: 0; height: calc\(3 \* min\(100vw, 360px\)\); \}/);
  assert.match(css, /orientation: landscape\) \{\s*\.nd-imaging-viewer:has\([^)]*\) \.nd-viewer-canvas-wrapper \{ height: calc\(100vw \/ 3\); \}/);
});

test('imaging workspace shows an image in place of the canvas, and file information in lines', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-viewer-image \{ position: absolute; inset: 0;[^}]*object-fit: contain;[^}]*background: var\(--nd-color-bg\); \}/);
  assert.match(css, /\.nd-viewer-image\[hidden\] \{ display: none; \}/);
  assert.match(css, /\.nd-file-info-lines > span \{ display: block; \}/);
  assert.match(css, /\.nd-file-info-lines > span\[hidden\] \{ display: none; \}/);
  assert.match(css, /\.nd-file-info-lines > \.nd-file-info-gap \{ margin-top: 1lh; \}/);
});

test('imaging workspace provides a session comparison grid with a marked active panel', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-compare-grid \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.nd-compare-grid\[hidden\] \{ display: none; \}/);
  assert.match(css, /\.nd-compare-panel\[aria-current="true"\]::after \{ border-color: var\(--nd-color-primary\); \}/);
  assert.match(css, /\.nd-compare-title\[aria-pressed="true"\]/);
  assert.match(css, /@media \(pointer: coarse\) \{ \.nd-compare-title \{ min-height: 44px; \} \}/);
});

test('result labels wrap when visibility and View controls, or an Edit button, share a row', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-volume-toggle:has\(\.nd-result-visibility\):has\(\.nd-view-btn\) \.nd-stage-label,\s*\.nd-volume-toggle:has\(\.nd-edit-btn\) \.nd-stage-label\s*\{\s*white-space: normal;\s*overflow-wrap: anywhere;/);
});


test('download sections share visible separation and accessible disclosure targets', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-dialog-section\s*\{[^}]*border: 1px solid var\(--nd-color-border\)/);
  assert.match(css, /\.nd-dialog-section \+ \.nd-dialog-section\s*\{[^}]*margin-top:/);
  assert.match(css, /\.nd-download-option summary\s*\{[^}]*min-height: 44px/);
});

test('select and input fields shrink within narrow control grids', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-field > :is\(select, input\)\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
});


test('shared icon buttons reserve a 44px square on touch screens', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const touchRules = css.slice(css.indexOf('@media (pointer: coarse), (max-width: 780px)'));
  assert.match(touchRules, /\.nd-btn-icon-sm\s*\{[^}]*min-width: 44px;[^}]*min-height: 44px;/);
});

test('result selection and colour swatches use shared theme tokens', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /#controls \.nd-result-selected\s*\{[^}]*box-shadow: 0 0 0 2px var\(--nd-color-primary\)/);
  assert.match(css, /\.nd-result-swatch\s*\{[^}]*border: 1px solid var\(--nd-color-border\)/);
});

test('resizable and tabbed console vocabulary lives in the shared stylesheet', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const container = ':is\\(\\.console-container, \\.nd-console-container\\)\\[data-console-resizable\\]';
  assert.match(css, new RegExp(`${container}\\s*\\{[^}]*height: var\\(--nd-console-height, 120px\\);[^}]*min-height: 120px;[^}]*max-height:`));
  assert.match(css, new RegExp(`${container}\\.collapsed\\s*\\{[^}]*height: auto;`));
  assert.match(css, /\.nd-console-resizer\s*\{[^}]*cursor: ns-resize;[^}]*touch-action: none;/);
  assert.match(css, /\.collapsed > \.nd-console-resizer\s*\{\s*display: none;/);
  assert.match(css, /\.nd-console-tab\[aria-selected="true"\]\s*\{[^}]*color: var\(--nd-color-primary\)/);
  assert.match(css, /\.nd-console-panels\s*\{[^}]*flex: 1;[^}]*min-height: 0;/);
  const touchRules = css.slice(css.indexOf('@media (pointer: coarse), (max-width: 780px)'));
  assert.match(touchRules, /\.nd-console-tab\s*\{[^}]*min-height: 44px;/);
  assert.match(touchRules, /\.nd-console-resizer\s*\{[^}]*height: 44px;/);
});

test('custom element hosts retain block layout in the shared stylesheet', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /nd-console,\s*nd-viewer-toolbar,\s*nd-file-field,\s*nd-result-list\s*\{\s*display: block;/);
  const base = await readFile(new URL('../src/styles/base.css', import.meta.url), 'utf8');
  assert.match(base, /nd-example-selector\s*\{[^}]*display:\s*grid/, 'the input menu keeps its info icon beside the select');
});

test('raster panels, slice controls and file tables fit the shared workspace', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /canvas\.nd-raster-slice\s*\{[^}]*object-fit:\s*contain/);
  assert.match(css, /\.nd-slice-controls\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.nd-table-scroll\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(css, /\.nd-imaging-workspace \[hidden\]\s*\{[^}]*display:\s*none !important/);
});

test('primary and selected buttons retain their shared visual priority', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-imaging-controls \.nd-section-content \.nd-btn-primary\s*\{[^}]*background:\s*var\(--nd-color-primary\)/);
  assert.match(css, /\.nd-btn-secondary\[aria-pressed="true"\],\s*\.nd-btn-secondary\[aria-pressed="true"\]:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--nd-color-primary\)/);
});

test('dialog fields share sidebar styling and touch sizing', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const sharedFields = css.split('\n').filter((line) => line.includes(':is(.nd-imaging-controls .nd-section-content, .nd-dialog-body, .nd-report-controls)'));
  assert.ok(sharedFields.some((line) => line.includes('min-height: 44px')));
  assert.ok(sharedFields.some((line) => line.includes('font-size: 16px')));
  assert.ok(sharedFields.some((line) => line.includes(':focus')));
});

test('embedded FreeBrowse keeps one app bar and fits narrow viewers', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-viewer-embed\s*\{[^}]*position: absolute/);
  assert.match(css, /\.nd-freebrowse\s*\{[^}]*container: nd-freebrowse \/ inline-size/);
  assert.match(css, /\.nd-freebrowse \.freebrowse-root > header h1,[\s\S]*?display: none !important/);
  assert.match(css, /@container nd-freebrowse \(max-width: 700px\)/);
  assert.match(css, /\.nd-freebrowse button\s*\{[^}]*min-height: 44px/);
});


test('small buttons and viewer checkbox labels reserve touch targets without a toolbar ancestor', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const touchRules = css.slice(css.indexOf('@media (pointer: coarse), (max-width: 780px)'));
  assert.match(touchRules, /\.nd-btn-sm,\s*\.nd-viewer-checkbox\s*\{[^}]*min-width: 44px;[^}]*min-height: 44px;/);
});

test('the viewer report and chart vocabulary colours only through tokens', async () => {
  const source = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]*\.nd-(?:viewer-report|report-|chart)[^{}]*)\{([^}]*)\}/g)];
  const selectors = rules.map(([, selector]) => selector.trim()).join('\n');
  for (const part of ['nd-chart-band-outer', 'nd-chart-band-inner', 'nd-chart-median', 'nd-chart-marker', 'nd-chart-level', 'nd-chart-range', 'nd-chart-gridline', 'nd-chart-axis', 'nd-chart-note']) {
    assert.match(selectors, new RegExp(`\\.${part}\\b`), `${part} is styled`);
  }
  for (const [, selector, body] of rules) {
    assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i, `${selector.trim()} uses a colour literal`);
    for (const property of body.matchAll(/(?:^|;)\s*(fill|stroke|color|background)\s*:\s*([^;]+)/g)) {
      assert.match(property[2], /^var\(--nd-color-[a-z-]+\)|^none$/, `${selector.trim()} ${property[1]} must be a token`);
    }
  }
  const report = rules.find(([, selector]) => selector.trim() === '.nd-viewer-report');
  assert.match(report[2], /position:\s*absolute/);
  assert.match(report[2], /inset:\s*0/);
  assert.match(report[2], /overflow:\s*auto/);
});

test('a report shown in place of the canvas keeps its controls styled and in view', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-report-controls\s*\{[^}]*position:\s*sticky[^}]*flex-wrap:\s*wrap/);
  const fieldRules = css.split('\n').filter((line) => line.includes('.nd-report-controls)'));
  assert.match(css, /\.nd-report-controls\) :is\(select, textarea[^{]*\{[^}]*min-height: 30px/, 'report fields take the sidebar field metrics');
  assert.ok(fieldRules.some((line) => line.includes('min-height: 44px')), 'report fields take the touch sizing');
  assert.ok(fieldRules.some((line) => line.includes('input[type="range"]')), 'report sliders take the shared accent');
});

test('illustrated report examples stack at phone width and scale to projector height', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /\.nd-illustrated-example \.nd-example-pair\s*\{[^}]*repeat\(auto-fit, minmax\(min\(100%, 18rem\), 1fr\)\)/);
  assert.match(css, /\.nd-report-presentation \.nd-illustrated-example pre\s*\{[^}]*min\([\d.]+vw, [\d.]+vh\)/);
});

test('a projected lesson fills the window and scales every part from one fitted size', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const rule = (selector) => {
    const start = css.indexOf(`\n${selector} {`);
    assert.notEqual(start, -1, `imaging-workspace.css must define ${selector}`);
    return css.slice(start, css.indexOf('}', start));
  };
  assert.match(rule('.nd-projector-stage'), /font-size: var\(--nd-projector-size,/);
  for (const part of ['[data-block]', '[data-block] h2', '.nd-ballot > button', '.nd-code-block', '.nd-code-output']) {
    assert.match(rule(`.nd-projector ${part}`), /font-size: [\d.]+em/, `${part} follows the fitted size`);
  }
  assert.match(rule('.nd-projector .nd-code-plot'), /width: min\(100%, [\d.]+em\)/, 'a plot shrinks with the text');
  assert.match(rule('.nd-projector .nd-code-output'), /max-height: none/, 'output is measured whole');
  const wide = css.slice(css.search(/@media \(min-width: 901px\) \{\s+\.nd-projector \{/));
  assert.match(wide, /^@media[^{]*\{\s*\.nd-projector \{[^}]*grid-template-rows: minmax\(0, 1fr\);[^}]*height: 100%/);
  assert.match(wide, /\.nd-projector-stage \{ overflow: hidden; \}/);
  assert.match(wide, /\.nd-projector-stage\[data-scroll\] \{ overflow: auto; \}/, 'content below the smallest size stays reachable');
});

test('dicompare compliance reports are styled from tokens alone', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const rules = css.split('\n').filter((line) => /^[^/]*\.dicompare-/.test(line));
  for (const name of ['summary-badge', 'status-pass', 'status-fail', 'table', 'unchecked-toggle']) {
    assert.ok(rules.some((line) => line.includes(`.dicompare-${name}`)), `.dicompare-${name} is styled`);
  }
  assert.ok(rules.every((line) => !/#[0-9a-f]{3,8}\b|\brgba?\(/i.test(line)), 'no colour literals');
});

test('editable report forms share workflow field styling and phone control sizing', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const rules = css.split('}').filter(rule => rule.includes('.nd-report-form'));
  assert.ok(rules.some(rule => rule.includes('min-height: 30px')));
  assert.ok(rules.some(rule => rule.includes('min-height: 44px')));
  assert.ok(rules.some(rule => rule.includes('font-size: 16px')));
  assert.ok(rules.some(rule => rule.includes('border-color: var(--nd-color-primary)')));
  assert.match(css, /\.nd-report-form \.nd-section-content\s*\{[^}]*gap:\s*var\(--nd-space-sm\)/);
});

test('a label legend shows each label with its swatch, name and volume, styled from tokens alone', async () => {
  const document = dom();
  const element = document.createElement('div');
  document.body.append(element);
  new LabelLegend({ element }).render([{ index: 1, name: 'Ventricles', color: [120, 18, 134, 255] }], { labelVolumes: { 1: 12.345 } });
  const item = element.querySelector('.nd-legend-list > .nd-legend-item');
  assert.equal(item.querySelector('.nd-legend-name').textContent, 'Ventricles');
  assert.equal(item.querySelector('.nd-legend-volume').textContent, '12.35 ml');
  assert.match(item.querySelector('.nd-legend-swatch').style.backgroundColor, /^rgba?\(120, 18, 134/);
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const rules = css.split('\n').filter((line) => /^\.nd-legend-/.test(line));
  for (const selector of ['.nd-legend-list', '.nd-legend-item', '.nd-legend-swatch', '.nd-legend-name', '.nd-legend-volume']) {
    assert.ok(rules.some((line) => line.startsWith(`${selector} {`)), `imaging-workspace.css must define ${selector}`);
  }
  assert.ok(rules.every((line) => !/#[0-9a-f]{3,8}\b|\brgba?\(/i.test(line)), 'no colour literals');
});

test('viewer colour-scale legend strip defines continuous and categorical classes from tokens alone', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const rules = css.split('\n').filter((line) => /^\.nd-viewer-legend/.test(line));
  for (const selector of [
    '.nd-viewer-legend',
    '.nd-viewer-legend-header',
    '.nd-viewer-legend-title',
    '.nd-viewer-legend-ramp',
    '.nd-viewer-legend-ticks',
    '.nd-viewer-legend-swatches',
    '.nd-viewer-legend-chip',
  ]) {
    assert.ok(rules.some((line) => line.startsWith(`${selector} {`)), `imaging-workspace.css must define ${selector}`);
  }
  assert.ok(rules.every((line) => !/#[0-9a-f]{3,8}\b|\brgba?\(/i.test(line)), 'no colour literals');
});

test('image contrast row and slider use shared tokens only and meet touch sizing', async () => {
  const css = await readFile(new URL('../src/styles/imaging-workspace.css', import.meta.url), 'utf8');
  const contrastLines = css.split('\n').filter((line) => /\.nd-contrast-/.test(line));
  for (const selector of [
    '.nd-contrast-trigger',
    '.nd-contrast-row',
    '.nd-contrast-input',
    '.nd-contrast-slider',
    '.nd-contrast-track',
    '.nd-contrast-selected',
    '.nd-contrast-range',
    '.nd-contrast-actions',
  ]) {
    assert.ok(contrastLines.some((line) => line.includes(selector)), `imaging-workspace.css must define ${selector}`);
  }
  assert.ok(contrastLines.every((line) => !/#[0-9a-f]{3,8}\b|\brgba?\(|(?:[:]\s*|solid\s+)white\b/i.test(line)), 'contrast styles must use theme tokens only');
  const touchRules = css.slice(css.indexOf('@media (pointer: coarse), (max-width: 780px)'));
  assert.match(touchRules, /\.nd-contrast-row :is\(button, select, input\.nd-contrast-input\)\s*\{[^}]*min-height: 44px/);
  assert.match(touchRules, /\.nd-contrast-row :is\(select, input\.nd-contrast-input\)\s*\{[^}]*font-size: 16px/);
  assert.match(touchRules, /\.nd-contrast-range::-webkit-slider-thumb\s*\{[^}]*width: 44px;[^}]*height: 44px/);
  assert.match(touchRules, /\.nd-contrast-range::-moz-range-thumb\s*\{[^}]*width: 44px;[^}]*height: 44px/);
});
