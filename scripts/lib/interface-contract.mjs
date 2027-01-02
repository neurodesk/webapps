// Canonical workspace UI contract constants shared between source-level tests
// (test/design-system.test.mjs) and the rendered interface audit
// (scripts/audit-interfaces.mjs).

export const HINT_MAX_CHARS = 90;
export const HINT_SELECTOR = '.nd-hint, .hint, .step-description, .option-description, .panel-heading p, p, small';
export const RENDERED_HINT_SELECTOR = '.nd-hint, .hint, .step-description, p, small';
export const SIDEBAR_SELECTOR = '#controls, .nd-imaging-controls, .app-sidebar, .sidebar, .control-panel, aside';
export const RENDERED_SIDEBAR_SELECTOR = '.nd-imaging-controls, .app-sidebar, #controls, .control-panel';
export const PRIMARY_SELECTOR = '.nd-btn-primary, .btn-primary';
export const CONSOLE_SELECTOR = 'nd-console, .nd-console-container, .console-container';
export const START_PAGE_SELECTOR = '.start-page:visible, #startPage:visible, #landingPage:visible, #welcomeLater:visible';
export const START_PAGE_MARKERS = Object.freeze([
  /class="[^"]*\bstart-page\b/,
  /id="startPage"/,
  /id="landingPage"/,
  /class="[^"]*\blanding-overlay\b/,
  /id="enterAppButton"/,
  /id="landingLaunch"/,
  /id="welcomeLater"/,
]);
export const UPLOAD_INPUT_KINDS = Object.freeze([
  'image',
  'model',
  'surface',
  'protocol',
  'gradients',
  'metadata',
  'dataset',
  'mask',
]);
export const IDLE_STATUS = 'Drag and drop files';
