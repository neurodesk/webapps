import type { ComputeClient, ComputeClientOptions, ComputeInfo } from '../compute/index.js';

export type ComputeConnectionState = 'idle' | 'connecting' | 'connected' | 'simulated' | 'error' | 'info';

export interface ComputeConnectionConfig {
  id?: string;
  storageKey?: string;
  tool?: string;
  disabled?: boolean;
  autodetect?: boolean;
  /** False when this connection starts no jobs: hides the setup button and says nothing about tools, GPUs or saving results. */
  jobs?: boolean;
  /** Label of an external setup button referenced in HTTPS certificate error guidance when `jobs` is false. */
  setupSteps?: string;
  fetch?: typeof fetch;
  createClient?(options: ComputeClientOptions): ComputeClient;
  beforeDisconnect?(): boolean | Promise<boolean>;
}

export interface ComputeConnectionElement extends HTMLElement {
  disabled: boolean;
  address: string;
  token: string;
  readonly state: ComputeConnectionState;
  readonly client: ComputeClient | null;
  readonly info: ComputeInfo | null;
  readonly ownerId: string;
  /** Whether the connected server runs on the processor on purpose (`--cpu`, not simulated or Slurm). */
  readonly cpuOnly: boolean;
  /** Whether the connected server lacks the GPU this app's jobs need. */
  readonly missingGpu: boolean;
  /** Advisory from the selected tool's startup check, empty when absent. */
  readonly startupWarning: string;
  readonly addressInput: HTMLInputElement;
  readonly tokenInput: HTMLInputElement;
  readonly message: HTMLParagraphElement;
  configure(config: ComputeConnectionConfig): this;
  detect(): Promise<boolean>;
  connect(): Promise<ComputeClient | null>;
  disconnect(): void;
  invalidateSession(message?: string): void;
  setDisabled(value: boolean): void;
}

export function isServedByComputeServer(doc?: Document): boolean;
export function defineComputeConnection(view?: Window): CustomElementConstructor;
export function createComputeConnection(config?: ComputeConnectionConfig, doc?: Document): ComputeConnectionElement;
