export const APP = {
  id: 'openads',
  title: 'OpenADS',
};

export const ROLES = [
  { role: 'dwi', label: 'DWI', name: 'Diffusion-weighted MRI (DWI)' },
  { role: 'adc', label: 'ADC', name: 'Apparent Diffusion Coefficient (ADC)' },
  { role: 'b0', label: 'b0', name: 'b0 diffusion image' },
  { role: 'bval', label: 'DWI bval', name: 'DWI b-values (.bval)' },
  { role: 'dwi-json', label: 'DWI JSON', name: 'DWI BIDS JSON sidecar' },
  { role: 'pwi', label: 'PWI (4D)', name: '4D Perfusion-weighted MRI (PWI)' },
  { role: 'pwi-json', label: 'PWI JSON', name: 'PWI BIDS JSON sidecar' },
  { role: 'mask', label: 'MNI lesion mask', name: 'Pre-registered MNI152 stroke mask' },
  { role: 'brainmask', label: 'MNI brain mask', name: 'Pre-registered MNI152 brain mask' },
];

export function stripExtension(name) {
  return String(name || '').replace(/\.nii\.gz$|\.nii$|\.json$|\.bval$|\.bvec$/i, '');
}

export function fileDirAndStem(file) {
  const raw = (file?.webkitRelativePath && String(file.webkitRelativePath).trim())
    ? String(file.webkitRelativePath)
    : String(file?.name || '');
  const norm = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const slash = norm.lastIndexOf('/');
  const dir = slash >= 0 ? norm.slice(0, slash) : '';
  const base = slash >= 0 ? norm.slice(slash + 1) : norm;
  return { dir, stem: stripExtension(base) };
}

export function isNiftiFileName(name) {
  return /\.nii(\.gz)?$/i.test(String(name || ''));
}

export function isMetadataFileName(name) {
  return /\.(bval|bvec|json)$/i.test(String(name || ''));
}

export function isEligibleForRole(name, role) {
  const lower = String(name || '').toLowerCase();
  if (role === 'bval') return lower.endsWith('.bval');
  if (role === 'dwi-json' || role === 'pwi-json') return lower.endsWith('.json');
  return isNiftiFileName(lower);
}

export function classifyFileName(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.bvec')) {
    return null;
  }
  if (lower.endsWith('.bval')) {
    return 'bval';
  }
  if (lower.endsWith('.json')) {
    if (
      /(^|[_\-.])(pwi|dsc|perf|perfusion|ttp)([_\-.]|$)/.test(lower)
      && !/(^|[_\-.])(dwi|adc|b0|bzero|trace|t1w?|t2w?|flair|mask)([_\-.]|$)/.test(lower)
    ) {
      return 'pwi-json';
    }
    if (
      /(^|[_\-.])(dwi|trace)([_\-.]|$)/.test(lower)
      && !/(^|[_\-.])(pwi|dsc|perf|perfusion|ttp|adc|b0|bzero|mask)([_\-.]|$)/.test(lower)
    ) {
      return 'dwi-json';
    }
    return null;
  }
  if (!isNiftiFileName(lower)) {
    return null;
  }
  if (/(^|[_\-.])(brain[-_]?mask|dwibrain[-_]?mask|pwibrain[-_]?mask)([_\-.]|$)/.test(lower)) {
    return 'brainmask';
  }
  if (/(^|[_\-.])(stroke|lesion|hp[-_]?mask|infarct)([_\-.]|$)/.test(lower)) {
    return 'mask';
  }
  if (/(^|[_\-.])(pwi|dsc|perf)([_\-.]|$)/.test(lower)) {
    return 'pwi';
  }
  if (/(^|[_\-.])(adc)([_\-.]|$)/.test(lower)) {
    return 'adc';
  }
  if (/(^|[_\-.])(b0|bzero)([_\-.]|$)/.test(lower)) {
    return 'b0';
  }
  if (/(^|[_\-.])(dwi|trace)([_\-.]|$)/.test(lower)) {
    return 'dwi';
  }
  if (/(^|[_\-.])mask([_\-.]|$)/.test(lower)) {
    return 'brainmask';
  }
  return null;
}

export function matchSidecar(files, imageIndex, extension, used = null) {
  if (imageIndex === null || imageIndex === undefined || !files[imageIndex]) {
    return { index: null, file: null, ambiguous: false, reason: null };
  }
  const target = fileDirAndStem(files[imageIndex]);
  const extLower = extension.toLowerCase();
  const matches = [];
  let sameStemImages = 0;
  files.forEach((file, index) => {
    const key = fileDirAndStem(file);
    if (key.dir !== target.dir || key.stem !== target.stem) return;
    const lower = String(file?.name || '').toLowerCase();
    if (isNiftiFileName(lower)) sameStemImages += 1;
    if (!used?.has(index) && lower.endsWith(extLower)) matches.push(index);
  });
  if (!matches.length) {
    return { index: null, file: null, ambiguous: false, reason: null };
  }
  const label = target.dir ? `${target.dir}/${target.stem}` : target.stem;
  if (sameStemImages > 1) {
    return {
      index: null,
      file: null,
      ambiguous: true,
      reason: `Multiple images share "${label}"; cannot match ${extension} sidecar unambiguously. Enter the b-value in the input panel.`,
    };
  }
  if (matches.length > 1) {
    return {
      index: null,
      file: null,
      ambiguous: true,
      reason: `Multiple ${extension} sidecars match "${label}". Enter the b-value in the input panel.`,
    };
  }
  return { index: matches[0], file: files[matches[0]], ambiguous: false, reason: null };
}

export function matchSidecarIndex(files, imageIndex, extension, used = null) {
  return matchSidecar(files, imageIndex, extension, used).index;
}

export function assignRoles(files, explicitRoles = {}) {
  const assigned = Object.fromEntries(ROLES.map(({ role }) => [role, null]));
  const used = new Set();
  for (const [role, index] of Object.entries(explicitRoles)) {
    if (role in assigned && Number.isInteger(index) && index >= 0 && index < files.length) {
      assigned[role] = index;
      used.add(index);
    }
  }
  files.forEach((file, index) => {
    if (used.has(index)) return;
    const role = classifyFileName(file.name);
    if (role && role !== 'pwi-json' && role !== 'dwi-json' && role !== 'bval' && assigned[role] === null) {
      assigned[role] = index;
      used.add(index);
    }
  });
  for (const [sidecarRole, imageRole, ext] of [
    ['bval', 'dwi', '.bval'],
    ['dwi-json', 'dwi', '.json'],
    ['pwi-json', 'pwi', '.json'],
  ]) {
    if (assigned[sidecarRole] === null && assigned[imageRole] !== null) {
      const idx = matchSidecarIndex(files, assigned[imageRole], ext, used);
      if (idx !== null) {
        assigned[sidecarRole] = idx;
        used.add(idx);
      }
    }
  }
  return assigned;
}

export function findSidecarMatchForRole(files, assigned, role, extension) {
  return matchSidecar(files, assigned?.[role], extension);
}

export function findSidecarForRole(files, assigned, role, extension) {
  return findSidecarMatchForRole(files, assigned, role, extension).file;
}

export function detectMode(assigned) {
  const hasDwi = assigned.dwi !== null;
  const hasAdcOrB0 = assigned.adc !== null || assigned.b0 !== null;
  const hasPwi = assigned.pwi !== null;
  const hasMask = assigned.mask !== null;
  if (hasDwi && hasPwi) {
    return {
      mode: 'dwi-pwi',
      ready: true,
      label: hasAdcOrB0
        ? 'Full DWI core + 4D PWI hypoperfusion + mismatch + StrokeView report'
        : '4D DWI+b0 core + 4D PWI hypoperfusion + mismatch + StrokeView report',
    };
  }
  if (hasDwi && hasAdcOrB0) {
    return {
      mode: 'dwi',
      ready: true,
      label: 'Full DWI pipeline (SynthStrip → ANTs MNI152 → DAGMNet → Report + StrokeView)',
    };
  }
  if (hasMask) {
    return {
      mode: 'mni-report',
      ready: true,
      label: 'MNI152 radiological report, ASPECTS, TreeSHAP and StrokeView cohort',
    };
  }
  if (hasDwi) {
    return {
      mode: 'dwi',
      ready: true,
      label: '4D DWI+b0 pipeline (or add an ADC/b0 scan)',
    };
  }
  return {
    mode: null,
    ready: false,
    label: 'Load DWI + b0/ADC, or an MNI152 lesion mask.',
  };
}

export function inferSubjectId(files, assigned = null) {
  const prioritized = [];
  if (assigned) {
    for (const role of ['dwi', 'mask', 'adc', 'b0', 'pwi']) {
      const idx = assigned[role];
      if (idx !== null && idx !== undefined && files[idx]) prioritized.push(files[idx]);
    }
  }
  const ordered = prioritized.length ? prioritized : files;
  for (const file of ordered) {
    const subMatch = file.name.match(/sub-[a-zA-Z0-9]+/);
    if (subMatch) return subMatch[0];
    const hexMatch = file.name.match(/^([0-9a-f]{6,12})_/i);
    if (hexMatch) return `sub-${hexMatch[1]}`;
  }
  const first = ordered[0]?.name || 'subject';
  return first.replace(/\.nii(\.gz)?$/i, '').replace(/\.json$/i, '') || 'subject';
}
