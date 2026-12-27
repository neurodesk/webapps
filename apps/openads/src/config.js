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
  return String(name || '')
    .toLowerCase()
    .replace(/\.nii\.gz$|\.nii$|\.json$|\.bval$/i, '');
}

export function classifyFileName(name) {
  const lower = String(name || '').toLowerCase();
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
  if (assigned.bval === null && assigned.dwi !== null) {
    const dwiStem = stripExtension(files[assigned.dwi].name);
    const b0Stem = assigned.b0 !== null ? stripExtension(files[assigned.b0].name) : null;
    const bvalIndices = [];
    files.forEach((file, index) => {
      if (!used.has(index) && String(file.name || '').toLowerCase().endsWith('.bval')) {
        bvalIndices.push(index);
      }
    });
    const exactBvals = bvalIndices.filter((index) => stripExtension(files[index].name) === dwiStem);
    if (exactBvals.length === 1) {
      assigned.bval = exactBvals[0];
      used.add(exactBvals[0]);
    } else if (exactBvals.length === 0 && bvalIndices.length === 1) {
      const onlyStem = stripExtension(files[bvalIndices[0]].name);
      if (!b0Stem || onlyStem !== b0Stem) {
        assigned.bval = bvalIndices[0];
        used.add(bvalIndices[0]);
      }
    }
  }
  if (assigned['dwi-json'] === null && assigned.dwi !== null) {
    const dwiStem = stripExtension(files[assigned.dwi].name);
    const jsonIndices = [];
    files.forEach((file, index) => {
      if (!used.has(index) && String(file.name || '').toLowerCase().endsWith('.json')) {
        jsonIndices.push(index);
      }
    });
    const exactMatches = jsonIndices.filter((index) => stripExtension(files[index].name) === dwiStem);
    if (exactMatches.length === 1) {
      assigned['dwi-json'] = exactMatches[0];
      used.add(exactMatches[0]);
    } else if (exactMatches.length === 0) {
      const dwiNamed = jsonIndices.filter((index) => classifyFileName(files[index].name) === 'dwi-json');
      if (dwiNamed.length === 1) {
        assigned['dwi-json'] = dwiNamed[0];
        used.add(dwiNamed[0]);
      }
    }
  }
  if (assigned['pwi-json'] === null && assigned.pwi !== null) {
    const pwiStem = stripExtension(files[assigned.pwi].name);
    const jsonIndices = [];
    files.forEach((file, index) => {
      if (!used.has(index) && String(file.name || '').toLowerCase().endsWith('.json')) {
        jsonIndices.push(index);
      }
    });
    const exactMatches = jsonIndices.filter((index) => stripExtension(files[index].name) === pwiStem);
    if (exactMatches.length === 1) {
      assigned['pwi-json'] = exactMatches[0];
      used.add(exactMatches[0]);
    } else if (exactMatches.length === 0) {
      const pwiNamed = jsonIndices.filter((index) => classifyFileName(files[index].name) === 'pwi-json');
      if (pwiNamed.length === 1) {
        assigned['pwi-json'] = pwiNamed[0];
        used.add(pwiNamed[0]);
      }
    }
  }
  return assigned;
}

export function findSidecarForRole(files, assigned, role, extension) {
  const roleIdx = assigned?.[role];
  if (roleIdx === null || roleIdx === undefined || !files[roleIdx]) return null;
  const targetStem = stripExtension(files[roleIdx].name);
  const extLower = extension.toLowerCase();
  const matches = files.filter((file) => {
    const lower = String(file?.name || '').toLowerCase();
    return lower.endsWith(extLower) && stripExtension(file.name) === targetStem;
  });
  return matches.length === 1 ? matches[0] : null;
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

export function inferSubjectId(files) {
  for (const file of files) {
    const subMatch = file.name.match(/sub-[a-zA-Z0-9]+/);
    if (subMatch) return subMatch[0];
    const hexMatch = file.name.match(/^([0-9a-f]{6,12})_/i);
    if (hexMatch) return `sub-${hexMatch[1]}`;
  }
  const first = files[0]?.name || 'subject';
  return first.replace(/\.nii(\.gz)?$/i, '').replace(/\.json$/i, '') || 'subject';
}
