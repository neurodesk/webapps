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

function detectModalityFromName(filename, sidecar = null) {
  const lower = String(filename || '').toLowerCase();
  // Reject phase / mIP / mask files from automatic scan slots
  if (/(^|[_\-.])(part[-_]?phase|phase|mip|minip)([_\-.]|$)/.test(lower)) return null;

  const isFlair = /(^|[_\-.])(flair|dark[-_]?fluid)([_\-.]|$)/.test(lower);
  const isHemo = /(^|[_\-.])(t2star|t2starw|t2s|swi|swan|gre|megre|ffe|hemo)([_\-.]|$)/.test(lower);
  if (isFlair) return 'flair';
  if (isHemo) return 'hemo';
  if (sidecar) {
    const seq = detectSequenceKind('', sidecar);
    if (seq === 'FLAIR') return 'flair';
    if (seq === 'SWI' || seq === 'T2*-GRE') return 'hemo';
  }
  return null;
}

function strongExplicitWordTimepoint(filename) {
  const lower = String(filename || '').toLowerCase();
  const isBaseline = /(^|[_\-.])(base|baseline|bl|screen|screening)([_\-.]|$)/.test(lower);
  const isFollowup = /(^|[_\-.])(follow|followup|fu|cur|current)([_\-.]|$)/.test(lower);
  if (isBaseline && !isFollowup) return 'baseline';
  if (isFollowup && !isBaseline) return 'followup';
  return null;
}

function weakExplicitWordTimepoint(filename) {
  const lower = String(filename || '').toLowerCase();
  const isBaseline = /(^|[_\-.])(pre)([_\-.]|$)/.test(lower);
  const isFollowup = /(^|[_\-.])(post)([_\-.]|$)/.test(lower);
  if (isBaseline && !isFollowup) return 'baseline';
  if (isFollowup && !isBaseline) return 'followup';
  return null;
}

function parseDateTimestamp(yearStr, monthStr, dayStr, hourStr = null, minStr = null, secStr = null) {
  const y = Number(yearStr);
  const m = Number(monthStr);
  const d = Number(dayStr);
  if (y < 1980 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  let hh = 0;
  let mm = 0;
  let ss = 0;
  if (hourStr !== null) {
    hh = Number(hourStr);
    mm = Number(minStr);
    ss = Number(secStr);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  }
  const ms = Date.UTC(y, m - 1, d, hh, mm, ss);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  return ms;
}

function parseSidecarTimestamp(sidecar) {
  if (!sidecar || typeof sidecar !== 'object') return null;
  const iso = sidecar.AcquisitionDateTime || sidecar.SeriesDateTime;
  if (typeof iso === 'string' && iso.trim()) {
    const parsed = Date.parse(iso.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  const rawDate = sidecar.AcquisitionDate || sidecar.SeriesDate || sidecar.StudyDate;
  if (typeof rawDate === 'string') {
    const match = rawDate.trim().match(/^(\d{4})[-_]?(\d{2})[-_]?(\d{2})$/);
    if (match) {
      const baseMs = parseDateTimestamp(match[1], match[2], match[3]);
      if (baseMs !== null) {
        const rawTime = String(sidecar.AcquisitionTime || sidecar.SeriesTime || '').trim();
        const tMatch = rawTime.match(/^(\d{2}):?(\d{2}):?(\d{2})/);
        if (tMatch) {
          return baseMs + ((Number(tMatch[1]) * 3600 + Number(tMatch[2]) * 60 + Number(tMatch[3])) * 1000);
        }
        return baseMs;
      }
    }
  }
  return null;
}

/**
 * Extract all chronological ordering keys from a scan's sidecar timestamp and filename,
 * in descending priority order so ties or single-file sidecars fall through to the next key.
 */
export function extractTimepointKeys(entry) {
  const keys = [];
  const sidecarMs = parseSidecarTimestamp(entry?.sidecar);
  if (sidecarMs !== null) {
    keys.push({ kind: 'sidecar-date', unit: 'ms', value: sidecarMs });
  }
  const stem = String(entry?.name || '').replace(/\.nii(\.gz)?$/i, '');

  // Full date+time: dcm2niix 14-digit YYYYMMDDHHMMSS or ISO YYYYMMDDTHHMMSS / YYYY-MM-DDTHH:MM:SS
  const dateTimeMatch = stem.match(
    /(?:^|[_\-.\s]|(?:ses|date|acq)[-_]?)((?:19|20)\d{2})[-_]?([01]\d)[-_]?([0-3]\d)[T_-]?([0-2]\d):?([0-5]\d):?([0-5]\d)(?=$|[_\-.\s])/i,
  );
  let hasDateKey = false;
  if (dateTimeMatch) {
    const dtMs = parseDateTimestamp(
      dateTimeMatch[1],
      dateTimeMatch[2],
      dateTimeMatch[3],
      dateTimeMatch[4],
      dateTimeMatch[5],
      dateTimeMatch[6],
    );
    const dayMs = parseDateTimestamp(dateTimeMatch[1], dateTimeMatch[2], dateTimeMatch[3]);
    if (dtMs !== null && dayMs !== null) {
      keys.push({ kind: 'datetime', unit: 'ms', value: dtMs });
      keys.push({ kind: 'date', unit: 'day', value: dayMs });
      hasDateKey = true;
    }
  }

  // Explicit date: YYYY-MM-DD, YYYY_MM_DD, or YYYYMMDD (optionally prefixed by ses-/date-/acq-)
  if (!hasDateKey) {
    const dateMatch = stem.match(
      /(?:^|[_\-.\s]|(?:ses|date|acq)[-_]?)((?:19|20)\d{2})[-_]?([01]\d)[-_]?([0-3]\d)(?=$|[_\-.\s])/i,
    );
    if (dateMatch) {
      const ms = parseDateTimestamp(dateMatch[1], dateMatch[2], dateMatch[3]);
      if (ms !== null) {
        keys.push({ kind: 'date', unit: 'day', value: ms });
        hasDateKey = true;
      }
    }
  }

  // BIDS session token: ses-01, ses-208, ses-M06, ses-W14.
  // An 8-digit (e.g. DDMMYYYY) or 14-digit session token that did not parse as a valid YYYYMMDD
  // date is ambiguous and must NOT be sorted numerically.
  const sesMatch = stem.match(/(?:^|[_\-.\s])ses[-_]?([mwd])?(\d{1,14})(?=$|[_\-.\s])/i);
  if (sesMatch) {
    const unit = (sesMatch[1] || '').toLowerCase();
    const digits = sesMatch[2];
    const isDateLengthNumeric = !unit && (digits.length === 8 || digits.length === 14);
    if (!isDateLengthNumeric) {
      keys.push({ kind: 'session', unit, value: Number(digits) });
    }
  }

  // Visit / timepoint / scan number: visit1, tp2, v01
  const visitMatch = stem.match(/(?:^|[_\-.\s])(visit|tp|timepoint|scan|exam|v)[-_]?(\d{1,6})(?=$|[_\-.\s])/i);
  if (visitMatch) {
    keys.push({ kind: 'visit', unit: visitMatch[1].toLowerCase(), value: Number(visitMatch[2]) });
  }

  // Week / month / day offsets: week0, week14, month6, m00, m06, day90
  const weekMatch = stem.match(/(?:^|[_\-.\s])(week|wk|w)[-_]?(\d{1,6})(?=$|[_\-.\s])/i);
  if (weekMatch) keys.push({ kind: 'week', unit: 'w', value: Number(weekMatch[2]) });

  const monthMatch = stem.match(/(?:^|[_\-.\s])(month|mo|m)[-_]?(\d{1,6})(?=$|[_\-.\s])/i);
  if (monthMatch) keys.push({ kind: 'month', unit: 'm', value: Number(monthMatch[2]) });

  const dayMatch = stem.match(/(?:^|[_\-.\s])(day|d)[-_]?(\d{1,6})(?=$|[_\-.\s])/i);
  if (dayMatch) keys.push({ kind: 'day', unit: 'd', value: Number(dayMatch[2]) });

  // Bare t0 / t1 / t2 (never matches t1w, t2w, t2star, etc.)
  const tMatch = stem.match(/(?:^|[_\-.\s])t(\d{1,6})(?=$|[_\-.\s])/i);
  if (tMatch) keys.push({ kind: 't', unit: 't', value: Number(tMatch[1]) });

  return keys;
}

/**
 * Extract the highest-priority chronological ordering key from a scan's sidecar timestamp or filename.
 */
export function extractTimepointKey(entry) {
  return extractTimepointKeys(entry)[0] || null;
}

export function classifyFileName(filename) {
  const modality = detectModalityFromName(filename);
  if (!modality) return null;

  const lower = String(filename || '').toLowerCase();
  const isBaseline = /(^|[_\-.])(base|baseline|bl|ses[-_]?0?1|t0|tp1|pre)([_\-.]|$)/.test(lower);
  const isFollowup = /(^|[_\-.])(follow|followup|fu|ses[-_]?0?[2-9]|t[1-9]|tp[2-9]|post|cur|current)([_\-.]|$)/.test(lower);

  if (modality === 'flair') {
    if (isBaseline && !isFollowup) return 'baseline-flair';
    return 'flair';
  }
  if (modality === 'hemo') {
    if (isBaseline && !isFollowup) return 'baseline-hemo';
    return 'hemo';
  }
  return null;
}

const KEY_KIND_PRIORITY = ['sidecar-date', 'datetime', 'date', 'session', 'visit', 'week', 'month', 'day', 't'];

function pickChronologicalExtreme(files, indices, mode = 'latest') {
  if (!indices || indices.length < 2) return null;
  const keysByIndex = indices.map((idx) => ({ idx, keys: extractTimepointKeys(files[idx]) }));
  for (const kind of KEY_KIND_PRIORITY) {
    const groups = new Map();
    for (const item of keysByIndex) {
      for (const key of item.keys) {
        if (key.kind !== kind) continue;
        const groupId = `${key.kind}:${key.unit}`;
        if (!groups.has(groupId)) groups.set(groupId, []);
        groups.get(groupId).push({ idx: item.idx, key });
      }
    }
    // Prefer a group covering every candidate so an undated file is never silently skipped.
    const candidates = [...groups.values()].sort((a, b) => b.length - a.length);
    for (const group of candidates) {
      if (group.length < indices.length) continue;
      const sorted = [...group].sort((a, b) => a.key.value - b.key.value);
      if (sorted[0].key.value < sorted[sorted.length - 1].key.value) {
        const source = kind === 'sidecar-date'
          ? 'sidecar-date'
          : (kind === 'datetime' || kind === 'date')
            ? 'filename-date'
            : 'session-token';
        return {
          idx: mode === 'earliest' ? sorted[0].idx : sorted[sorted.length - 1].idx,
          earliest: sorted[0].idx,
          latest: sorted[sorted.length - 1].idx,
          source,
        };
      }
    }
  }
  return null;
}

function chooseOrderedPair(files, indices) {
  // 1. Unambiguous baseline / follow-up wording wins first.
  const strongBl = indices.filter((idx) => strongExplicitWordTimepoint(files[idx].name) === 'baseline');
  const strongFu = indices.filter((idx) => strongExplicitWordTimepoint(files[idx].name) === 'followup');
  if (strongBl.length === 1 && strongFu.length === 1) {
    return { baseline: strongBl[0], followup: strongFu[0], source: 'explicit-word' };
  }
  if (strongBl.length === 1 && strongFu.length > 1) {
    const latest = pickChronologicalExtreme(files, strongFu, 'latest');
    if (latest) return { baseline: strongBl[0], followup: latest.idx, source: latest.source };
    return null;
  }
  if (strongBl.length === 1 && strongFu.length === 0) {
    const others = indices.filter((idx) => idx !== strongBl[0]);
    if (others.length === 1) return { baseline: strongBl[0], followup: others[0], source: 'explicit-word' };
    const latest = pickChronologicalExtreme(files, others, 'latest');
    if (latest) return { baseline: strongBl[0], followup: latest.idx, source: latest.source };
    return null;
  }
  if (strongFu.length === 1 && strongBl.length === 0) {
    const others = indices.filter((idx) => idx !== strongFu[0]);
    if (others.length === 1) return { baseline: others[0], followup: strongFu[0], source: 'explicit-word' };
    const earliest = pickChronologicalExtreme(files, others, 'earliest');
    if (earliest) return { baseline: earliest.idx, followup: strongFu[0], source: earliest.source };
    return null;
  }

  // 2. Chronological ordering from sidecar timestamps, dates/datetimes, sessions, or visits.
  // Dates outrank ambiguous "pre"/"post" tokens (e.g. post-contrast), and ties or single-file
  // sidecars fall through to the next available key.
  const keysByIndex = indices.map((idx) => ({ idx, keys: extractTimepointKeys(files[idx]) }));
  for (const kind of KEY_KIND_PRIORITY) {
    const groups = new Map();
    for (const item of keysByIndex) {
      for (const key of item.keys) {
        if (key.kind !== kind) continue;
        const groupId = `${key.kind}:${key.unit}`;
        if (!groups.has(groupId)) groups.set(groupId, []);
        groups.get(groupId).push({ idx: item.idx, key });
      }
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const sorted = [...group].sort((a, b) => a.key.value - b.key.value);
      if (sorted[0].key.value < sorted[sorted.length - 1].key.value) {
        const source = kind === 'sidecar-date'
          ? 'sidecar-date'
          : (kind === 'datetime' || kind === 'date')
            ? 'filename-date'
            : 'session-token';
        return {
          baseline: sorted[0].idx,
          followup: sorted[sorted.length - 1].idx,
          source,
        };
      }
    }
  }

  // 3. Fall back to weak pre/post wording only when no date or session/visit number ordered them.
  const weakBl = indices.filter((idx) => weakExplicitWordTimepoint(files[idx].name) === 'baseline');
  const weakFu = indices.filter((idx) => weakExplicitWordTimepoint(files[idx].name) === 'followup');
  if (weakBl.length === 1 && weakFu.length === 1) {
    return { baseline: weakBl[0], followup: weakFu[0], source: 'weak-word' };
  }
  if (weakBl.length === 1 && weakFu.length > 1) {
    const latest = pickChronologicalExtreme(files, weakFu, 'latest');
    if (latest) return { baseline: weakBl[0], followup: latest.idx, source: latest.source };
    return null;
  }
  if (weakBl.length === 1 && weakFu.length === 0) {
    const others = indices.filter((idx) => idx !== weakBl[0]);
    if (others.length === 1) return { baseline: weakBl[0], followup: others[0], source: 'weak-word' };
    const latest = pickChronologicalExtreme(files, others, 'latest');
    if (latest) return { baseline: weakBl[0], followup: latest.idx, source: latest.source };
    return null;
  }
  if (weakFu.length === 1 && weakBl.length === 0) {
    const others = indices.filter((idx) => idx !== weakFu[0]);
    if (others.length === 1) return { baseline: others[0], followup: weakFu[0], source: 'weak-word' };
    const earliest = pickChronologicalExtreme(files, others, 'earliest');
    if (earliest) return { baseline: earliest.idx, followup: weakFu[0], source: earliest.source };
    return null;
  }

  // 4. Cannot determine chronological order reliably; leave both unassigned so the user chooses.
  return null;
}

/**
 * Assign input files to ARIA roles (`flair`, `baseline-flair`, `hemo`, `baseline-hemo`),
 * enforcing strict 1-to-1 file-to-role uniqueness, preserving explicit `'unused'` marks,
 * and ordering same-modality pairs chronologically (earliest = baseline, latest = follow-up)
 * from sidecar timestamps, dates, or session/visit numbers.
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

  const modalitySlots = [
    { kind: 'flair', fu: 'flair', bl: 'baseline-flair' },
    { kind: 'hemo', fu: 'hemo', bl: 'baseline-hemo' },
  ];

  for (const { kind, fu, bl } of modalitySlots) {
    const candidates = [];
    files.forEach((entry, idx) => {
      if (used.has(idx)) return;
      if (detectModalityFromName(entry.name, entry.sidecar) === kind) {
        candidates.push(idx);
      }
    });
    if (!candidates.length) continue;

    if (assigned[fu] === null && assigned[bl] === null) {
      if (candidates.length === 1) {
        // A lone auto-classified scan always takes the follow-up slot.
        assigned[fu] = candidates[0];
        used.add(candidates[0]);
      } else {
        const pair = chooseOrderedPair(files, candidates);
        if (pair) {
          assigned[bl] = pair.baseline;
          assigned[fu] = pair.followup;
          used.add(pair.baseline);
          used.add(pair.followup);
        }
      }
    } else if (assigned[fu] === null) {
      assigned[fu] = candidates[0];
      used.add(candidates[0]);
    } else if (assigned[bl] === null) {
      assigned[bl] = candidates[0];
      used.add(candidates[0]);
    }
  }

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

/**
 * Describe any ambiguity or inferred chronological ordering for longitudinal pairs so
 * the user can verify Baseline vs Follow-up assignment before running ARIA-E / ARIA-H.
 */
export function describeRoleOrderNotice(files, assigned, explicitRoles = {}) {
  const isExplicit = (role, idx) => (
    idx !== null
    && (explicitRoles[role] === idx || (files[idx]?.explicitRole && files[idx].explicitRole === role))
  );

  // Check if any modality has >= 2 unassigned scans because order could not be determined,
  // or extra unused scans left out after picking the latest follow-up.
  const assignedSet = new Set(Object.values(assigned).filter((idx) => idx !== null));
  for (const { kind, label, fuRole } of [
    { kind: 'flair', label: 'FLAIR', fuRole: 'flair' },
    { kind: 'hemo', label: 'T2*/SWI', fuRole: 'hemo' },
  ]) {
    const unassignedSameModality = files.filter(
      (entry, idx) => !assignedSet.has(idx) && entry?.explicitRole !== 'unused' && detectModalityFromName(entry.name, entry.sidecar) === kind,
    );
    if (unassignedSameModality.length >= 2 && assigned[fuRole] === null) {
      const names = unassignedSameModality.map((entry) => entry.name).join(', ');
      return {
        level: 'warning',
        message: `Multiple ${label} scans have no date or visit number (${names}) — select Baseline and Follow-up roles above.`,
      };
    }
    if (unassignedSameModality.length >= 1 && assigned[fuRole] !== null) {
      const unusedNames = unassignedSameModality.map((entry) => entry.name).join(', ');
      const chosenName = files[assigned[fuRole]]?.name || 'selected follow-up';
      return {
        level: 'warning',
        message: `Multiple ${label} scans found; using ${chosenName} as follow-up and leaving unused: ${unusedNames}. Verify roles above.`,
      };
    }
  }

  // Check if any assigned longitudinal pair had its order inferred from dates/session numbers rather than explicit words or user selection.
  for (const [fuRole, blRole] of [['flair', 'baseline-flair'], ['hemo', 'baseline-hemo']]) {
    const fuIdx = assigned[fuRole];
    const blIdx = assigned[blRole];
    if (fuIdx === null || blIdx === null) continue;
    if (isExplicit(fuRole, fuIdx) || isExplicit(blRole, blIdx)) continue;
    const fuWord = strongExplicitWordTimepoint(files[fuIdx]?.name);
    const blWord = strongExplicitWordTimepoint(files[blIdx]?.name);
    if (fuWord === 'followup' || blWord === 'baseline') continue;
    const ordered = chooseOrderedPair(files, [blIdx, fuIdx]);
    const fromText = ordered?.source === 'sidecar-date'
      ? 'sidecar acquisition dates'
      : ordered?.source === 'filename-date'
        ? 'filename dates'
        : ordered?.source === 'session-token'
          ? 'session or visit numbers'
          : ordered?.source === 'weak-word'
            ? 'filename pre/post tokens'
            : 'dates or session numbers';
    return {
      level: 'info',
      message: `Baseline/follow-up order inferred from ${fromText}; verify roles before running.`,
    };
  }

  return null;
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
