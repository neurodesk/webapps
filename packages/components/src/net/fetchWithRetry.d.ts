export const TRANSFER_RETRIES: number;

export interface RetryOptions {
  retries?: number;
  baseDelay?: number;
  maxDelay?: number;
  retryTransient?: boolean;
  /** Milliseconds without headers before an attempt fails with a TimeoutError; null disables. */
  stallTimeout?: number | null;
  fetch?: typeof globalThis.fetch;
  onRetry?(event: { status: number; attempt: number; delay: number; reason?: 'stalled' | 'interrupted' }): void;
}

export function interruptedTransfer(error: unknown, context: { signal?: AbortSignal; answered: boolean }): 'stalled' | 'interrupted' | null;
export function retryWait(ms: number, signal?: AbortSignal): Promise<void>;
export function retryDelay(response: Response | undefined, attempt: number, options?: { baseDelay?: number; maxDelay?: number }): number;
export function fetchWithRetry(input: RequestInfo | URL, init?: RequestInit, options?: RetryOptions): Promise<Response>;
export function fetchBytesWithRetry(input: RequestInfo | URL, init?: RequestInit, options?: RetryOptions): Promise<Uint8Array>;
