import { ensureMgzCnr } from "./parsers.ts";
import type {
  AsymmetryRow,
  AtlasChoice,
  CnrSource,
  ComputeOptions,
  Hemisphere,
  MeasureZScore,
  MetricType,
  ModelVersion,
  NomisModelAsset,
  NomisRunResult,
  ParsedSubjectInput,
  SexCode,
  SubjectResult,
  SubjectSummary,
} from "./types.ts";

const LOG10_VENTRICLE_MEASURES = new Set([
  "3rd-ventricle",
  "left-inf-lat-vent",
  "left-lateral-ventricle",
  "right-inf-lat-vent",
  "right-lateral-ventricle",
  "ventricles",
]);

const LH_BIG_CNR_VARS = new Set(["left_whitesurfarea", "left_meanthickness", "left_pialsurfarea"]);
const RH_BIG_CNR_VARS = new Set(["right_whitesurfarea", "right_meanthickness", "right_pialsurfarea"]);

export function getAtlasFileList(atlas: AtlasChoice): string[] {
  const mainName = atlas === "DK" ? "aparc" : atlas === "DKT" ? "aparc.DKTatlas" : "aparc.a2009s";
  const mainPial =
    atlas === "DK" ? "aparc.pial" : atlas === "DKT" ? "aparc.pialDKT" : "aparc.pial.a2009s";
  return [
    "aseg_bigregions.csv",
    "aseg.csv",
    "brainstem.csv",
    "lhpcsub.csv",
    "rhpcsub.csv",
    `lh.${mainName}.csv`,
    `rh.${mainName}.csv`,
    "lh.BA_exvivo.csv",
    "rh.BA_exvivo.csv",
    "wmparc.csv",
    `lh.${mainPial}.csv`,
    `rh.${mainPial}.csv`,
  ];
}

export function buildModelMeasureIndex(models: NomisModelAsset): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const [atlasKey, entries] of Object.entries(models.atlases)) {
    for (const measure of Object.keys(entries)) {
      const list = index.get(measure) ?? [];
      list.push(atlasKey);
      index.set(measure, list);
    }
  }
  return index;
}

export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return Number.NaN;
  const x = z / Math.SQRT2;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = sign * (1 - poly * Math.exp(-ax * ax));
  return 0.5 * (1 + erf);
}

function classifyMeasure(atlasFile: string, measure: string): {
  atlasGroup: string;
  hemisphere: Hemisphere;
  metricType: MetricType;
  displayName: string;
} {
  let atlasGroup = atlasFile.replace(/\.csv$/, "");
  let hemisphere: Hemisphere = "midline";
  if (atlasFile.startsWith("lh.") || atlasFile === "lhpcsub.csv") hemisphere = "lh";
  else if (atlasFile.startsWith("rh.") || atlasFile === "rhpcsub.csv") hemisphere = "rh";
  else if (
    measure.startsWith("left-") ||
    measure.startsWith("left_") ||
    measure.startsWith("lh") ||
    measure.startsWith("wm-lh-")
  ) {
    hemisphere = "lh";
  } else if (
    measure.startsWith("right-") ||
    measure.startsWith("right_") ||
    measure.startsWith("rh") ||
    measure.startsWith("wm-rh-")
  ) {
    hemisphere = "rh";
  } else if (
    [
      "brainsegvol",
      "brainsegvolnotvent",
      "brainsegvolnotventsurf",
      "cerebralwhitemattervol",
      "cortexvol",
      "subcortgrayvol",
      "supratentorialvol",
      "supratentorialvolnotvent",
      "supratentorialvolnotventvox",
      "totalgrayvol",
      "ventricles",
      "cc",
    ].includes(measure)
  ) {
    hemisphere = "bilateral";
  }

  let metricType: MetricType = "volume";
  if (atlasFile.includes("pial") || measure.endsWith("pialsurfarea")) metricType = "pial_area";
  else if (measure.endsWith("_thickavg") || measure.endsWith("meanthickness")) metricType = "thickness";
  else if (measure.endsWith("_surfarea") || measure.endsWith("whitesurfarea")) metricType = "area";
  else if (measure.endsWith("_grayvol")) metricType = "volume";
  else if (atlasFile === "aseg_bigregions.csv") metricType = "global";

  if (atlasFile === "aseg.csv") atlasGroup = "Subcortical (aseg)";
  else if (atlasFile === "aseg_bigregions.csv") atlasGroup = "Global & hemisphere";
  else if (atlasFile === "wmparc.csv") atlasGroup = "White matter (wmparc)";
  else if (atlasFile === "brainstem.csv") atlasGroup = "Brainstem subfields";
  else if (atlasFile === "lhpcsub.csv" || atlasFile === "rhpcsub.csv") atlasGroup = "Hippocampal subfields";
  else if (atlasFile.includes("BA_exvivo")) atlasGroup = "Brodmann (ex vivo)";
  else if (atlasFile.includes("pialDKT")) atlasGroup = "DKT pial area";
  else if (atlasFile.includes("pial.a2009s")) atlasGroup = "Destrieux pial area";
  else if (atlasFile.includes("pial")) atlasGroup = "DK pial area";
  else if (atlasFile.includes("DKTatlas")) atlasGroup = "DKT cortical";
  else if (atlasFile.includes("a2009s")) atlasGroup = "Destrieux cortical";
  else if (atlasFile.includes("aparc")) atlasGroup = "DK cortical";

  const hemiPrefix =
    atlasFile.startsWith("lh.") || atlasFile === "lhpcsub.csv"
      ? "LH "
      : atlasFile.startsWith("rh.") || atlasFile === "rhpcsub.csv"
        ? "RH "
        : "";
  const displayName = `${hemiPrefix}${measure}`;

  return { atlasGroup, hemisphere, metricType, displayName };
}

function isCorticalAtlasFile(atlasFile: string): boolean {
  return (
    !atlasFile.includes("aseg") &&
    !atlasFile.includes("exvivo") &&
    !atlasFile.includes("wm") &&
    !atlasFile.includes("brainstem") &&
    !atlasFile.includes("hpcsub")
  );
}

/**
 * Resolve the regional CNR value for a measure without ever substituting whole-brain
 * grey-matter CNR into a cortical parcellation model whose parcellation CNR is absent.
 */
function resolveCnrForMeasure(
  atlasFile: string,
  measure: string,
  cnrTables: Record<string, Record<string, number>>,
): { column: string; value: number | null; missingCorticalCnr: boolean } {
  const asegCnr = cnrTables["aseg"] ?? {};
  const cortical = isCorticalAtlasFile(atlasFile);

  if (cortical) {
    const cnrKey = (
      atlasFile.includes("pialDKT")
        ? atlasFile.replace("pialDKT", "DKTatlas").replace(/\.csv$/, "")
        : atlasFile.replace(".pial", "").replace(/\.csv$/, "")
    ).toLowerCase();
    const corticalCnr = cnrTables[cnrKey];
    const parts = measure.split("_");
    const cnrCol = parts.length > 1 ? `${parts.slice(0, -1).join("_")}_cnr` : "_cnr";
    if (!corticalCnr) {
      // Do NOT fall back to totalgrayvol_cnr (different scale from regional cortical CNR):
      // return null so engine holds CNR at model.mc (0 centered) and emits a clear warning.
      return { column: cnrCol, value: null, missingCorticalCnr: true };
    }
    const v = corticalCnr[cnrCol];
    if (v !== undefined && Number.isFinite(v)) {
      return { column: cnrCol, value: v, missingCorticalCnr: false };
    }
    return { column: cnrCol, value: null, missingCorticalCnr: true };
  }

  // Non-cortical tables (aseg, aseg_bigregions, wmparc, BA_exvivo, brainstem, hpcsub)
  // Exact mapping from NOMIS_func.py lines 466-472.
  let cnrCol = "totalgrayvol_cnr";
  if (LH_BIG_CNR_VARS.has(measure)) cnrCol = "lhcortexvol_cnr";
  else if (RH_BIG_CNR_VARS.has(measure)) cnrCol = "rhcortexvol_cnr";
  else if (atlasFile === "lhpcsub.csv") cnrCol = "left-hippocampus_cnr";
  else if (atlasFile === "rhpcsub.csv") cnrCol = "right-hippocampus_cnr";

  const v = asegCnr[cnrCol];
  return {
    column: cnrCol,
    value: v !== undefined && Number.isFinite(v) ? v : null,
    missingCorticalCnr: false,
  };
}

function modelAdjustments(modelVersion: ModelVersion): {
  useAge: boolean;
  useSex: boolean;
  useEtiv: boolean;
  useIq: boolean;
} {
  switch (modelVersion) {
    case "full":
      return { useAge: true, useSex: true, useEtiv: true, useIq: true };
    case "age":
      return { useAge: true, useSex: false, useEtiv: true, useIq: true };
    case "sex":
      return { useAge: false, useSex: true, useEtiv: true, useIq: true };
    case "base":
      return { useAge: false, useSex: false, useEtiv: true, useIq: true };
    case "age_sex_iq":
      return { useAge: true, useSex: true, useEtiv: false, useIq: true };
    case "age_sex_etiv":
      return { useAge: true, useSex: true, useEtiv: true, useIq: false };
    case "age_sex":
      return { useAge: true, useSex: true, useEtiv: false, useIq: false };
  }
}

function computeAsymmetry(measures: MeasureZScore[]): AsymmetryRow[] {
  const byKey = new Map<string, { lh?: MeasureZScore; rh?: MeasureZScore; structure: string }>();

  for (const m of measures) {
    let pairKey: string | null = null;
    let side: "lh" | "rh" | null = null;
    let structure = m.measure;

    if (m.atlas.startsWith("lh.")) {
      pairKey = `${m.atlas.slice(3)}::${m.measure}`;
      side = "lh";
    } else if (m.atlas.startsWith("rh.")) {
      pairKey = `${m.atlas.slice(3)}::${m.measure}`;
      side = "rh";
    } else if (m.atlas === "lhpcsub.csv") {
      pairKey = `hpcsub::${m.measure}`;
      side = "lh";
    } else if (m.atlas === "rhpcsub.csv") {
      pairKey = `hpcsub::${m.measure}`;
      side = "rh";
    } else if (m.atlas === "aseg.csv" && m.measure.startsWith("left-")) {
      structure = m.measure.slice(5);
      pairKey = `aseg::${structure}`;
      side = "lh";
    } else if (m.atlas === "aseg.csv" && m.measure.startsWith("right-")) {
      structure = m.measure.slice(6);
      pairKey = `aseg::${structure}`;
      side = "rh";
    } else if (m.atlas === "aseg_bigregions.csv" && (m.measure.startsWith("left_") || m.measure.startsWith("lh"))) {
      structure = m.measure.startsWith("left_") ? m.measure.slice(5) : m.measure.slice(2);
      pairKey = `big::${structure}`;
      side = "lh";
    } else if (m.atlas === "aseg_bigregions.csv" && (m.measure.startsWith("right_") || m.measure.startsWith("rh"))) {
      structure = m.measure.startsWith("right_") ? m.measure.slice(6) : m.measure.slice(2);
      pairKey = `big::${structure}`;
      side = "rh";
    } else if (m.atlas === "wmparc.csv" && m.measure.startsWith("wm-lh-")) {
      structure = m.measure.slice(6);
      pairKey = `wmparc::${structure}`;
      side = "lh";
    } else if (m.atlas === "wmparc.csv" && m.measure.startsWith("wm-rh-")) {
      structure = m.measure.slice(6);
      pairKey = `wmparc::${structure}`;
      side = "rh";
    }

    if (!pairKey || !side) continue;
    const entry = byKey.get(pairKey) ?? { structure };
    entry[side] = m;
    byKey.set(pairKey, entry);
  }

  const rows: AsymmetryRow[] = [];
  for (const { lh, rh, structure } of byKey.values()) {
    if (!lh || !rh) continue;
    const denom = lh.rawValue + rh.rawValue;
    const rawAsymmetryPct = denom !== 0 ? (200 * (lh.rawValue - rh.rawValue)) / denom : 0;
    rows.push({
      atlasGroup: lh.atlasGroup,
      structure,
      metricType: lh.metricType,
      lhMeasure: lh.displayName,
      rhMeasure: rh.displayName,
      lhZ: lh.zScore,
      rhZ: rh.zScore,
      zDiff: lh.zScore - rh.zScore,
      lhRaw: lh.rawValue,
      rhRaw: rh.rawValue,
      rawAsymmetryPct,
    });
  }
  rows.sort((a, b) => Math.abs(b.zDiff) - Math.abs(a.zDiff));
  return rows;
}

function summarizeMeasures(measures: MeasureZScore[], outlierThreshold: number): SubjectSummary {
  if (measures.length === 0) {
    return {
      measureCount: 0,
      outlierCount: 0,
      lowOutlierCount: 0,
      highOutlierCount: 0,
      meanZ: Number.NaN,
      medianZ: Number.NaN,
      sdZ: Number.NaN,
      minZ: Number.NaN,
      maxZ: Number.NaN,
      meanCentile: Number.NaN,
      mostNegative: null,
      mostPositive: null,
    };
  }

  const zs = measures.map((m) => m.zScore);
  const sorted = [...zs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianZ = sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
  const meanZ = zs.reduce((acc, v) => acc + v, 0) / zs.length;
  const meanCentile = measures.reduce((acc, m) => acc + m.centile, 0) / measures.length;
  const variance =
    zs.length > 1
      ? zs.reduce((acc, v) => acc + (v - meanZ) * (v - meanZ), 0) / (zs.length - 1)
      : 0;

  let mostNegative = measures[0];
  let mostPositive = measures[0];
  let lowOutlierCount = 0;
  let highOutlierCount = 0;
  for (const m of measures) {
    if (m.zScore < mostNegative.zScore) mostNegative = m;
    if (m.zScore > mostPositive.zScore) mostPositive = m;
    if (m.zScore <= -outlierThreshold) lowOutlierCount += 1;
    else if (m.zScore >= outlierThreshold) highOutlierCount += 1;
  }

  return {
    measureCount: measures.length,
    outlierCount: lowOutlierCount + highOutlierCount,
    lowOutlierCount,
    highOutlierCount,
    meanZ,
    medianZ,
    sdZ: Math.sqrt(variance),
    minZ: mostNegative.zScore,
    maxZ: mostPositive.zScore,
    meanCentile,
    mostNegative,
    mostPositive,
  };
}

export function computeNomisSubject(
  subject: ParsedSubjectInput,
  models: NomisModelAsset,
  options: ComputeOptions,
  applySingleOverrides: boolean,
): SubjectResult {
  const warnings = [...subject.warnings];
  const adj = modelAdjustments(options.modelVersion);
  const means = models.means;

  const rawAge =
    applySingleOverrides && options.ageOverride != null && Number.isFinite(options.ageOverride)
      ? options.ageOverride
      : subject.covariates.age;
  const rawSex =
    applySingleOverrides && options.sexOverride ? options.sexOverride : subject.covariates.sex;

  const hasEtivOverride =
    applySingleOverrides && options.etivOverride != null && Number.isFinite(options.etivOverride);
  if (hasEtivOverride && options.etivOverride! <= 0) {
    throw new Error(`Subject "${subject.id}": eTIV override must be positive.`);
  }
  const rawEtiv = hasEtivOverride ? options.etivOverride! : subject.covariates.etiv;

  const hasShOverride =
    applySingleOverrides &&
    options.surfaceHolesOverride != null &&
    Number.isFinite(options.surfaceHolesOverride);
  if (hasShOverride && options.surfaceHolesOverride! <= 0) {
    throw new Error(`Subject "${subject.id}": SurfaceHoles override must be positive.`);
  }
  const rawSurfaceHoles = hasShOverride ? options.surfaceHolesOverride! : subject.covariates.surfaceHoles;

  const hasVoxelOverride =
    applySingleOverrides &&
    options.voxelSizeOverride != null &&
    Number.isFinite(options.voxelSizeOverride);
  if (hasVoxelOverride && options.voxelSizeOverride! <= 0) {
    throw new Error(`Subject "${subject.id}": Voxel size override must be positive.`);
  }

  let voxelVal: number;
  let voxelSource: SubjectResult["covariatesUsed"]["voxelSource"];
  if (!adj.useIq) {
    voxelVal = 1.0;
    voxelSource = "default";
  } else if (hasVoxelOverride) {
    voxelVal = options.voxelSizeOverride!;
    voxelSource = "override";
  } else if (subject.covariates.voxelSize !== null) {
    voxelVal = subject.covariates.voxelSize;
    voxelSource = subject.voxelSource;
  } else if (options.voxelSizeFallback != null && Number.isFinite(options.voxelSizeFallback) && options.voxelSizeFallback > 0) {
    voxelVal = options.voxelSizeFallback;
    voxelSource = "fallback";
    warnings.push(
      `Subject "${subject.id}": acquisition voxel size not present in input; using fallback ${voxelVal} mm³.`,
    );
  } else {
    voxelVal = 1.0;
    voxelSource = "default";
    warnings.push(
      `Subject "${subject.id}": acquisition voxel size not present in input (no orig/001.mgz or voxel column); assuming 1.0 mm³.`,
    );
  }

  const etivSource = hasEtivOverride ? "override" : subject.etivSource;
  const surfaceHolesSource = hasShOverride ? "override" : subject.surfaceHolesSource;

  let ageAdjusted = adj.useAge;
  let ageVal = rawAge;
  if (adj.useAge && ageVal === null) {
    ageVal = means.age;
    ageAdjusted = false;
    warnings.push(`Subject "${subject.id}": age missing; using normative mean (${means.age.toFixed(1)} y).`);
  } else if (!adj.useAge) {
    ageVal = means.age;
  } else if (ageVal !== null && (ageVal < 18 || ageVal > 100)) {
    warnings.push(`Subject "${subject.id}": age ${ageVal} is outside the NOMIS reference range (18–100 y).`);
  }

  let sexAdjusted = adj.useSex;
  let sexVal: SexCode = rawSex ?? "F";
  if (adj.useSex && rawSex === null) {
    sexVal = "F";
    sexAdjusted = false;
    warnings.push(`Subject "${subject.id}": sex missing; defaulting to NOMIS reference level (F).`);
  } else if (!adj.useSex) {
    sexVal = "F";
  }

  let etivAdjusted = adj.useEtiv;
  let etivVal = rawEtiv;
  if (adj.useEtiv && etivVal === null) {
    etivVal = means.etiv;
    etivAdjusted = false;
    warnings.push(`Subject "${subject.id}": eTIV missing; using normative mean (${Math.round(means.etiv)} mm³).`);
  } else if (!adj.useEtiv) {
    etivVal = means.etiv;
  }

  let logSurfaceHoles = means.surfaceholes;
  let surfaceHolesDisplay = Math.exp(means.surfaceholes);
  if (adj.useIq) {
    if (rawSurfaceHoles !== null && rawSurfaceHoles > 0) {
      surfaceHolesDisplay = rawSurfaceHoles;
      logSurfaceHoles = Math.log(rawSurfaceHoles);
    } else if (rawSurfaceHoles !== null && rawSurfaceHoles <= 0) {
      warnings.push(
        `Subject "${subject.id}": SurfaceHoles=${rawSurfaceHoles} is non-positive (ln undefined); clamped to 1.`,
      );
      surfaceHolesDisplay = 1;
      logSurfaceHoles = 0;
    } else {
      warnings.push(`Subject "${subject.id}": SurfaceHoles missing; holding at normative mean.`);
    }
  }

  // Resolve CNR (from MGZ volumes if present, else CSV, else normative mean)
  let cnrTables: Record<string, Record<string, number>> = {};
  let subjectCnrSource: CnrSource = "normative_mean";
  if (adj.useIq) {
    const cnrRes = ensureMgzCnr(subject, options.atlas);
    cnrTables = cnrRes.cnrTables;
    subjectCnrSource = cnrRes.cnrSource;
    warnings.push(...cnrRes.warnings);
    if (subjectCnrSource === "normative_mean") {
      warnings.push(
        `Subject "${subject.id}": no MGZ volumes or CNR table provided; regional CNR held at normative population mean (0 centered).`,
      );
    }
  }

  const ageC = (ageVal ?? means.age) - means.age;
  const age2 = ageC * ageC;
  const age3 = ageC * ageC * ageC;
  const etivC = (etivVal ?? means.etiv) - means.etiv;
  const etiv2 = etivC * etivC;
  const etiv3 = etivC * etivC * etivC;
  const shC = logSurfaceHoles - means.surfaceholes;
  const sh2 = shC * shC;
  const sh3 = shC * shC * shC;
  const sexM = sexVal === "M" ? 1 : 0;
  const ageXSexM = ageC * sexM;
  const etivXSh = shC * etivC;

  const mainVec = [ageC, age2, age3, sexM, ageXSexM];
  const noiseVec = new Float64Array(13);
  noiseVec[0] = voxelVal;
  noiseVec[1] = shC;
  noiseVec[2] = sh2;
  noiseVec[3] = sh3;
  noiseVec[7] = etivC;
  noiseVec[8] = etiv2;
  noiseVec[9] = etiv3;
  noiseVec[10] = etivXSh;

  const atlasFiles = getAtlasFileList(options.atlas);
  const measures: MeasureZScore[] = [];
  let missingCorticalCnrCount = 0;
  let missingAsegCnrCount = 0;
  const skippedVentricles: string[] = [];

  for (const atlasFile of atlasFiles) {
    const rawTable = subject.atlasMeasures[atlasFile];
    const modelTable = models.atlases[atlasFile];
    if (!rawTable || !modelTable) continue;

    for (const [measure, model] of Object.entries(modelTable)) {
      const rawValue = rawTable[measure];
      if (!Number.isFinite(rawValue)) continue;

      let transformedValue = rawValue;
      if (atlasFile === "aseg.csv" && LOG10_VENTRICLE_MEASURES.has(measure)) {
        if (rawValue <= 0) {
          skippedVentricles.push(`${measure}=${rawValue}`);
          continue;
        }
        transformedValue = Math.log10(rawValue);
      }

      let cnrVal = model.mc;
      let cnrCol = "normative_mean";
      let measureCnrSource: CnrSource = "normative_mean";
      if (adj.useIq) {
        const resolved = resolveCnrForMeasure(atlasFile, measure, cnrTables);
        cnrCol = resolved.column;
        if (resolved.value !== null && Number.isFinite(resolved.value)) {
          cnrVal = resolved.value;
          measureCnrSource =
            subjectCnrSource === "mgz" || subjectCnrSource === "partial_mgz" ? "mgz" : "csv";
        } else if (subjectCnrSource !== "normative_mean") {
          if (resolved.missingCorticalCnr) missingCorticalCnrCount += 1;
          else missingAsegCnrCount += 1;
        }
      }

      const cnrC = cnrVal - model.mc;
      noiseVec[4] = cnrC;
      noiseVec[5] = cnrC * cnrC;
      noiseVec[6] = cnrC * cnrC * cnrC;
      noiseVec[11] = cnrC * etivC;
      noiseVec[12] = cnrC * shC;

      let yPredNoise = model.ni;
      for (let k = 0; k < model.nf.length; k++) {
        yPredNoise += model.nc[k] * noiseVec[model.nf[k]];
      }

      let yPredMain = model.mi;
      for (let k = 0; k < model.mf.length; k++) {
        yPredMain += model.mcof[k] * mainVec[model.mf[k]];
      }

      const residualSd = Math.sqrt(model.mse);
      const zScore = (transformedValue - yPredNoise - yPredMain) / residualSd;
      if (!Number.isFinite(zScore)) continue;

      const centile = normalCdf(zScore) * 100;
      const meta = classifyMeasure(atlasFile, measure);

      measures.push({
        atlas: atlasFile,
        atlasGroup: meta.atlasGroup,
        measure,
        displayName: meta.displayName,
        hemisphere: meta.hemisphere,
        metricType: meta.metricType,
        rawValue,
        transformedValue,
        zScore,
        centile,
        predictedNoise: yPredNoise,
        predictedMain: yPredMain,
        residualSd,
        cnrColumn: cnrCol,
        cnrValue: cnrVal,
        cnrSource: measureCnrSource,
        isOutlier: Math.abs(zScore) >= options.outlierThreshold,
      });
    }
  }

  if (missingCorticalCnrCount > 0) {
    const expectedParc =
      options.atlas === "DK"
        ? "aparc+aseg.mgz"
        : options.atlas === "DKT"
          ? "aparc.DKTatlas+aseg.mgz"
          : "aparc.a2009s+aseg.mgz";
    warnings.push(
      `Subject "${subject.id}": cortical CNR for ${options.atlas} (${expectedParc} or matching CNR CSV) was unavailable for ${missingCorticalCnrCount} measures; those cortical measures used the normative mean CNR instead of whole-brain CNR.`,
    );
    if (subjectCnrSource === "mgz") subjectCnrSource = "partial_mgz";
    if (subjectCnrSource === "csv") subjectCnrSource = "partial_csv";
  }

  if (missingAsegCnrCount > 0) {
    warnings.push(
      `Subject "${subject.id}": whole-brain/subcortical (aseg) CNR was unavailable for ${missingAsegCnrCount} measures; those measures used the normative mean CNR.`,
    );
    if (subjectCnrSource === "mgz") subjectCnrSource = "partial_mgz";
    if (subjectCnrSource === "csv") subjectCnrSource = "partial_csv";
  }

  if (skippedVentricles.length > 0) {
    warnings.push(
      `Subject "${subject.id}": skipped non-positive ventricular volume(s) (${skippedVentricles.join(", ")}) because NOMIS applies log10 to ventricular volumes.`,
    );
  }

  if (subject.detectedAtlases.length > 0 && !subject.detectedAtlases.includes(options.atlas)) {
    warnings.push(
      `Subject "${subject.id}": cortical measures were detected for ${subject.detectedAtlases.join(", ")} only (none for selected atlas ${options.atlas}); switch the Cortical atlas selector to score cortical regions.`,
    );
  }

  const outliers = measures
    .filter((m) => m.isOutlier)
    .sort((a, b) => Math.abs(b.zScore) - Math.abs(a.zScore));
  const asymmetry = computeAsymmetry(measures);
  const summary = summarizeMeasures(measures, options.outlierThreshold);

  return {
    id: subject.id,
    covariatesUsed: {
      age: ageVal ?? means.age,
      ageAdjusted,
      sex: sexVal,
      sexAdjusted,
      etiv: etivVal ?? means.etiv,
      etivAdjusted,
      surfaceHoles: surfaceHolesDisplay,
      logSurfaceHoles,
      iqAdjusted: adj.useIq,
      voxelSize: voxelVal,
      cnrSource: subjectCnrSource,
      voxelSource,
      surfaceHolesSource,
      etivSource,
      manufacturer: subject.covariates.manufacturer,
      fieldStrength: subject.covariates.fieldStrength,
    },
    measures,
    outliers,
    asymmetry,
    summary,
    warnings,
  };
}

export function runNomis(
  subjects: ParsedSubjectInput[],
  models: NomisModelAsset,
  options: ComputeOptions,
): NomisRunResult {
  const applySingleOverrides = subjects.length === 1;
  const results = subjects.map((subject) =>
    computeNomisSubject(subject, models, options, applySingleOverrides),
  );
  const topWarnings: string[] = [];
  if (results.every((r) => r.measures.length === 0)) {
    topWarnings.push(
      `No NOMIS measures matched for atlas "${options.atlas}". Try switching the cortical atlas or checking FreeSurfer file names.`,
    );
  }
  return {
    atlas: options.atlas,
    modelVersion: options.modelVersion,
    outlierThreshold: options.outlierThreshold,
    modelRevision: models.source_revision,
    subjects: results,
    warnings: topWarnings,
  };
}

const NUMERIC_LITERAL = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function neutralizeFormulaCell(value: string): string {
  if (!value) return value;
  const first = value[0];
  if ((first === "=" || first === "+" || first === "-" || first === "@" || first === "\t" || first === "\r") && !NUMERIC_LITERAL.test(value)) {
    return `'${value}`;
  }
  return value;
}

function escapeCell(value: string, delimiter: string, neutralizeFormulas: boolean): string {
  const safe = neutralizeFormulas ? neutralizeFormulaCell(value) : value;
  if (safe.includes('"') || safe.includes("\n") || safe.includes("\r") || safe.includes(delimiter)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function serializeDelimitedReport(
  result: NomisRunResult,
  delimiter: "," | "\t",
  options: { neutralizeFormulas?: boolean } = {},
): string {
  const neutralize = options.neutralizeFormulas ?? true;
  const headers = [
    "subject_id",
    "atlas_file",
    "atlas_group",
    "measure",
    "hemisphere",
    "metric_type",
    "raw_value",
    "z_score",
    "centile",
    "is_outlier",
    "predicted_noise",
    "predicted_main",
    "residual_sd",
    "cnr_value",
    "cnr_source",
    "model_version",
  ];
  const lines = [headers.join(delimiter)];
  for (const subj of result.subjects) {
    for (const m of subj.measures) {
      const cells = [
        subj.id,
        m.atlas,
        m.atlasGroup,
        m.measure,
        m.hemisphere,
        m.metricType,
        String(m.rawValue),
        m.zScore.toFixed(6),
        m.centile.toFixed(3),
        m.isOutlier ? "true" : "false",
        m.predictedNoise.toFixed(6),
        m.predictedMain.toFixed(6),
        m.residualSd.toFixed(6),
        Number.isFinite(m.cnrValue) ? m.cnrValue.toFixed(6) : "",
        m.cnrSource,
        result.modelVersion,
      ];
      lines.push(cells.map((c) => escapeCell(c, delimiter, neutralize)).join(delimiter));
    }
  }
  return `${lines.join("\n")}\n`;
}

export function serializeJsonReport(result: NomisRunResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}
