/**
 * Public API contract. Mirrors app/backend/src/simcortex_web/models.py,
 * stages.py and outputs.py. src/api/contract.test.ts checks the keys.
 */

export type StageId = "preproc" | "segmentation" | "initsurf" | "deform" | "export";
export const STAGE_IDS: readonly StageId[] = ["preproc", "segmentation", "initsurf", "deform", "export"];

/**
 * Execution phases of a browser run: "prepare" (GPU or CPU choice, GPU self-check),
 * "load" (template and weights), the five scientific stages, and "finalize"
 * (result files, checksums, provenance and the zip, on the page).
 */
export type PhaseId = "prepare" | "load" | StageId | "finalize";

export type JobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type StageState = "pending" | "running" | "done" | "skipped" | "failed" | "cancelled";
export type ErrorCode =
  | "invalid_input"
  | "pipeline_failed"
  | "resources"
  | "gpu_lost"
  | "timeout"
  | "interrupted"
  | "cancelled"
  | "internal";
export type InputFormat = "nii" | "nii.gz" | "mgh" | "mgz";
export type ExecutorName = "demo" | "reference" | "browser";

export interface InputSummary {
  format: InputFormat;
  bytes: number;
  shape: number[];
  voxel_size_mm: number[];
  dtype: string;
  orientation: string;
  subject_label?: string | null;
  session_label?: string | null;
}

export interface StageView {
  id: PhaseId;
  label: string;
  description: string;
  /** Relative share of the progress bar. A progress weight only, never a time estimate. */
  weight: number;
  /** One of the five scientific stages (as opposed to preparing, loading or finalizing). */
  scientific: boolean;
  state: StageState;
  /** Page clock (performance.now() / 1000) when the phase started and ended: for the live elapsed time only. */
  started_at: number | null;
  finished_at: number | null;
  /** Authoritative duration once finished: measured where the work ran (the worker for its phases). */
  seconds: number | null;
  /** 0..1 within the phase while it runs (monotonic). */
  fraction: number;
}

export interface JobError {
  code: ErrorCode;
  message: string;
}

export interface JobView {
  id: string;
  state: JobState;
  executor: ExecutorName;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  expires_at: number;
  queue_position: number | null;
  progress: number;
  stages: StageView[];
  input: InputSummary;
  error: JobError | null;
  cancel_requested: boolean;
  local_copy?: LocalCopy | null;
}

export interface LocalCopy {
  status: "saved" | "failed" | "deleted";
  path: string | null;
  message: string | null;
}

export interface LocalSettings {
  local_export: boolean;
  output_root: string;
  default_output_root: string;
  writable: boolean;
}

export interface JobCreated {
  job: JobView;
  token: string;
}

export type OutputKind = "volume" | "surface" | "transform" | "provenance" | "archive";
export type OutputSpace = "MNI152" | "native" | "none";

export interface OutputEntry {
  key: OutputKey;
  label: string;
  kind: OutputKind;
  space: OutputSpace;
  filename: string;
  bytes: number;
  sha256: string;
  /** True for optional files derived from reference outputs (post-processing, not a model output). */
  postprocessed: boolean;
}

export interface Provenance {
  executor: ExecutorName;
  synthetic: boolean;
  app_version: string;
  simcortex_version: string | null;
  stage_seconds: Record<string, number>;
  checksums: Record<string, string>;
  options: Record<string, string>;
  postprocessing: Record<string, Record<string, number>>;
}

export interface OutputsView {
  synthetic: boolean;
  provenance: Provenance;
  outputs: OutputEntry[];
}

export interface ServiceInfo {
  status: "ok";
  version: string;
  executor: ExecutorName;
  accepting_jobs: boolean;
  max_upload_mb: number;
  retention_hours: number;
  accepted_formats: InputFormat[];
  deployment_mode: "local" | "service";
  local_export: boolean;
  stages: { id: StageId; label: string; description: string }[];
  /** Isolated test stacks only. */
  test_stack_id?: string | null;
  /** Invite-only service: job submissions need an access key. */
  access_required?: boolean;
}

export interface AccessCheck {
  valid: boolean;
  jobs_left_today: number | null;
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}

export type Hemi = "lh" | "rh";
export type Surface = "white" | "pial";
export type SurfaceKey = `${Hemi}_${Surface}_${"mni" | "native"}`;
export type LargestComponentKey = `${Hemi}_white_${"mni" | "native"}_largest`;
export type OutputKey =
  | "t1w_native"
  | "t1w_mni"
  | "seg9"
  | "ribbon_prob"
  | SurfaceKey
  | LargestComponentKey
  | "xfm_mni_to_native"
  | "xfm_native_to_mni"
  | "provenance"
  | "archive";

export const OUTPUT_KEYS: readonly OutputKey[] = [
  "t1w_native",
  "t1w_mni",
  "seg9",
  "ribbon_prob",
  "lh_white_mni",
  "lh_white_native",
  "lh_pial_mni",
  "lh_pial_native",
  "rh_white_mni",
  "rh_white_native",
  "rh_pial_mni",
  "rh_pial_native",
  "lh_white_mni_largest",
  "lh_white_native_largest",
  "rh_white_mni_largest",
  "rh_white_native_largest",
  "xfm_mni_to_native",
  "xfm_native_to_mni",
  "provenance",
  "archive",
];

export const CONSENT_HEADER = "X-SimCortex-Consent";
export const CONSENT_VERSION = "research-use-v1";
export const ACCESS_HEADER = "X-SimCortex-Access";
