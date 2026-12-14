import { sendHandoff } from '../handoff/index.js';

function button(document, label, action) {
  const element = document.createElement('button');
  element.className = 'nd-btn nd-btn-secondary nd-btn-sm';
  element.type = 'button';
  element.textContent = label;
  element.onclick = action;
  return element;
}

// Call render() with no actions when the result is invalidated. A slow HEAD
// request or IndexedDB write must never send a superseded result.
export function createResultTransfers(anchor, source, onError) {
  const document = anchor.ownerDocument;
  let pending;
  let controls = [];
  let disabled = false;
  const sync = () => {
    for (const control of controls) control.disabled = disabled || Boolean(pending);
  };
  const clear = () => {
    pending?.abort();
    pending = null;
    for (const control of controls) control.remove();
    controls = [];
  };
  document.defaultView.addEventListener('pagehide', clear);
  return {
    setDisabled(value) {
      disabled = value;
      sync();
    },
    render(actions = []) {
      clear();
      for (const { target, title, files } of actions) {
        const control = button(document, 'Open in ' + title, async () => {
          const controller = new AbortController();
          pending = controller;
          sync();
          try {
            await sendHandoff({ target, files, source, document, signal: controller.signal });
          } catch (error) {
            if (!controller.signal.aborted) onError(error.message);
          } finally {
            if (pending === controller) pending = null;
            sync();
          }
        });
        control.dataset.transferTarget = target;
        controls.push(control);
      }
      anchor.after(...controls);
      sync();
    },
  };
}

// Only explicitly collected two-dimensional frames form a time series.
// Preserve acquisition order even when the original names sort differently.
export function createTrackingFrames(anchor, source, status) {
  const document = anchor.ownerDocument;
  const frames = [];
  let current;
  let grid;
  let busy = false;
  const add = button(document, 'Add label frame', () => {
    if (grid && grid !== current.grid) {
      status('Frame dimensions differ. Clear the series to start another.', true);
      return;
    }
    if (frames.some(frame => frame.name === current.file.name)) {
      status('This frame name is already in the series.', true);
      return;
    }
    grid = current.grid;
    frames.push(current.file);
    render();
    status('Added ' + current.file.name + ' as frame ' + frames.length);
  });
  const clear = button(document, 'Clear frames', () => {
    frames.length = 0;
    grid = null;
    render();
    status('Frame series cleared');
  });
  anchor.after(add, clear);
  const transfers = createResultTransfers(clear, source, message => status(message, true));
  function render() {
    add.hidden = !current;
    add.disabled = busy || frames.length >= 512 || frames.includes(current?.file);
    clear.hidden = !frames.length;
    clear.disabled = busy;
    clear.textContent = 'Clear frames (' + frames.length + ')';
    transfers.render(frames.length < 2 ? [] : [{
      target: 'cell-tracker', title: 'Cell Tracker',
      files: frames.map((file, i) => new document.defaultView.File([file], 'frame-' + (i + 1) + '-' + file.name, { type: file.type })),
    }]);
    transfers.setDisabled(busy);
  }
  render();
  return {
    setBusy(value) {
      busy = value;
      render();
    },
    show(file, width, height, depth) {
      current = file && depth === 1 ? { file, grid: width + 'x' + height } : null;
      render();
    },
  };
}
