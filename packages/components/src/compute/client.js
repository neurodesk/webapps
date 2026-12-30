// Browser client for the Neurodesk remote compute protocol v1.
// See docs/architecture/remote-compute-protocol.md for the contract.
import { ComputeError, describeConnectionError, normalizeBaseUrl } from './errors.js';

const API = '/api/v1';
const POLL_INTERVAL_MS = 1500;
const POLL_RETRY_MS = 120000;
const POLL_BACKOFF_MS = 500;
const STREAM_IDLE_MS = 45000;
const STREAM_CHECK_MS = 30000;
const REQUEST_TIMEOUT_MS = 15000;
const TERMINAL_JOB_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const STATUS_RANK = { queued: 0, running: 1, cancelling: 2, succeeded: 3, failed: 3, cancelled: 3 };

export function isTransientError(error) {
  return error instanceof TypeError || error?.name === 'TimeoutError' || TRANSIENT_STATUSES.has(error?.status);
}

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function childAbort(parent, timeoutMs = 0) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent.reason);
  if (parent) parent.addEventListener('abort', onAbort, { once: true });
  const timer = timeoutMs > 0
    ? setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs)
    : null;
  return [controller, () => {
    clearTimeout(timer);
    if (parent) parent.removeEventListener('abort', onAbort);
  }];
}

async function readSse(body, signal, onEvent, onChunk) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let event = null;
  let data = [];
  let stop = false;
  const dispatch = () => {
    if (event === null && !data.length) return;
    const payload = data.length ? JSON.parse(data.join('\n')) : {};
    const name = event || 'message';
    event = null;
    data = [];
    if (onEvent(name, payload)) stop = true;
  };
  try {
    while (!stop && !signal?.aborted) {
      const { value, done } = await abortable(reader.read(), signal);
      if (done || signal?.aborted) break;
      onChunk?.();
      buffer += value;
      let index;
      while (!stop && !signal?.aborted && (index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line === '') dispatch();
        else if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (!stop && !signal?.aborted) dispatch();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export class ComputeClient {
  #fetch;
  #token;
  #clientId;
  #watchers = new Map();

  constructor({ baseUrl, token = '', clientId = '', fetch = globalThis.fetch?.bind(globalThis) } = {}) {
    if (typeof fetch !== 'function') throw new Error('createComputeClient needs a fetch implementation');
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.#token = token || '';
    this.#clientId = typeof clientId === 'string' ? clientId : '';
    this.#fetch = fetch;
  }

  get token() {
    return this.#token;
  }

  get clientId() {
    return this.#clientId;
  }

  /** Capability probe. Includes tools and GPU details when the token is accepted. */
  async info({ signal } = {}) {
    return this.#json('GET', `${API}/info`, { signal });
  }

  async pair(code, { signal } = {}) {
    const session = await this.#json('POST', `${API}/pair`, {
      body: JSON.stringify({ code }), signal, headers: { 'Content-Type': 'application/json' },
    });
    this.#token = session.token;
    this.#clientId = typeof session.clientId === 'string' ? session.clientId : '';
    return session;
  }

  async disconnect() {
    try {
      const response = await this.#request('DELETE', `${API}/session`);
      if (!response.ok) throw await this.#error(response);
    } finally {
      this.#token = '';
      this.#clientId = '';
    }
  }

  async jobs({ signal } = {}) {
    return this.#json('GET', `${API}/jobs`, { signal });
  }

  /** Submit a job: `files` maps multipart part names to Blobs. */
  async submit(spec, files, { signal, idempotencyKey = crypto.randomUUID() } = {}) {
    const body = new FormData();
    body.append('spec', new Blob([JSON.stringify(spec)], { type: 'application/json' }), 'spec.json');
    for (const [name, blob] of Object.entries(files)) {
      body.append(name, blob, blob.name || name);
    }
    const submit = () => this.#json('POST', `${API}/jobs`, { body, signal, headers: { 'Idempotency-Key': idempotencyKey } });
    try {
      return await submit();
    } catch (error) {
      if (signal?.aborted || error instanceof ComputeError) throw error;
      return submit();
    }
  }

  async job(id, { signal } = {}) {
    return this.#json('GET', `${API}/jobs/${encodeURIComponent(id)}`, { signal });
  }

  async cancel(id, { signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    if (signal?.aborted) throw signal.reason;
    const [reqAbort, cleanup] = childAbort(signal, timeoutMs);
    let job;
    try {
      job = await abortable(
        this.#json('POST', `${API}/jobs/${encodeURIComponent(id)}/cancel`, { signal: reqAbort.signal }),
        reqAbort.signal,
      );
    } finally {
      cleanup();
    }
    const watchers = this.#watchers.get(id);
    if (watchers && job && typeof job === 'object') {
      for (const notify of watchers) notify(job);
    }
    return job;
  }

  async remove(id, { signal } = {}) {
    const response = await this.#request('DELETE', `${API}/jobs/${encodeURIComponent(id)}`, { signal });
    if (!response.ok && response.status !== 404) throw await this.#error(response);
  }

  /**
   * Bytes of one named output as a Blob. A project job's output names are
   * project-relative paths with `/`; the name travels percent-encoded as one
   * path segment, so `.` and `..` components reach the server unnormalised.
   */
  async output(id, name, { signal } = {}) {
    const response = await this.#request('GET', `${API}/jobs/${encodeURIComponent(id)}/outputs/${encodeURIComponent(name)}`, { signal });
    if (!response.ok) throw await this.#error(response);
    return response.blob();
  }

  /** Projects of the single owner, newest first: `{ projects: [...] }`. */
  async projects({ signal } = {}) {
    return this.#json('GET', `${API}/projects`, { signal });
  }

  async createProject(name, { signal } = {}) {
    return this.#json('POST', `${API}/projects`, {
      body: JSON.stringify({ name }), signal, headers: { 'Content-Type': 'application/json' },
    });
  }

  /** One project with its jobs in creation order. */
  async project(id, { signal } = {}) {
    return this.#json('GET', `${API}/projects/${encodeURIComponent(id)}`, { signal });
  }

  async removeProject(id, { signal } = {}) {
    const response = await this.#request('DELETE', `${API}/projects/${encodeURIComponent(id)}`, { signal });
    if (!response.ok && response.status !== 404) throw await this.#error(response);
  }

  /** The server's data roots: `{ roots: [{ id, label }] }`. */
  async roots({ signal } = {}) {
    return this.#json('GET', `${API}/roots`, { signal });
  }

  /** One page of a directory in a data root; pass the previous page's `next` as `cursor`. */
  async entries(root, path = '', cursor = null, { signal } = {}) {
    const query = new URLSearchParams({ path });
    if (cursor) query.set('cursor', cursor);
    return this.#json('GET', `${API}/roots/${encodeURIComponent(root)}/entries?${query}`, { signal });
  }

  /** PACS search (`POST /api/v1/dicom/searches`). */
  async dicomSearch(spec, { signal, idempotencyKey = crypto.randomUUID() } = {}) {
    return this.#json('POST', `${API}/dicom/searches`, {
      body: JSON.stringify(spec),
      signal,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    });
  }

  async dicomDeleteSearch(id, { signal } = {}) {
    return this.#json('DELETE', `${API}/dicom/searches/${encodeURIComponent(id)}`, { signal });
  }

  /** PACS retrieval (`POST /api/v1/dicom/retrievals`). */
  async dicomRetrieve(spec, { signal, idempotencyKey = crypto.randomUUID() } = {}) {
    return this.#json('POST', `${API}/dicom/retrievals`, {
      body: JSON.stringify(spec),
      signal,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    });
  }

  async dicomRetrieval(id, { signal } = {}) {
    return this.#json('GET', `${API}/dicom/retrievals/${encodeURIComponent(id)}`, { signal });
  }

  async dicomDeleteRetrieval(id, { signal } = {}) {
    return this.#json('DELETE', `${API}/dicom/retrievals/${encodeURIComponent(id)}`, { signal });
  }

  async dicomInstance(retrievalId, objectId, { signal } = {}) {
    const response = await this.#request(
      'GET',
      `${API}/dicom/retrievals/${encodeURIComponent(retrievalId)}/instances/${encodeURIComponent(objectId)}`,
      { signal },
    );
    if (!response.ok) throw await this.#error(response);
    return response.blob();
  }

  /** Reserve export slots and UIDs (`POST /api/v1/dicom/exports`). */
  async dicomCreateExport(spec, { signal, idempotencyKey = crypto.randomUUID() } = {}) {
    return this.#json('POST', `${API}/dicom/exports`, {
      body: JSON.stringify(spec),
      signal,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    });
  }

  /** Upload serialized `application/dicom` bytes to a reserved export slot. */
  async dicomUploadExportObject(exportId, slot, bytes, { signal } = {}) {
    return this.#json('POST', `${API}/dicom/exports/${encodeURIComponent(exportId)}/objects/${encodeURIComponent(slot)}`, {
      body: bytes,
      signal,
      headers: { 'Content-Type': 'application/dicom' },
    });
  }

  async dicomSealExport(exportId, { signal } = {}) {
    return this.#json('POST', `${API}/dicom/exports/${encodeURIComponent(exportId)}/seal`, { signal });
  }

  async dicomDeleteExport(exportId, { signal } = {}) {
    return this.#json('DELETE', `${API}/dicom/exports/${encodeURIComponent(exportId)}`, { signal });
  }

  /** Start or recover a delivery transfer (`POST /api/v1/dicom/transfers`). */
  async dicomCreateTransfer(spec, { signal, idempotencyKey = crypto.randomUUID() } = {}) {
    return this.#json('POST', `${API}/dicom/transfers`, {
      body: JSON.stringify(spec),
      signal,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    });
  }

  async dicomTransfer(id, { signal } = {}) {
    return this.#json('GET', `${API}/dicom/transfers/${encodeURIComponent(id)}`, { signal });
  }

  async dicomCancelTransfer(id, { signal } = {}) {
    return this.#json('POST', `${API}/dicom/transfers/${encodeURIComponent(id)}/cancel`, { signal });
  }

  async dicomRetryTransfer(id, { signal, idempotencyKey = crypto.randomUUID() } = {}) {
    return this.#json('POST', `${API}/dicom/transfers/${encodeURIComponent(id)}/retry`, {
      signal,
      headers: { 'Idempotency-Key': idempotencyKey },
    });
  }

  /**
   * Watch a PACS transfer until it reaches a terminal or paused state. Streams
   * SSE from `/api/v1/dicom/transfers/{id}/events` and falls back to polling.
   */
  async dicomWatchTransfer(id, handlers = {}, { signal } = {}) {
    let done = null;
    try {
      done = await this.#streamTransfer(id, handlers, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof ComputeError && error.status) throw error;
    }
    // Events omit identifiers and verification evidence. A retry may already
    // have started by the time the authoritative snapshot arrives.
    return this.#pollTransfer(id, handlers, signal, done?.sequence);
  }

  async #streamTransfer(id, handlers, signal) {
    const response = await this.#request('GET', `${API}/dicom/transfers/${encodeURIComponent(id)}/events`, {
      signal,
      headers: { Accept: 'text/event-stream' },
    });
    if (!response.ok) throw await this.#error(response);
    if (!response.body) throw new Error('streaming responses are not supported');
    let done = null;
    await readSse(response.body, signal, (name, payload) => {
      if (name === 'state') handlers.onState?.(payload);
      else if (name === 'done') {
        done = payload;
        return true;
      }
      return false;
    });
    return done;
  }

  async #pollTransfer(id, handlers, signal, lastSequence = -1) {
    let failures = 0;
    const terminal = new Set(['ready', 'paused', 'accepted', 'partial', 'cancelled', 'failed', 'unknown']);
    while (true) {
      signal?.throwIfAborted();
      let snapshot;
      try {
        snapshot = await this.dicomTransfer(id, { signal });
        failures = 0;
      } catch (error) {
        const transient = error instanceof TypeError || TRANSIENT_STATUSES.has(error?.status);
        if (signal?.aborted || !transient || ++failures > 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 200 * failures));
        continue;
      }
      if (snapshot.sequence !== lastSequence) {
        lastSequence = snapshot.sequence;
        handlers.onState?.(snapshot);
      }
      if (terminal.has(snapshot.state)) return snapshot;
      await new Promise((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, POLL_INTERVAL_MS);
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
  }

  /**
   * Follow a job until it finishes. Streams Server-Sent Events over fetch so the
   * bearer token stays in a header, runs an independent `GET /api/v1/jobs/{id}`
   * check on a fixed schedule (and immediately after `cancel()`), and continues
   * polling across brief server restarts if the stream ends, fails or goes silent.
   * Resolves with the final job object.
   */
  async watch(id, handlers = {}, {
    signal,
    streamIdleMs = STREAM_IDLE_MS,
    streamCheckMs = STREAM_CHECK_MS,
    pollIntervalMs = POLL_INTERVAL_MS,
    pollRetryMs = POLL_RETRY_MS,
    pollBackoffMs = POLL_BACKOFF_MS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
  } = {}) {
    if (signal?.aborted) throw signal.reason;
    const watchAbort = new AbortController();
    const state = { status: null, position: null, progress: null, stage: null, checkProgress: null };
    let settled = false;
    let terminal = null;
    let fatalError = null;
    let streamActive = true;
    let streamVersion = 0;
    let checkAbort = null;
    let wakeWait = null;
    let immediateCheck = false;

    const done = () => settled || watchAbort.signal.aborted;
    const finish = (job, error = null) => {
      if (settled) return;
      settled = true;
      terminal = job;
      fatalError = error;
      watchAbort.abort();
    };
    const callbackError = error => new Error(error instanceof Error ? error.message : String(error), { cause: error });
    const invoke = (fn, event) => {
      if (done() || !fn) return;
      try {
        const result = fn(event);
        if (typeof result?.then === 'function') result.then(null, error => finish(null, callbackError(error)));
      } catch (error) {
        finish(null, callbackError(error));
      }
    };
    const wake = (interrupt = false) => {
      immediateCheck = true;
      if (interrupt) checkAbort?.abort(new DOMException('Interrupted', 'AbortError'));
      wakeWait?.();
    };
    const waitForCheck = ms => {
      if (immediateCheck) {
        immediateCheck = false;
        return Promise.resolve();
      }
      return new Promise(resolve => {
        const stop = () => {
          clearTimeout(timer);
          watchAbort.signal.removeEventListener('abort', stop);
          if (wakeWait === stop) wakeWait = null;
          resolve();
        };
        wakeWait = stop;
        const timer = setTimeout(stop, ms);
        watchAbort.signal.addEventListener('abort', stop, { once: true });
      });
    };
    const deliverStatus = (event, fromStream = false) => {
      if (done() || !event?.status) return;
      const rank = STATUS_RANK[event.status] ?? -1;
      const currentRank = state.status !== null ? (STATUS_RANK[state.status] ?? -1) : -1;
      if (rank < currentRank) return;
      const position = event.position ?? 0;
      if (event.status === state.status && position === state.position) return;
      if (fromStream) streamVersion += 1;
      state.status = event.status;
      state.position = position;
      invoke(handlers.onStatus, { status: event.status, position });
    };
    const deliverProgress = (event, fromStream = false) => {
      if (done() || !event || (STATUS_RANK[state.status] ?? -1) >= STATUS_RANK.cancelling) return;
      if (fromStream && state.checkProgress !== null) {
        if (event.fraction <= state.checkProgress) return;
        state.checkProgress = null;
      }
      if (!fromStream && state.progress !== null && event.fraction < state.progress) return;
      if (event.fraction === state.progress && event.stage === state.stage) return;
      if (fromStream) streamVersion += 1;
      else state.checkProgress = event.fraction;
      state.progress = event.fraction;
      state.stage = event.stage;
      invoke(handlers.onProgress, event);
    };
    const applySnapshot = (job, sentVersion) => {
      if (done() || !job || typeof job !== 'object') return;
      if (TERMINAL_JOB_STATUSES.has(job.status)) return finish(job);
      if (sentVersion !== null && streamVersion !== sentVersion) return;
      if (job.status) deliverStatus({ status: job.status, position: job.position ?? 0 });
      if (job.progress !== null && job.progress !== undefined) deliverProgress({ fraction: job.progress, stage: job.stage });
    };

    const onCallerAbort = () => finish(null, signal.reason);
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    let watchers = this.#watchers.get(id);
    if (!watchers) this.#watchers.set(id, watchers = new Set());
    const onCancel = job => {
      if (done() || !job || typeof job !== 'object') return;
      if (TERMINAL_JOB_STATUSES.has(job.status)) return finish(job);
      if (job.status === 'cancelling') {
        deliverStatus({ status: 'cancelling', position: job.position ?? 0 });
        if (!done()) wake(true);
      }
    };
    watchers.add(onCancel);

    const runStream = async () => {
      const [streamAbort, unlink] = childAbort(watchAbort.signal);
      let idleTimer = null;
      let idle = false;
      const resetIdle = () => {
        clearTimeout(idleTimer);
        if (done() || streamAbort.signal.aborted) return;
        idleTimer = setTimeout(() => {
          idle = true;
          streamAbort.abort(new DOMException('Stream idle', 'TimeoutError'));
        }, streamIdleMs);
      };
      try {
        resetIdle();
        const response = await abortable(
          this.#request('GET', `${API}/jobs/${encodeURIComponent(id)}/events`, {
            signal: streamAbort.signal,
            headers: { Accept: 'text/event-stream' },
          }),
          streamAbort.signal,
        );
        if (done()) return;
        if (!response.ok) throw await this.#error(response, streamAbort.signal);
        if (!response.body) throw new Error('streaming responses are not supported');
        await readSse(response.body, streamAbort.signal, (name, payload) => {
          if (name === 'status') {
            deliverStatus(payload, true);
            if (payload.status === 'cancelling' && !done()) wake();
          } else if (name === 'progress') deliverProgress(payload, true);
          else if (name === 'log') invoke(handlers.onLog, payload);
          else if (name === 'done') finish(payload);
          return done();
        }, resetIdle);
      } catch (error) {
        if (done()) return;
        if (idle) invoke(handlers.onLog, { line: 'Event stream stalled; polling instead.', level: 'warning' });
        else if (error instanceof ComputeError && error.status && !isTransientError(error)) return finish(null, error);
        else invoke(handlers.onLog, { line: `Event stream unavailable (${error.message}); polling instead.`, level: 'warning' });
      } finally {
        clearTimeout(idleTimer);
        unlink();
        if (!done()) {
          streamActive = false;
          wake();
        }
      }
    };

    const runChecks = async () => {
      let downSince = null;
      let backoff = pollBackoffMs;
      let nextDelay = streamCheckMs;
      while (!done()) {
        if (nextDelay > 0) await waitForCheck(nextDelay);
        if (done()) return;
        immediateCheck = false;
        const sentVersion = streamVersion;
        const [reqAbort, cleanup] = childAbort(watchAbort.signal, requestTimeoutMs);
        checkAbort = reqAbort;
        let job;
        try {
          job = await abortable(this.job(id, { signal: reqAbort.signal }), reqAbort.signal);
        } catch (error) {
          if (done()) return;
          if (immediateCheck && reqAbort.signal.aborted && error?.name === 'AbortError') {
            nextDelay = 0;
            continue;
          }
          if (!isTransientError(error)) return finish(null, error);
          if (downSince === null) {
            downSince = Date.now();
            invoke(handlers.onLog, { line: `Lost contact with compute server (${error.message}); retrying…`, level: 'warning' });
          }
          const remaining = pollRetryMs - (Date.now() - downSince);
          if (remaining <= 0) return finish(null, error);
          nextDelay = Math.min(backoff, remaining);
          backoff = Math.min(backoff * 2, 3000);
          continue;
        } finally {
          cleanup();
          if (checkAbort === reqAbort) checkAbort = null;
        }
        if (done()) return;
        if (downSince !== null) {
          downSince = null;
          backoff = pollBackoffMs;
          invoke(handlers.onLog, { line: 'Reconnected to compute server.', level: 'info' });
        }
        applySnapshot(job, sentVersion);
        nextDelay = immediateCheck ? 0 : ((!streamActive || state.status === 'cancelling') ? pollIntervalMs : streamCheckMs);
      }
    };

    try {
      await Promise.allSettled([runStream(), runChecks()]);
      if (fatalError) throw fatalError;
      if (!terminal) throw new Error('Job watch ended without a final status');
      if (terminal.status === 'failed') {
        throw new ComputeError(terminal.error?.code || 'tool-failed', terminal.error?.message || 'The job failed', { job: terminal });
      }
      if (terminal.status === 'cancelled') throw new ComputeError('cancelled', 'The job was cancelled', { job: terminal });
      return terminal;
    } finally {
      watchAbort.abort();
      signal?.removeEventListener('abort', onCallerAbort);
      watchers.delete(onCancel);
      if (watchers.size === 0) this.#watchers.delete(id);
    }
  }

  async #json(method, path, options) {
    const response = await this.#request(method, path, options);
    if (!response.ok) throw await this.#error(response, options?.signal);
    return abortable(response.json(), options?.signal);
  }

  async #request(method, path, { body, signal, headers = {} } = {}) {
    const init = { method, signal, headers: { ...headers }, cache: 'no-store', credentials: 'omit', redirect: 'error' };
    if (this.#token) init.headers.Authorization = `Bearer ${this.#token}`;
    if (body) init.body = body;
    return this.#fetch(this.baseUrl + path, init);
  }

  async #error(response, signal) {
    let payload = null;
    try {
      payload = await abortable(response.json(), signal);
    } catch (error) {
      if (signal?.aborted) {
        response.body?.cancel?.().catch(() => {});
        throw error;
      }
      payload = null;
    }
    const code = payload?.error?.code || (response.status === 401 ? 'unauthorized' : `http-${response.status}`);
    const message = payload?.error?.message || `${response.status} ${response.statusText}`.trim();
    return new ComputeError(code, message, { status: response.status });
  }
}

/** True only when the authenticated server explicitly reports pairing mode and PACS nodes. */
export function hasDicomCapability(info) {
  return info?.ownership === 'pairing' && Array.isArray(info?.dicom?.nodes) && info.dicom.nodes.length > 0;
}

export function createComputeClient(options) {
  return new ComputeClient(options);
}

export { ComputeError, describeConnectionError, normalizeBaseUrl };
