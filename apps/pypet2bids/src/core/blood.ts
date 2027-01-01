/**
 * Blood radioactivity TSV/JSON (`_blood.tsv` / `_blood.json`) converter and
 * BIDS 1.10 PET validator, supporting both PMOD `.bld` files (port of
 * `pypet2bids/convert_pmod_to_blood.py`) and existing BIDS `_blood.tsv`/`.csv`
 * tables with optional JSON sidecars.
 */

import { scrubBloodExportMetadata } from "./pet-metadata.ts";

export interface BloodInputFile {
  name: string;
  text: string;
}

export interface BloodConversionOptions {
  recordingType?: "manual" | "automatic";
  metaboliteMethod?: string;
  dispersionCorrected?: boolean;
  metaboliteRecoveryCorrectionApplied?: boolean;
  omitIdentifiers?: boolean;
  overrides?: Record<string, unknown>;
}

export interface BloodValidationIssue {
  severity: "error" | "warning";
  field: string;
  message: string;
}

export interface BloodCurvePoint {
  time: number;
  wholeBlood?: number;
  plasma?: number;
  parentFraction?: number;
}

export type BloodCellValue = number | string;

export interface BloodConversionResult {
  tsvText: string;
  columns: string[];
  rows: BloodCellValue[][];
  json: Record<string, unknown>;
  recordingType: "manual" | "automatic";
  units: string;
  curve: BloodCurvePoint[];
  issues: BloodValidationIssue[];
  valid: boolean;
}

interface ParsedTable {
  headers: string[];
  rawRows: string[][];
}

const CANONICAL_NUMERIC_COLUMNS = new Set([
  "whole_blood_radioactivity",
  "plasma_radioactivity",
  "metabolite_parent_fraction",
  "metabolite_polar_fraction",
  "hplc_recovery_fractions",
]);

const RADIOACTIVITY_COLUMNS = new Set([
  "whole_blood_radioactivity",
  "plasma_radioactivity",
]);

const FRACTION_COLUMNS = new Set([
  "metabolite_parent_fraction",
  "metabolite_polar_fraction",
  "hplc_recovery_fractions",
]);

// Exact conversion factors to Bq/mL for radioactivity concentration units.
const RADIOACTIVITY_UNIT_TO_BQ_PER_ML: Record<string, number> = {
  "bq/ml": 1,
  "kbq/ml": 1e3,
  "mbq/ml": 1e6,
  "gbq/ml": 1e9,
  "nci/ml": 37,
  "uci/ml": 37e3,
  "mci/ml": 37e6,
  "ci/ml": 37e9,
};

function normalizeRadioactivityUnitKey(unit: string): string {
  return unit
    .trim()
    .replace(/cc/gi, "mL")
    .replace(/µ|μ/g, "u")
    .replace(/\s+/g, "")
    .toLowerCase();
}

function radioactivityConversionFactor(fromUnit: string, toUnit: string): number | null {
  const f = RADIOACTIVITY_UNIT_TO_BQ_PER_ML[normalizeRadioactivityUnitKey(fromUnit)];
  const t = RADIOACTIVITY_UNIT_TO_BQ_PER_ML[normalizeRadioactivityUnitKey(toUnit)];
  if (!f || !t) return null;
  return f / t;
}

function parseDelimitedTable(text: string): ParsedTable {
  const rawLines = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0 && !l.trim().startsWith("#"));

  if (rawLines.length < 2) {
    throw new Error("Blood data file must contain a header row and at least one data row.");
  }

  const headerLine = rawLines[0];
  let delimiter: string | RegExp = "\t";
  if (headerLine.includes("\t")) delimiter = "\t";
  else if (headerLine.includes(",")) delimiter = ",";
  else delimiter = /\s+/;

  const headers = headerLine
    .split(delimiter)
    .map((h) => h.trim())
    .filter((h, idx, arr) => !(h === "" && idx === arr.length - 1));
  if (headers.length < 2) {
    throw new Error("Blood data table must have at least two columns (time and radioactivity/fraction).");
  }

  const rawRows: string[][] = [];
  for (let i = 1; i < rawLines.length; i += 1) {
    const line = typeof delimiter === "string" ? rawLines[i] : rawLines[i].trim();
    const parts = line.split(delimiter).map((c) => c.trim());
    // Pad trailing missing/empty cells instead of dropping the sample row
    while (parts.length < headers.length) {
      parts.push("");
    }
    const sliced = parts.slice(0, headers.length);
    // Preserve legitimate all-zero baseline samples; drop only completely empty/n/a rows
    if (sliced.every((v) => v === "" || v.toLowerCase() === "n/a")) continue;
    rawRows.push(sliced);
  }

  if (rawRows.length === 0) {
    throw new Error("Blood data file contains no valid data rows.");
  }

  return { headers, rawRows };
}

function detectTimeColumn(headers: string[]): { index: number; scaleToSec: number } {
  const exactIdx = headers.findIndex((h) => h.toLowerCase() === "time");
  if (exactIdx >= 0) return { index: exactIdx, scaleToSec: 1 };

  const secIdx = headers.findIndex((h) => h.toLowerCase().includes("sec"));
  if (secIdx >= 0) return { index: secIdx, scaleToSec: 1 };

  const minIdx = headers.findIndex((h) => h.toLowerCase().includes("min"));
  if (minIdx >= 0) return { index: minIdx, scaleToSec: 60 };

  const timeLike = headers.findIndex((h) => h.toLowerCase().includes("time"));
  if (timeLike >= 0) return { index: timeLike, scaleToSec: 1 };

  throw new Error(
    "Unable to locate time column in blood file; include a 'time', '[seconds]', or '[minutes]' column.",
  );
}

function extractUnitsFromHeader(header: string): string | null {
  const normalized = header.replace(/cc/gi, "mL");
  const m = /\[([^\]]+)\]/.exec(normalized);
  if (m) return m[1].trim();
  if (/kbq\/ml/i.test(normalized)) return "kBq/mL";
  if (/mbq\/ml/i.test(normalized)) return "MBq/mL";
  if (/bq\/ml/i.test(normalized)) return "Bq/mL";
  return null;
}

function classifyColumn(
  header: string,
  fileName: string,
): { canonical: string; units: string | null } {
  const low = header.toLowerCase().trim();
  const fname = fileName.toLowerCase();
  const units = extractUnitsFromHeader(header);

  if (low === "whole_blood_radioactivity") {
    return { canonical: "whole_blood_radioactivity", units };
  }
  if (low === "plasma_radioactivity") {
    return { canonical: "plasma_radioactivity", units };
  }
  if (low === "metabolite_parent_fraction") {
    return { canonical: "metabolite_parent_fraction", units: "arbitrary" };
  }
  if (low === "metabolite_polar_fraction") {
    return { canonical: "metabolite_polar_fraction", units: "arbitrary" };
  }
  if (low === "hplc_recovery_fractions") {
    return { canonical: "hplc_recovery_fractions", units: "arbitrary" };
  }

  // Distinct PMOD / non-canonical column names — never collapse polar or HPLC recovery into parent fraction!
  if (low.includes("hplc") && low.includes("recovery")) {
    return { canonical: "hplc_recovery_fractions", units: "arbitrary" };
  }
  if (low.includes("polar") && (low.includes("fraction") || low.includes("metabolite"))) {
    return { canonical: "metabolite_polar_fraction", units: "arbitrary" };
  }
  if (low.includes("parent") && !low.includes("bq")) {
    return { canonical: "metabolite_parent_fraction", units: "arbitrary" };
  }
  if (low.includes("whole") || low.includes("blood")) {
    return { canonical: "whole_blood_radioactivity", units };
  }
  if (low.includes("plasma")) {
    return { canonical: "plasma_radioactivity", units };
  }
  if (units && (/bq/i.test(units) || /ci/i.test(units))) {
    if (fname.includes("plasma")) return { canonical: "plasma_radioactivity", units };
    return { canonical: "whole_blood_radioactivity", units };
  }
  if (fname.includes("parent") && !fname.includes("polar") && !fname.includes("recovery")) {
    return { canonical: "metabolite_parent_fraction", units: "arbitrary" };
  }

  return { canonical: header.trim(), units };
}

function parseNumericCell(raw: string): number {
  const s = raw.trim();
  if (s === "" || s.toLowerCase() === "n/a") return Number.NaN;
  return Number(s);
}

function parseExtraCell(raw: string): BloodCellValue {
  const s = raw.trim();
  if (s === "" || s.toLowerCase() === "n/a") return Number.NaN;
  const num = Number(s);
  if (Number.isFinite(num)) return num;
  return s;
}

function getJsonColumnUnits(
  baseJson: Record<string, unknown>,
  colName: string,
): string | null {
  const entry = baseJson[colName];
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const u = (entry as Record<string, unknown>).Units;
    if (typeof u === "string" && u.trim()) return u.trim();
  }
  return null;
}

/**
 * Convert one or more PMOD `.bld` / `.tsv` / `.csv` files plus optional `.json`
 * sidecar into BIDS-compliant `_blood.tsv`, `_blood.json`, and validation report.
 */
export function convertBloodInputs(
  files: readonly BloodInputFile[],
  options: BloodConversionOptions = {},
): BloodConversionResult {
  const jsonFiles = files.filter((f) => /\.json$/i.test(f.name));
  const tableFiles = files.filter((f) => !/\.json$/i.test(f.name));
  if (tableFiles.length === 0) {
    throw new Error("Supply at least one PMOD (.bld) or tabular (_blood.tsv/.csv) blood file.");
  }

  let baseJson: Record<string, unknown> = {};
  for (const jf of jsonFiles) {
    try {
      const parsed = JSON.parse(jf.text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        baseJson = { ...baseJson, ...(parsed as Record<string, unknown>) };
      }
    } catch {
      throw new Error(`Invalid blood JSON file "${jf.name}".`);
    }
  }

  const seriesMap = new Map<
    string,
    { times: number[]; values: BloodCellValue[]; fileName: string; units: string | null }
  >();
  let multiplyPlasmaRatio = false;
  const issues: BloodValidationIssue[] = [];

  for (const tf of tableFiles) {
    const { headers, rawRows } = parseDelimitedTable(tf.text);
    const { index: timeIdx, scaleToSec } = detectTimeColumn(headers);

    // Filter out rows whose time cell is missing/non-numeric
    const validRowPairs: Array<{ time: number; cells: string[] }> = [];
    for (const cells of rawRows) {
      const tNum = parseNumericCell(cells[timeIdx]);
      if (!Number.isFinite(tNum)) continue;
      validRowPairs.push({ time: tNum * scaleToSec, cells });
    }
    if (validRowPairs.length === 0) {
      throw new Error(`Blood file "${tf.name}" has no rows with numeric timestamps.`);
    }
    const times = validRowPairs.map((p) => p.time);

    const fnameLow = tf.name.toLowerCase();
    if (fnameLow.includes("whole") && fnameLow.includes("ratio")) {
      multiplyPlasmaRatio = true;
    }

    for (let col = 0; col < headers.length; col += 1) {
      if (col === timeIdx) continue;
      const classified = classifyColumn(headers[col], tf.name);
      if (seriesMap.has(classified.canonical)) {
        const existing = seriesMap.get(classified.canonical)!;
        throw new Error(
          `Duplicate blood column "${classified.canonical}" found in "${tf.name}" (already provided by "${existing.fileName}"). Supply each measurement column once.`,
        );
      }

      const isCanonical = CANONICAL_NUMERIC_COLUMNS.has(classified.canonical);
      const values: BloodCellValue[] = validRowPairs.map(({ cells }) =>
        isCanonical ? parseNumericCell(cells[col]) : parseExtraCell(cells[col]),
      );

      // Column unit: header unit takes precedence, else sidecar JSON column Units
      const colUnits =
        classified.units ?? getJsonColumnUnits(baseJson, classified.canonical);

      seriesMap.set(classified.canonical, {
        times,
        values,
        fileName: tf.name,
        units: colUnits,
      });
    }
  }

  const canonicalPriority = [
    "whole_blood_radioactivity",
    "plasma_radioactivity",
    "metabolite_parent_fraction",
    "metabolite_polar_fraction",
    "hplc_recovery_fractions",
  ];
  const hasAnyBidsColumn = canonicalPriority.some((c) => seriesMap.has(c));
  if (!hasAnyBidsColumn) {
    throw new Error(
      "Could not identify blood radioactivity or parent fraction columns. Expected whole_blood_radioactivity, plasma_radioactivity, or metabolite_parent_fraction.",
    );
  }

  // Reconcile radioactivity units across whole_blood_radioactivity & plasma_radioactivity
  // so mixed units (e.g. Bq/mL and kBq/mL) are converted numerically instead of mislabeled.
  let targetRadioUnits: string | null = null;
  for (const actCol of ["whole_blood_radioactivity", "plasma_radioactivity"]) {
    const s = seriesMap.get(actCol);
    if (!s) continue;
    // Skip plasma ratio column because it is dimensionless before multiplying by whole blood
    if (actCol === "plasma_radioactivity" && multiplyPlasmaRatio) continue;
    if (s.units && !targetRadioUnits) {
      targetRadioUnits = s.units;
    }
  }
  const detectedUnits = targetRadioUnits ?? "kBq/mL";

  for (const actCol of ["whole_blood_radioactivity", "plasma_radioactivity"]) {
    const s = seriesMap.get(actCol);
    if (!s || !s.units) continue;
    if (actCol === "plasma_radioactivity" && multiplyPlasmaRatio) continue;
    if (
      normalizeRadioactivityUnitKey(s.units) !==
      normalizeRadioactivityUnitKey(detectedUnits)
    ) {
      const factor = radioactivityConversionFactor(s.units, detectedUnits);
      if (factor === null) {
        throw new Error(
          `Incompatible radioactivity units for "${actCol}" ("${s.units}") vs "${detectedUnits}". Convert to matching units before combining.`,
        );
      }
      s.values = s.values.map((v) =>
        typeof v === "number" && Number.isFinite(v) ? cleanPrecision(v * factor) : v,
      );
      s.units = detectedUnits;
      issues.push({
        severity: "warning",
        field: actCol,
        message: `Converted ${actCol} values to ${detectedUnits} for unit consistency across blood columns.`,
      });
    }
  }

  const extraCols = [...seriesMap.keys()].filter((c) => !canonicalPriority.includes(c));
  const orderedCols = [
    ...canonicalPriority.filter((c) => seriesMap.has(c)),
    ...extraCols,
  ];

  // Verify time grids align across provided files
  const refSeries = seriesMap.get(orderedCols[0])!;
  let allSameTimeGrid = true;
  for (let i = 1; i < orderedCols.length; i += 1) {
    const other = seriesMap.get(orderedCols[i])!;
    if (
      other.times.length !== refSeries.times.length ||
      other.times.some((t, idx) => Math.abs(t - refSeries.times[idx]) > 1e-4)
    ) {
      allSameTimeGrid = false;
      break;
    }
  }

  const columns = ["time", ...orderedCols];
  let mergedRows: BloodCellValue[][];

  if (allSameTimeGrid) {
    mergedRows = refSeries.times.map((t, idx) => [
      roundClean(t),
      ...orderedCols.map((c) => seriesMap.get(c)!.values[idx]),
    ]);
  } else {
    issues.push({
      severity: "warning",
      field: "time",
      message:
        "Input blood files have different time grids; rows were merged onto the union of timestamps with n/a for unsampled points.",
    });
    const uniqueTimes = [
      ...new Set([...seriesMap.values()].flatMap((s) => s.times.map(roundClean))),
    ].sort((a, b) => a - b);

    mergedRows = uniqueTimes.map((t) => {
      const row: BloodCellValue[] = [t];
      for (const col of orderedCols) {
        const s = seriesMap.get(col)!;
        const idx = s.times.findIndex((st) => Math.abs(roundClean(st) - t) <= 1e-4);
        row.push(idx >= 0 ? s.values[idx] : Number.NaN);
      }
      return row;
    });
  }

  if (
    multiplyPlasmaRatio &&
    orderedCols.includes("plasma_radioactivity") &&
    orderedCols.includes("whole_blood_radioactivity")
  ) {
    const wbIdx = columns.indexOf("whole_blood_radioactivity");
    const plIdx = columns.indexOf("plasma_radioactivity");
    for (const row of mergedRows) {
      const wb = row[wbIdx];
      const pl = row[plIdx];
      if (typeof wb === "number" && Number.isFinite(wb) && typeof pl === "number" && Number.isFinite(pl)) {
        row[plIdx] = wb * pl;
      }
    }
  }

  // Validate timestamps & values
  for (let i = 1; i < mergedRows.length; i += 1) {
    if ((mergedRows[i][0] as number) < (mergedRows[i - 1][0] as number)) {
      issues.push({
        severity: "error",
        field: "time",
        message: `Blood timestamps are not monotonically non-decreasing at row ${i + 1}.`,
      });
      break;
    }
  }

  for (const fracCol of FRACTION_COLUMNS) {
    const idx = columns.indexOf(fracCol);
    if (idx < 0) continue;
    const outOfRange = mergedRows.find(
      (r) => typeof r[idx] === "number" && Number.isFinite(r[idx]) && ((r[idx] as number) < 0 || (r[idx] as number) > 1.0001),
    );
    if (outOfRange) {
      issues.push({
        severity: "warning",
        field: fracCol,
        message: `${fracCol} value ${outOfRange[idx]} is outside [0, 1]; verify it is a fraction rather than a percentage or concentration.`,
      });
    }
  }

  for (const actCol of RADIOACTIVITY_COLUMNS) {
    const idx = columns.indexOf(actCol);
    if (idx >= 0 && mergedRows.some((r) => typeof r[idx] === "number" && Number.isFinite(r[idx]) && (r[idx] as number) < 0)) {
      issues.push({
        severity: "warning",
        field: actCol,
        message: `${actCol} contains negative values.`,
      });
    }
  }

  // Build BIDS _blood.json sidecar without clobbering imported boolean flags with defaults
  const hasWhole = orderedCols.includes("whole_blood_radioactivity");
  const hasPlasma = orderedCols.includes("plasma_radioactivity");
  const hasMetab =
    orderedCols.includes("metabolite_parent_fraction") ||
    orderedCols.includes("metabolite_polar_fraction");
  const hasHplcRecovery = orderedCols.includes("hplc_recovery_fractions");

  const json: Record<string, unknown> = {
    PlasmaAvail: hasPlasma,
    WholeBloodAvail: hasWhole,
    MetaboliteAvail: hasMetab,
    ...baseJson,
    time: {
      Description: "Time in relation to time zero defined by the _pet.json",
      Units: "s",
    },
  };

  if (options.dispersionCorrected !== undefined) {
    json.DispersionCorrected = options.dispersionCorrected;
  } else if (json.DispersionCorrected === undefined) {
    json.DispersionCorrected = false;
  }

  if (hasWhole) {
    const prev =
      json.whole_blood_radioactivity && typeof json.whole_blood_radioactivity === "object"
        ? (json.whole_blood_radioactivity as Record<string, unknown>)
        : {};
    json.whole_blood_radioactivity = {
      Description: "Radioactivity in whole blood samples.",
      ...prev,
      Units: detectedUnits,
    };
  }
  if (hasPlasma) {
    const prev =
      json.plasma_radioactivity && typeof json.plasma_radioactivity === "object"
        ? (json.plasma_radioactivity as Record<string, unknown>)
        : {};
    json.plasma_radioactivity = {
      Description: "Radioactivity in plasma samples.",
      ...prev,
      Units: detectedUnits,
    };
  }
  if (orderedCols.includes("metabolite_parent_fraction") && !json.metabolite_parent_fraction) {
    json.metabolite_parent_fraction = {
      Description: "Parent fraction of the radiotracer",
      Units: "arbitrary",
    };
  }
  if (orderedCols.includes("metabolite_polar_fraction") && !json.metabolite_polar_fraction) {
    json.metabolite_polar_fraction = {
      Description: "Polar metabolite fraction of the radiotracer",
      Units: "arbitrary",
    };
  }
  if (hasHplcRecovery && !json.hplc_recovery_fractions) {
    json.hplc_recovery_fractions = {
      Description: "HPLC column recovery fractions",
      Units: "arbitrary",
    };
  }
  if (hasMetab) {
    if (options.metaboliteMethod) {
      json.MetaboliteMethod = options.metaboliteMethod;
    }
    if (options.metaboliteRecoveryCorrectionApplied !== undefined) {
      json.MetaboliteRecoveryCorrectionApplied =
        options.metaboliteRecoveryCorrectionApplied;
    }
  }

  if (options.overrides) {
    for (const [k, v] of Object.entries(options.overrides)) {
      if (v !== undefined && v !== null && v !== "") json[k] = v;
    }
  }

  if (options.omitIdentifiers) {
    scrubBloodExportMetadata(json);
  }

  // BIDS 1.10 PET blood availability & conditional checks
  if (json.WholeBloodAvail !== hasWhole) {
    issues.push({
      severity: "error",
      field: "WholeBloodAvail",
      message: `WholeBloodAvail (${String(json.WholeBloodAvail)}) does not match presence of whole_blood_radioactivity column (${hasWhole}).`,
    });
  }
  if (json.PlasmaAvail !== hasPlasma) {
    issues.push({
      severity: "error",
      field: "PlasmaAvail",
      message: `PlasmaAvail (${String(json.PlasmaAvail)}) does not match presence of plasma_radioactivity column (${hasPlasma}).`,
    });
  }
  if (json.MetaboliteAvail !== hasMetab) {
    issues.push({
      severity: "error",
      field: "MetaboliteAvail",
      message: `MetaboliteAvail (${String(json.MetaboliteAvail)}) does not match presence of metabolite fraction columns (${hasMetab}).`,
    });
  }

  if (typeof json.DispersionCorrected !== "boolean") {
    issues.push({
      severity: "error",
      field: "DispersionCorrected",
      message: "DispersionCorrected must be a boolean (true or false).",
    });
  }

  if (json.MetaboliteAvail === true) {
    if (typeof json.MetaboliteMethod !== "string" || !json.MetaboliteMethod.trim()) {
      issues.push({
        severity: "error",
        field: "MetaboliteMethod",
        message: "MetaboliteMethod is required when MetaboliteAvail is true.",
      });
    }
    if (typeof json.MetaboliteRecoveryCorrectionApplied !== "boolean") {
      issues.push({
        severity: "error",
        field: "MetaboliteRecoveryCorrectionApplied",
        message:
          "MetaboliteRecoveryCorrectionApplied (boolean) is required by BIDS when MetaboliteAvail is true.",
      });
    }
    if (json.MetaboliteRecoveryCorrectionApplied === true && !hasHplcRecovery) {
      issues.push({
        severity: "error",
        field: "hplc_recovery_fractions",
        message:
          "BIDS 1.10 requires the hplc_recovery_fractions column in _blood.tsv when MetaboliteRecoveryCorrectionApplied is true.",
      });
    }
  }

  const tsvLines = [
    columns.join("\t"),
    ...mergedRows.map((row) =>
      row
        .map((v) => {
          if (typeof v === "string") return v === "" ? "n/a" : v;
          return Number.isFinite(v) ? String(v) : "n/a";
        })
        .join("\t"),
    ),
  ];
  const tsvText = `${tsvLines.join("\n")}\n`;

  const wbIdx = columns.indexOf("whole_blood_radioactivity");
  const plIdx = columns.indexOf("plasma_radioactivity");
  const pfIdx = columns.indexOf("metabolite_parent_fraction");
  const curve: BloodCurvePoint[] = mergedRows.map((r) => ({
    time: r[0] as number,
    wholeBlood: wbIdx >= 0 && typeof r[wbIdx] === "number" && Number.isFinite(r[wbIdx]) ? (r[wbIdx] as number) : undefined,
    plasma: plIdx >= 0 && typeof r[plIdx] === "number" && Number.isFinite(r[plIdx]) ? (r[plIdx] as number) : undefined,
    parentFraction: pfIdx >= 0 && typeof r[pfIdx] === "number" && Number.isFinite(r[pfIdx]) ? (r[pfIdx] as number) : undefined,
  }));

  const valid = !issues.some((i) => i.severity === "error");
  return {
    tsvText,
    columns,
    rows: mergedRows,
    json,
    recordingType: options.recordingType ?? "manual",
    units: detectedUnits,
    curve,
    issues,
    valid,
  };
}

function roundClean(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function cleanPrecision(v: number): number {
  if (v === 0 || !Number.isFinite(v)) return v;
  return Number(v.toPrecision(12));
}
