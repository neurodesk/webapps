import { filesFromDataTransferItems } from '../file-io/detectFiles.js';
import { ConsoleOutput } from './ConsoleOutput.js';

// Kinds that go to an input of their own when the page has one; anything else
// is the session's main input. Recognised by extension only.
const AUXILIARY_KINDS = [
  ['gradients', /(^|\.)(bvals?|bvecs?)$/i],
  ['model', /\.(onnx|basis)$/i],
  ['protocol', /\.(toml|txt)$/i],
  ['metadata', /\.(tsv|csv)$/i],
];
// A `mask` input takes a mask the user chooses for it; a drop never fills it and it never leads.
const AUXILIARY = new Set([...AUXILIARY_KINDS.map(([kind]) => kind), 'mask']);
// An app that handles drops itself marks the region; NiiVue canvases elsewhere are taken over.
const OWNED = '[data-drop-target], .nd-file, .file-upload-zone, .file-drop, .upload-zone';
const PROGRESS_MANAGER_KEY = Symbol.for('neurodesk.progressManager');
const PAGE_DROP_CONTROLLER_KEY = Symbol.for('neurodesk.pageDropController');
const UNDO_MS = 8000;
const HIDE_MS = 150;
const SCAN_FILE = /\.(nii(?:\.gz)?|mgz|mgh|png|jpe?g|webp|tiff?)$/i;

// Recognise MRI contrast hints from BIDS suffixes and common clinical filenames so multi-contrast
// drops route each scan to the slot matching its `data-contrast` attribute regardless of file order.
const CONTRAST_PATTERNS = [
  ['t1c', ['t1c', 't1ce', 't1gd', 't1post', 't1contrast', 'cet1', 'postcontrast']],
  ['flair', ['flair', 't2flair', 't2f', 'fla']],
  ['t1', ['t1w', 't1', 't1n', 't1native', 't1pre', 'mprage', 'mp2rage']],
  ['t2', ['t2w', 't2', 't2star', 't2s']],
  ['pd', ['pdw', 'pd']],
  ['mt', ['mtw', 'mton']],
];

function normaliseContrastTag(value) {
  const tag = String(value ?? '').trim().toLowerCase();
  if (!tag) return null;
  if (tag === 't1w' || tag === 't1n') return 't1';
  if (tag === 't2f') return 'flair';
  if (tag === 't2w') return 't2';
  if (tag === 'pdw') return 'pd';
  if (tag === 'mtw') return 'mt';
  return tag;
}

// Tokens that introduce a registration target space/contrast (everything at and after them
// names the target, not the image's own contrast).
const REG_TARGET_TOKENS = new Set(['to', 'in', 'reg', 'registered']);
// Numeric-entity prefixes where a following '2' is an identifier (e.g. sub-2, run-2), not "to".
const NUMERIC_PREFIX_TOKENS = new Set([
  'sub', 'ses', 'run', 'echo', 'part', 'acq', 'rec', 'dir', 'inv', 'flip', 'split', 'chunk',
  'pat', 'patient', 'visit', 'scan', 'id', 'case', 's', 'p', 'v', 't',
]);
const CONTRAST_AGENT_TOKENS = new Set(['gd', 'gad', 'ce', 'post', 'postcontrast', 'contrast']);

/** Detect an MRI contrast role ('t1', 'flair', 't1c', 't2', 'pd', 'mt') from a filename, or null. */
export function detectScanContrast(name) {
  let stem = String(name ?? '').replace(SCAN_FILE, '').toLowerCase();
  if (!stem) return null;
  // Strip BIDS space-<label> entities before inspecting contrast tokens.
  stem = stem.replace(/(?:^|[_-])space-[a-z0-9]+(?=[_-]|$)/g, '');
  const hasBidsCe = /(?:^|[_-])ce-[a-z0-9]+(?=[_-]|$)/.test(stem);
  const rawTokens = stem.split(/[^a-z0-9]+/).filter(Boolean);
  if (!rawTokens.length) return null;
  // Scan tokens and stop at registration-target markers (to, 2, in, reg, registered) only after
  // a contrast has already been seen, so source names like FLAIR_to_T1, FLAIR_2_T1 and flair_reg_t1
  // keep their source contrast while MS_2_FLAIR, 1_2_FLAIR and brain_in_flair still match FLAIR.
  const tokens = [];
  const matches = new Set();
  for (let i = 0; i < rawTokens.length; i += 1) {
    const raw = rawTokens[i];
    if (matches.size > 0 && REG_TARGET_TOKENS.has(raw)) break;
    if (matches.size > 0 && raw === '2' && i + 1 < rawTokens.length && !NUMERIC_PREFIX_TOKENS.has(rawTokens[i - 1])) break;
    tokens.push(raw);
    const token = raw.replace(/^[23]d(?=[a-z])/, '');
    for (const [contrast, names] of CONTRAST_PATTERNS) {
      if (names.includes(token)) {
        matches.add(contrast);
        break;
      }
    }
  }
  if (!tokens.length) return null;
  // T2-FLAIR (e.g. T2_FLAIR.nii) is a single contrast: FLAIR.
  if (matches.size === 2 && matches.has('t2') && matches.has('flair')) {
    matches.delete('t2');
  }
  // BIDS ce-<agent> or contrast-agent tokens paired with T1 denote post-contrast T1 (t1c).
  if (matches.has('t1') && (hasBidsCe || tokens.some(t => CONTRAST_AGENT_TOKENS.has(t)))) {
    matches.delete('t1');
    matches.add('t1c');
  }
  if (matches.size !== 1) return null;
  return [...matches][0];
}
// A dropped BIDS diffusion dataset is one input: its runs, gradients and sidecars stay together.
// Other BIDS images (for example sub-01/anat/*_T1w and *_T2w) still fill the image slots in turn.
const BIDS_DWI_IMAGE = /(^|\/)sub-[A-Za-z0-9]+\/(ses-[A-Za-z0-9]+\/)?dwi\/[^/]*_dwi\.nii(\.gz)?$/i;
const BIDS_SUBJECT_FILE = /(^|\/)sub-[A-Za-z0-9]+\/(ses-[A-Za-z0-9]+\/)?(?:anat|dwi|func|fmap|perf|meg|eeg|ieeg|beh|micr)\//i;
const BIDS_TABLE_TSV = /^(?:participants|sessions|samples|phenotype|.*_(?:sessions|scans|events|channels|electrodes|coordsystem|physio|stim|beh))\.tsv$/i;
const BIDS_TABLE_PATH = /(?:^|\/)(?:phenotype|sourcedata|derivatives)\/[^/]+\.tsv$/i;
const relativePathOf = file => file.webkitRelativePath || file._webkitRelativePath || '';
const inBidsDwiDataset = file => BIDS_DWI_IMAGE.test(relativePathOf(file));
const inBidsDataset = file => BIDS_SUBJECT_FILE.test(relativePathOf(file));
const topFolder = rel => (rel.includes('/') ? rel.split('/')[0] : '');

// The automation contract's hidden input (automation/app-automation.js) takes runs, not people's files.
const AUTOMATION_INPUT = 'neurodesk-input-transfer';
const CONSOLE_OUTPUT_SELECTOR = 'nd-console .nd-console-output, .nd-console-output, .console-output, #consoleOutput';
const usable = input => input.id !== AUTOMATION_INPUT && !input.matches(':disabled, [webkitdirectory]') && !input.closest('[inert], dialog:not([open])');
const hasClassifiedInputs = scope => [...(scope?.querySelectorAll('input[type="file"][data-neurodesk-input]') ?? [])]
  .some(input => input.id !== AUTOMATION_INPUT && !input.matches('[webkitdirectory]'));

/** The classified file inputs that can take files now. */
export function classifiedInputs(scope) {
  return [...(scope?.querySelectorAll('input[type="file"][data-neurodesk-input]') ?? [])].filter(usable);
}

/**
 * The input a session starts from: the first classified file input that is not
 * auxiliary (a model, parameters, gradients, metadata or a mask), else the first one.
 */
export function primaryInput(scope) {
  const inputs = classifiedInputs(scope);
  return inputs.find(input => !AUXILIARY.has(input.dataset.neurodeskInput)) ?? inputs[0] ?? null;
}

/**
 * Pair dropped files with inputs: a file of an auxiliary kind goes to the first
 * input of that kind. Individual scans fill empty image slots in order (never a
 * `mask` input, which only its own picker fills);
 * DICOM slices, a BIDS diffusion dataset and other files stay together at the primary input.
 */
function acceptsExtension(input, name) {
  const accept = (input.accept ?? input.getAttribute?.('accept') ?? '').trim();
  if (!accept) return true;
  const tokens = accept.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length || !tokens.every(t => t.startsWith('.'))) return true;
  const lower = name.toLowerCase();
  return tokens.some(ext => lower.endsWith(ext));
}

export function routeFiles(files, inputs, primary, occupied = new Set()) {
  const hasBidsDataset = files.some(inBidsDataset);
  const bidsRoots = new Set(files.filter(inBidsDataset).map(file => topFolder(relativePathOf(file))).filter(Boolean));
  const isBidsTable = file => {
    const rel = relativePathOf(file);
    return BIDS_TABLE_TSV.test(file.name)
      || BIDS_TABLE_PATH.test(rel)
      || (/\.tsv$/i.test(file.name) && bidsRoots.size > 0 && bidsRoots.has(topFolder(rel)));
  };
  if (primary && files.some(inBidsDwiDataset)) {
    const metadataInput = inputs.find(candidate => candidate.dataset.neurodeskInput === 'metadata');
    const primaryFiles = [];
    const metadataFiles = [];
    for (const file of files) {
      if (metadataInput && /\.(csv|tsv)$/i.test(file.name) && !isBidsTable(file) && acceptsExtension(metadataInput, file.name)) {
        metadataFiles.push(file);
      } else {
        primaryFiles.push(file);
      }
    }
    const routed = [];
    if (primaryFiles.length) routed.push([primary, primaryFiles]);
    if (metadataFiles.length) routed.push([metadataInput, metadataFiles]);
    return routed;
  }
  const plan = new Map();
  // Registration slots form one input group. Other image pickers (e.g. a lesion
  // map) must never capture a replacement scan, even when the pair is full.
  const pair = primary?.closest?.('nd-image-pair');
  const images = primary?.dataset.neurodeskInput === 'image'
    ? inputs.filter(input => input.dataset.neurodeskInput === 'image' && (!pair || pair.contains(input)))
    : [];
  const empty = images.filter(input => !occupied.has(input) && !input.files?.length);
  const slots = [...empty, ...images.filter(input => !empty.includes(input))];
  const slotContrasts = new Map(
    slots.map(input => [input, normaliseContrastTag(input.dataset?.contrast)]).filter(([, contrast]) => contrast)
  );
  // Pre-assign scan files whose filename unambiguously names an image slot's `data-contrast`.
  // Ambiguous or unlabelled files then fill the remaining unclaimed slots by elimination,
  // falling back to drop order as on main.
  const contrastAssignments = new Map();
  const claimedSlots = new Set();
  if (slotContrasts.size > 0 && slots.length > 1) {
    for (const file of files) {
      const rawKind = AUXILIARY_KINDS.find(([, pattern]) => pattern.test(file.name))?.[0];
      const kind = rawKind === 'metadata' && hasBidsDataset && isBidsTable(file) ? undefined : rawKind;
      if (kind || !SCAN_FILE.test(file.name)) continue;
      const detected = detectScanContrast(file.name);
      if (!detected) continue;
      const match = slots.find(slot => slotContrasts.get(slot) === detected && !claimedSlots.has(slot))
        ?? slots.find(slot => slotContrasts.get(slot) === detected);
      if (match) {
        contrastAssignments.set(file, match);
        claimedSlots.add(match);
      }
    }
  }
  const fallbackSlots = slots.filter(slot => !claimedSlots.has(slot));
  const orderSlots = fallbackSlots.length ? fallbackSlots : slots;
  let slotIndex = 0;
  for (const file of files) {
    const rawKind = AUXILIARY_KINDS.find(([, pattern]) => pattern.test(file.name))?.[0];
    const kind = rawKind === 'metadata' && hasBidsDataset && isBidsTable(file) ? undefined : rawKind;
    let input = (kind && inputs.find(candidate => candidate.dataset.neurodeskInput === kind && acceptsExtension(candidate, file.name))) || primary;
    if (!kind && slots.length > 1 && SCAN_FILE.test(file.name)) {
      input = contrastAssignments.get(file) ?? orderSlots[slotIndex++ % orderSlots.length];
    }
    if (!input) continue;
    if (!plan.has(input)) plan.set(input, []);
    plan.get(input).push(file);
  }
  return [...plan];
}

/**
 * Put files on a file input and let the app's own change handler load them.
 * `replace` first fires `nd-replace` on the input, so an app whose input adds
 * to a file list (marked `data-appends`) can clear it. Such an app fires
 * `nd-files` (detail.files) on the input whenever its list changes otherwise.
 * The event's `detail.undo` tells the Undo of a page drop from a drop.
 */
export function deliverFiles(input, files, { replace = false, undo = false } = {}) {
  if (replace) input.dispatchEvent(new CustomEvent('nd-replace', { bubbles: true, detail: { undo } }));
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * Deliver files into the active page using the shared page-drop transaction
 * (preserving occupied-slot tracking, generation cancellation, append semantics
 * and Undo). Pass `target` for targeted input delivery; omit it for page-wide
 * routing across classified inputs.
 */
export function openFilesInPage(doc = globalThis.document, files = [], { target = null } = {}) {
  if (!files?.length) return false;
  const controller = doc?.[PAGE_DROP_CONTROLLER_KEY];
  if (controller) return controller.openFiles(files, { target });
  if (target) {
    if (!target.isConnected || !usable(target)) return false;
    deliverFiles(target, files);
    return true;
  }
  const primary = primaryInput(doc);
  if (!primary) return false;
  const plan = routeFiles(files, classifiedInputs(doc), primary);
  if (!plan.length) return false;
  for (const [input, group] of plan) deliverFiles(input, group, { replace: true });
  return true;
}

export function droppedFileNames(transfer) {
  const names = [];
  if (transfer?.items?.length) {
    for (const item of transfer.items) {
      const name = item?.webkitGetAsEntry?.()?.name || item?.getAsFile?.()?.name || '';
      if (name) names.push(name);
    }
  }
  if (!names.length && transfer?.files?.length) {
    for (const file of transfer.files) {
      if (file?.name) names.push(file.name);
    }
  }
  return names;
}

function logDropMessage(doc, message, level = 'warning') {
  const ndConsole = doc?.querySelector?.('nd-console');
  if (ndConsole && typeof ndConsole.log === 'function') {
    const channel = Array.isArray(ndConsole.channels) && ndConsole.channels.includes('technical')
      ? 'technical'
      : undefined;
    ndConsole.log(message, level, channel);
    return true;
  }
  const output = doc?.querySelector?.(CONSOLE_OUTPUT_SELECTOR);
  if (!output) return false;
  ConsoleOutput.forElement(output).log(message, level);
  return true;
}

function showDropStatus(doc, message) {
  const progress = doc?.[PROGRESS_MANAGER_KEY];
  if (progress?.setError) {
    progress.setError(message);
    return true;
  }
  const text = doc?.querySelector?.('footer#status .nd-status-text, #statusText, #statusMsg');
  if (text) {
    text.textContent = message;
    text.classList?.add('error');
    return true;
  }
  return false;
}

function dispatchDropNotice(doc, type, detail) {
  const EventCtor = doc?.defaultView?.CustomEvent ?? globalThis.CustomEvent;
  if (EventCtor) doc?.dispatchEvent?.(new EventCtor(type, { detail }));
}

function isTaskActive(doc) {
  return Boolean(doc?.[PROGRESS_MANAGER_KEY]?.isRunActive?.() || doc?.querySelector?.('footer#status[data-running]'));
}

export function disabledDropReason(doc, { field = false } = {}) {
  if (isTaskActive(doc)) return 'another task is in progress';
  return field ? 'this input is currently unavailable' : 'inputs are currently unavailable';
}

export function cancelDropReason(doc) {
  return isTaskActive(doc) ? 'another task is in progress' : 'cancelled before reading finished';
}

export function observeInputUnavailable(doc, input, isUnavailable, onUnavailable) {
  const Observer = doc?.defaultView?.MutationObserver;
  if (!Observer || !input) return () => {};
  const ancestors = new Set();
  const observer = new Observer(records => {
    const becameUnavailable = isUnavailable() || records.some(record => {
      if (record.type === 'childList') {
        return [...record.removedNodes].some(node => node === input || node.contains?.(input));
      }
      if (record.type !== 'attributes' || !ancestors.has(record.target)) return false;
      if (record.attributeName === 'disabled') {
        return record.oldValue === null && (record.target === input || record.target.tagName === 'FIELDSET');
      }
      if (record.attributeName === 'inert') return record.oldValue === null;
      if (record.attributeName === 'open') return record.oldValue === null && record.target.tagName === 'DIALOG';
      return false;
    });
    if (becameUnavailable) {
      observer.disconnect();
      onUnavailable();
    }
  });
  const attrOptions = { attributes: true, attributeOldValue: true, attributeFilter: ['disabled', 'inert', 'open'] };
  let observedBody = false;
  for (let node = input; node && node.nodeType === 1; node = node.parentElement) {
    ancestors.add(node);
    if (node === doc.body) {
      observedBody = true;
      observer.observe(node, { ...attrOptions, childList: true, subtree: true });
    } else {
      observer.observe(node, attrOptions);
    }
  }
  if (doc.body && !observedBody) observer.observe(doc.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

export function reportIgnoredDrop(doc, names, reason) {
  const list = Array.isArray(names) ? names.filter(Boolean) : [];
  const subject = !list.length ? 'Dropped files' : list.length === 1 ? list[0] : `${list[0]} and ${list.length - 1} more`;
  const verb = list.length === 1 ? 'was' : 'were';
  const message = `${subject} ${verb} not loaded: ${reason}`;
  showDropStatus(doc, message);
  logDropMessage(doc, message, 'warning');
  dispatchDropNotice(doc, 'nd-drop-ignored', { message, names: list, reason });
  return message;
}

export function reportDropError(doc, error) {
  const message = `Could not read the dropped files: ${error?.message ?? error}`;
  const shown = showDropStatus(doc, message);
  logDropMessage(doc, message, 'error');
  if (!shown) console.error(error);
  dispatchDropNotice(doc, 'nd-drop-error', { message, error });
}

/**
 * Make the whole window a drop target. App drop handlers run first; a drop none
 * of them took (and any drop on a NiiVue canvas outside an app-owned region)
 * replaces the session through the app's normal inputs, with Undo in the
 * status bar to bring the previous inputs back.
 */
export function bindPageDrop(doc = globalThis.document) {
  // The shell and the example selector both install it; their module copies differ, so mark the document.
  const root = doc.documentElement;
  if (root.hasAttribute('data-nd-page-drop')) return null;
  root.setAttribute('data-nd-page-drop', '');
  const view = doc.defaultView;
  const previous = new WeakMap();
  const beforeExample = new WeakMap();
  const replacing = new WeakSet();
  let generation = 0;
  let replacementGeneration = 0;
  const overlay = doc.createElement('div');
  overlay.className = 'nd-drop-overlay';
  overlay.hidden = true;
  overlay.innerHTML = '<p>Drop to open</p>';
  doc.body.append(overlay);
  let undoTimer;
  let hideTimer;
  let undoSnapshot = null;
  let pendingDrop = null;

  const carriesFiles = event => event.dataTransfer?.types?.includes('Files');
  // NiiVue loads canvas drops itself, behind the app; capture takes those first. A viewer in a
  // shadow root (FreeBrowse) retargets its canvas's events to the host, so read the composed path.
  const path = event => event.composedPath?.() ?? [event.target];
  const unownedCanvas = event => path(event)[0] instanceof view.HTMLCanvasElement
    && !path(event).some(node => node instanceof view.Element && node.matches(OWNED));
  // Capture handles unowned canvases; bubble handles whatever no app handler took.
  const ours = event => (event.eventPhase === view.Event.CAPTURING_PHASE ? unownedCanvas(event) : !event.defaultPrevented && !unownedCanvas(event));

  // dragover repeats while the pointer is in the window, so the overlay hides once it stops.
  function show() {
    overlay.hidden = false;
    view.clearTimeout(hideTimer);
    hideTimer = view.setTimeout(() => { overlay.hidden = true; }, HIDE_MS);
  }

  function over(event) {
    if (!carriesFiles(event)) return;
    if (!ours(event)) {
      // A bubbling dragover some app handler took means that region owns the drop.
      if (event.defaultPrevented && !unownedCanvas(event)) overlay.hidden = true;
      return;
    }
    // Look the input up once per drag; dragover repeats every few milliseconds.
    if (overlay.hidden && !primaryInput(doc)) {
      if (hasClassifiedInputs(doc)) event.preventDefault();
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    show();
  }

  function replace(input, files, undo = false) {
    replacing.add(input);
    deliverFiles(input, files, { replace: true, undo });
    replacing.delete(input);
  }

  function withdrawUndo() {
    doc.querySelector('.nd-status-undo')?.remove();
    view.clearTimeout(undoTimer);
    undoSnapshot = null;
  }

  function syncPendingDrop(next) {
    const wasPending = Boolean(pendingDrop);
    pendingDrop = next;
    const isPending = Boolean(pendingDrop);
    if (wasPending !== isPending) {
      root.toggleAttribute('data-nd-page-drop-pending', isPending);
      doc.dispatchEvent(new view.CustomEvent('nd-page-drop-pending', { detail: { pending: isPending } }));
    }
  }

  function supersede(cancelReason = null) {
    generation += 1;
    if (!cancelReason) replacementGeneration = generation;
    if (pendingDrop) {
      pendingDrop.stopObserving?.();
      if (cancelReason) {
        pendingDrop.cancelReason = cancelReason;
        pendingDrop.cancelAtReplacement = replacementGeneration;
      }
      syncPendingDrop(null);
    }
    withdrawUndo();
  }

  function scheduleUndoExpiry() {
    view.clearTimeout(undoTimer);
    undoTimer = view.setTimeout(() => {
      // A large preview can take longer than the whole Undo interval. Keep
      // Undo usable while loading, even before the app reports its new files. An input that
      // takes more files meanwhile (`data-queues`) is not disabled then.
      if (doc[PROGRESS_MANAGER_KEY]?.isRunActive?.() && undoSnapshot?.some(([input]) => input.matches(':disabled, [data-queues]'))) {
        scheduleUndoExpiry();
      } else {
        withdrawUndo();
      }
    }, UNDO_MS);
  }

  function offerUndo(snapshot) {
    withdrawUndo();
    const status = doc.querySelector('footer#status, #status');
    if (!status || !snapshot.length) return;
    undoSnapshot = snapshot;
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'nd-status-undo';
    button.textContent = 'Undo';
    button.addEventListener('click', () => {
      supersede();
      for (const [input, files] of snapshot) replace(input, files, true);
    });
    status.append(button);
    scheduleUndoExpiry();
  }

  function applyRoutedFiles(files, current, initialPrimary, initialInputs) {
    if (current !== generation || !files.length || !initialPrimary.isConnected || !usable(initialPrimary)) return false;
    const activeInputs = initialInputs.filter(input => input.isConnected && usable(input));
    const occupied = new Set(initialInputs.filter(input => previous.get(input)?.length));
    const plan = routeFiles(files, activeInputs, initialPrimary, occupied);
    if (!plan.length) return false;
    const multiImage = activeInputs.filter(input => input.dataset.neurodeskInput === 'image').length > 1;
    const snapshot = plan
      .filter(([input]) => previous.has(input) || occupied.size || multiImage)
      .map(([input]) => [input, previous.get(input) ?? []]);
    undoSnapshot = snapshot;
    for (const [input, group] of plan) {
      replace(input, group);
      // A change handler may already have cleared or rejected this drop.
      if (current !== generation) return true;
    }
    offerUndo(snapshot);
    return true;
  }

  function openFiles(files, { target = null } = {}) {
    if (!files?.length) return false;
    if (target) {
      if (!target.isConnected || !usable(target)) return false;
      supersede();
      deliverFiles(target, files);
      return true;
    }
    const primary = primaryInput(doc);
    if (!primary) return false;
    supersede();
    const current = generation;
    return applyRoutedFiles(files, current, primary, classifiedInputs(doc));
  }

  function drop(event) {
    if (!carriesFiles(event) || !ours(event)) return;
    // Even without an input to take them, a dropped file must not navigate away from the session.
    event.preventDefault();
    const names = droppedFileNames(event.dataTransfer);
    const primary = primaryInput(doc);
    if (!primary) {
      event.stopPropagation();
      overlay.hidden = true;
      if (hasClassifiedInputs(doc)) reportIgnoredDrop(doc, names, disabledDropReason(doc));
      return;
    }
    event.stopPropagation();
    overlay.hidden = true;
    supersede();
    const current = generation;
    const inputs = classifiedInputs(doc);
    const pending = { generation: current, names, cancelReason: null, cancelAtReplacement: 0, stopObserving: null };
    syncPendingDrop(pending);
    pending.stopObserving = observeInputUnavailable(
      doc,
      primary,
      () => !primary.isConnected || !usable(primary),
      () => { if (pendingDrop === pending) supersede(disabledDropReason(doc)); },
    );
    filesFromDataTransferItems(event.dataTransfer.items).then(files => {
      pending.stopObserving?.();
      const resolvedNames = names.length ? names : files.map(file => file?.name).filter(Boolean);
      if (current !== generation) {
        if (pendingDrop === pending) syncPendingDrop(null);
        if (pending.cancelReason && pending.cancelAtReplacement === replacementGeneration) {
          reportIgnoredDrop(doc, resolvedNames, pending.cancelReason);
        }
        return;
      }
      if (!files.length) {
        if (pendingDrop === pending) syncPendingDrop(null);
        return;
      }
      if (!primary.isConnected || !usable(primary)) {
        if (pendingDrop === pending) syncPendingDrop(null);
        reportIgnoredDrop(doc, resolvedNames, disabledDropReason(doc));
        return;
      }
      try {
        applyRoutedFiles(files, current, primary, inputs);
      } finally {
        if (pendingDrop === pending) syncPendingDrop(null);
      }
    }).catch(error => {
      pending.stopObserving?.();
      if (pendingDrop === pending) syncPendingDrop(null);
      if (current !== generation) {
        if (pending.cancelReason && pending.cancelAtReplacement === replacementGeneration) {
          reportIgnoredDrop(doc, names, pending.cancelReason);
        }
        return;
      }
      reportDropError(doc, error);
    });
  }

  // Remember each input's files so a later drop can be undone; an appending input keeps its whole list.
  function remember(event) {
    const input = event.target;
    if (!(input instanceof view.HTMLInputElement) || input.type !== 'file') return;
    // Undo can explicitly restore an empty slot. A dismissed picker is not a replacement.
    if (!input.files?.length && !replacing.has(input)) return;
    if (!replacing.has(input)) supersede();
    const kept = input.hasAttribute('data-appends') && !replacing.has(input) ? previous.get(input) ?? [] : [];
    previous.set(input, [...kept, ...input.files]);
  }

  const sameFiles = (a, b) => a.length === b.length && a.every((file, idx) => file === b[idx]);

  // Native input owners report their loaded list; nd-file-field emits a different, promise-valued contract.
  function sync(event) {
    const input = event.target;
    if (!(input instanceof view.HTMLInputElement) || input.type !== 'file' || !input.hasAttribute('data-neurodesk-input')) return;
    const files = event.detail?.files;
    if (!files?.[Symbol.iterator]) return;
    const next = [...files];
    const prior = previous.get(input) ?? [];
    // When an app opts an input in with `restoreWithUndo: true`, record its prior files on the
    // active Undo snapshot if the drop updated or cleared it via `nd-files`. Apps that do not
    // handle same-turn auxiliary replay (e.g. N4's mask loader) stay unaffected.
    if (
      undoSnapshot?.length
      && event.detail.restoreWithUndo === true
      && event.detail.cancelPending !== true
      && !undoSnapshot.some(([el]) => el === input)
      && (prior.length > 0 || !sameFiles(prior, next))
    ) {
      undoSnapshot.push([input, prior]);
    }
    previous.set(input, next);
    if (event.detail.cancelPending === true) supersede(cancelDropReason(doc));
    else if (undoSnapshot?.some(([field]) => field === input)) scheduleUndoExpiry();
  }

  // Until an example succeeds, the current files are still the user's inputs.
  // On success keep any fresh reports from the app, including explicit clears.
  function exampleStatus(event) {
    const selector = event.target;
    const state = event.detail?.state;
    if (state === 'loading' || state === 'ready') supersede();
    if (state === 'loading') {
      if (!beforeExample.has(selector)) {
        const inputs = (selector.uploadScope ?? doc).querySelectorAll('input[type="file"][data-neurodesk-input]');
        beforeExample.set(selector, [...inputs].map(input => [input, previous.get(input)]));
      }
      return;
    }
    if (state === 'ready') {
      for (const [input, files] of beforeExample.get(selector) ?? []) {
        if (previous.get(input) === files) previous.delete(input);
      }
    }
    beforeExample.delete(selector);
  }

  function slotDrop(event) {
    const input = event.target;
    if (!(input instanceof view.HTMLInputElement) || input.type !== 'file' || !input.hasAttribute('data-neurodesk-input')) return;
    const prev = event.detail?.previousFiles;
    if (!Array.isArray(prev)) return;
    offerUndo([[input, [...prev]]]);
  }

  function startingDrop(event) {
    if (carriesFiles(event)) supersede();
  }

  const listeners = [
    [view, 'dragover', over, true],
    [view, 'dragover', over, false],
    [view, 'drop', startingDrop, true],
    [view, 'drop', drop, true],
    [view, 'drop', drop, false],
    [doc, 'change', remember, true],
    [doc, 'nd-files', sync, false],
    [doc, 'nd-slot-drop', slotDrop, false],
    [doc, 'nd-example-status', exampleStatus, false],
  ];
  for (const [target, type, listener, capture] of listeners) target.addEventListener(type, listener, capture);
  doc[PAGE_DROP_CONTROLLER_KEY] = { openFiles };
  return {
    openFiles,
    destroy() {
      supersede();
      if (doc[PAGE_DROP_CONTROLLER_KEY]?.openFiles === openFiles) delete doc[PAGE_DROP_CONTROLLER_KEY];
      for (const [target, type, listener, capture] of listeners) target.removeEventListener(type, listener, capture);
      view.clearTimeout(undoTimer);
      view.clearTimeout(hideTimer);
      overlay.remove();
      root.removeAttribute('data-nd-page-drop');
    },
  };
}
