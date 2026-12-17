import { DRAG_MODE, NiiVue, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';
import { mountFreeBrowse } from 'freebrowse';
import freebrowseStyles from 'freebrowse/style.css?inline';
import workspaceStyles from '@neurodesk/webapp-components/styles/imaging-workspace.css?inline';
import { bindTouchGestures } from './touch-gestures.js';
import { LOCKED_ATTRIBUTE, applyDrawingLock } from './drawing-lock.js';
import { activateRowName, labelSliders, syncRowNames } from './accessibility.js';

// Mounts FreeBrowse around a host-owned NiiVue instance inside an open shadow
// root. Returns { nv, ready, setDrawingLocked, destroy };
// await `ready` before loading files.
// `options` are NiiVue constructor options. `embed.canvasLabel` names the
// canvas for assistive technology; `embed.sidebar` opens FreeBrowse's panel.
export function mountViewer(element, options, embed = {}) {
  const { canvasLabel = 'Image viewer', sidebar = false } = embed;
  const shadow = element.shadowRoot || element.attachShadow({ mode: 'open' });
  shadow.replaceChildren();
  const style = document.createElement('style');
  // Locked drawing controls stay in place, dimmed, while a host edits the layer.
  // Hide FreeBrowse's remote-URL load form so embedded hosts remain strictly local.
  style.textContent = [
    freebrowseStyles,
    workspaceStyles,
    `[${LOCKED_ATTRIBUTE}] { opacity: 0.5; }`,
    '.nd-freebrowse form:has(input[aria-label="Volume or zarr URL"]),',
    '.nd-freebrowse form:has(input[aria-label="OME-Zarr store URL"]) { display: none !important; }',
  ].join('\n');
  const container = document.createElement('div');
  container.className = 'nd-freebrowse';
  shadow.append(style, container);
  let destroyed = false;
  let releaseGestures = null;
  let drawingLocked = false;
  const { promise: ready, resolve, reject } = Promise.withResolvers();
  const timeout = setTimeout(() => reject(new Error('FreeBrowse could not initialize its canvas. Reload the page to retry.')), 30_000);
  void ready.then(() => clearTimeout(timeout), () => clearTimeout(timeout));
  // FreeBrowse owns attachment but does not expose its asynchronous completion.
  class EmbeddedNiiVue extends NiiVue {
    async attachToCanvas(canvas, ...args) {
      if (destroyed) return this;
      canvas.id = 'gl1';
      canvas.setAttribute('aria-label', canvasLabel);
      try {
        const result = await super.attachToCanvas(canvas, ...args);
        if (destroyed) this.destroy();
        else {
          releaseGestures = bindTouchGestures(this, canvas, { dragModePan: DRAG_MODE.pan, sliceTypeRender: SLICE_TYPE.RENDER });
          resolve(this);
        }
        return result;
      } catch (error) {
        reject(error);
        return this;
      }
    }
  }
  const nv = new EmbeddedNiiVue(options);
  nv.sliceType = SLICE_TYPE.MULTIPLANAR;
  nv.showRender = SHOW_RENDER.ALWAYS;
  const handle = mountFreeBrowse(container, {
    nv,
    backend: null,
    persist: false,
    readUrlParams: false,
    dragDrop: false,
    sidebar,
    footer: false,
  });
  const syncHost = () => {
    const root = container.querySelector('.freebrowse-root');
    const dark = document.documentElement.dataset.neurodeskTheme !== 'light';
    if (root && root.classList.contains('dark') !== dark) root.classList.toggle('dark', dark);
    for (const [tab, label] of [['sceneDetails', 'Volumes'], ['surfaceDetails', 'Surfaces'], ['drawing', 'Drawing']]) {
      container.querySelector(`[role="tab"][id$="-trigger-${tab}"]`)?.setAttribute('aria-label', label);
    }
    for (const button of container.querySelectorAll('button:has(svg.lucide-eye), button:has(svg.lucide-eye-off)')) {
      button.setAttribute('aria-label', 'Toggle visibility');
    }
    syncRowNames(container);
    labelSliders(container);
    const inputs = container.querySelectorAll('input[type="file"]');
    inputs.forEach((input, index) => {
      input.dataset.neurodeskInput = index === 0 ? 'image' : 'surface';
    });
    if (drawingLocked) applyDrawingLock(container, true);
  };
  container.addEventListener('keydown', activateRowName);
  const observer = new MutationObserver(syncHost);
  observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-neurodesk-theme'] });
  // A host editing the drawing layer with its own tools locks FreeBrowse's
  // Drawing tab and "Edit as drawing" buttons for the session (drawing-lock.js).
  const setDrawingLocked = (locked) => {
    drawingLocked = Boolean(locked);
    applyDrawingLock(container, drawingLocked);
  };
  return {
    nv,
    ready,
    setDrawingLocked,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      reject(new Error('FreeBrowse viewer was closed before initialization completed.'));
      clearTimeout(timeout);
      observer.disconnect();
      releaseGestures?.();
      handle.destroy();
      nv.destroy();
    },
  };
}
