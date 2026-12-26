// Sorting dropped files. LCModel's own text files are recognised here:
// .RAW/.H2O spectra (already preprocessed: they go straight to LCModel),
// .BASIS basis sets and LCMODL control files (acquisition numbers). Every
// other file goes to the FID-A readers. Pure, Node-tested.

const TEXT_SNIFF = 4096;

/** What an LCModel text file is, from its first few kilobytes. */
export function classifyText(head) {
  const text = head.toUpperCase();
  if (/[$&]BASIS1\b/.test(text)) return "basis";
  if (/[$&]LCMODL\b/.test(text)) return "control";
  if (/[$&]NMID\b/.test(text)) return "raw";
  return null;
}

function namelistNumber(text, name) {
  const m = text.match(new RegExp(`\\b${name}\\s*=\\s*([-+0-9.eEdD]+)`, "i"));
  if (!m) return null;
  const value = Number(m[1].replace(/[dD]/, "e"));
  return Number.isFinite(value) ? value : null;
}

/** Acquisition numbers an LCMODL control file sets. */
export function parseControl(text) {
  return {
    hzpppm: namelistNumber(text, "hzpppm"),
    deltat: namelistNumber(text, "deltat"),
    nunfil: namelistNumber(text, "nunfil"),
    teMs: namelistNumber(text, "echot"),
  };
}

/** The numbers after a .RAW/.H2O file's $NMID block: real and imaginary parts, interleaved. */
export function rawValues(text) {
  const nmid = text.search(/[$&]NMID\b/i);
  if (nmid < 0) throw new Error("Not an LCModel .RAW file (no $NMID).");
  const after = text.slice(nmid);
  const close = after.search(/[$&]END\b/i);
  if (close < 0) throw new Error("The $NMID block of this .RAW file is not closed.");
  const body = after.slice(close).split(/\r?\n/).slice(1).join("\n");
  return body.trim().split(/\s+/).map((t) => Number(t.replace(/[dD]/, "e"))).filter(Number.isFinite);
}

/**
 * An LCModel .RAW/.H2O file: its point count (values after $NMID ... $END),
 * and any acquisition numbers in an optional $SEQPAR block (FID-A and spec2nii
 * write hzpppm, echot and dwellTime there).
 */
export function parseRaw(text) {
  const values = rawValues(text);
  const head = text.slice(0, text.search(/[$&]NMID\b/i));
  const seqpar = /[$&]SEQPAR\b/i.test(head) ? head : "";
  const dwell = namelistNumber(seqpar, "dwellTime") ?? namelistNumber(seqpar, "deltat");
  return {
    points: Math.floor(values.length / 2),
    hzpppm: namelistNumber(seqpar, "hzpppm"),
    teMs: namelistNumber(seqpar, "echot"),
    deltat: dwell,
    sequence: (seqpar.match(/\bseq\s*=\s*['"]([^'"]*)['"]/i) ?? [])[1] ?? null,
  };
}

const RAW_WATER_TOKENS = new Set(["w", "water", "h2o", "ref", "wref", "unsup", "mrsref"]);
const ALLOWED_WATER_BIDS_KEYS = new Set(["acq", "desc"]);
const DISALLOWED_WATER_BIDS_KEYS = new Set([
  "sub", "ses", "task", "run", "rec", "echo", "dir", "space", "voi",
  "nuc", "inv", "flip", "part", "ce", "trc", "mod", "chunk", "split",
  "hemi", "proc", "label", "res", "den",
]);

/** True when `name` looks like the water half of a .RAW/.H2O pair. */
function isWaterName(name) {
  const base = name.split(/[\\/]/).pop() ?? name;
  if (/\.h2o$/i.test(base)) return true;
  const stem = base.replace(/\.raw$/i, "");
  const segs = stem.split("_").filter(Boolean);
  if (!segs.length) return false;
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    const dash = seg.indexOf("-");
    if (dash > 0) {
      const key = seg.slice(0, dash).toLowerCase();
      const val = seg.slice(dash + 1).toLowerCase();
      if (ALLOWED_WATER_BIDS_KEYS.has(key) && RAW_WATER_TOKENS.has(val)) return true;
      if (DISALLOWED_WATER_BIDS_KEYS.has(key)) continue;
    }
    if (i === segs.length - 1) {
      const lower = seg.toLowerCase();
      if (RAW_WATER_TOKENS.has(lower)) return true;
      const parts = seg.split(/[.-]/);
      if (parts.length >= 2 && RAW_WATER_TOKENS.has(parts[parts.length - 1].toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Split files into LCModel text inputs and files for FID-A.
 * @param {{name: string, head: string}[]} files  `head` is the first 4 kB as text
 *   (empty for binary files).
 */
export function sortInputs(files) {
  const out = { raw: [], water: [], basis: [], control: [], other: [] };
  for (const file of files) {
    const kind = classifyText(file.head.slice(0, TEXT_SNIFF));
    if (kind === "raw") (isWaterName(file.name) ? out.water : out.raw).push(file);
    else if (kind === "basis") out.basis.push(file);
    else if (kind === "control") out.control.push(file);
    else out.other.push(file);
  }
  return out;
}

/** The first 4 kB of a file as text, or "" if it is binary. */
export function textHead(bytes) {
  const slice = bytes.subarray(0, TEXT_SNIFF);
  let control = 0;
  for (const b of slice) if (b === 0 || (b < 9)) control += 1;
  if (control > 4) return "";
  return new TextDecoder("latin1").decode(slice);
}

const INFIX_WATER_TOKENS = new Set(["ref", "wref", "water", "h2o", "nows", "rfoff", "onlyrfoff", "unsup"]);
const INFIX_METAB_TOKENS = new Set(["act", "ws", "metab", "sup"]);
const BIDS_METAB_SUFFIXES = new Set(["svs", "mrsi", "mrs"]);
const TRAILING_ANON_TAGS = new Set(["noid", "anon", "deid"]);

function splitDirAndFile(path) {
  const clean = String(path ?? "").replace(/^\.\//, "");
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return slash >= 0 ? [clean.slice(0, slash), clean.slice(slash + 1)] : ["", clean];
}

function fileExtensionLower(file) {
  const low = file.toLowerCase();
  if (low.endsWith(".nii.gz")) return "nii.gz";
  const dot = low.lastIndexOf(".");
  return dot >= 0 ? low.slice(dot + 1) : "";
}

function fileStemName(file) {
  const ext = fileExtensionLower(file);
  return ext ? file.slice(0, -(ext.length + 1)) : file;
}

function extractRoleMarkers(segs) {
  const water = [];
  const metab = [];
  const n = segs.length;
  if (!n) return { water, metab };

  // 1. BIDS acq- / desc- entities (never sub-, ses-, task-, run-, rec-, dir-, space-, voi-, etc.).
  for (let i = 0; i < n; i += 1) {
    const seg = segs[i];
    const dash = seg.indexOf("-");
    if (dash <= 0) continue;
    const key = seg.slice(0, dash).toLowerCase();
    const val = seg.slice(dash + 1).toLowerCase();
    if (!ALLOWED_WATER_BIDS_KEYS.has(key)) continue;
    if (INFIX_WATER_TOKENS.has(val)) {
      water.push({ kind: "bids-entity", segIndex: i, key, val });
    } else if (INFIX_METAB_TOKENS.has(val)) {
      metab.push({ kind: "bids-entity", segIndex: i, key, val });
    }
  }

  // 2. BIDS MRS suffix (_mrsref vs _svs / _mrsi).
  const lastLower = segs[n - 1].toLowerCase();
  if (lastLower === "mrsref") {
    water.push({ kind: "bids-suffix", segIndex: n - 1, val: "mrsref" });
  }

  // 3. Non-BIDS terminal whole token (hyphen/dot ending, or right before a trailing _noID/_anon/_deid tag).
  // Bare underscore suffixes (_ref, _wref, _w, etc.) at the very end are left to FID-A's native pairing.
  const effIdx = n >= 2 && TRAILING_ANON_TAGS.has(lastLower) ? n - 2 : n - 1;
  const effSeg = segs[effIdx];
  const effDash = effSeg.indexOf("-");
  const effKey = effDash > 0 ? effSeg.slice(0, effDash).toLowerCase() : "";
  const isBidsEntity = effDash > 0 && (ALLOWED_WATER_BIDS_KEYS.has(effKey) || DISALLOWED_WATER_BIDS_KEYS.has(effKey));
  if (!isBidsEntity) {
    const parts = effSeg.split(/([.-])/);
    if (parts.length >= 3) {
      const tail = parts[parts.length - 1].toLowerCase();
      const sep = parts[parts.length - 2];
      const prefix = parts.slice(0, -2).join("");
      if (INFIX_WATER_TOKENS.has(tail) || tail === "mrsref") {
        water.push({ kind: "terminal-sep", segIndex: effIdx, sep, prefix, val: tail });
      } else if (INFIX_METAB_TOKENS.has(tail)) {
        metab.push({ kind: "terminal-sep", segIndex: effIdx, sep, prefix, val: tail });
      }
    } else if (effIdx < n - 1) {
      const segLower = effSeg.toLowerCase();
      if (INFIX_WATER_TOKENS.has(segLower)) {
        water.push({ kind: "terminal-anon", segIndex: effIdx, val: segLower });
      } else if (INFIX_METAB_TOKENS.has(segLower)) {
        metab.push({ kind: "terminal-anon", segIndex: effIdx, val: segLower });
      }
    }
  }

  return { water, metab };
}

function sameSegsExcept(a, b, skipIdx) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (i === skipIdx) continue;
    if (a[i].toLowerCase() !== b[i].toLowerCase()) return false;
  }
  return true;
}

function sameSegsWithout(a, b, omitIdx) {
  if (a.length - 1 !== b.length) return false;
  for (let i = 0, j = 0; i < a.length; i += 1) {
    if (i === omitIdx) continue;
    if (a[i].toLowerCase() !== b[j].toLowerCase()) return false;
    j += 1;
  }
  return true;
}

function markerMatchesTarget(wSegs, wm, mSegs) {
  if (wm.kind === "bids-entity") {
    if (sameSegsWithout(wSegs, mSegs, wm.segIndex)) return true;
    if (sameSegsExcept(wSegs, mSegs, wm.segIndex)) {
      const mSeg = mSegs[wm.segIndex];
      const dash = mSeg.indexOf("-");
      if (dash > 0) {
        const mKey = mSeg.slice(0, dash).toLowerCase();
        const mVal = mSeg.slice(dash + 1).toLowerCase();
        if (mKey === wm.key && INFIX_METAB_TOKENS.has(mVal)) return true;
      }
    }
    return false;
  }
  if (wm.kind === "bids-suffix") {
    if (sameSegsWithout(wSegs, mSegs, wm.segIndex)) return true;
    if (sameSegsExcept(wSegs, mSegs, wm.segIndex)) {
      const mSuffix = mSegs[wm.segIndex].toLowerCase();
      if (BIDS_METAB_SUFFIXES.has(mSuffix)) return true;
    }
    return false;
  }
  if (wm.kind === "terminal-sep") {
    if (!sameSegsExcept(wSegs, mSegs, wm.segIndex)) return false;
    const mSegLower = mSegs[wm.segIndex].toLowerCase();
    const prefixLower = wm.prefix.toLowerCase();
    if (mSegLower === prefixLower) return true;
    const withSep = `${prefixLower}${wm.sep}`;
    if (mSegLower.startsWith(withSep)) {
      const mTail = mSegLower.slice(withSep.length);
      if (INFIX_METAB_TOKENS.has(mTail)) return true;
    }
    return false;
  }
  if (wm.kind === "terminal-anon") {
    if (sameSegsWithout(wSegs, mSegs, wm.segIndex)) return true;
    if (sameSegsExcept(wSegs, mSegs, wm.segIndex)) {
      return INFIX_METAB_TOKENS.has(mSegs[wm.segIndex].toLowerCase());
    }
    return false;
  }
  return false;
}

/**
 * Group files into single-file or Philips SDAT/SPAR dataset candidates and plan
 * explicit water-reference pairings that FID-A's bare-underscore suffix rule does
 * not cover:
 * - BIDS `acq-` / `desc-` entities (only when the remaining filename is identical),
 * - BIDS `_mrsref` suffix paired with `_svs` / `_mrsi`,
 * - non-BIDS terminal whole tokens separated by `-` or `.` (including before `_noID`),
 * while never interpreting `sub-`, `ses-`, `task-`, `run-`, `rec-`, `dir-`, `space-`,
 * `voi-` or mid-name words as water roles. Ambiguous pairings are left unpaired as
 * separate datasets with explanatory `notes`.
 */
export function planWaterPairing(files) {
  if (!Array.isArray(files) || files.length < 2) return { options: null, notes: [] };
  const sdatGroups = new Map();
  const singleGroups = [];
  for (const f of files) {
    if (!f?.name) continue;
    const [dir, base] = splitDirAndFile(f.name);
    const ext = fileExtensionLower(base);
    const stem = fileStemName(base);
    if (!stem) continue;
    if (ext === "sdat" || ext === "spar") {
      const key = `${dir}\0${stem.toLowerCase()}`;
      let g = sdatGroups.get(key);
      if (!g) {
        g = { kind: "sdat", dir, stem, sdat: null, spar: null };
        sdatGroups.set(key, g);
      }
      if (ext === "sdat" && !g.sdat) g.sdat = f.name;
      if (ext === "spar" && !g.spar) g.spar = f.name;
    } else if (ext === "dat" || ext === "rda" || ext === "nii" || ext === "nii.gz") {
      singleGroups.push({ kind: ext, dir, stem, primary: f.name, files: [f.name] });
    }
  }
  const candidates = [];
  for (const g of sdatGroups.values()) {
    if (g.sdat && g.spar) {
      candidates.push({ kind: "sdat", dir: g.dir, stem: g.stem, primary: g.sdat, files: [g.sdat, g.spar] });
    }
  }
  candidates.push(...singleGroups);
  if (candidates.length < 2) return { options: null, notes: [] };

  const byDirKind = new Map();
  for (const c of candidates) {
    const key = `${c.dir}\0${c.kind}`;
    let list = byDirKind.get(key);
    if (!list) {
      list = [];
      byDirKind.set(key, list);
    }
    const segs = c.stem.split("_");
    list.push({ ...c, segs, markers: extractRoleMarkers(segs) });
  }

  const assignments = [];
  const notes = [];

  for (const list of byDirKind.values()) {
    if (list.length < 2) continue;

    // Flag candidates carrying both a water marker and a metabolite marker (role is ambiguous).
    const conflicting = new Set();
    for (const c of list) {
      if (c.markers.water.length && c.markers.metab.length) {
        conflicting.add(c.primary);
      }
    }
    if (conflicting.size) {
      const names = [...conflicting].join(", ");
      notes.push(
        `Ambiguous water/metabolite naming (${names}); loaded as separate datasets. Assign a water reference manually if needed.`,
      );
    }

    const targetsByWater = new Map(); // water -> Set<target>
    const watersByTarget = new Map(); // target -> Set<water>

    for (const w of list) {
      if (!w.markers.water.length || conflicting.has(w.primary)) continue;
      for (const m of list) {
        if (m === w || conflicting.has(m.primary)) continue;
        if (m.markers.water.length) continue;
        const matched = w.markers.water.some((wm) => markerMatchesTarget(w.segs, wm, m.segs));
        if (!matched) continue;
        let tSet = targetsByWater.get(w);
        if (!tSet) {
          tSet = new Set();
          targetsByWater.set(w, tSet);
        }
        tSet.add(m);
        let wSet = watersByTarget.get(m);
        if (!wSet) {
          wSet = new Set();
          watersByTarget.set(m, wSet);
        }
        wSet.add(w);
      }
    }

    const ambiguousWaters = new Set();
    const ambiguousTargets = new Set();
    for (const [w, tSet] of targetsByWater) {
      if (tSet.size > 1) {
        ambiguousWaters.add(w);
        const targets = [...tSet].map((t) => t.primary).join(", ");
        notes.push(
          `Water reference "${w.primary}" matched multiple spectra (${targets}); loaded as separate datasets. Assign a water reference manually if needed.`,
        );
      }
    }
    for (const [m, wSet] of watersByTarget) {
      if (wSet.size > 1) {
        ambiguousTargets.add(m);
        const waters = [...wSet].map((w) => w.primary).join(", ");
        notes.push(
          `Multiple water references (${waters}) matched "${m.primary}"; loaded as separate datasets. Assign a water reference manually if needed.`,
        );
      }
    }

    for (const [w, tSet] of targetsByWater) {
      if (ambiguousWaters.has(w) || tSet.size !== 1) continue;
      const [target] = tSet;
      if (ambiguousTargets.has(target)) continue;
      assignments.push({ targetPath: target.primary, files: w.files });
    }
  }

  return {
    options: assignments.length ? { water: assignments } : null,
    notes,
  };
}

export function inferInfixWaterOptions(files) {
  return planWaterPairing(files).options;
}

/**
 * Refine a generic FID-A ignored-file reason using the file's header bytes
 * (e.g. empty file or truncated Siemens TWIX `.dat` file whose RAID header
 * points past EOF).
 */
export function diagnoseIgnoredFile(name, reason, info) {
  if (!reason) return reason;
  const generic = /not a spectroscopy format/i.test(reason);
  if (!generic || !info) return reason;
  const byteLength = typeof info.byteLength === "number" ? info.byteLength : info.bytes?.byteLength;
  const head = info.headBytes ?? info.bytes;
  if (byteLength === 0) return "file is empty (0 bytes)";
  if (/\.dat$/i.test(name) && head && head.byteLength >= 64) {
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const first = view.getUint32(0, true);
    const second = view.getUint32(4, true);
    // VD/VE/XA multi-RAID TWIX: first < 10000 and 1 <= nMeas <= 64, table entry at 16 + 152 * (k).
    if (first < 10000 && second >= 1 && second <= 64) {
      const lastEntryOffset = 16 + 152 * (second - 1);
      if (lastEntryOffset + 16 <= head.byteLength) {
        const measOffset = Number(view.getBigUint64(lastEntryOffset, true));
        const measLen = Number(view.getBigUint64(lastEntryOffset + 8, true));
        const firstMeasOffset = Number(view.getBigUint64(16, true));
        const plausibleTable = firstMeasOffset >= 10240 && firstMeasOffset < 1e9 && measOffset >= firstMeasOffset;
        if (plausibleTable && (measOffset + 16 > byteLength || (measLen > 0 && measOffset + measLen > byteLength))) {
          return "Siemens TWIX file appears truncated (file ends before the measurement header or data)";
        }
      }
    } else if (first >= 32 && first > byteLength && head.byteLength >= 16) {
      // VB single-measurement TWIX: first u32 is hdr_len, second is nbuffers (1..64), followed by "Config\0".
      const nb = second;
      const isConfig = nb >= 1 && nb <= 64
        && head[8] === 0x43 && head[9] === 0x6f && head[10] === 0x6e
        && head[11] === 0x66 && head[12] === 0x69 && head[13] === 0x67 && head[14] === 0x00;
      if (isConfig) {
        return "Siemens TWIX file appears truncated (file ends before the measurement header)";
      }
    }
  }
  return reason;
}

function trimTrailingDots(text) {
  const s = String(text ?? "");
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 46) end -= 1;
  return s.slice(0, end);
}

/**
 * Specific user-facing error when FID-A loaded zero datasets, surfacing
 * unpaired water references, loader errors, or the first ignored-file reason.
 */
export function noReadableSpectroscopyError(loaded, fileHeaders = null) {
  if (loaded?.unpairedWater?.length) {
    return "Only a water reference was found. Load its spectrum first, then add the reference.";
  }
  const firstErr = loaded?.errors?.[0];
  if (firstErr) {
    const detail = trimTrailingDots(firstErr.error);
    return `No readable spectroscopy data found. ${firstErr.file}: ${detail}.`;
  }
  const firstIgnored = loaded?.ignored?.[0];
  if (firstIgnored) {
    const info = fileHeaders instanceof Map ? fileHeaders.get(firstIgnored.file) : fileHeaders?.[firstIgnored.file];
    const reason = diagnoseIgnoredFile(firstIgnored.file, firstIgnored.reason, info);
    if (reason !== firstIgnored.reason) {
      return `${firstIgnored.file}: ${reason}`;
    }
    const detail = trimTrailingDots(reason);
    return `No readable spectroscopy data found. ${firstIgnored.file}: ${detail}.`;
  }
  return "No readable spectroscopy data found.";
}

function magnitudeSpectrumFromRaw(rawText, deltat, hzpppm) {
  if (typeof rawText !== "string" || !(deltat > 0) || !(hzpppm > 0)) return null;
  let values;
  try {
    values = rawValues(rawText);
  } catch {
    return null;
  }
  const n = values.length >> 1;
  if (n < 32) return null;
  let m = 1;
  while (m < n) m <<= 1;
  const re = new Float64Array(m);
  const im = new Float64Array(m);
  for (let i = 0; i < n; i += 1) {
    re[i] = values[2 * i];
    im[i] = values[2 * i + 1];
  }
  for (let i = 1, j = 0; i < m; i += 1) {
    let bit = m >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= m; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    const half = len >> 1;
    for (let i = 0; i < m; i += len) {
      let cr = 1;
      let ci = 0;
      for (let j = 0; j < half; j += 1) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * cr - im[i + j + half] * ci;
        const vIm = re[i + j + half] * ci + im[i + j + half] * cr;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextCr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nextCr;
      }
    }
  }
  const bw = 1 / deltat;
  const ppm = new Array(m);
  const mag = new Array(m);
  const halfM = m >> 1;
  for (let idx = 0; idx < m; idx += 1) {
    const k = (idx + halfM) % m;
    const freqHz = ((idx - halfM) / m) * bw;
    ppm[idx] = 4.65 - freqHz / hzpppm;
    mag[idx] = Math.hypot(re[k], im[k]);
  }
  return { ppm, mag };
}

/**
 * Detect when a spectrum loaded as a metabolite scan is overwhelmingly
 * dominated by an unsuppressed water peak around 4.65 ppm.
 * When given an LCModel `.RAW` FID (`{ raw, deltat, hzpppm }`), computes the
 * complex magnitude spectrum via FFT so the check is invariant to 0th/1st-order
 * phase (including runs with `phaseAndReference: false`); otherwise uses the
 * supplied `{ ppm, real, imag? }` arrays.
 * Centers the water window on the global maximum if it falls in [3.8, 5.5] ppm
 * (absorbing small unreferenced frequency shifts) and compares the water peak
 * against the local-baseline-subtracted (rolling +/-0.25 ppm median) peak
 * prominence in the relative metabolite band [wCenter - 2.85, wCenter - 1.15] ppm
 * (corresponding to [1.8, 3.5] ppm at 4.65 ppm), removing the curved 1/|df|
 * water tail while preserving sharp metabolite resonances.
 * Calibrated across all bundled water-suppressed scans (0.4-85.8 for brain,
 * 135-144 for the GE phantom even without phasing/referencing) versus real
 * unsuppressed water references (1269-3479), so 400 separates them cleanly.
 * Returns a warning message when the ratio exceeds `ratioThreshold`, else null.
 */
export function detectWaterDominatedSpectrum(spectrum, { ratioThreshold = 400 } = {}) {
  let ppm;
  let mag;
  if (spectrum?.raw) {
    const built = magnitudeSpectrumFromRaw(spectrum.raw, spectrum.deltat, spectrum.hzpppm);
    if (!built) return null;
    ({ ppm, mag } = built);
  } else {
    ppm = spectrum?.ppm;
    const real = spectrum?.real;
    const imag = spectrum?.imag;
    if (!Array.isArray(ppm) || !Array.isArray(real) || ppm.length !== real.length || ppm.length < 32) {
      return null;
    }
    const hasImag = Array.isArray(imag) && imag.length === real.length;
    mag = new Array(real.length);
    for (let i = 0; i < real.length; i += 1) {
      const r = real[i];
      if (!Number.isFinite(r)) {
        mag[i] = Number.NaN;
      } else if (hasImag && Number.isFinite(imag[i])) {
        mag[i] = Math.hypot(r, imag[i]);
      } else {
        mag[i] = Math.abs(r);
      }
    }
  }

  let maxMag = 0;
  let maxPpm = 4.65;
  for (let i = 0; i < ppm.length; i += 1) {
    const p = ppm[i];
    const v = mag[i];
    if (!Number.isFinite(p) || !Number.isFinite(v)) continue;
    if (v > maxMag) {
      maxMag = v;
      maxPpm = p;
    }
  }
  if (!(maxMag > 0)) return null;

  const wCenter = maxPpm >= 3.8 && maxPpm <= 5.5 ? maxPpm : 4.65;
  const metabLo = wCenter - 2.85;
  const metabHi = wCenter - 1.15;
  let waterPeak = 0;
  let waterCount = 0;
  const bandIndices = [];
  for (let i = 0; i < ppm.length; i += 1) {
    const p = ppm[i];
    const v = mag[i];
    if (!Number.isFinite(p) || !Number.isFinite(v)) continue;
    if (Math.abs(p - wCenter) <= 0.55) {
      if (v > waterPeak) waterPeak = v;
      waterCount += 1;
    }
    if (p >= metabLo && p <= metabHi) {
      bandIndices.push(i);
    }
  }
  if (waterCount < 3 || bandIndices.length < 8 || !(waterPeak > 0)) return null;

  // Estimate the smooth local baseline at each metabolite-band sample as the
  // median within +/-0.25 ppm so a curved unsuppressed water tail is removed
  // while sharp metabolite resonances retain their prominence.
  let metabPeak = 0;
  const win = [];
  for (const idx of bandIndices) {
    const p0 = ppm[idx];
    win.length = 0;
    for (let j = idx; j >= 0; j -= 1) {
      if (Math.abs(ppm[j] - p0) > 0.25) break;
      if (Number.isFinite(mag[j])) win.push(mag[j]);
    }
    for (let j = idx + 1; j < ppm.length; j += 1) {
      if (Math.abs(ppm[j] - p0) > 0.25) break;
      if (Number.isFinite(mag[j])) win.push(mag[j]);
    }
    if (win.length < 3) continue;
    win.sort((a, b) => a - b);
    const localMedian = win[win.length >> 1];
    const prominence = mag[idx] - localMedian;
    if (prominence > metabPeak) metabPeak = prominence;
  }
  if (!(metabPeak > 0)) return null;
  const ratio = waterPeak / metabPeak;
  if (ratio > ratioThreshold) {
    return `Spectrum is dominated by water around 4.7 ppm (${Math.round(ratio)}× metabolite band) and may be an unsuppressed water reference rather than a metabolite scan.`;
  }
  return null;
}
