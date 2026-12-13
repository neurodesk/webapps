import { createElement } from '../core/dom.js';

/**
 * A same-grid 3D comparison for a single-volume NiiVue viewer. The original
 * gets its own lazy viewer. The result keeps its canvas, tools and interactions.
 * The host enables the control only while the matching result is on screen.
 */
export function createVolumeComparison({ viewer, canvas, createViewer, onError }) {
  const wrapper = canvas.parentElement;
  const doc = wrapper.ownerDocument;
  const make = (tag, props) => createElement(tag, { ...props, ownerDocument: doc });
  const tools = make('div', { className: 'nd-comparison-tools', hidden: true });
  const mode = make('select', { 'aria-label': 'Compare with input' });
  for (const [value, text] of [['single', 'Result only'], ['split', 'Side by side'], ['swipe', 'Swipe']]) {
    mode.append(make('option', { value, text }));
  }
  const slider = make('input', { type: 'range', 'aria-label': 'Original image width', min: 0, max: 100, value: 50, hidden: true });
  // NiiVue can replace the canvas on a WebGPU to WebGL fallback. Keep
  // visibility on its stable host so a cloned canvas cannot cover the result.
  const layer = make('div', { className: 'nd-comparison-reference', hidden: true });
  const original = make('canvas', { className: 'nd-comparison-original', 'aria-label': 'Original image' });
  layer.append(original);
  const left = make('span', { className: 'nd-comparison-label', text: 'Original', hidden: true });
  const right = make('span', { className: 'nd-comparison-label nd-comparison-label-end', text: 'Result', hidden: true });
  tools.append(make('span', { text: 'Compare' }), mode, slider);
  wrapper.before(tools);
  wrapper.append(layer, left, right);
  let reference;
  let file;
  let revision = 0;
  let tail = Promise.resolve();

  function layout(value) {
    mode.value = value;
    const single = value === 'single';
    layer.hidden = single;
    left.hidden = single;
    right.hidden = single;
    slider.hidden = value !== 'swipe';
    if (single) delete wrapper.dataset.comparison;
    else wrapper.dataset.comparison = value;
  }

  function close() {
    revision++;
    mode.disabled = false;
    if (!layer.hidden) {
      viewer.broadcastTo();
      reference?.broadcastTo();
      layout('single');
      // Keep a single GPU context for reuse but release the previous data.
      tail = tail.then(() => reference?.removeAllVolumes()).catch(onError);
    }
  }

  async function compare(version, input) {
    if (version !== revision) return;
    if (!reference) {
      const candidate = createViewer();
      try {
        await candidate.attachToCanvas(layer.querySelector('canvas'));
        reference = candidate;
      } catch (error) {
        // A partial attach can leave a graphics context and event handlers.
        layer.replaceChildren(original.cloneNode());
        candidate.destroy?.();
        throw error;
      }
    }
    if (version !== revision) return;
    reference.isLegendVisible = false;
    await reference.loadVolumes([{ url: input, name: input.name, colormap: 'gray' }]);
    if (version !== revision) return;
    // Drive the initial sync from the already displayed result. A direct
    // crosshair assignment would trigger a location read before the first draw.
    reference.sliceType = viewer.sliceType;
    const sync = { '2d': true, '3d': true, sliceType: true, calMin: true, calMax: true };
    viewer.broadcastTo(reference, sync);
    reference.broadcastTo(viewer, sync);
    viewer.drawScene();
    mode.disabled = false;
  }

  mode.addEventListener('change', () => {
    if (mode.value === 'single') return close();
    const loading = layer.hidden;
    layout(mode.value);
    if (!loading) return;
    mode.disabled = true;
    const version = ++revision;
    const input = file;
    tail = tail.then(() => compare(version, input)).catch(error => {
      if (revision !== version) return;
      close();
      onError(error);
    });
  });
  slider.addEventListener('input', () => {
    wrapper.style.setProperty('--nd-compare-width', slider.value + '%');
    slider.setAttribute('aria-valuetext', slider.value + '% original');
  });
  return {
    setBusy(busy) {
      tools.inert = busy;
      if (busy) close();
    },
    setOriginal(input) {
      close();
      file = input;
      tools.hidden = !input;
    },
    close,
  };
}
