/**
 * PET-BIDS metadata definitions, reconstruction method parser, radiotracer
 * quantity unit inference, identifier scrubbing, and strict BIDS PET validation.
 *
 * Ported from OpenNeuroPET/PET2BIDS (`pypet2bids` 1.6.0, MIT / BSD-2-Clause).
 */

export const PYPET2BIDS_REFERENCE_VERSION = "1.6.0";

export const PET_METADATA = {
  mandatory: [
    "Manufacturer",
    "ManufacturersModelName",
    "Units",
    "TracerName",
    "TracerRadionuclide",
    "InjectedRadioactivity",
    "InjectedRadioactivityUnits",
    "InjectedMass",
    "InjectedMassUnits",
    "SpecificRadioactivity",
    "SpecificRadioactivityUnits",
    "ModeOfAdministration",
    "TimeZero",
    "ScanStart",
    "InjectionStart",
    "FrameTimesStart",
    "FrameDuration",
    "AcquisitionMode",
    "ImageDecayCorrected",
    "ImageDecayCorrectionTime",
    "ReconMethodName",
    "ReconMethodParameterLabels",
    "ReconFilterType",
    "AttenuationCorrection",
  ] as const,
  recommended: [
    "ReconMethodParameterUnits",
    "ReconMethodParameterValues",
    "ReconFilterSize",
    "InstitutionName",
    "InstitutionAddress",
    "InstitutionalDepartmentName",
    "BodyPart",
    "TracerRadLex",
    "TracerSNOMED",
    "TracerMolecularWeight",
    "TracerMolecularWeightUnits",
    "InjectedMassPerWeight",
    "InjectedMassPerWeightUnits",
    "SpecificRadioactivityMeasTime",
    "MolarActivity",
    "MolarActivityUnits",
    "MolarActivityMeasTime",
    "InfusionRadioactivity",
    "InfusionStart",
    "InfusionSpeed",
    "InfusionSpeedUnits",
    "InjectedVolume",
    "DoseCalibrationFactor",
    "Purity",
    "PharmaceuticalName",
    "PharmaceuticalDoseAmount",
    "PharmaceuticalDoseUnits",
    "PharmaceuticalDoseRegimen",
    "PharmaceuticalDoseTime",
    "ScanDate",
    "InjectionEnd",
    "ReconMethodImplementationVersion",
    "AttenuationCorrectionMethodReference",
    "ScaleFactor",
    "ScatterFraction",
    "DecayCorrectionFactor",
    "PromptRate",
    "RandomRate",
    "SinglesRate",
  ] as const,
  optional: [
    "Anaesthesia",
    "ReconMethodParameterValues",
    "ReconFilterSize",
  ] as const,
};

export const SIDECAR_TEMPLATE_SHORT_KEYS = [
  "Manufacturer",
  "ManufacturersModelName",
  "Units",
  "TracerName",
  "TracerRadionuclide",
  "InjectedRadioactivity",
  "InjectedRadioactivityUnits",
  "InjectedMass",
  "InjectedMassUnits",
  "SpecificRadioactivity",
  "SpecificRadioactivityUnits",
  "ModeOfAdministration",
  "TimeZero",
  "ScanStart",
  "InjectionStart",
  "FrameTimesStart",
  "FrameDuration",
  "AcquisitionMode",
  "ImageDecayCorrected",
  "ImageDecayCorrectionTime",
  "ReconMethodName",
  "ReconMethodParameterLabels",
  "ReconMethodParameterUnits",
  "ReconMethodParameterValues",
  "ReconFilterType",
  "ReconFilterSize",
  "AttenuationCorrection",
] as const;

export const DICOM2BIDS_PAIRS: ReadonlyArray<[string, string]> = [
  ["Manufacturer", "Manufacturer"],
  ["ManufacturersModelName", "ManufacturerModelName"],
  ["Units", "Units"],
  ["InstitutionName", "InstitutionName"],
  ["InstitutionAddress", "InstitutionAddress"],
  ["InstitutionalDepartmentName", "InstitutionalDepartmentName"],
  ["BodyPart", "BodyPartExamined"],
  ["TracerName", "MappingResourceName"],
  ["TracerRadionuclide", "CodeMeaning"],
  ["InjectedRadioactivity", "RadionuclideTotalDose"],
  ["MolarActivity", "RadiopharmaceuticalSpecificActivity"],
  ["InjectedVolume", "RadiopharmaceuticalVolume"],
  ["PharmaceuticalName", "InterventionDrugName"],
  ["PharmaceuticalDoseAmount", "InterventionDrugDose"],
  ["InjectionStart", "RadiopharmaceuticalStartTime"],
  ["FrameDuration", "ActualFrameDuration"],
  ["ScanDate", "AcquisitionDate"],
  ["InjectionEnd", "RadiopharmaceuticalStopTime"],
  ["ReconMethodName", "ReconstructionMethod"],
  ["ReconMethodParameterLabels", "ReconstructionMethod"],
  ["ReconMethodParameterUnits", "ReconstructionMethod"],
  ["ReconMethodParameterValues", "ReconstructionMethod"],
  ["ReconFilterType", "ConvolutionKernel"],
  ["ReconFilterSize", "ConvolutionKernel"],
  ["AttenuationCorrection", "AttenuationCorrectionMethod"],
  ["ScatterFraction", "ScatterFractionFactor"],
  ["DoseCalibrationFactor", "DoseCalibrationFactor"],
  ["DecayCorrectionFactor", "DecayFactor"],
];

export const RADIONUCLIDE_CODES: Record<string, string> = {
  "C-105A": "^11^Carbon",
  "C-107A1": "^13^Nitrogen",
  "C-1018C": "^14^Oxygen",
  "C-B1038": "^15^Oxygen",
  "C-111A1": "^18^Fluorine",
  "C-155A1": "^22^Sodium",
  "C-135A4": "^38^Potassium",
  "126605": "^43^Scandium",
  "126600": "^44^Scandium",
  "C-166A2": "^45^Titanium",
  "126601": "^51^Manganese",
  "C-130A1": "^52^Iron",
  "C-149A1": "^52^Manganese",
  "126607": "^52m^Manganese",
  "C-127A4": "^60^Copper",
  "C-127A1": "^61^Copper",
  "C-127A5": "^62^Copper",
  "C-141A1": "^62^Zinc",
  "C-127A": "^64^Copper ",
  "C-131A1": "^66^Gallium",
  "C-131A3": "^68^Gallium",
  "C-128A2": "^68^Germanium",
  "126602": "^70^Arsenic",
  "C-115A2": "^72^Arsenic",
  "C-116A2": "^73^Selenium",
  "C-113A1": "^75^Bromine",
  "C-113A2": "^76^Bromine",
  "C-113A3": "^77^Bromine",
  "C-159A2": "^82^Rubidium",
  "C-162A3": "^86^Yttrium",
  "C-168A4": "^89^Zirconium",
  "126603": "^90^Niobium",
  "C-162A7": "^90^Yttrium",
  "C-163AA": "^94m^Technetium",
  "C-114A5": "^124^Iodine",
  "126606": "^152^Terbium",
};

const RECONSTRUCTION_NAMES: ReadonlyArray<{ value: string; name: string }> = [
  { value: "FilteredBackProjection", name: "Filtered Back Projection" },
  { value: "Kinahan-Rogers", name: "Reprojection" },
  { value: "VPHD-S", name: "3D Ordered Subset Expectation Maximization with Point-Spread Function modelling" },
  { value: "Q.Clear", name: "VUE Point HD with regularization (smoothing)" },
  { value: "RAMLA", name: "Row Action Maximum Likelihood" },
  { value: "VPFXS", name: "VUE Point HD using Time Of Flight with Point-Spread Function modelling" },
  { value: "OSEM", name: "Ordered Subset Expectation Maximization" },
  { value: "VPHD", name: "VUE Point HD" },
  { value: "VPFX", name: "VUE Point HD using Time Of Flight" },
  { value: "BLOB", name: "3D spherically symmetric basis function" },
  { value: "LOR", name: "Line Of Response" },
  { value: "PSF", name: "Point-Spread Function modelling" },
  { value: "TOF", name: "Time Of Flight" },
  { value: "OS", name: "Ordered Subset" },
  { value: "OP", name: "Ordinary Poisson" },
  { value: "TF", name: "Time Of Flight" },
];

export interface ReconMethodResult {
  ReconMethodName: string;
  ReconMethodParameterLabels: string[];
  ReconMethodParameterUnits?: string[];
  ReconMethodParameterValues?: number[];
}

/**
 * Port of `pypet2bids.helper_functions.get_recon_method()` with complete
 * case-insensitive digit captures so values like `128s3i` and `3I21S` parse accurately.
 */
export function getReconMethod(raw: string): ReconMethodResult {
  const contents = raw.replace(/\s+/g, "");
  let subsets: number | null = null;
  let iterations: number | null = null;

  const patterns: Array<{ order: "iter_first" | "sub_first"; regex: RegExp }> = [
    { order: "iter_first", regex: /(\d+)i(\d+)s/gi },
    { order: "iter_first", regex: /i(\d+)s(\d+)/gi },
    { order: "sub_first", regex: /(\d+)s(\d+)i/gi },
    { order: "sub_first", regex: /s(\d+)i(\d+)/gi },
  ];

  let bestMatch: {
    text: string;
    order: "iter_first" | "sub_first";
    first: number;
    second: number;
  } | null = null;

  for (const { order, regex } of patterns) {
    for (const m of contents.matchAll(regex)) {
      const candidate = {
        text: m[0],
        order,
        first: Number.parseInt(m[1], 10),
        second: Number.parseInt(m[2], 10),
      };
      if (!bestMatch || candidate.text.length > bestMatch.text.length) {
        bestMatch = candidate;
      }
    }
  }

  if (bestMatch) {
    if (bestMatch.order === "iter_first") {
      iterations = bestMatch.first;
      subsets = bestMatch.second;
    } else {
      subsets = bestMatch.first;
      iterations = bestMatch.second;
    }
  }

  let reconMethodName = bestMatch ? contents.replace(bestMatch.text, "") : contents;
  reconMethodName = reconMethodName
    .replace(/[^a-zA-Z0-9]$/, "")
    .replace(/^[^a-zA-Z0-9]/, "");

  let expandedName = "";
  const dimMatch = /[1-4][Dd]/.exec(reconMethodName);
  const dimension = dimMatch ? dimMatch[0] : "";

  for (const entry of RECONSTRUCTION_NAMES) {
    if (reconMethodName.includes(entry.value)) {
      expandedName += `${entry.name} `;
      reconMethodName = reconMethodName.replaceAll(entry.value, "");
    }
  }

  if (expandedName !== "") {
    reconMethodName = `${dimension}${" ".repeat(dimension.length)}${expandedName.trimEnd()}`
      .split(/\s+/)
      .filter(Boolean)
      .join(" ");
  }

  if (
    reconMethodName === "Filtered Back Projection" ||
    reconMethodName === "3D Reprojection"
  ) {
    return {
      ReconMethodName: reconMethodName,
      ReconMethodParameterUnits: [],
      ReconMethodParameterLabels: [],
      ReconMethodParameterValues: [],
    };
  }

  if (subsets === null || iterations === null) {
    return {
      ReconMethodName: reconMethodName,
      ReconMethodParameterLabels: ["none", "none"],
    };
  }

  return {
    ReconMethodName: reconMethodName,
    ReconMethodParameterUnits: ["none", "none"],
    ReconMethodParameterLabels: ["subsets", "iterations"],
    ReconMethodParameterValues: [subsets, iterations],
  };
}

export function resolveRadionuclideFromCode(
  codeValue?: string | null,
  codeMeaning?: string | null,
): string {
  const knownValues = Object.values(RADIONUCLIDE_CODES);
  if (codeMeaning && knownValues.includes(codeMeaning)) {
    return codeMeaning.replace(/\^/g, "");
  }
  if (codeValue && Object.prototype.hasOwnProperty.call(RADIONUCLIDE_CODES, codeValue)) {
    return RADIONUCLIDE_CODES[codeValue].replace(/\^/g, "");
  }
  if (codeMeaning) {
    return codeMeaning.replace(/\^/g, "").trim();
  }
  return "";
}

type RadioQuantity =
  | "InjectedRadioactivity"
  | "InjectedMass"
  | "SpecificRadioactivity"
  | "MolarActivity"
  | "MolecularWeight";

const ACTIVITY_UNITS: Record<string, number> = {
  Bq: 1,
  kBq: 1e3,
  MBq: 1e6,
  GBq: 1e9,
  TBq: 1e12,
  Ci: 3.7e10,
  mCi: 3.7e7,
  uCi: 3.7e4,
};

const MASS_UNITS: Record<string, number> = {
  kg: 1e3,
  g: 1,
  mg: 1e-3,
  ug: 1e-6,
  ng: 1e-9,
};

const AMOUNT_UNITS: Record<string, number> = {
  mol: 1,
  mmol: 1e-3,
  umol: 1e-6,
  nmol: 1e-9,
  pmol: 1e-12,
};

function radioUnitFactor(unit: unknown, quantity: RadioQuantity): number {
  if (typeof unit !== "string") return Number.NaN;
  const normalized = unit.trim().replaceAll("µ", "u").replaceAll("μ", "u");
  const spec: Record<
    RadioQuantity,
    [Record<string, number>, Record<string, number> | null]
  > = {
    InjectedRadioactivity: [ACTIVITY_UNITS, null],
    InjectedMass: [{ ...MASS_UNITS, ...AMOUNT_UNITS }, null],
    SpecificRadioactivity: [ACTIVITY_UNITS, MASS_UNITS],
    MolarActivity: [ACTIVITY_UNITS, AMOUNT_UNITS],
    MolecularWeight: [MASS_UNITS, AMOUNT_UNITS],
  };
  const [numMap, denMap] = spec[quantity];
  const parts = normalized.split("/").map((p) => p.trim());
  if (denMap === null && parts.length === 1) {
    return Object.prototype.hasOwnProperty.call(numMap, parts[0])
      ? numMap[parts[0]]
      : Number.NaN;
  }
  if (denMap !== null && parts.length === 2) {
    const n = Object.prototype.hasOwnProperty.call(numMap, parts[0])
      ? numMap[parts[0]]
      : Number.NaN;
    const d = Object.prototype.hasOwnProperty.call(denMap, parts[1])
      ? denMap[parts[1]]
      : Number.NaN;
    return n / d;
  }
  return Number.NaN;
}

function injectedMassDimension(unit: unknown): "mass" | "amount" | null {
  if (typeof unit !== "string") return null;
  const normalized = unit.trim().replaceAll("µ", "u").replaceAll("μ", "u");
  if (Object.prototype.hasOwnProperty.call(MASS_UNITS, normalized)) return "mass";
  if (Object.prototype.hasOwnProperty.call(AMOUNT_UNITS, normalized)) return "amount";
  return null;
}

function radioNumeric(value: unknown): number {
  if (typeof value === "boolean") return Number.NaN;
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

function isClose(a: number, b: number, relTol = 1e-5, absTol = 1e-12): boolean {
  return Math.abs(a - b) <= Math.max(relTol * Math.max(Math.abs(a), Math.abs(b)), absTol);
}

export interface RadioCheckResult {
  updates: Record<string, unknown>;
  warnings: string[];
}

/**
 * Exact port of `pypet2bids.update_json_pet_file.check_meta_radio_inputs()`.
 */
export function checkMetaRadioInputs(
  kwargs: Record<string, unknown>,
): RadioCheckResult {
  const defaults: Record<RadioQuantity, string> = {
    InjectedRadioactivity: "MBq",
    InjectedMass: "ug",
    SpecificRadioactivity: "Bq/g",
    MolarActivity: "GBq/umol",
    MolecularWeight: "g/mol",
  };
  const outputNames: Record<RadioQuantity, string> = {
    InjectedRadioactivity: "InjectedRadioactivity",
    InjectedMass: "InjectedMass",
    SpecificRadioactivity: "SpecificRadioactivity",
    MolarActivity: "MolarActivity",
    MolecularWeight: "TracerMolecularWeight",
  };

  const dataOut: Record<string, unknown> = {};
  const values: Partial<Record<RadioQuantity, number>> = {};
  const factors: Record<RadioQuantity, number> = {} as Record<RadioQuantity, number>;
  const units: Record<RadioQuantity, unknown> = {} as Record<RadioQuantity, unknown>;
  const present = new Set<RadioQuantity>();
  const warnings: string[] = [];

  const isSupplied = (v: unknown): boolean =>
    v !== null && v !== undefined && !(typeof v === "string" && v === "");

  const isAliasSupplied = (v: unknown): boolean => {
    if (v === null || v === undefined) return false;
    if (typeof v === "string") {
      const s = v.trim().toLowerCase();
      return s !== "" && s !== "none";
    }
    if (Array.isArray(v)) return v.length > 0;
    return true;
  };

  for (const name of Object.keys(defaults) as RadioQuantity[]) {
    const defUnit = defaults[name];
    let value: unknown;
    let unit: unknown;
    let unitWasSupplied: boolean;

    if (name === "MolecularWeight") {
      const stdVal = kwargs.TracerMolecularWeight;
      const legVal = kwargs.MolecularWeight;
      const stdUnit = kwargs.TracerMolecularWeightUnits;
      const legUnit = kwargs.MolecularWeightUnits;
      const stdPresent = isAliasSupplied(stdVal);
      const legPresent = isAliasSupplied(legVal);
      const stdUnitPresent = isAliasSupplied(stdUnit);
      const legUnitPresent = isAliasSupplied(legUnit);

      if (stdPresent) {
        value = stdVal;
        unit = stdUnitPresent ? stdUnit : defUnit;
        if (legPresent) {
          warnings.push(
            "Both TracerMolecularWeight and legacy MolecularWeight were supplied; using TracerMolecularWeight.",
          );
        }
        if (legUnitPresent) {
          warnings.push(
            "Legacy MolecularWeightUnits was supplied with TracerMolecularWeight; using TracerMolecularWeightUnits or its default.",
          );
        }
      } else if (legPresent) {
        value = legVal;
        unit = legUnitPresent ? legUnit : defUnit;
      } else {
        value = undefined;
        unit = stdUnitPresent ? stdUnit : legUnitPresent ? legUnit : defUnit;
      }
      unitWasSupplied = stdUnitPresent || legUnitPresent;
    } else {
      value = kwargs[name];
      const rawUnit = kwargs[`${name}Units`];
      unitWasSupplied = isSupplied(rawUnit);
      unit = unitWasSupplied ? rawUnit : defUnit;
    }

    const hasValue = isSupplied(value);
    units[name] = unit;
    factors[name] = radioUnitFactor(unit, name);
    if (Number.isNaN(factors[name]) && (hasValue || unitWasSupplied)) {
      warnings.push(
        `Unsupported or incompatible ${outputNames[name]}Units: ${String(unit)}`,
      );
    }

    if (hasValue) {
      present.add(name);
      dataOut[outputNames[name]] = value;
      dataOut[`${outputNames[name]}Units`] = unit;
      const num = radioNumeric(value);
      if (num >= 0 && !(name === "MolecularWeight" && num === 0)) {
        values[name] = num * factors[name];
      }
    } else if (name === "MolecularWeight" && unitWasSupplied) {
      dataOut[`${outputNames[name]}Units`] = unit;
    }
  }

  const relations: Array<[RadioQuantity, RadioQuantity, RadioQuantity, boolean]> = [];
  const massDim = injectedMassDimension(units.InjectedMass);
  if (massDim === "mass") {
    relations.push(
      ["SpecificRadioactivity", "InjectedRadioactivity", "InjectedMass", true],
      ["InjectedMass", "InjectedRadioactivity", "SpecificRadioactivity", true],
      ["InjectedRadioactivity", "InjectedMass", "SpecificRadioactivity", false],
    );
  } else if (massDim === "amount") {
    relations.push(
      ["MolarActivity", "InjectedRadioactivity", "InjectedMass", true],
      ["InjectedMass", "InjectedRadioactivity", "MolarActivity", true],
      ["InjectedRadioactivity", "InjectedMass", "MolarActivity", false],
    );
  }
  relations.push(
    ["SpecificRadioactivity", "MolarActivity", "MolecularWeight", true],
    ["MolecularWeight", "MolarActivity", "SpecificRadioactivity", true],
    ["MolarActivity", "MolecularWeight", "SpecificRadioactivity", false],
  );

  for (const [target, first, second, divide] of relations) {
    if (!present.has(first) || !present.has(second)) continue;
    const a = values[first] ?? Number.NaN;
    const b = values[second] ?? Number.NaN;
    let inferred = Number.NaN;
    if (Number.isFinite(a) && Number.isFinite(b)) {
      if (divide) {
        if (b !== 0) {
          inferred = a / b;
        } else {
          warnings.push(
            `Cannot infer ${outputNames[target]} from zero ${outputNames[second]}.`,
          );
        }
      } else {
        inferred = a * b;
      }
    }
    inferred /= factors[target];
    const outName = outputNames[target];
    if (Number.isFinite(inferred)) {
      const suppliedNum = radioNumeric(dataOut[outName]);
      if (Number.isFinite(suppliedNum) && !isClose(suppliedNum, inferred)) {
        warnings.push(
          `Inferred ${outName} does not match ${outputNames[first]} and ${outputNames[second]}; check values and units.`,
        );
      }
      if (!present.has(target) && (dataOut[outName] === undefined || dataOut[outName] === "n/a")) {
        dataOut[outName] = inferred;
        dataOut[`${outName}Units`] = units[target];
      }
    } else if (!present.has(target) && dataOut[outName] === undefined) {
      dataOut[outName] = "n/a";
      dataOut[`${outName}Units`] = "n/a";
    }
  }

  return { updates: dataOut, warnings };
}

export type FieldSeverity = "mandatory" | "recommended" | "optional";

export interface SidecarFieldStatus {
  field: string;
  level: FieldSeverity;
  present: boolean;
  populated: boolean;
  value: unknown;
}

export interface SidecarValidationReport {
  valid: boolean;
  mandatoryPresent: number;
  mandatoryTotal: number;
  recommendedPresent: number;
  recommendedTotal: number;
  missingMandatory: string[];
  missingRecommended: string[];
  issues: Array<{ severity: "error" | "warning"; field: string; message: string }>;
  fields: SidecarFieldStatus[];
}

type ExpectedFieldType =
  | "string"
  | "number"
  | "numberOrNa"
  | "boolean"
  | "numberArray"
  | "stringArray"
  | "stringOrStringArray";

const MANDATORY_FIELD_TYPES: Record<string, ExpectedFieldType> = {
  Manufacturer: "string",
  ManufacturersModelName: "string",
  Units: "string",
  TracerName: "string",
  TracerRadionuclide: "string",
  InjectedRadioactivity: "number",
  InjectedRadioactivityUnits: "string",
  InjectedMass: "numberOrNa",
  InjectedMassUnits: "string",
  SpecificRadioactivity: "numberOrNa",
  SpecificRadioactivityUnits: "string",
  ModeOfAdministration: "string",
  TimeZero: "string",
  ScanStart: "number",
  InjectionStart: "number",
  FrameTimesStart: "numberArray",
  FrameDuration: "numberArray",
  AcquisitionMode: "string",
  ImageDecayCorrected: "boolean",
  ImageDecayCorrectionTime: "number",
  ReconMethodName: "string",
  ReconMethodParameterLabels: "stringArray",
  ReconMethodParameterUnits: "stringArray",
  ReconFilterType: "stringOrStringArray",
  AttenuationCorrection: "string",
};

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

function isPopulatedValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) {
    if (value.length === 0) return true;
    return value.some((v) => v !== null && v !== undefined && v !== "");
  }
  return true;
}

/** Validate `HH:MM:SS(.sss)` with true wall-clock bounds (00..23, 00..59, 00..59). */
export function isValidClockTime(value: string): boolean {
  const m = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(value.trim());
  if (!m) return false;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3]);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59;
}

/** Parse `HH:MM:SS(.sss)` into seconds since midnight, or `null` if invalid. */
export function parseClockTimeSeconds(value: string): number | null {
  if (!isValidClockTime(value)) return null;
  const m = /^(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function checkFieldType(
  field: string,
  value: unknown,
  expected: ExpectedFieldType,
  allowNa: boolean,
): string | null {
  switch (expected) {
    case "string":
      return isNonEmptyString(value) ? null : `${field} must be a non-empty string.`;
    case "number":
      return isFiniteNumber(value) ? null : `${field} must be a finite number.`;
    case "numberOrNa":
      if (isFiniteNumber(value)) return null;
      if (allowNa && value === "n/a") return null;
      return `${field} must be a finite number${allowNa ? ' (or "n/a")' : ""}.`;
    case "boolean":
      return typeof value === "boolean" ? null : `${field} must be a boolean (true or false).`;
    case "numberArray":
      if (!Array.isArray(value) || value.length === 0) {
        return `${field} must be a non-empty array of finite numbers.`;
      }
      return value.every(isFiniteNumber)
        ? null
        : `${field} must contain only finite numbers.`;
    case "stringArray":
      if (!Array.isArray(value)) {
        return `${field} must be an array of strings.`;
      }
      return value.every((x) => typeof x === "string")
        ? null
        : `${field} must contain only strings.`;
    case "stringOrStringArray":
      if (isNonEmptyString(value)) return null;
      if (Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)) return null;
      return `${field} must be a non-empty string or array of strings.`;
  }
}

/**
 * Validate a PET-BIDS JSON sidecar against the BIDS 1.10 PET schema, enforcing
 * field types, wall-clock bounds, timing array consistency, and conditional requirements.
 */
export function checkPetBidsSidecar(
  sidecar: Record<string, unknown>,
  expectedFrames?: number,
): SidecarValidationReport {
  const fields: SidecarFieldStatus[] = [];
  const missingMandatory: string[] = [];
  const missingRecommended: string[] = [];
  const issues: Array<{ severity: "error" | "warning"; field: string; message: string }> = [];

  for (const field of PET_METADATA.mandatory) {
    const present = Object.prototype.hasOwnProperty.call(sidecar, field);
    const value = present ? sidecar[field] : undefined;
    const populated = present && isPopulatedValue(value);
    fields.push({ field, level: "mandatory", present, populated, value });
    if (!populated) {
      missingMandatory.push(field);
      issues.push({
        severity: "error",
        field,
        message: present
          ? `${field} is present but empty or null.`
          : `${field} is mandatory in BIDS PET and missing.`,
      });
    } else {
      const expected = MANDATORY_FIELD_TYPES[field];
      if (expected) {
        const typeErr = checkFieldType(field, value, expected, true);
        if (typeErr) {
          issues.push({ severity: "error", field, message: typeErr });
        }
      }
    }
  }

  for (const field of PET_METADATA.recommended) {
    const present = Object.prototype.hasOwnProperty.call(sidecar, field);
    const value = present ? sidecar[field] : undefined;
    const populated = present && isPopulatedValue(value);
    fields.push({ field, level: "recommended", present, populated, value });
    if (!populated) {
      missingRecommended.push(field);
    }
  }

  // Timing arrays structural checks
  const frameStart = sidecar.FrameTimesStart;
  const frameDur = sidecar.FrameDuration;
  if (Array.isArray(frameStart) && Array.isArray(frameDur)) {
    if (frameStart.length !== frameDur.length) {
      issues.push({
        severity: "error",
        field: "FrameTimesStart",
        message: `FrameTimesStart (${frameStart.length}) and FrameDuration (${frameDur.length}) have different lengths.`,
      });
    }
    if (expectedFrames !== undefined && frameStart.length !== expectedFrames) {
      issues.push({
        severity: "error",
        field: "FrameTimesStart",
        message: `FrameTimesStart has ${frameStart.length} entries, expected ${expectedFrames} volume frame(s).`,
      });
    }
    for (let i = 1; i < frameStart.length; i += 1) {
      if (isFiniteNumber(frameStart[i]) && isFiniteNumber(frameStart[i - 1]) && frameStart[i] < frameStart[i - 1]) {
        issues.push({
          severity: "error",
          field: "FrameTimesStart",
          message: `FrameTimesStart is not monotonically non-decreasing at index ${i}.`,
        });
        break;
      }
    }
    if (frameDur.some((d) => !isFiniteNumber(d) || d <= 0)) {
      issues.push({
        severity: "error",
        field: "FrameDuration",
        message: "All FrameDuration entries must be positive finite numbers (seconds).",
      });
    }
  }

  // Clock time range check
  if (typeof sidecar.TimeZero === "string" && sidecar.TimeZero !== "") {
    if (!isValidClockTime(sidecar.TimeZero)) {
      issues.push({
        severity: "error",
        field: "TimeZero",
        message: `TimeZero "${sidecar.TimeZero}" must be a valid 24-hour clock time (HH:MM:SS).`,
      });
    }
  }

  // Conditional reconstruction parameter alignment (BIDS 1.10):
  // ReconMethodParameterUnits and ReconMethodParameterValues are REQUIRED when
  // ReconMethodParameterLabels is present and does not contain "none".
  const labels = sidecar.ReconMethodParameterLabels;
  const units = sidecar.ReconMethodParameterUnits;
  const values = sidecar.ReconMethodParameterValues;
  const labelsRequireParams =
    Array.isArray(labels) &&
    labels.length > 0 &&
    !labels.some((l) => typeof l === "string" && l.trim().toLowerCase() === "none");

  if (labelsRequireParams) {
    if (!Array.isArray(units) || units.length !== labels.length || !units.every(isNonEmptyString)) {
      issues.push({
        severity: "error",
        field: "ReconMethodParameterUnits",
        message: `ReconMethodParameterUnits (array of ${labels.length} strings) is required when ReconMethodParameterLabels does not contain "none".`,
      });
    }
    if (!Array.isArray(values) || values.length !== labels.length || !values.every(isFiniteNumber)) {
      issues.push({
        severity: "error",
        field: "ReconMethodParameterValues",
        message: `ReconMethodParameterValues (array of ${labels.length} finite numbers) is required when ReconMethodParameterLabels does not contain "none".`,
      });
    }
  } else {
    if (Array.isArray(labels) && Array.isArray(units) && labels.length !== units.length) {
      issues.push({
        severity: "error",
        field: "ReconMethodParameterUnits",
        message: `ReconMethodParameterUnits (${units.length}) must match ReconMethodParameterLabels (${labels.length}).`,
      });
    }
    if (Array.isArray(labels) && Array.isArray(values)) {
      if (values.length !== labels.length) {
        issues.push({
          severity: "error",
          field: "ReconMethodParameterValues",
          message: `ReconMethodParameterValues (${values.length}) must match ReconMethodParameterLabels (${labels.length}).`,
        });
      } else if (!values.every(isFiniteNumber)) {
        issues.push({
          severity: "error",
          field: "ReconMethodParameterValues",
          message: "ReconMethodParameterValues must contain only finite numbers.",
        });
      }
    }
  }

  // Conditional ReconFilterSize (BIDS 1.10): REQUIRED if ReconFilterType is not "none"
  const filterType = sidecar.ReconFilterType;
  const hasRealFilter =
    (typeof filterType === "string" &&
      filterType.trim() !== "" &&
      filterType.trim().toLowerCase() !== "none") ||
    (Array.isArray(filterType) &&
      filterType.some(
        (f) =>
          typeof f === "string" &&
          f.trim() !== "" &&
          f.trim().toLowerCase() !== "none",
      ));
  if (hasRealFilter) {
    const fSize = sidecar.ReconFilterSize;
    const validFilterSize =
      isFiniteNumber(fSize) ||
      (Array.isArray(fSize) && fSize.length > 0 && fSize.every(isFiniteNumber));
    if (!validFilterSize) {
      issues.push({
        severity: "error",
        field: "ReconFilterSize",
        message: 'ReconFilterSize (finite number or array of numbers in mm) is required when ReconFilterType is not "none".',
      });
    }
  }

  // Conditional bolus-infusion fields (BIDS 1.10): all 5 REQUIRED if ModeOfAdministration === "bolus-infusion"
  if (typeof sidecar.ModeOfAdministration === "string") {
    const modeLow = sidecar.ModeOfAdministration.trim().toLowerCase();
    if (modeLow === "bolus-infusion") {
      for (const numField of [
        "InfusionRadioactivity",
        "InfusionStart",
        "InfusionSpeed",
        "InjectedVolume",
      ] as const) {
        if (!isFiniteNumber(sidecar[numField])) {
          issues.push({
            severity: "error",
            field: numField,
            message: `${numField} (finite number) is required by BIDS 1.10 when ModeOfAdministration is "bolus-infusion".`,
          });
        }
      }
      if (!isNonEmptyString(sidecar.InfusionSpeedUnits)) {
        issues.push({
          severity: "error",
          field: "InfusionSpeedUnits",
          message: 'InfusionSpeedUnits (string, e.g. "mL/s") is required by BIDS 1.10 when ModeOfAdministration is "bolus-infusion".',
        });
      }
      if (
        isFiniteNumber(sidecar.InfusionRadioactivity) &&
        isFiniteNumber(sidecar.InjectedRadioactivity) &&
        sidecar.InfusionRadioactivity > sidecar.InjectedRadioactivity
      ) {
        issues.push({
          severity: "error",
          field: "InfusionRadioactivity",
          message: "InfusionRadioactivity must be less than or equal to total InjectedRadioactivity.",
        });
      }
    } else if (modeLow === "infusion") {
      if (!isFiniteNumber(sidecar.InfusionStart) && !isFiniteNumber(sidecar.InfusionSpeed)) {
        issues.push({
          severity: "warning",
          field: "InfusionStart",
          message: "InfusionStart and InfusionSpeed are recommended when ModeOfAdministration is infusion.",
        });
      }
    }
  }

  if (
    typeof sidecar.Units === "string" &&
    sidecar.Units !== "" &&
    !["Bq/mL", "kBq/mL", "MBq/mL", "nCi/mL", "uCi/mL", "mCi/mL", "SUV", "SUVbw", "PROPCNTS", "CNTS"].includes(
      sidecar.Units,
    )
  ) {
    issues.push({
      severity: "warning",
      field: "Units",
      message: `Units "${sidecar.Units}" is non-standard; BIDS PET recommends Bq/mL.`,
    });
  }

  const mandatoryPresent = PET_METADATA.mandatory.length - missingMandatory.length;
  const recommendedPresent = PET_METADATA.recommended.length - missingRecommended.length;
  const hasErrors = issues.some((i) => i.severity === "error");

  return {
    valid: !hasErrors,
    mandatoryPresent,
    mandatoryTotal: PET_METADATA.mandatory.length,
    recommendedPresent,
    recommendedTotal: PET_METADATA.recommended.length,
    missingMandatory,
    missingRecommended,
    issues,
    fields,
  };
}

const IDENTIFYING_METADATA_KEYS = new Set<string>([
  "InstitutionName",
  "InstitutionAddress",
  "InstitutionalDepartmentName",
  "StationName",
  "DeviceSerialNumber",
  "AccessionNumber",
  "StudyID",
  "PatientName",
  "PatientID",
  "OtherPatientIDs",
  "IssuerOfPatientID",
  "PatientBirthDate",
  "PatientSex",
  "PhysicianName",
  "ReferringPhysicianName",
  "PerformingPhysicianName",
  "OperatorName",
  "OperatorsName",
  "StudyDate",
  "SeriesDate",
  "AcquisitionDate",
  "AcquisitionDateTime",
  "ContentDate",
  "InstanceCreationDate",
  "ScanDate",
  "StudyDescription",
  "SeriesDescription",
  "ProtocolName",
  "StudyInstanceUID",
  "SeriesInstanceUID",
  "SOPInstanceUID",
  "FrameOfReferenceUID",
  "Filename",
  "OriginalFileName",
]);

function isIdentifyingMetadataKey(key: string): boolean {
  if (IDENTIFYING_METADATA_KEYS.has(key)) return true;
  if (/UID$/i.test(key)) return true;
  if (/Date(?:Time)?$/i.test(key)) return true;
  if (/FileName$/i.test(key)) return true;
  if (/^(?:Patient|Physician|ReferringPhysician|PerformingPhysician|Operator|Institution|ClinicalTrial)/i.test(key)) {
    return true;
  }
  if (/^(?:StudyID|AccessionNumber|DeviceSerialNumber|StationName)$/i.test(key)) {
    return true;
  }
  return false;
}

function scrubRecordRecursive(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) scrubRecordRecursive(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (isIdentifyingMetadataKey(key)) {
      delete rec[key];
    } else {
      scrubRecordRecursive(rec[key]);
    }
  }
}

/**
 * Shared final privacy scrub applied recursively after all overrides on BOTH
 * DICOM and ECAT exports when the user enables identifier omission.
 */
export function scrubPetExportMetadata(
  sidecar: Record<string, unknown>,
  sourceKind: "dicom" | "ecat7",
): void {
  scrubRecordRecursive(sidecar);
  // ECAT stores gantry SERIAL_NUMBER in ManufacturersModelName by default
  if (sourceKind === "ecat7" && typeof sidecar.ManufacturersModelName === "string") {
    sidecar.ManufacturersModelName = "Siemens ECAT";
  }
}

/**
 * Recursively scrub identifying metadata keys from exported `_blood.json` when
 * identifier omission is enabled.
 */
export function scrubBloodExportMetadata(bloodJson: Record<string, unknown>): void {
  scrubRecordRecursive(bloodJson);
}

export function sanitizeBidsEntityValue(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, "");
}

export function buildBidsPetStem(entities: {
  subject: string;
  session?: string;
  task?: string;
  tracer?: string;
  rec?: string;
  run?: string;
}): string {
  const parts: string[] = [];
  const sub = sanitizeBidsEntityValue(entities.subject || "01") || "01";
  parts.push(`sub-${sub}`);
  if (entities.session) {
    const ses = sanitizeBidsEntityValue(entities.session);
    if (ses) parts.push(`ses-${ses}`);
  }
  if (entities.task) {
    const task = sanitizeBidsEntityValue(entities.task);
    if (task) parts.push(`task-${task}`);
  }
  if (entities.tracer) {
    const trc = sanitizeBidsEntityValue(entities.tracer);
    if (trc) parts.push(`trc-${trc}`);
  }
  if (entities.rec) {
    const rec = sanitizeBidsEntityValue(entities.rec);
    if (rec) parts.push(`rec-${rec}`);
  }
  if (entities.run) {
    const run = sanitizeBidsEntityValue(entities.run);
    if (run) parts.push(`run-${run}`);
  }
  parts.push("pet");
  return parts.join("_");
}
