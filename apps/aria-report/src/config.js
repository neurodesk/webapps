// ARIA Report scan role classification, validation, and display helpers.

export const APP = Object.freeze({
  id: 'aria-report',
  title: 'ARIA Report',
});

export const ROLES = Object.freeze([
  { role: 'flair', label: 'Follow-up FLAIR', shortLabel: 'FU FLAIR' },
  { role: 'baseline-flair', label: 'Baseline FLAIR', shortLabel: 'BL FLAIR' },
  { role: 'hemo', label: 'Follow-up T2*/SWI', shortLabel: 'FU T2*/SWI' },
  { role: 'baseline-hemo', label: 'Baseline T2*/SWI', shortLabel: 'BL T2*/SWI' },
]);

export function detectSequenceKind(filename, sidecar = null) {
  const metaText = [
    filename,
    sidecar?.SeriesDescription,
    sidecar?.SequenceName,
    sidecar?.ProtocolName,
    sidecar?.ScanningSequence,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (/(^|[_\-.\s])(swi|swan|suscept)([_\-.\s]|$)/.test(metaText)) return 'SWI';
  if (/(^|[_\-.\s])(t2star|t2starw|t2s|gre|megre|ffe|hemo)([_\-.\s]|$)/.test(metaText)) return 'T2*-GRE';
  if (/(^|[_\-.\s])(flair|t2[-_]?flair|dark[-_]?fluid)([_\-.\s]|$)/.test(metaText)) return 'FLAIR';
  return null;
}

export function classifyFileName(filename) {
  const lower = String(filename || '').toLowerCase();
  // Reject phase / mIP / mask files from automatic scan slots
  if (/(^|[_\-.])(part[-_]?phase|phase|mip|minip)([_\-.]|$)/.test(lower)) return null;

  const isBaseline = /(^|[_\-.])(base|baseline|bl|ses[-_]?0?1|t0|tp1|pre)([_\-.]|$)/.test(lower);
  const isFollowup = /(^|[_\-.])(follow|followup|fu|ses[-_]?0?[2-9]|t[1-9]|tp[2-9]|post|cur|current)([_\-.]|$)/.test(lower);

  const isFlair = /(^|[_\-.])(flair|dark[-_]?fluid)([_\-.]|$)/.test(lower);
  const isHemo = /(^|[_\-.])(t2star|t2starw|t2s|swi|swan|gre|megre|ffe|hemo)([_\-.]|$)/.test(lower);

  if (isFlair) {
    if (isBaseline && !isFollowup) return 'baseline-flair';
    return 'flair';
  }
  if (isHemo) {
    if (isBaseline && !isFollowup) return 'baseline-hemo';
    return 'hemo';
  }
  return null;
}

/**
 * Assign input files to ARIA roles (`flair`, `baseline-flair`, `hemo`, `baseline-hemo`),
 * enforcing strict 1-to-1 file-to-role uniqueness, preserving explicit `'unused'` marks,
 * and falling back to filename/timepoint heuristics only for unclassified entries.
 */
export function assignRoles(files, explicitRoles = {}) {
  const assigned = { flair: null, 'baseline-flair': null, hemo: null, 'baseline-hemo': null };
  const used = new Set();
  const explicitlyUnused = new Set();
  const explicitlyPlaced = new Set();

  files.forEach((entry, idx) => {
    if (entry?.explicitRole === 'unused') {
      explicitlyUnused.add(idx);
      used.add(idx);
    }
  });

  // Honor explicit role map first (strictly 1-to-1; ignore duplicate indices or unused entries)
  for (const [role, idx] of Object.entries(explicitRoles)) {
    if (
      role in assigned
      && Number.isInteger(idx)
      && idx >= 0
      && idx < files.length
      && !used.has(idx)
      && !explicitlyUnused.has(idx)
    ) {
      assigned[role] = idx;
      used.add(idx);
      explicitlyPlaced.add(idx);
    }
  }

  // Honor per-entry explicitRole next (strictly 1-to-1)
  files.forEach((entry, idx) => {
    if (used.has(idx)) return;
    const role = entry?.explicitRole;
    if (role && role in assigned && assigned[role] === null) {
      assigned[role] = idx;
      used.add(idx);
      explicitlyPlaced.add(idx);
    }
  });

  // First automatic pass: direct filename classification
  files.forEach((entry, idx) => {
    if (used.has(idx)) return;
    const role = classifyFileName(entry.name);
    if (role && role in assigned && assigned[role] === null) {
      assigned[role] = idx;
      used.add(idx);
    }
  });

  // Second automatic pass: pair a second same-modality file into the complementary timepoint slot
  files.forEach((entry, idx) => {
    if (used.has(idx)) return;
    const role = classifyFileName(entry.name);
    if (role === 'flair' && assigned['baseline-flair'] === null) {
      assigned['baseline-flair'] = idx;
      used.add(idx);
    } else if (role === 'baseline-flair' && assigned.flair === null) {
      assigned.flair = idx;
      used.add(idx);
    } else if (role === 'hemo' && assigned['baseline-hemo'] === null) {
      assigned['baseline-hemo'] = idx;
      used.add(idx);
    } else if (role === 'baseline-hemo' && assigned.hemo === null) {
      assigned.hemo = idx;
      used.add(idx);
    }
  });

  // Promote an auto-classified lone baseline scan to follow-up (never override an explicit baseline pick)
  if (
    assigned.flair === null
    && assigned['baseline-flair'] !== null
    && !explicitlyPlaced.has(assigned['baseline-flair'])
  ) {
    assigned.flair = assigned['baseline-flair'];
    assigned['baseline-flair'] = null;
  }
  if (
    assigned.hemo === null
    && assigned['baseline-hemo'] !== null
    && !explicitlyPlaced.has(assigned['baseline-hemo'])
  ) {
    assigned.hemo = assigned['baseline-hemo'];
    assigned['baseline-hemo'] = null;
  }

  return assigned;
}

export function canRunAnalysis(assigned) {
  return assigned.flair !== null || assigned.hemo !== null;
}

export function describeMode(assigned) {
  const parts = [];
  if (assigned.flair !== null) {
    parts.push(assigned['baseline-flair'] !== null ? 'Longitudinal ARIA-E' : 'Single-scan FLAIR');
  }
  if (assigned.hemo !== null) {
    parts.push(assigned['baseline-hemo'] !== null ? 'Longitudinal ARIA-H' : 'Single-scan ARIA-H');
  }
  if (!parts.length) return 'Load follow-up FLAIR and/or T2*-GRE/SWI scans.';
  return `Ready: ${parts.join(' + ')}.`;
}

export function statusSummary(report) {
  const e = report.grades.ariaE.label;
  const h = report.grades.ariaHMicrohemorrhages.label;
  const parts = [];
  if (report.inputs.hasFlair) parts.push(`ARIA-E: ${e}`);
  if (report.inputs.hasHemo) parts.push(`ARIA-H: ${h}`);
  return `Report ready · ${parts.join(' · ') || report.grades.overall.label}`;
}

function buildLabelPalette(palette, count, prefix) {
  const R = [0];
  const G = [0];
  const B = [0];
  const A = [0];
  const labels = ['Background'];
  for (let i = 1; i <= count; i++) {
    const [r, g, b, a] = palette[(i - 1) % palette.length];
    R.push(r);
    G.push(g);
    B.push(b);
    A.push(a);
    labels.push(`${prefix}${i}`);
  }
  return { R, G, B, A, labels };
}

export function ariaEColormap() {
  return buildLabelPalette(
    [
      [245, 158, 11, 225],
      [255, 92, 0, 235],
      [234, 88, 12, 235],
      [220, 38, 127, 235],
    ],
    64,
    'E',
  );
}

export function cmbColormap() {
  return buildLabelPalette(
    [
      [239, 68, 68, 255],
      [251, 191, 36, 255],
      [56, 189, 248, 255],
      [168, 85, 247, 255],
    ],
    64,
    'H',
  );
}
