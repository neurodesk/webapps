export type AtlasChoice = "DK" | "DKT" | "Destrieux";

export type ModelVersion =
  | "full"
  | "age"
  | "sex"
  | "base"
  | "age_sex_iq"
  | "age_sex_etiv"
  | "age_sex";

export type SexCode = "F" | "M";

export type CnrSource = "mgz" | "partial_mgz" | "csv" | "partial_csv" | "normative_mean";
export type VoxelSource = "mgz" | "csv" | "override" | "fallback" | "default";
export type SurfaceHolesSource = "aseg" | "csv" | "euler" | "override" | "normative_mean";
export type EtivSource = "aseg" | "csv" | "override" | "normative_mean";

export interface NomisMeasureModel {
  /** Normative population mean CNR for this measure */
  mc: number;
  /** Residual mean squared error (MSE) of the normative model */
  mse: number;
  /** Noise regression intercept */
  ni: number;
  /** Noise feature indices into noise_features */
  nf: number[];
  /** Noise regression coefficients */
  nc: number[];
  /** Main (age/sex) regression intercept */
  mi: number;
  /** Main feature indices into main_features */
  mf: number[];
  /** Main regression coefficients */
  mcof: number[];
}

export interface NomisModelAsset {
  schema_version: number;
  source_revision: string;
  license: string;
  means: {
    age: number;
    etiv: number;
    surfaceholes: number;
  };
  noise_features: string[];
  main_features: string[];
  measure_count: number;
  atlases: Record<string, Record<string, NomisMeasureModel>>;
}

export interface SubjectCovariates {
  age: number | null;
  sex: SexCode | null;
  etiv: number | null;
  surfaceHoles: number | null;
  eulerNumber: number | null;
  voxelSize: number | null;
  manufacturer: string | null;
  fieldStrength: number | null;
}

export interface ParsedSubjectInput {
  id: string;
  sourceType: "freesurfer" | "table";
  covariates: SubjectCovariates;
  /** Map from NOMIS atlas filename (e.g. "aseg.csv", "lh.aparc.csv") -> measureName -> raw numeric value */
  atlasMeasures: Record<string, Record<string, number>>;
  /** Map from lowercased CNR table key ("aseg", "lh.aparc", "lh.aparc.dktatlas", etc.) -> cnrCol -> value */
  cnrTables: Record<string, Record<string, number>>;
  /** Optional raw MGZ buffers retained for on-demand CNR computation by selected atlas */
  mgzBuffers?: {
    brain?: Uint8Array;
    aparcAseg?: Uint8Array;
    aparcDktAseg?: Uint8Array;
    aparcA2009sAseg?: Uint8Array;
    orig001?: Uint8Array;
  };
  cnrSource: CnrSource;
  voxelSource: VoxelSource;
  surfaceHolesSource: SurfaceHolesSource;
  etivSource: EtivSource;
  detectedAtlases: AtlasChoice[];
  filesLoaded: string[];
  warnings: string[];
}

export interface ComputeOptions {
  atlas: AtlasChoice;
  modelVersion: ModelVersion;
  outlierThreshold: number;
  /** Single-subject overrides (applied only when explicitly edited by user) */
  ageOverride?: number | null;
  sexOverride?: SexCode | null;
  etivOverride?: number | null;
  surfaceHolesOverride?: number | null;
  voxelSizeOverride?: number | null;
  /** Fallback voxel volume in mm3 used only when neither orig/001.mgz nor CSV provides one */
  voxelSizeFallback?: number | null;
}

export type Hemisphere = "lh" | "rh" | "bilateral" | "midline";
export type MetricType = "volume" | "thickness" | "area" | "pial_area" | "global" | "other";

export interface MeasureZScore {
  atlas: string;
  atlasGroup: string;
  measure: string;
  displayName: string;
  hemisphere: Hemisphere;
  metricType: MetricType;
  rawValue: number;
  transformedValue: number;
  zScore: number;
  centile: number;
  predictedNoise: number;
  predictedMain: number;
  residualSd: number;
  cnrColumn: string;
  cnrValue: number;
  cnrSource: CnrSource;
  isOutlier: boolean;
}

export interface AsymmetryRow {
  atlasGroup: string;
  structure: string;
  metricType: MetricType;
  lhMeasure: string;
  rhMeasure: string;
  lhZ: number;
  rhZ: number;
  zDiff: number;
  lhRaw: number;
  rhRaw: number;
  rawAsymmetryPct: number;
}

export interface SubjectSummary {
  measureCount: number;
  outlierCount: number;
  lowOutlierCount: number;
  highOutlierCount: number;
  meanZ: number;
  medianZ: number;
  sdZ: number;
  minZ: number;
  maxZ: number;
  meanCentile: number;
  mostNegative: MeasureZScore | null;
  mostPositive: MeasureZScore | null;
}

export interface SubjectResult {
  id: string;
  covariatesUsed: {
    age: number;
    ageAdjusted: boolean;
    sex: SexCode;
    sexAdjusted: boolean;
    etiv: number;
    etivAdjusted: boolean;
    surfaceHoles: number;
    logSurfaceHoles: number;
    iqAdjusted: boolean;
    voxelSize: number;
    cnrSource: CnrSource;
    voxelSource: VoxelSource;
    surfaceHolesSource: SurfaceHolesSource;
    etivSource: EtivSource;
    manufacturer: string | null;
    fieldStrength: number | null;
  };
  measures: MeasureZScore[];
  outliers: MeasureZScore[];
  asymmetry: AsymmetryRow[];
  summary: SubjectSummary;
  warnings: string[];
}

export interface NomisRunResult {
  atlas: AtlasChoice;
  modelVersion: ModelVersion;
  outlierThreshold: number;
  modelRevision: string;
  subjects: SubjectResult[];
  warnings: string[];
}
