import { createElement } from './dom.js';
import { clearResolvedFieldErrors, showFieldError } from './fieldError.js';

const MIN_WIDTH = 280;
const MAX_WIDTH = 520;
const DEFAULT_WIDTH = 320;

export function bindWorkspaceLayout(workspace, header, controls) {
  const doc = workspace.ownerDocument;
  const make = (tag, props) => createElement(tag, { ...props, ownerDocument: doc });
  const tools = make('div', { className: 'nd-workspace-tools' });
  function action(label, path) {
    const button = make('button', {
      type: 'button',
      title: label,
      'aria-label': label,
      className: 'nd-app-bar__action',
      html: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`,
    });
    tools.append(button);
    return button;
  }
  const toggle = action('Toggle sidebar', 'M3 4h18v16H3zM10 4v16');
  toggle.setAttribute('aria-expanded', 'true');
  if (controls.id) toggle.setAttribute('aria-controls', controls.id);
  toggle.addEventListener('click', () => {
    const collapsed = workspace.toggleAttribute('data-sidebar-collapsed');
    toggle.setAttribute('aria-expanded', String(!collapsed));
  });

  const divider = make('div', {
    className: 'nd-workspace-divider',
    role: 'separator',
    tabindex: 0,
    title: 'Drag or use arrow keys to resize the sidebar. Double-click to reset.',
    'aria-label': 'Sidebar width',
    'aria-orientation': 'vertical',
    'aria-valuemin': MIN_WIDTH,
    'aria-valuemax': MAX_WIDTH,
    'aria-valuenow': DEFAULT_WIDTH,
  });
  function resize(value) {
    const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(value)));
    divider.setAttribute('aria-valuenow', width);
    workspace.setAttribute('data-sidebar-resized', '');
    workspace.style.setProperty('--nd-sidebar-width', `${width}px`);
  }
  // Some scientific viewers use a wider sidebar, with different defaults
  // at tablet and desktop widths. Reset by yielding back to their grid.
  function syncWidth() {
    const width = Math.round(controls.getBoundingClientRect().width);
    divider.setAttribute('aria-valuenow', width || DEFAULT_WIDTH);
  }
  function resetWidth() {
    workspace.removeAttribute('data-sidebar-resized');
    workspace.style.removeProperty('--nd-sidebar-width');
    syncWidth();
  }
  divider.addEventListener('focus', syncWidth);
  divider.addEventListener('pointerdown', event => {
    if (event.button === 0) divider.setPointerCapture(event.pointerId);
  });
  divider.addEventListener('pointermove', event => {
    if (divider.hasPointerCapture(event.pointerId)) resize(event.clientX - workspace.getBoundingClientRect().left);
  });
  divider.addEventListener('dblclick', resetWidth);
  divider.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      resetWidth();
      return;
    }
    const width = Number(divider.getAttribute('aria-valuenow'));
    const value = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: MIN_WIDTH, End: MAX_WIDTH }[event.key];
    if (value === undefined) return;
    event.preventDefault();
    resize(value);
  });

  const expand = action('Full-screen viewer', 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5');
  const exit = make('button', { className: 'nd-btn nd-btn-secondary nd-btn-sm nd-viewer-exit', type: 'button', text: 'Exit full screen', hidden: true });
  header.append(tools);
  controls.after(divider);
  workspace.append(exit);
  if (doc.defaultView?.matchMedia?.('(min-width: 781px)').matches) syncWidth();
  function restore() {
    if (exit.hidden) return;
    workspace.removeAttribute('data-viewer-focus');
    exit.hidden = true;
    expand.focus({ preventScroll: true });
  }
  expand.addEventListener('click', () => {
    workspace.setAttribute('data-viewer-focus', '');
    exit.hidden = false;
    exit.focus({ preventScroll: true });
    // Embedded hosts can disallow fullscreen. The viewport layout works there too.
    workspace.requestFullscreen?.().catch(() => {});
  });
  workspace.addEventListener('fullscreenchange', () => {
    if (doc.fullscreenElement !== workspace) restore();
  });
  exit.addEventListener('click', () => {
    if (doc.fullscreenElement === workspace) void doc.exitFullscreen();
    else restore();
  });
  workspace.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !exit.hidden && !event.defaultPrevented && !doc.fullscreenElement) restore();
  });
  controls.addEventListener('invalid', event => {
    if (event.target.closest('.nd-field') && event.target.matches('input:not([type="file"]), select, textarea')) {
      showFieldError(event.target, event.target.validationMessage, { focus: false });
    }
  }, true);
  // Let each control's own event handler update dependent fields first.
  const recheck = () => clearResolvedFieldErrors(controls);
  for (const type of ['input', 'change', 'click']) controls.addEventListener(type, recheck);
  controls.addEventListener('reset', () => queueMicrotask(recheck));
}
