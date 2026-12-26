// Standard 10-10 / BioSemi-64 scalp electrode coordinates (Oostenveld & Praamstra 2001;
// BioSemi 64 spherical specification as distributed in MNE-Python biosemi64.txt, BSD-3-Clause),
// canonical label normalization, bipolar & non-EEG classification, and azimuthal equidistant
// disk projection normalized to MAX_THETA_DEG = 120° so all 64 BioSemi sites (including P9,
// P10, Iz at 115°) sit strictly inside the rendered disk while the 92° ring (Fpz-T7-Oz) forms
// the head outline at r = 92/120 = 0.7667.

export const MAX_THETA_DEG = 120;
export const HEAD_RING_THETA_DEG = 92;
export const HEAD_RADIUS_NORM = HEAD_RING_THETA_DEG / MAX_THETA_DEG;

const DEG_TO_RAD = Math.PI / 180;
const MAX_THETA_RAD = MAX_THETA_DEG * DEG_TO_RAD;

// [signedThetaDeg, phiDeg]:
//   x = sin(theta)*cos(phi)  (+right)
//   y = sin(theta)*sin(phi)  (+anterior / nasion)
//   z = cos(theta)           (+superior / vertex)
const SPHERICAL_ANGLES_DEG = Object.freeze({
  Fp1: [-92, -72],
  AF7: [-92, -54],
  AF3: [-74, -65],
  F1: [-50, -68],
  F3: [-60, -51],
  F5: [-75, -41],
  F7: [-92, -36],
  FT7: [-92, -18],
  FC5: [-72, -21],
  FC3: [-50, -28],
  FC1: [-32, -45],
  C1: [-23, 0],
  C3: [-46, 0],
  C5: [-69, 0],
  T7: [-92, 0],
  TP7: [-92, 18],
  CP5: [-72, 21],
  CP3: [-50, 28],
  CP1: [-32, 45],
  P1: [-50, 68],
  P3: [-60, 51],
  P5: [-75, 41],
  P7: [-92, 36],
  P9: [-115, 36],
  PO7: [-92, 54],
  PO3: [-74, 65],
  O1: [-92, 72],
  Iz: [115, -90],
  Oz: [92, -90],
  POz: [69, -90],
  Pz: [46, -90],
  CPz: [23, -90],
  Fpz: [92, 90],
  Fp2: [92, 72],
  AF8: [92, 54],
  AF4: [74, 65],
  AFz: [69, 90],
  Fz: [46, 90],
  F2: [50, 68],
  F4: [60, 51],
  F6: [75, 41],
  F8: [92, 36],
  FT8: [92, 18],
  FC6: [72, 21],
  FC4: [50, 28],
  FC2: [32, 45],
  FCz: [23, 90],
  Cz: [0, 0],
  C2: [23, 0],
  C4: [46, 0],
  C6: [69, 0],
  T8: [92, 0],
  TP8: [92, -18],
  CP6: [72, -21],
  CP4: [50, -28],
  CP2: [32, -45],
  P2: [50, -68],
  P4: [60, -51],
  P6: [75, -41],
  P8: [92, -36],
  P10: [115, -36],
  PO8: [92, -54],
  PO4: [74, -65],
  O2: [92, -72],
  // Additional standard 10-10 inferior / mastoid sites
  F9: [-115, -36],
  F10: [115, 36],
  FT9: [-115, -18],
  FT10: [115, 18],
  TP9: [-115, 18],
  TP10: [115, -18],
  PO9: [-115, 54],
  PO10: [115, -54],
  M1: [-115, 0],
  M2: [115, 0],
  A1: [-115, 0],
  A2: [115, 0],
});

const LEGACY_ALIASES = Object.freeze({
  t3: 'T7',
  t4: 'T8',
  t5: 'P7',
  t6: 'P8',
});

const LOWER_TO_CANONICAL = new Map();
for (const name of Object.keys(SPHERICAL_ANGLES_DEG)) {
  LOWER_TO_CANONICAL.set(name.toLowerCase(), name);
}
for (const [alias, canonical] of Object.entries(LEGACY_ALIASES)) {
  LOWER_TO_CANONICAL.set(alias, canonical);
}

/**
 * Compute 3D unit-sphere coordinates [x, y, z] and 2D azimuthal equidistant disk coordinates [u, v]
 * for a canonical 10-10 electrode name.
 */
export function getElectrodeCoords(canonicalName) {
  const angles = SPHERICAL_ANGLES_DEG[canonicalName];
  if (!angles) return null;
  const th = angles[0] * DEG_TO_RAD;
  const ph = angles[1] * DEG_TO_RAD;
  const x = Math.sin(th) * Math.cos(ph);
  const y = Math.sin(th) * Math.sin(ph);
  const z = Math.cos(th);
  const [u, v] = sphereToDisk(x, y, z);
  return { name: canonicalName, x, y, z, u, v };
}

/**
 * Azimuthal equidistant projection from unit sphere [x, y, z] to 2D disk [u, v]
 * normalized by MAX_THETA_RAD (120°).
 */
export function sphereToDisk(x, y, z) {
  const clampedZ = Math.max(-1, Math.min(1, z));
  const polar = Math.acos(clampedZ);
  const r = polar / MAX_THETA_RAD;
  const horiz = Math.hypot(x, y);
  if (horiz < 1e-12) return [0, 0];
  return [(r * x) / horiz, (r * y) / horiz];
}

/**
 * Exact inverse azimuthal equidistant map from 2D disk [u, v] (r <= 1) back to unit sphere [x, y, z].
 */
export function diskToSphere(u, v) {
  const r = Math.hypot(u, v);
  if (r > 1 + 1e-12) return null;
  const polar = r * MAX_THETA_RAD;
  if (r < 1e-12) return [0, 0, 1];
  const sinP = Math.sin(polar);
  return [(sinP * u) / r, (sinP * v) / r, Math.cos(polar)];
}

const NON_EEG_PATTERN =
  /^(?:edf\s+annotations|bdf\s+annotations|status|trigger|trig\b|trig\d|sti\b|sti\d|exg\d*|eog\d*|heog|veog|leog|reog|heor|heol|veor|veol|loc\b|roc\b|e[12](?:$|[-_\s/])|ecg\d*|ekg\d*|emg\d*|chin\b|chin[-_\s/\d]|leg\b|leg[-_\s/\d]|photic\b|photic[-_\s]|dc\d+\b|ibi\b|bursts?\b|suppr\b|vns\b|resp\d*|plet\d*|pleth|sao2|spo2|ana\d*|gsr\d*|temp\d*|erg\d*|aux\d*|misc\d*|pulse|snore|airflow|flow\b|therm\b|thor(?:ax)?\b|abdo(?:men)?\b|pos\b|position|light|sound|mic\b|audio|event|marker|annot|sync|accel|gyro)/i;

// Non-scalp monopolar reference suffixes (device/earlobe/mastoid references).
// Midline scalp suffixes (-Cz, -FCz, -Pz) are NOT stripped unconditionally because
// longitudinal/transverse bipolar montages (e.g. CHB-MIT FZ-CZ, CZ-PZ, Sleep-EDF Fpz-Cz)
// use them as real bipolar derivations.
const MONOPOLAR_REF_SUFFIX_PATTERN = /-(?:ref|avg|av|le|ar|car|g2|m1|m2|a1|a2|linked\s*ears?|mastoid)$/i;
const MIDLINE_REF_SUFFIX_PATTERN = /-(cz|fcz|pz)$/i;

function stripClinicalPrefix(raw) {
  return raw.replace(/^(?:eeg|pol)\s+/i, '').replace(/\.+$/, '').trim();
}

/**
 * Classify a channel from its raw EDF/BDF label and physical dimension.
 * Detects BioSemi raw A1..A32 / B1..B32 channel naming (avoiding A1/A2 earlobe collision
 * when A3..A32 are present, even with clinical "EEG A1-REF" wrappers), bipolar derivations
 * (including Fz-Cz / Cz-Pz / Fpz-Cz), non-EEG channels, and standard 10-10 canonical names.
 */
export function classifyChannels(rawLabels, physDims) {
  const trimmedLabels = rawLabels.map((l) => String(l ?? '').trim());

  // Strip clinical prefix and device reference suffix before testing for BioSemi A3..A32 banks
  const cleanedForBank = trimmedLabels.map((l) =>
    stripClinicalPrefix(l).replace(MONOPOLAR_REF_SUFFIX_PATTERN, '').trim(),
  );
  const biosemiACount = cleanedForBank.filter((l) => /^A(?:[3-9]|[12]\d|3[0-2])$/i.test(l)).length;
  const isBiosemiAB = biosemiACount >= 4;

  // Detect whether a recording uses a single uniform midline scalp reference (-Cz, -FCz, or -Pz)
  // across >= 3 and >= 80% of all dash-separated scalp pairs (without that midline site on the left).
  const dashScalpPairs = [];
  for (let i = 0; i < trimmedLabels.length; i++) {
    const raw = trimmedLabels[i];
    const clean = stripClinicalPrefix(raw);
    if (NON_EEG_PATTERN.test(clean) || NON_EEG_PATTERN.test(raw)) continue;
    if (MONOPOLAR_REF_SUFFIX_PATTERN.test(clean)) continue;
    const parts = clean.split('-').map((p) => p.trim()).filter(Boolean);
    if (
      parts.length === 2 &&
      LOWER_TO_CANONICAL.has(parts[0].toLowerCase()) &&
      LOWER_TO_CANONICAL.has(parts[1].toLowerCase())
    ) {
      dashScalpPairs.push([parts[0].toLowerCase(), parts[1].toLowerCase()]);
    }
  }
  let sharedMidlineRef = null;
  if (dashScalpPairs.length >= 3) {
    for (const candidate of ['cz', 'fcz', 'pz']) {
      const matching = dashScalpPairs.filter(([, right]) => right === candidate).length;
      const appearsOnLeft = dashScalpPairs.some(([left]) => left === candidate);
      if (!appearsOnLeft && matching >= 3 && matching / dashScalpPairs.length >= 0.8) {
        sharedMidlineRef = candidate;
        break;
      }
    }
  }

  const seenCanonical = new Set();

  return trimmedLabels.map((raw, index) => {
    const dim = String(physDims[index] ?? '').trim();
    const isAnnotation = /^(?:edf|bdf)\s+annotations$/i.test(raw);
    const isStatus = /^(?:status|trigger|sti\d*)$/i.test(raw) || /^boolean$/i.test(dim);

    if (isAnnotation) {
      return {
        index,
        rawLabel: raw,
        displayLabel: raw,
        canonicalName: null,
        kind: 'annotation',
        isEeg: false,
        isBipolar: false,
        isDuplicateCanonical: false,
        coords: null,
      };
    }

    if (isStatus) {
      return {
        index,
        rawLabel: raw,
        displayLabel: raw || `Status_${index + 1}`,
        canonicalName: null,
        kind: 'status',
        isEeg: false,
        isBipolar: false,
        isDuplicateCanonical: false,
        coords: null,
      };
    }

    // Strip standard clinical prefixes ("EEG ", "Pol ")
    const clean = stripClinicalPrefix(raw);

    if (NON_EEG_PATTERN.test(clean) || NON_EEG_PATTERN.test(raw)) {
      return {
        index,
        rawLabel: raw,
        displayLabel: clean || raw || `AUX_${index + 1}`,
        canonicalName: null,
        kind: 'non-eeg',
        isEeg: false,
        isBipolar: false,
        isDuplicateCanonical: false,
        coords: null,
      };
    }

    // Non-voltage non-blank physical dimensions are non-EEG (e.g. %, deg, mmHg)
    const voltageUnit = parseVoltageScaleToUv(dim);
    if (dim !== '' && voltageUnit === null) {
      return {
        index,
        rawLabel: raw,
        displayLabel: clean || raw || `CH_${index + 1}`,
        canonicalName: null,
        kind: 'non-eeg',
        isEeg: false,
        isBipolar: false,
        isDuplicateCanonical: false,
        coords: null,
      };
    }

    // Check bipolar pairs BEFORE stripping midline reference suffixes (-Cz/-FCz/-Pz),
    // unless the entire recording shares that single uniform midline reference.
    let isBipolar = false;
    let baseName = clean;
    if (MONOPOLAR_REF_SUFFIX_PATTERN.test(clean)) {
      baseName = clean.replace(MONOPOLAR_REF_SUFFIX_PATTERN, '').trim();
    } else if (sharedMidlineRef && MIDLINE_REF_SUFFIX_PATTERN.test(clean)) {
      const m = clean.match(MIDLINE_REF_SUFFIX_PATTERN);
      if (m && m[1].toLowerCase() === sharedMidlineRef) {
        baseName = clean.replace(MIDLINE_REF_SUFFIX_PATTERN, '').trim();
      } else {
        isBipolar = true;
      }
    } else if (clean.includes('-')) {
      const parts = clean.split('-').map((p) => p.trim()).filter(Boolean);
      if (
        parts.length === 2 &&
        LOWER_TO_CANONICAL.has(parts[0].toLowerCase()) &&
        LOWER_TO_CANONICAL.has(parts[1].toLowerCase())
      ) {
        isBipolar = true;
      }
    }

    let canonicalName = null;
    if (!isBipolar) {
      const lower = baseName.toLowerCase();
      if (!(isBiosemiAB && (lower === 'a1' || lower === 'a2'))) {
        canonicalName = LOWER_TO_CANONICAL.get(lower) ?? null;
      }
    }

    let isDuplicateCanonical = false;
    if (canonicalName) {
      if (seenCanonical.has(canonicalName)) {
        isDuplicateCanonical = true;
      } else {
        seenCanonical.add(canonicalName);
      }
    }

    const coords = canonicalName && !isDuplicateCanonical ? getElectrodeCoords(canonicalName) : null;
    // Blank unit on an unrecognized non-scalp label stays non-eeg; recognized scalp label treated as EEG with warning in parser
    const isEeg = voltageUnit !== null || canonicalName !== null || isBipolar;

    return {
      index,
      rawLabel: raw,
      displayLabel: raw || `EEG_${index + 1}`,
      canonicalName: isDuplicateCanonical ? null : canonicalName,
      kind: isEeg ? (isBipolar ? 'eeg-bipolar' : 'eeg') : 'non-eeg',
      isEeg,
      isBipolar,
      isDuplicateCanonical,
      coords,
    };
  });
}

/**
 * Convert EDF/BDF physical dimension string to a multiplier that yields microvolts (µV).
 * Returns null if the dimension is blank or not a recognized voltage unit.
 */
export function parseVoltageScaleToUv(dimRaw) {
  const dim = String(dimRaw ?? '').trim();
  if (!dim) return null;
  const lower = dim.toLowerCase();
  // Also accept UTF-8 'µV' (C2 B5 56 -> 'ÂµV') and 'μV' (CE BC 56 -> 'Î¼V') decoded as Latin-1.
  if (
    lower === 'uv' ||
    lower === 'µv' ||
    lower === 'μv' ||
    lower === '\u00e2\u00b5v' ||
    lower === '\u00ee\u00bcv' ||
    lower === 'microvolt' ||
    lower === 'microvolts'
  ) {
    return 1.0;
  }
  if (lower === 'mv' || lower === 'millivolt' || lower === 'millivolts') {
    return 1e3;
  }
  if (lower === 'v' || lower === 'volt' || lower === 'volts') {
    return 1e6;
  }
  if (lower === 'nv' || lower === 'nanovolt' || lower === 'nanovolts') {
    return 1e-3;
  }
  return null;
}

export function listStandardElectrodes() {
  return Object.keys(SPHERICAL_ANGLES_DEG);
}
