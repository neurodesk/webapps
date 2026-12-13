import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { mountImagingWorkspace } from '../src/core/mountImagingWorkspace.js';
import { showFieldError } from '../src/core/fieldError.js';

test('mountImagingWorkspace preserves region, canvas, and listener identity', () => {
  const dom = new JSDOM(`<!doctype html><body>
    <header id="controls"><button id="apply">Apply</button></header>
    <main id="viewer"><canvas id="gl"></canvas></main>
    <footer id="status">Ready</footer>
    <dialog id="about"></dialog>
    <button id="standalone">Standalone</button>
  </body>`);
  const { document } = dom.window;
  const controls = document.querySelector('#controls');
  const viewer = document.querySelector('#viewer');
  const status = document.querySelector('#status');
  const canvas = document.querySelector('#gl');
  let clicks = 0;
  document.querySelector('#apply').addEventListener('click', () => clicks++);

  const workspace = mountImagingWorkspace({
    document,
    controls,
    viewer,
    status,
    title: 'Deface',
    controlsContract: { standalone: '#standalone' },
  });

  assert.equal(workspace.querySelector('#controls'), controls);
  assert.equal(workspace.querySelector('#viewer'), viewer);
  assert.equal(workspace.querySelector('#status'), status);
  assert.equal(workspace.querySelector('#gl'), canvas);
  assert.equal(document.body.querySelector('#about').parentElement, document.body);
  assert.equal(document.body.querySelector('#standalone').dataset.neurodeskControl, 'standalone');
  assert.equal(workspace.querySelector('[title="More Neurodesk web apps"]').getAttribute('href'), '../');
  assert.equal(mountImagingWorkspace({ document, controls, viewer, status }), workspace);
  document.querySelector('#apply').click();
  assert.equal(clicks, 1);
});

test('desktop layout controls retain inputs, bound the sidebar and restore focus', () => {
  const { window } = new JSDOM('<header id="controls"><input value="keep"></header><main id="viewer"></main><footer id="status"></footer>');
  const { document } = window;
  const workspace = mountImagingWorkspace({ document, controls: '#controls', viewer: '#viewer', status: '#status' });
  const divider = workspace.querySelector('[role="separator"]');
  assert.equal(divider.previousElementSibling.id, 'controls');
  assert.equal(divider.nextElementSibling.id, 'viewer');
  const key = name => divider.dispatchEvent(new window.KeyboardEvent('keydown', { key: name }));
  key('ArrowRight');
  assert.equal(workspace.style.getPropertyValue('--nd-sidebar-width'), '336px');
  key('Home');
  key('ArrowLeft');
  assert.equal(divider.getAttribute('aria-valuenow'), divider.getAttribute('aria-valuemin'));
  key('End');
  key('ArrowRight');
  assert.equal(divider.getAttribute('aria-valuenow'), divider.getAttribute('aria-valuemax'));
  key('Enter');
  assert.equal(divider.getAttribute('aria-valuenow'), '320');
  assert.ok(!workspace.hasAttribute('data-sidebar-resized'));
  workspace.querySelector('#controls').getBoundingClientRect = () => ({ width: 376 });
  divider.focus();
  key('ArrowRight');
  assert.equal(divider.getAttribute('aria-valuenow'), '392');
  assert.ok(workspace.hasAttribute('data-sidebar-resized'));
  divider.dispatchEvent(new window.MouseEvent('dblclick'));
  assert.equal(divider.getAttribute('aria-valuenow'), '376');
  assert.ok(!workspace.hasAttribute('data-sidebar-resized'));
  assert.equal(workspace.style.getPropertyValue('--nd-sidebar-width'), '');
  const toggle = workspace.querySelector('[aria-label="Toggle sidebar"]');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.ok(workspace.hasAttribute('data-sidebar-collapsed'));
  const expand = workspace.querySelector('[aria-label="Full-screen viewer"]');
  expand.click();
  assert.ok(workspace.hasAttribute('data-viewer-focus'));
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(document.activeElement, expand);
  assert.ok(!workspace.hasAttribute('data-viewer-focus'));
  assert.ok(workspace.hasAttribute('data-sidebar-collapsed'));
  toggle.click();
  assert.equal(workspace.querySelector('input').value, 'keep');
  window.close();
});

test('invalid controls open their disclosure, keep existing help and clear on edit', () => {
  const { window } = new JSDOM(`<header id="controls"><details><div class="nd-field">
    <input aria-describedby="guidance" type="number" value="8" max="4">
    <p id="guidance">Existing help</p></div></details></header><main id="viewer"></main><footer id="status"></footer>`);
  const { document } = window;
  const workspace = mountImagingWorkspace({ document, controls: '#controls', viewer: '#viewer', status: '#status' });
  const field = workspace.querySelector('input');
  for (let attempt = 0; attempt < 2; attempt++) assert.equal(field.checkValidity(), false);
  assert.ok(workspace.querySelector('details').open);
  assert.equal(workspace.querySelectorAll('.nd-field-error').length, 1);
  const error = workspace.querySelector('.nd-field-error');
  assert.equal(field.getAttribute('aria-invalid'), 'true');
  assert.equal(field.getAttribute('aria-describedby'), 'guidance ' + error.id);
  field.value = '3';
  field.dispatchEvent(new window.Event('input'));
  assert.equal(field.getAttribute('aria-invalid'), null);
  assert.equal(field.getAttribute('aria-describedby'), 'guidance');
  assert.equal(workspace.querySelector('.nd-field-error'), null);
  window.close();
});

test('a related edit or preset clears only the native errors it resolves', () => {
  const { window } = new JSDOM(`<header id="controls"><div class="nd-field">
    <input id="lower"><input id="upper" aria-describedby="hint">
    <textarea id="model"></textarea><select id="preset"></select>
    <input id="manual"><p id="hint">Range</p></div></header>
    <main id="viewer"></main><footer id="status"></footer>`);
  const { document } = window;
  mountImagingWorkspace({ document, controls: '#controls', viewer: '#viewer', status: '#status' });
  const get = id => document.getElementById(id);
  for (const field of [get('upper'), get('model')]) {
    field.setCustomValidity('Invalid');
    field.reportValidity();
  }
  showFieldError(get('manual'), 'Review the selected image');
  get('lower').addEventListener('input', () => get('upper').setCustomValidity(''));
  get('lower').dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(get('upper').getAttribute('aria-invalid'), null);
  assert.equal(get('upper').getAttribute('aria-describedby'), 'hint');
  assert.equal(get('model').getAttribute('aria-invalid'), 'true');
  get('preset').addEventListener('change', () => get('model').setCustomValidity(''));
  get('preset').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(get('model').getAttribute('aria-invalid'), null);
  assert.equal(document.querySelectorAll('.nd-field-error').length, 1);
  assert.equal(get('manual').getAttribute('aria-invalid'), 'true');
  window.close();
});
