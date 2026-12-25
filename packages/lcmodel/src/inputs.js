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

/** True when `name` looks like the water half of a .RAW/.H2O pair. */
function isWaterName(name) {
  const base = name.split(/[\\/]/).pop() ?? name;
  return /\.h2o$/i.test(base) || /(^|[_.-])(w|water|h2o|ref|unsup)([_.-]|$)/i.test(base.replace(/\.raw$/i, ""));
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

/**
 * Group files into single-file or Philips SDAT/SPAR dataset candidates and pair
 * any dataset whose name carries an infix water token (e.g. `*_raw-ref_noID` +
 * `*_raw-act_noID`, where text follows the token so suffix-only pairing misses
 * it). Returns `{ water: [{ targetPath, files }] }` for FID-A `load(options)`,
 * or `null` when no infix water pairs are found.
 */
export function inferInfixWaterOptions(files) {
  if (!Array.isArray(files) || files.length < 2) return null;
  // Group companion files per (dir, lowercase stem) for Philips SDAT+SPAR and standalone formats.
  const sdatGroups = new Map();
  const singleGroups = [];
  for (const f of files) {
    const [dir, base] = splitDirAndFile(f.name);
    const ext = fileExtensionLower(base);
    const stem = fileStemName(base);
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
  if (candidates.length < 2) return null;

  const tokenize = (stem) => stem.split(/([_.-]+)/);
  const byDirKind = new Map();
  for (const c of candidates) {
    const key = `${c.dir}\0${c.kind}`;
    let list = byDirKind.get(key);
    if (!list) {
      list = [];
      byDirKind.set(key, list);
    }
    list.push({ ...c, tokens: tokenize(c.stem) });
  }

  const assignments = [];
  const usedTargets = new Set();
  const usedWaters = new Set();

  for (const list of byDirKind.values()) {
    if (list.length < 2) continue;
    for (const w of list) {
      if (usedWaters.has(w.primary)) continue;
      // Skip only native underscore suffixes (`_ref`, `_wref`, etc.) that FID-A's
      // detect::water_base already pairs; pair hyphen/dot suffixes (`-ref`, `.ref`,
      // Osprey `SVS-ref.nii.gz`) and all infix tokens (`-ref_noID`, `_ref_1`).
      const wTokens = w.tokens;
      const matches = [];
      for (let i = 0; i < wTokens.length; i += 2) {
        const tok = wTokens[i].toLowerCase();
        if (!INFIX_WATER_TOKENS.has(tok)) continue;
        const hasTrailing = wTokens.slice(i + 1).some((part, offset) => offset % 2 === 1 && part.length > 0);
        if (!hasTrailing && i >= 2 && wTokens[i - 1] === "_") continue;
        for (const m of list) {
          if (m === w || usedTargets.has(m.primary) || usedWaters.has(m.primary)) continue;
          const mTokens = m.tokens;
          // Pattern A: token-for-token replacement (e.g. raw-ref_noID <-> raw-act_noID).
          if (mTokens.length === wTokens.length) {
            const mTok = mTokens[i].toLowerCase();
            if (INFIX_METAB_TOKENS.has(mTok)) {
              let same = true;
              for (let j = 0; j < wTokens.length; j += 1) {
                if (j === i) continue;
                if (wTokens[j].toLowerCase() !== mTokens[j].toLowerCase()) {
                  same = false;
                  break;
                }
              }
              if (same) matches.push(m);
            }
          }
          // Pattern B: water stem inserts `<sep><waterToken>` (or `<waterToken><sep>`) into metabolite stem.
          if (mTokens.length === wTokens.length - 2) {
            const stripped = i === 0
              ? wTokens.slice(2)
              : [...wTokens.slice(0, i - 1), ...wTokens.slice(i + 1)];
            if (stripped.length === mTokens.length && stripped.every((p, idx) => p.toLowerCase() === mTokens[idx].toLowerCase())) {
              matches.push(m);
            }
          }
        }
      }
      if (matches.length === 1) {
        const target = matches[0];
        usedTargets.add(target.primary);
        usedWaters.add(w.primary);
        assignments.push({ targetPath: target.primary, files: w.files });
      }
    }
  }
  return assignments.length ? { water: assignments } : null;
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

/**
 * Specific user-facing error when FID-A loaded zero datasets, surfacing
 * unpaired water references, loader errors, or the first ignored-file reason.
 */
export function noReadableSpectroscopyError(loaded, fileHeaders = null) {
  if (loaded?.unpairedWater?.length) {
    return "Only a water reference was found. Load its spectrum first, then add the reference.";
  }
  const firstErr = loaded?.errors?.[0];
  if (firstErr) return `${firstErr.file}: ${firstErr.error}`;
  const firstIgnored = loaded?.ignored?.[0];
  if (firstIgnored) {
    const info = fileHeaders instanceof Map ? fileHeaders.get(firstIgnored.file) : fileHeaders?.[firstIgnored.file];
    const reason = diagnoseIgnoredFile(firstIgnored.file, firstIgnored.reason, info);
    return `${firstIgnored.file}: ${reason}`;
  }
  return "No readable spectroscopy data found.";
}

/**
 * Detect when a spectrum loaded as a metabolite scan is overwhelmingly
 * dominated by an unsuppressed water peak around 4.65 ppm.
 * Uses the peak magnitude in [4.2, 5.2] ppm against the linearly detrended
 * peak magnitude in the metabolite band [1.8, 3.5] ppm (so a smooth water
 * tail does not masquerade as metabolite peaks).
 * Good water-suppressed spectra reach ~72 (~84-97 at 1.3-1.5x residual water),
 * whereas unsuppressed water references start around 193, so 120 separates
 * them with margin on both sides.
 * Returns a warning message when the ratio exceeds `ratioThreshold`, else null.
 */
export function detectWaterDominatedSpectrum(spectrum, { ratioThreshold = 120 } = {}) {
  const ppm = spectrum?.ppm;
  const real = spectrum?.real;
  if (!Array.isArray(ppm) || !Array.isArray(real) || ppm.length !== real.length || ppm.length < 32) {
    return null;
  }
  let waterPeak = 0;
  let waterCount = 0;
  const metabPpm = [];
  const metabVal = [];
  for (let i = 0; i < ppm.length; i += 1) {
    const p = ppm[i];
    const v = real[i];
    if (!Number.isFinite(p) || !Number.isFinite(v)) continue;
    if (p >= 4.2 && p <= 5.2) {
      const a = Math.abs(v);
      if (a > waterPeak) waterPeak = a;
      waterCount += 1;
    } else if (p >= 1.8 && p <= 3.5) {
      metabPpm.push(p);
      metabVal.push(v);
    }
  }
  if (waterCount < 3 || metabVal.length < 8 || !(waterPeak > 0)) return null;
  // Remove a linear trend across [1.8, 3.5] ppm so a dispersive water tail
  // does not inflate the metabolite-band amplitude.
  const n = metabVal.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i += 1) {
    sx += metabPpm[i];
    sy += metabVal[i];
    sxx += metabPpm[i] * metabPpm[i];
    sxy += metabPpm[i] * metabVal[i];
  }
  const denom = n * sxx - sx * sx;
  const slope = Math.abs(denom) > 1e-12 ? (n * sxy - sx * sy) / denom : 0;
  const intercept = (sy - slope * sx) / n;
  let metabPeak = 0;
  for (let i = 0; i < n; i += 1) {
    const residual = Math.abs(metabVal[i] - (slope * metabPpm[i] + intercept));
    if (residual > metabPeak) metabPeak = residual;
  }
  if (!(metabPeak > 0)) return null;
  const ratio = waterPeak / metabPeak;
  if (ratio > ratioThreshold) {
    return `Spectrum is dominated by water around 4.7 ppm (${Math.round(ratio)}× metabolite band) and may be an unsuppressed water reference rather than a metabolite scan.`;
  }
  return null;
}
