// Robust FRAP intensity-time CSV / TSV table parser supporting:
// - UTF-8 (with or without BOM) and UTF-16 LE/BE (with BOM, e.g. Leica/Nikon/Olympus exports)
// - Comma, tab, semicolon, or whitespace delimiters
// - Header time-unit detection ([s], [ms], [min], [h]) with preference for unit-bearing time column
// - Non-numeric metadata column filtering (e.g. location, filename in Zenodo 8143173 exports)
// - Explicit exclusion of pre-normalized / collinear columns from being misclassified as reference

const TIME_UNIT_SPECS = [
  { re: /^(?:ns|nsec|nsecs|nanosec(?:ond)?s?)\.?$/i, scale: 1e-9, unit: "ns" },
  { re: /^(?:µs|μs|us|usec|usecs|microsec(?:ond)?s?)\.?$/i, scale: 1e-6, unit: "µs" },
  { re: /^(?:ms|msec|msecs|millisec(?:ond)?s?)\.?$/i, scale: 1e-3, unit: "ms" },
  { re: /^(?:min|mins|minute|minutes)\.?$/i, scale: 60, unit: "min" },
  { re: /^(?:h|hr|hrs|hours?)\.?$/i, scale: 3600, unit: "h" },
  { re: /^(?:s|sec|secs|seconds?)\.?$/i, scale: 1, unit: "s" },
];
const DOT_DECIMAL_RE = /^[+-]?(?:\d+\.\d*|\d*\.\d+)(?:[eE][+-]?\d+)?$/;
const DECIMAL_COMMA_RE = /^[+-]?(?:\d+,\d*|\d*,\d+)(?:[eE][+-]?\d+)?$/;
const THOUSANDS_COMMA_RE = /^[+-]?[1-9]\d{0,2}(?:,\d{3})+$/;

function matchTimeUnitToken(token) {
  const t = token.trim();
  for (const spec of TIME_UNIT_SPECS) {
    if (spec.re.test(t)) {
      return { scale: spec.scale, unit: spec.unit };
    }
  }
  return null;
}

/**
 * Decode raw bytes (UTF-8 or UTF-16 LE/BE BOM) to string.
 * @param {ArrayBuffer | Uint8Array | string} input
 * @returns {string}
 */
export function decodeTableText(input) {
  if (typeof input === "string") {
    return input.replace(/^\uFEFF/, "");
  }
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2)).replace(/^\uFEFF/, "");
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2)).replace(/^\uFEFF/, "");
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  return new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
}

function splitDelimitedLine(line, delimiter) {
  if (delimiter === "\t" || delimiter === ";" || delimiter === ",") {
    const out = [];
    let cur = "";
    let inQuote = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuote && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuote = !inQuote;
        }
      } else if (ch === delimiter && !inQuote) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  }
  return line.trim().split(/\s+/);
}

function detectDelimiter(lines) {
  const sample = lines.slice(0, Math.min(lines.length, 10));
  const dataSample = sample.length > 1 ? sample.slice(1) : sample;
  const candidates = ["\t", ";", ","];
  let best = null;
  let bestScore = -Infinity;
  for (const delim of candidates) {
    const counts = sample.map((l) => splitDelimitedLine(l, delim).length);
    const minC = Math.min(...counts);
    const maxC = Math.max(...counts);
    if (minC >= 2 && maxC - minC <= 1) {
      const allowDecimalComma = delim !== ",";
      const rows = dataSample.map((l) => splitDelimitedLine(l, delim));
      let numericCols = 0;
      for (let c = 0; c < minC; c++) {
        if (rows.every((r) => Number.isFinite(parseNum(r[c], allowDecimalComma)))) {
          numericCols++;
        }
      }
      const allNumeric = maxC === minC && numericCols === minC ? 1 : 0;
      const score = allNumeric * 1000 + numericCols * 20 - (minC - numericCols) * 10 + minC * 5 - (maxC - minC);
      if (score > bestScore) {
        bestScore = score;
        best = delim;
      }
    }
  }
  return best ?? "whitespace";
}

function resolveDecimalCommaPolicy(rawCols, delimiter) {
  if (delimiter === ",") {
    return false;
  }
  let hasDotDecimal = false;
  let hasCommaNumber = false;
  let hasUnambiguousDecimalComma = false;
  let hasMultiCommaThousands = false;
  let ambiguousSample = null;
  let firstCommaSample = null;

  for (let c = 0; c < rawCols.length; c++) {
    const col = rawCols[c];
    for (let r = 0; r < col.length; r++) {
      const s = String(col[r] ?? "").trim();
      if (!s) continue;
      if (DOT_DECIMAL_RE.test(s)) {
        hasDotDecimal = true;
      } else if (DECIMAL_COMMA_RE.test(s)) {
        hasCommaNumber = true;
        if (firstCommaSample == null) firstCommaSample = s;
        if (THOUSANDS_COMMA_RE.test(s)) {
          if (ambiguousSample == null) ambiguousSample = s;
        } else {
          hasUnambiguousDecimalComma = true;
        }
      } else if (THOUSANDS_COMMA_RE.test(s)) {
        hasCommaNumber = true;
        hasMultiCommaThousands = true;
        if (firstCommaSample == null) firstCommaSample = s;
        if (ambiguousSample == null) ambiguousSample = s;
      }
    }
  }

  if (!hasCommaNumber) {
    return false;
  }
  if (!hasDotDecimal && hasUnambiguousDecimalComma && !hasMultiCommaThousands) {
    return true;
  }
  if (ambiguousSample != null) {
    const asThousands = ambiguousSample.replace(/,/g, "");
    if ((ambiguousSample.match(/,/g) || []).length === 1) {
      const asDecimal = String(Number(ambiguousSample.replace(",", ".")));
      throw new Error(
        `Ambiguous comma in numeric value "${ambiguousSample}" (${ambiguousSample} can mean ${asThousands} or ${asDecimal}); remove thousands separators or use decimal points.`,
      );
    }
    throw new Error(
      `Thousands separator found in numeric value "${ambiguousSample}" (${asThousands}); remove thousands separators before importing.`,
    );
  }
  throw new Error(
    `FRAP table mixes decimal points and decimal commas (e.g. "${firstCommaSample}"); use a single decimal separator throughout.`,
  );
}

function parseNum(token, allowDecimalComma = false) {
  if (token == null) return Number.NaN;
  const s = String(token).trim();
  if (!s || /^(?:na|nan|null|none|-|--)$/i.test(s)) return Number.NaN;
  const n = Number(s);
  if (Number.isFinite(n)) return n;
  if (allowDecimalComma && DECIMAL_COMMA_RE.test(s)) {
    const m = Number(s.replace(",", "."));
    if (Number.isFinite(m)) return m;
  }
  return Number.NaN;
}

function detectTimeUnit(header) {
  const trimmed = header.trim();
  const bracketMatches = [];
  let firstUnknownBracket = null;
  for (const m of trimmed.matchAll(/[[(]\s*([^[\]()]+?)\s*[\])]/g)) {
    const inner = m[1].trim();
    const matched = matchTimeUnitToken(inner);
    if (matched) {
      if (!bracketMatches.some((b) => b.unit === matched.unit)) {
        bracketMatches.push(matched);
      }
    } else if (firstUnknownBracket == null && /^[a-zA-Zµμ./:]+$/.test(inner)) {
      firstUnknownBracket = inner;
    }
  }
  if (bracketMatches.length === 1) {
    return {
      scale: bracketMatches[0].scale,
      unit: bracketMatches[0].unit,
      hasExplicitUnit: true,
      unknownUnit: null,
      ambiguousUnits: null,
    };
  }
  if (bracketMatches.length > 1) {
    return {
      scale: 1,
      unit: "s",
      hasExplicitUnit: false,
      unknownUnit: null,
      ambiguousUnits: bracketMatches.map((b) => b.unit),
    };
  }

  const suffixUnits = [];
  for (const m of trimmed.matchAll(/_([a-zA-Zµμ]+)\b/g)) {
    const matched = matchTimeUnitToken(m[1]);
    if (!matched) continue;
    let start = m.index;
    while (start > 0 && /[\wµμ]/.test(trimmed[start - 1])) {
      start--;
    }
    const word = trimmed.slice(start, m.index + m[0].length);
    for (const part of word.split("_").slice(1)) {
      const u = matchTimeUnitToken(part);
      if (u && !suffixUnits.some((s) => s.unit === u.unit)) {
        suffixUnits.push(u);
      }
    }
  }
  const rSuffixMatch = trimmed.match(/\.\.([a-zA-Zµμ]+)\.*$/);
  if (rSuffixMatch) {
    const matched = matchTimeUnitToken(rSuffixMatch[1]);
    if (matched && !suffixUnits.some((s) => s.unit === matched.unit)) {
      suffixUnits.push(matched);
    }
  }
  if (suffixUnits.length === 1) {
    return {
      scale: suffixUnits[0].scale,
      unit: suffixUnits[0].unit,
      hasExplicitUnit: true,
      unknownUnit: null,
      ambiguousUnits: null,
    };
  }
  if (suffixUnits.length > 1) {
    return {
      scale: 1,
      unit: "s",
      hasExplicitUnit: false,
      unknownUnit: null,
      ambiguousUnits: suffixUnits.map((s) => s.unit),
    };
  }

  if (firstUnknownBracket == null) {
    const endMatch = trimmed.match(/(?:^|[\s/_.,:-])([a-zA-Zµμ]+)\.?$/);
    if (endMatch) {
      const matched = matchTimeUnitToken(endMatch[1]);
      if (matched) {
        const bareUnits = [];
        for (const part of trimmed.split(/[\s/_.,:;()[\]-]+/)) {
          const u = matchTimeUnitToken(part);
          if (u && !bareUnits.some((b) => b.unit === u.unit)) {
            bareUnits.push(u);
          }
        }
        if (bareUnits.length === 1) {
          return {
            scale: matched.scale,
            unit: matched.unit,
            hasExplicitUnit: true,
            unknownUnit: null,
            ambiguousUnits: null,
          };
        }
        if (bareUnits.length > 1) {
          return {
            scale: 1,
            unit: "s",
            hasExplicitUnit: false,
            unknownUnit: null,
            ambiguousUnits: bareUnits.map((b) => b.unit),
          };
        }
      }
    }
  }

  return {
    scale: 1,
    unit: "s",
    hasExplicitUnit: false,
    unknownUnit: firstUnknownBracket,
    ambiguousUnits: null,
  };
}

function pearsonR(a, b) {
  const n = a.length;
  if (n < 3) return 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const xa = a[i] - ma;
    const xb = b[i] - mb;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  const den = Math.sqrt(da * db);
  return den > 1e-15 ? num / den : 0;
}

function isStrictlyIncreasing(arr) {
  if (arr.length < 2) return false;
  for (let i = 1; i < arr.length; i++) {
    if (!(arr[i] > arr[i - 1])) return false;
  }
  return true;
}

function colStats(vals) {
  const n = vals.length;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = vals[i];
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const mean = sum / n;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    const d = vals[i] - mean;
    ss += d * d;
  }
  const sd = Math.sqrt(ss / Math.max(n - 1, 1));
  // Largest fractional single-step drop in the first half of the trace
  const half = Math.max(2, Math.floor(n * 0.5));
  let maxDropFrac = 0;
  for (let i = 1; i < half; i++) {
    const drop = (vals[i - 1] - vals[i]) / Math.max(Math.abs(mean), 1e-12);
    if (drop > maxDropFrac) maxDropFrac = drop;
  }
  return { mean, sd, cv: Math.abs(mean) > 1e-12 ? sd / Math.abs(mean) : Infinity, min, max, maxDropFrac };
}

function resolveOverride(override, headers) {
  if (override == null || override === "" || override === "auto") return null;
  if (override === "none") return -1;
  if (typeof override === "number" && Number.isInteger(override)) return override;
  const s = String(override).trim();
  if (/^\d+$/.test(s)) return Number(s);
  const idx = headers.findIndex((h) => h.toLowerCase() === s.toLowerCase());
  if (idx >= 0) return idx;
  throw new Error(`Column "${override}" was not found in table headers (${headers.join(", ")}).`);
}

/**
 * Parse a FRAP intensity-time CSV or TSV file into numeric time, bleach, optional reference,
 * and optional background series.
 *
 * @param {ArrayBuffer | Uint8Array | string} input
 * @param {object} [options]
 * @param {string|number|null} [options.timeColumn]
 * @param {string|number|null} [options.bleachColumn]
 * @param {string|number|null} [options.referenceColumn]
 * @param {string|number|null} [options.backgroundColumn]
 */
export function parseFrapTable(input, options = {}) {
  const text = decodeTableText(input);
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !(l.startsWith("#") && !/^#\s*[,;\t]/.test(l)));

  if (rawLines.length < 7) {
    throw new Error("FRAP table must contain a header and at least 6 time points.");
  }

  const delimiter = detectDelimiter(rawLines);
  const firstRow = splitDelimitedLine(rawLines[0], delimiter);
  const firstNumericCount = firstRow.filter((tok) => Number.isFinite(parseNum(tok, delimiter !== ","))).length;
  const hasHeader = firstNumericCount < Math.ceil(firstRow.length * 0.5);

  const headers = hasHeader
    ? firstRow.map((h, i) => h || `col_${i}`)
    : firstRow.map((_, i) => `col_${i}`);
  const dataLines = hasHeader ? rawLines.slice(1) : rawLines;
  const nCols = headers.length;
  if (nCols < 2) {
    throw new Error("FRAP table needs at least 2 columns (time and bleach intensity).");
  }

  // Parse every column into raw tokens and numeric arrays, tracking finite counts
  const rawCols = Array.from({ length: nCols }, () => []);
  for (const line of dataLines) {
    const parts = splitDelimitedLine(line, delimiter);
    if (parts.length < 2) continue;
    for (let c = 0; c < nCols; c++) {
      rawCols[c].push(parts[c] ?? "");
    }
  }
  const nRows = rawCols[0].length;
  if (nRows < 6) {
    throw new Error(`FRAP table has only ${nRows} data rows; at least 6 are required.`);
  }

  const allowDecimalComma = resolveDecimalCommaPolicy(rawCols, delimiter);

  const numericCols = [];
  const colValues = new Array(nCols).fill(null);
  const colMissing = new Array(nCols).fill(0);
  for (let c = 0; c < nCols; c++) {
    const arr = new Float64Array(nRows);
    let finiteCount = 0;
    for (let r = 0; r < nRows; r++) {
      const v = parseNum(rawCols[c][r], allowDecimalComma);
      arr[r] = v;
      if (Number.isFinite(v)) finiteCount++;
    }
    colMissing[c] = nRows - finiteCount;
    // Reject NaN/blank cells in selected kinetic columns rather than fabricating points.
    if (finiteCount === nRows) {
      colValues[c] = arr;
      numericCols.push(c);
    } else if (finiteCount > 0) {
      colValues[c] = arr;
    }
  }

  if (numericCols.length < 2) {
    if (!allowDecimalComma) {
      let decimalCommaTokens = 0;
      for (let c = 0; c < nCols; c++) {
        for (let r = 0; r < nRows; r++) {
          if (DECIMAL_COMMA_RE.test(String(rawCols[c][r]).trim())) decimalCommaTokens++;
        }
      }
      if (decimalCommaTokens >= nRows) {
        throw new Error(
          "FRAP table appears to use decimal commas with a comma delimiter; use semicolons or tabs as column separators, or decimal points.",
        );
      }
    }
    const partial = headers.filter((_, c) => colValues[c] != null && colMissing[c] > 0);
    if (partial.length > 0) {
      throw new Error(
        `FRAP table has missing or non-numeric intensity values in column(s): ${partial.join(", ")}.`,
      );
    }
    throw new Error("FRAP table does not contain at least two complete numeric columns (time and intensity).");
  }

  const warnings = [];

  // 1. Time column selection
  let timeIdx = resolveOverride(options.timeColumn, headers);
  if (timeIdx === -1) throw new Error("A time column is required.");
  if (timeIdx == null) {
    const timeCandidates = numericCols.filter((c) => isStrictlyIncreasing(colValues[c]));
    if (timeCandidates.length === 0) {
      throw new Error("No strictly increasing numeric time column was found in the FRAP table.");
    }
    // Score candidates: explicit time unit in header > time/axis keyword > first strictly increasing col
    const scored = timeCandidates.map((c) => {
      const h = headers[c];
      const u = detectTimeUnit(h);
      let score = 0;
      if (u.hasExplicitUnit) score += 100;
      if (/\b(?:time|axis|t|elapsed|sec|ms|min)\b/i.test(h)) score += 30;
      if (/^(?:frame|index|slice|row|#)$/i.test(h.trim())) score -= 40;
      // Prefer non-integer step over pure 1,2,3... frame index when both exist
      const vals = colValues[c];
      const allIntegers = vals.every((v) => Math.abs(v - Math.round(v)) < 1e-9);
      const stepOne = allIntegers && Math.abs(vals[1] - vals[0] - 1) < 1e-9 && Math.abs(vals[2] - vals[1] - 1) < 1e-9;
      if (stepOne && !u.hasExplicitUnit) score -= 20;
      return { c, score };
    });
    scored.sort((a, b) => b.score - a.score || a.c - b.c);
    timeIdx = scored[0].c;
  }
  if (colValues[timeIdx] == null || colMissing[timeIdx] > 0) {
    throw new Error(`Time column "${headers[timeIdx]}" contains missing or non-numeric values.`);
  }
  const timeUnit = detectTimeUnit(headers[timeIdx]);
  if (timeUnit.ambiguousUnits) {
    warnings.push(
      `Ambiguous time units (${timeUnit.ambiguousUnits.join(", ")}) in column "${headers[timeIdx]}"; assuming seconds.`,
    );
  } else if (timeUnit.unknownUnit) {
    warnings.push(`Unrecognized time unit "[${timeUnit.unknownUnit}]" in column "${headers[timeIdx]}"; assuming seconds.`);
  } else if (!timeUnit.hasExplicitUnit) {
    warnings.push(`No time unit found in column "${headers[timeIdx]}"; assuming seconds.`);
  }
  const rawTime = colValues[timeIdx];
  const timeSec = new Float64Array(nRows);
  for (let i = 0; i < nRows; i++) timeSec[i] = rawTime[i] * timeUnit.scale;
  if (!isStrictlyIncreasing(timeSec)) {
    throw new Error(`Time column "${headers[timeIdx]}" must be strictly increasing.`);
  }

  // Remaining complete numeric columns (excluding time column and any secondary frame-index column)
  const isNormalizedName = (h) => /\b(?:norm(?:alized|alised)?|rel(?:ative)?|ratio|fit|model|residual)\b/i.test(h);
  const isIndexLike = (c) => {
    const h = headers[c].trim();
    if (/^(?:frame|index|slice|row|time|#)$/i.test(h) && isStrictlyIncreasing(colValues[c])) {
      const vals = colValues[c];
      if (Math.abs(vals[1] - vals[0] - 1) < 1e-9 && Math.abs(vals[0] - Math.round(vals[0])) < 1e-9) {
        return true;
      }
    }
    return false;
  };

  const remaining = numericCols.filter((c) => c !== timeIdx);
  const intensityPool = remaining.filter((c) => !isIndexLike(c));

  // 2. Bleach column selection
  let bleachIdx = resolveOverride(options.bleachColumn, headers);
  if (bleachIdx === -1) throw new Error("A bleach intensity column is required.");
  if (bleachIdx == null) {
    // Reject explicit bleach/intensity columns that contain missing/blank cells rather than silently substituting another column!
    for (let c = 0; c < nCols; c++) {
      if (c === timeIdx || isNormalizedName(headers[c])) continue;
      if (/\b(?:bleach|frap|roi[\s._-]*1|spot|intensity|signal)\b/i.test(headers[c]) && colMissing[c] > 0 && colValues[c] != null) {
        throw new Error(
          `Bleach column "${headers[c]}" contains ${colMissing[c]} missing or non-numeric value(s); clean the table or select another column explicitly.`,
        );
      }
    }
    // Explicit bleach keyword match (excluding normalized)
    const explicitBleach = intensityPool.filter(
      (c) => /\b(?:bleach|frap|roi[\s._-]*1|spot)\b/i.test(headers[c]) && !isNormalizedName(headers[c]),
    );
    if (explicitBleach.length > 0) {
      bleachIdx = explicitBleach[0];
    } else {
      // Raw intensity keyword (e.g. "Intensity" in Zenodo 8143173)
      const rawIntensity = intensityPool.filter(
        (c) => /\b(?:intensity|signal|fluor|mean)\b/i.test(headers[c]) && !isNormalizedName(headers[c]),
      );
      if (rawIntensity.length === 1) {
        bleachIdx = rawIntensity[0];
      } else {
        // Fallback for generic headers (e.g. ROI.03, ROI.04, ROI.05): steepest fractional drop
        const nonNorm = intensityPool.filter((c) => !isNormalizedName(headers[c]));
        const pool = nonNorm.length > 0 ? nonNorm : intensityPool;
        if (pool.length === 0) {
          throw new Error("No numeric intensity column available for bleach trace.");
        }
        let bestC = pool[0];
        let bestDrop = -1;
        for (const c of pool) {
          const st = colStats(colValues[c]);
          if (st.maxDropFrac > bestDrop) {
            bestDrop = st.maxDropFrac;
            bestC = c;
          }
        }
        bleachIdx = bestC;
      }
    }
  }
  if (colValues[bleachIdx] == null || colMissing[bleachIdx] > 0) {
    throw new Error(`Bleach column "${headers[bleachIdx]}" contains missing or non-numeric values.`);
  }
  const bleach = colValues[bleachIdx];
  const bleachStats = colStats(bleach);

  // 3. Background & Reference column selection
  const otherPool = intensityPool.filter((c) => c !== bleachIdx);

  let bgIdx = resolveOverride(options.backgroundColumn, headers);
  let refIdx = resolveOverride(options.referenceColumn, headers);

  if (bgIdx == null) {
    const explicitBg = otherPool.filter((c) => /\b(?:bg|back(?:ground)?|dark|offset|noise|roi[\s._-]*3)\b/i.test(headers[c]));
    if (explicitBg.length > 0) {
      bgIdx = explicitBg[0];
    } else {
      // Signal-signature fallback only for generic non-normalized, non-collinear columns
      const candidates = otherPool.filter((c) => !isNormalizedName(headers[c]));
      let bestBg = null;
      let lowestMean = Infinity;
      for (const c of candidates) {
        const st = colStats(colValues[c]);
        const corr = Math.abs(pearsonR(bleach, colValues[c]));
        // Background must be much dimmer than bleach pre-bleach, steady (low CV, no large drop), and not collinear with bleach
        if (
          st.mean >= 0 &&
          st.mean < 0.25 * bleachStats.max &&
          st.cv < 0.25 &&
          st.maxDropFrac < 0.15 &&
          corr < 0.95 &&
          st.mean < lowestMean
        ) {
          lowestMean = st.mean;
          bestBg = c;
        }
      }
      bgIdx = bestBg;
    }
  } else if (bgIdx === -1) {
    bgIdx = null;
  }

  if (refIdx == null) {
    const refPool = otherPool.filter((c) => c !== bgIdx);
    const explicitRef = refPool.filter(
      (c) => /\b(?:ref(?:erence)?|control|ctrl|whole|total|unbleached|cell|nuc(?:leus)?|roi[\s._-]*2)\b/i.test(headers[c]) && !isNormalizedName(headers[c]),
    );
    if (explicitRef.length > 0) {
      refIdx = explicitRef[0];
    } else {
      // Generic fallback: remaining non-normalized foreground column that is NOT collinear with bleach
      const candidates = refPool.filter((c) => !isNormalizedName(headers[c]));
      for (const c of candidates) {
        const corr = Math.abs(pearsonR(bleach, colValues[c]));
        if (corr >= 0.995) {
          warnings.push(`Ignored column "${headers[c]}" as reference because it is nearly collinear with the bleach trace (|r| = ${corr.toFixed(4)}).`);
          continue;
        }
        refIdx = c;
        break;
      }
    }
  } else if (refIdx === -1) {
    refIdx = null;
  }

  // Validate explicitly chosen ref / bg columns
  if (refIdx != null) {
    if (refIdx === bleachIdx) {
      throw new Error("Reference column cannot be the same as the bleach column.");
    }
    if (colValues[refIdx] == null || colMissing[refIdx] > 0) {
      throw new Error(`Reference column "${headers[refIdx]}" contains missing or non-numeric values.`);
    }
    const corr = Math.abs(pearsonR(bleach, colValues[refIdx]));
    if (corr >= 0.999) {
      throw new Error(
        `Reference column "${headers[refIdx]}" is perfectly collinear with the bleach trace (|r| = ${corr.toFixed(4)}) and cannot be used for photobleaching correction.`,
      );
    }
  }
  if (bgIdx != null) {
    if (bgIdx === bleachIdx || bgIdx === refIdx) {
      throw new Error("Background column cannot be the same as the bleach or reference column.");
    }
    if (colValues[bgIdx] == null || colMissing[bgIdx] > 0) {
      throw new Error(`Background column "${headers[bgIdx]}" contains missing or non-numeric values.`);
    }
  }

  // Flag ignored pre-normalized columns explicitly for transparency
  for (const c of otherPool) {
    if (c !== refIdx && c !== bgIdx && isNormalizedName(headers[c])) {
      warnings.push(`Ignored pre-normalized column "${headers[c]}" during raw intensity ingestion.`);
    }
  }

  return {
    rowCount: nRows,
    headers,
    numericColumns: numericCols.map((c) => ({ index: c, name: headers[c] })),
    timeUnit: timeUnit.unit,
    timeUnitExplicit: timeUnit.hasExplicitUnit,
    columns: {
      time: { index: timeIdx, name: headers[timeIdx] },
      bleach: { index: bleachIdx, name: headers[bleachIdx] },
      reference: refIdx != null ? { index: refIdx, name: headers[refIdx] } : null,
      background: bgIdx != null ? { index: bgIdx, name: headers[bgIdx] } : null,
    },
    timeSec,
    bleach: Float64Array.from(bleach),
    reference: refIdx != null ? Float64Array.from(colValues[refIdx]) : null,
    background: bgIdx != null ? Float64Array.from(colValues[bgIdx]) : null,
    warnings,
  };
}
