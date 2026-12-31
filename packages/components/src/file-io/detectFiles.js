export function isNiftiFile(fileOrName) {
  const name = getName(fileOrName).toLowerCase();
  return name.endsWith('.nii') || name.endsWith('.nii.gz');
}

export function isJsonFile(fileOrName) {
  return getName(fileOrName).toLowerCase().endsWith('.json');
}

export function isDicomFile(fileOrName) {
  const name = getName(fileOrName).toLowerCase();
  if (name.endsWith('.dcm') || name.endsWith('.dicom') || name.endsWith('.ima')) return true;
  return !isNiftiFile(name) && !isJsonFile(name) && !name.includes('.');
}

export function detectFileKind(fileOrName) {
  if (isNiftiFile(fileOrName)) return 'nifti';
  if (isJsonFile(fileOrName)) return 'json';
  if (isDicomFile(fileOrName)) return 'dicom';
  return 'unknown';
}

/**
 * Classify an MR image as 'magnitude', 'phase' or 'extra' from its JSON sidecar
 * (ImageType, ComplexImageComponent), then from unambiguous name conventions (BIDS part-,
 * dcm2niix _ph and _e<n> suffixes). Returns null when nothing reliable is known.
 */
export function classifyImageComponent(fileOrName, metadata) {
  const types = Array.isArray(metadata?.ImageType)
    ? metadata.ImageType.map(type => String(type).toUpperCase())
    : [];
  const component = String(metadata?.ComplexImageComponent || '').toUpperCase();
  if (types.some(type => ['LOCALIZER', 'SWI', 'REAL', 'IMAGINARY', 'R', 'I'].includes(type))) return 'extra';
  if (['REAL', 'IMAGINARY'].includes(component)) return 'extra';
  if (types.some(type => type === 'P' || type === 'PHASE') || component === 'PHASE') return 'phase';
  if (types.some(type => type === 'M' || type === 'MAGNITUDE') || component === 'MAGNITUDE') return 'magnitude';

  // Match output suffixes, never "phaseimage" embedded in a protocol name.
  const base = getName(fileOrName).replace(/^.*\//, '').replace(/\.nii(\.gz)?$/i, '');
  // The BIDS part- entity is unambiguous, even when the sidecar omits a component.
  const part = base.match(/(?:^|_)part-(mag|phase|real|imag)(?:_|$)/i);
  if (part) {
    const value = part[1].toLowerCase();
    if (value === 'mag') return 'magnitude';
    if (value === 'phase') return 'phase';
    return 'extra';
  }
  if (/_ph(?:_[a-z0-9]+)?$/i.test(base)) return 'phase';
  // Bruker enhanced multi-echo magnitude omits MAGNITUDE in dcm2niix's sidecar.
  const bruker = String(metadata?.Manufacturer || '').toLowerCase() === 'bruker';
  if (bruker && ['ORIGINAL', 'MULTIECHO', 'NONE'].every(type => types.includes(type))) return 'magnitude';
  if (types.length) return 'extra';
  // A dcm2niix echo suffix marks magnitude only when no phase token names the file otherwise.
  if (/(^|[_\-.])phase([_\-.]|$)/i.test(base)) return 'phase';
  if (/_e\d+$/i.test(base)) return 'magnitude';
  return null;
}

export function categorizeNeuroFile(file, metadata) {
  const name = getName(file).toLowerCase();
  if (isJsonFile(name)) return 'json';
  if (!isNiftiFile(name)) return isDicomFile(name) ? 'dicom' : 'extra';
  const component = classifyImageComponent(name, metadata);
  if (component) return component;
  if (/(^|[_\-.])phase([_\-.]|$)|_ph[._-]/.test(name)) return 'phase';
  if (/total|b0|fieldmap|field_map/.test(name)) return 'totalField';
  if (/local|chi/.test(name)) return 'localField';
  if (/mag|magnitude/.test(name)) return 'magnitude';
  if (/mask|seg/.test(name)) return 'mask';
  return 'extra';
}

// Kinds that go to an input of their own when the page has one; anything else
// is the session's main input. Recognised by extension only.
export const AUXILIARY_KINDS = [
  ['gradients', /(^|\.)(bvals?|bvecs?)$/i],
  ['model', /\.(onnx|basis)$/i],
  ['protocol', /\.(toml|txt)$/i],
  ['metadata', /\.(tsv|csv)$/i],
];
// A `mask` input takes a mask the user chooses for it; a drop never fills it and it never leads.
const AUXILIARY = new Set([...AUXILIARY_KINDS.map(([kind]) => kind), 'mask']);

// The automation contract's hidden input (automation/app-automation.js) takes runs, not people's files.
const AUTOMATION_INPUT = 'neurodesk-input-transfer';
export const usableFileInput = input => input.id !== AUTOMATION_INPUT && !input.matches(':disabled, [webkitdirectory]') && !input.closest('[inert], dialog:not([open])');
export const hasClassifiedInputs = scope => [...(scope?.querySelectorAll('input[type="file"][data-neurodesk-input]') ?? [])]
  .some(input => input.id !== AUTOMATION_INPUT && !input.matches('[webkitdirectory]'));

/** The classified file inputs that can take files now. */
export function classifiedInputs(scope) {
  return [...(scope?.querySelectorAll('input[type="file"][data-neurodesk-input]') ?? [])].filter(usableFileInput);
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

export async function filesFromDataTransferItems(items) {
  if (!items) return [];
  // Capture every handle before the drop event ends. Keep the transfer order
  // even when only some items expose filesystem entries.
  const sources = Array.from(items, item => {
    const entry = item.webkitGetAsEntry?.();
    return entry ? { entry } : { file: item.getAsFile?.() };
  });
  const files = [];
  for (const { entry, file } of sources) {
    if (entry) {
      for (const child of await traverseEntry(entry, '')) files.push(child);
    } else if (file) files.push(file);
  }
  return files;
}

/**
 * Read a File System Access directory handle the way a dropped folder is read:
 * every file below it, each stamped with its path from the folder's parent.
 */
export async function filesFromDirectoryHandle(handle, path = '') {
  const prefix = `${path}${handle.name}/`;
  const children = [];
  for await (const child of handle.values()) children.push(child);
  const nested = await Promise.all(children.map(async child => {
    if (child.kind === 'directory') return filesFromDirectoryHandle(child, prefix);
    const file = await child.getFile();
    file._webkitRelativePath = prefix + file.name;
    // Readers of a folder input's files use the native property, which a handle's File leaves empty.
    Object.defineProperty(file, 'webkitRelativePath', { value: prefix + file.name });
    return [file];
  }));
  return nested.flat();
}

function getName(fileOrName) {
  return typeof fileOrName === 'string' ? fileOrName : fileOrName?.name || '';
}

async function traverseEntry(entry, path) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    file._webkitRelativePath = path + file.name;
    return [file];
  }
  if (!entry.isDirectory) return [];
  const reader = entry.createReader();
  const files = [];
  for (;;) {
    const entries = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!entries.length) return files;
    const batch = await Promise.all(entries.map(child => traverseEntry(child, `${path}${entry.name}/`)));
    for (const group of batch) {
      for (const file of group) files.push(file);
    }
  }
}
