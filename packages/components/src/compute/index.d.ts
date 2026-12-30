export type ComputeJobStatus = 'queued' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled';

export interface ComputeOutput {
  name: string;
  bytes: number;
  contentType: string;
  /** Project jobs only: false when the file is above `limits.maxDownloadBytes`. */
  download?: boolean;
}

export interface ComputeJob {
  id: string;
  tool: string;
  command: string;
  status: ComputeJobStatus;
  position: number;
  progress: number | null;
  stage: string | null;
  message: string | null;
  simulated: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: { code: string; message: string } | null;
  outputs: ComputeOutput[];
  /** Absent on servers without the HPC features; null or [] for jobs outside projects. */
  project?: string | null;
  directory?: string | null;
  dependsOn?: string[];
  scheduler?: { id: string; state: string } | null;
}

export interface ComputeProjectJob {
  id: string;
  command: string;
  directory: string;
  status: ComputeJobStatus;
  dependsOn: string[];
  createdAt: string;
  finishedAt: string | null;
}

export interface ComputeProject { id: string; name: string; createdAt: string; jobs: ComputeProjectJob[] }

export interface ComputeProjectSummary { id: string; name: string; createdAt: string; jobCount: number }

export interface ComputeRoot { id: string; label: string }

export interface ComputeEntry { name: string; kind: 'file' | 'directory'; bytes: number | null; modifiedAt: string }

export interface ComputeEntriesPage { path: string; entries: ComputeEntry[]; next: string | null }

export interface DicomNodeCapability {
  id: string;
  profileRevision: string;
  operations: ('search' | 'retrieve' | 'store')[];
  outputFamilies: ('derivedMR' | 'seg' | 'sr')[];
  verification: ('query' | 'readBack' | 'commitment')[];
}

export interface DicomCapability {
  version: number;
  nodes: DicomNodeCapability[];
  limits: {
    ownerBytes: number;
    maxInstances: number;
    retentionSeconds: number;
    searchSeconds: number;
  };
}

export interface ComputeInfo {
  service: 'neurodesk-compute';
  version: string;
  protocol: number;
  auth: 'pairing' | 'bearer';
  simulated?: boolean;
  runner?: string;
  cpu?: boolean;
  gpu?: { available: boolean; name: string | null };
  tools?: { id: string; version: string; image: string; commands: string[]; startupWarning?: 'unconfirmed' | 'failed' | 'low-space' | 'missing-image'; gpuRequired?: boolean; gpuOptional?: boolean; gpu?: { available: boolean; name: string | null } }[];
  limits?: { maxUploadBytes: number; maxFiles: number; maxDownloadBytes?: number };
  ownership?: 'pairing' | 'single';
  features?: ('projects' | 'dataRoots' | 'scheduler')[];
  dataRoots?: ComputeRoot[];
  profiles?: { name: string; summary: string }[];
  dicom?: DicomCapability;
}

export interface WatchHandlers {
  onStatus?(event: { status: ComputeJobStatus; position: number }): void;
  onProgress?(event: { fraction: number; stage: string }): void;
  onLog?(event: { line: string; level: 'info' | 'warning' | 'error' }): void;
}

export interface WatchOptions {
  signal?: AbortSignal;
  streamIdleMs?: number;
  streamCheckMs?: number;
  pollIntervalMs?: number;
  pollRetryMs?: number;
  pollBackoffMs?: number;
  requestTimeoutMs?: number;
}

export interface ComputeClientOptions { baseUrl: string; token?: string; clientId?: string; fetch?: typeof fetch }

export class ComputeError extends Error {
  code: string;
  status: number;
  job: ComputeJob | null;
  constructor(code: string, message: string, options?: { status?: number; job?: ComputeJob | null });
}

export class ComputeClient {
  constructor(options: ComputeClientOptions);
  readonly baseUrl: string;
  readonly token: string;
  readonly clientId: string;
  info(options?: { signal?: AbortSignal }): Promise<ComputeInfo>;
  pair(code: string, options?: { signal?: AbortSignal }): Promise<{ token: string; clientId: string }>;
  disconnect(): Promise<void>;
  submit(spec: object, files: Record<string, Blob>, options?: { signal?: AbortSignal }): Promise<{ id: string; status: ComputeJobStatus; position: number }>;
  job(id: string, options?: { signal?: AbortSignal }): Promise<ComputeJob>;
  watch(id: string, handlers?: WatchHandlers, options?: WatchOptions): Promise<ComputeJob>;
  cancel(id: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<ComputeJob>;
  output(id: string, name: string, options?: { signal?: AbortSignal }): Promise<Blob>;
  projects(options?: { signal?: AbortSignal }): Promise<{ projects: ComputeProjectSummary[] }>;
  createProject(name: string, options?: { signal?: AbortSignal }): Promise<ComputeProject>;
  project(id: string, options?: { signal?: AbortSignal }): Promise<ComputeProject>;
  removeProject(id: string, options?: { signal?: AbortSignal }): Promise<void>;
  roots(options?: { signal?: AbortSignal }): Promise<{ roots: ComputeRoot[] }>;
  entries(root: string, path?: string, cursor?: string | null, options?: { signal?: AbortSignal }): Promise<ComputeEntriesPage>;
  dicomSearch(spec: object, options?: { signal?: AbortSignal; idempotencyKey?: string }): Promise<any>;
  dicomDeleteSearch(id: string, options?: { signal?: AbortSignal }): Promise<{ status: string }>;
  dicomRetrieve(spec: object, options?: { signal?: AbortSignal; idempotencyKey?: string }): Promise<any>;
  dicomRetrieval(id: string, options?: { signal?: AbortSignal }): Promise<any>;
  dicomDeleteRetrieval(id: string, options?: { signal?: AbortSignal }): Promise<{ status: string }>;
  dicomInstance(retrievalId: string, objectId: string, options?: { signal?: AbortSignal }): Promise<Blob>;
  dicomCreateExport(spec: object, options?: { signal?: AbortSignal; idempotencyKey?: string }): Promise<any>;
  dicomUploadExportObject(exportId: string, slot: number, bytes: Blob | ArrayBuffer | Uint8Array, options?: { signal?: AbortSignal }): Promise<any>;
  dicomSealExport(exportId: string, options?: { signal?: AbortSignal }): Promise<any>;
  dicomDeleteExport(exportId: string, options?: { signal?: AbortSignal }): Promise<{ status: string }>;
  dicomCreateTransfer(spec: object, options?: { signal?: AbortSignal; idempotencyKey?: string }): Promise<any>;
  dicomTransfer(id: string, options?: { signal?: AbortSignal }): Promise<any>;
  dicomCancelTransfer(id: string, options?: { signal?: AbortSignal }): Promise<any>;
  dicomRetryTransfer(id: string, options?: { signal?: AbortSignal; idempotencyKey?: string }): Promise<any>;
  dicomWatchTransfer(id: string, handlers?: { onState?(snapshot: any): void }, options?: { signal?: AbortSignal }): Promise<any>;
}

export function hasDicomCapability(info: ComputeInfo | null | undefined): boolean;
export function isTransientError(error: unknown): boolean;
export function createComputeClient(options: ComputeClientOptions): ComputeClient;
export function normalizeBaseUrl(input: string): string;
export function isLoopback(baseUrl: string): boolean;
export function describeConnectionError(
  error: unknown,
  /** `setupSteps` names the control that opens the steps for checking the server's certificate. */
  context?: { pageOrigin?: string; baseUrl?: string; isDesktopOffline?: boolean; setupSteps?: string },
): { code: string; message: string };
