// Browser client for the Neurodesk remote compute protocol v1.
// See docs/architecture/remote-compute-protocol.md for the contract.
import { ComputeError, describeConnectionError, normalizeBaseUrl } from './errors.js';

const API = '/api/v1';
const POLL_INTERVAL_MS = 1500;
const POLL_RETRY_MS = 30000;
const POLL_BACKOFF_MS = 500;
const STREAM_IDLE_MS = 45000;
const STREAM_CHECK_MS = 30000;
const TERMINAL_JOB_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

function isTransientError(error) {
  return error instanceof TypeError || TRANSIENT_STATUSES.has(error?.status);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export class ComputeClient {
  #fetch;
  #token;
  #watchers = new Map();

  constructor({ baseUrl, token = '', fetch = globalThis.fetch?.bind(globalThis) } = {}) {
    if (typeof fetch !== 'function') throw new Error('createComputeClient needs a fetch implementation');
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.#token = token || '';
    this.#fetch = fetch;
  }

  get token() {
    return this.#token;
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
    return session;
  }

  async disconnect() {
    try {
      const response = await this.#request('DELETE', `${API}/session`);
      if (!response.ok) throw await this.#error(response);
    } finally {
      this.#token = '';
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

  async cancel(id, { signal } = {}) {
    const job = await this.#json('POST', `${API}/jobs/${encodeURIComponent(id)}/cancel`, { signal });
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
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let event = null;
    let data = [];
    const dispatch = () => {
      if (event === null && !data.length) return null;
      const payload = data.length ? JSON.parse(data.join('\n')) : {};
      const name = event || 'message';
      event = null;
      data = [];
      if (name === 'state') handlers.onState?.(payload);
      else if (name === 'done') return payload;
      return null;
    };
    while (true) {
      const { value, done: finished } = await reader.read();
      if (finished) break;
      buffer += value;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line === '') {
          const result = dispatch();
          if (result) {
            await reader.cancel().catch(() => {});
            return result;
          }
        } else if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    return dispatch();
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
        const transient = error instanceof TypeError || [408, 429, 500, 502, 503, 504].includes(error.status);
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
   * bearer token stays in a header, checks `GET /api/v1/jobs/{id}` when a stream
   * stalls or goes silent without job news, and falls back to polling (with
   * bounded retries across brief server restarts) when the stream cannot be read.
   * Resolves with the final job object.
   */
  async watch(
    id,
    handlers = {},
    {
      signal,
      streamIdleMs = STREAM_IDLE_MS,
      streamCheckMs = STREAM_CHECK_MS,
      pollIntervalMs = POLL_INTERVAL_MS,
      pollRetryMs = POLL_RETRY_MS,
      pollBackoffMs = POLL_BACKOFF_MS,
    } = {},
  ) {
    const tracker = this.#createTracker(handlers);
    let watchers = this.#watchers.get(id);
    if (!watchers) {
      watchers = new Set();
      this.#watchers.set(id, watchers);
    }
    const onCancel = job => {
      tracker.applySnapshot(job);
      tracker.onCancelUpdate?.(job);
    };
    watchers.add(onCancel);
    try {
      let done = null;
      try {
        done = await this.#stream(id, tracker, signal, { streamIdleMs, streamCheckMs, pollIntervalMs });
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof ComputeError && error.status) throw error;
        tracker.deliverLog({ line: `Event stream unavailable (${error.message}); polling instead.`, level: 'warning' });
      }
      if (!done) done = tracker.terminal || await this.#poll(id, tracker, signal, { pollIntervalMs, pollRetryMs, pollBackoffMs });
      if (done.status === 'failed') {
        throw new ComputeError(done.error?.code || 'tool-failed', done.error?.message || 'The job failed', { job: done });
      }
      if (done.status === 'cancelled') throw new ComputeError('cancelled', 'The job was cancelled', { job: done });
      return done;
    } finally {
      watchers.delete(onCancel);
      if (watchers.size === 0) this.#watchers.delete(id);
    }
  }

  #createTracker(handlers) {
    const tracker = {
      settled: false,
      terminal: null,
      lastStatus: null,
      lastPosition: null,
      lastProgress: null,
      lastStage: null,
      onCancelUpdate: null,
      deliverStatus(event) {
        if (tracker.settled || !event) return;
        if (tracker.lastStatus === 'cancelling' && (event.status === 'queued' || event.status === 'running')) return;
        tracker.lastStatus = event.status;
        tracker.lastPosition = event.position;
        handlers.onStatus?.(event);
      },
      deliverProgress(event) {
        if (tracker.settled || !event) return;
        tracker.lastProgress = event.fraction;
        tracker.lastStage = event.stage;
        handlers.onProgress?.(event);
      },
      deliverLog(event) {
        if (tracker.settled || !event) return;
        handlers.onLog?.(event);
      },
      finish(job) {
        if (tracker.settled) return tracker.terminal;
        tracker.settled = true;
        tracker.terminal = job;
        return job;
      },
      applySnapshot(job) {
        if (!job || typeof job !== 'object') return null;
        if (tracker.settled) return tracker.terminal;
        if (TERMINAL_JOB_STATUSES.has(job.status)) return tracker.finish(job);
        if (job.status && (job.status !== tracker.lastStatus || job.position !== tracker.lastPosition)) {
          tracker.deliverStatus({ status: job.status, position: job.position ?? 0 });
        }
        if (job.progress !== null && job.progress !== undefined
          && (job.progress !== tracker.lastProgress || job.stage !== tracker.lastStage)) {
          tracker.deliverProgress({ fraction: job.progress, stage: job.stage });
        }
        return null;
      },
    };
    return tracker;
  }

  async #stream(id, tracker, signal, { streamIdleMs, streamCheckMs, pollIntervalMs }) {
    const streamAbort = new AbortController();
    const onAbort = () => streamAbort.abort(signal.reason);
    if (signal?.aborted) throw signal.reason;
    signal?.addEventListener('abort', onAbort, { once: true });

    let reader = null;
    let idleTimer = null;
    let checkTimer = null;
    let stopReason = null;
    let fatalError = null;
    let checking = false;

    const stopStream = reason => {
      if (!stopReason) stopReason = reason;
      if (!streamAbort.signal.aborted) streamAbort.abort();
    };
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => stopStream('idle'), streamIdleMs);
    };
    const scheduleCheck = (delay = streamCheckMs) => {
      clearTimeout(checkTimer);
      if (tracker.settled || streamAbort.signal.aborted) return;
      checkTimer = setTimeout(async () => {
        if (checking || tracker.settled || streamAbort.signal.aborted) return;
        checking = true;
        try {
          const job = await this.job(id, { signal: streamAbort.signal });
          if (tracker.applySnapshot(job)) {
            stopStream('terminal');
            return;
          }
          scheduleCheck(tracker.lastStatus === 'cancelling' ? pollIntervalMs : streamCheckMs);
        } catch (error) {
          if (streamAbort.signal.aborted || signal?.aborted) return;
          if (error instanceof ComputeError && error.status && !isTransientError(error)) {
            fatalError = error;
            stopStream('error');
            return;
          }
          scheduleCheck(tracker.lastStatus === 'cancelling' ? pollIntervalMs : streamCheckMs);
        } finally {
          checking = false;
        }
      }, delay);
    };
    tracker.onCancelUpdate = job => {
      if (tracker.terminal) stopStream('terminal');
      else if (job.status === 'cancelling') scheduleCheck(pollIntervalMs);
    };

    try {
      resetIdle();
      const response = await this.#request('GET', `${API}/jobs/${encodeURIComponent(id)}/events`, {
        signal: streamAbort.signal,
        headers: { Accept: 'text/event-stream' },
      });
      if (!response.ok) throw await this.#error(response);
      if (!response.body) throw new Error('streaming responses are not supported');
      reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      scheduleCheck(streamCheckMs);
      let buffer = '';
      let event = null;
      let data = [];
      const dispatch = () => {
        if (event === null && !data.length) return null;
        const payload = data.length ? JSON.parse(data.join('\n')) : {};
        const name = event || 'message';
        event = null;
        data = [];
        if (tracker.settled) return tracker.terminal;
        const result = this.#deliver(name, payload, tracker);
        if (!result) scheduleCheck(tracker.lastStatus === 'cancelling' ? pollIntervalMs : streamCheckMs);
        return result;
      };
      while (true) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        if (tracker.settled) return tracker.terminal;
        resetIdle();
        buffer += value;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, '');
          buffer = buffer.slice(index + 1);
          if (line === '') {
            const result = dispatch();
            if (result) return result;
          } else if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
      }
      return dispatch();
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (tracker.terminal) return tracker.terminal;
      if (fatalError) throw fatalError;
      if (stopReason === 'idle') {
        tracker.deliverLog({ line: 'Event stream stalled; polling instead.', level: 'warning' });
        return null;
      }
      throw error;
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(checkTimer);
      signal?.removeEventListener('abort', onAbort);
      tracker.onCancelUpdate = null;
      await reader?.cancel().catch(() => {});
    }
  }

  #deliver(name, payload, tracker) {
    if (name === 'status') tracker.deliverStatus(payload);
    else if (name === 'progress') tracker.deliverProgress(payload);
    else if (name === 'log') tracker.deliverLog(payload);
    else if (name === 'done') return tracker.finish(payload);
    return null;
  }

  async #poll(id, tracker, signal, { pollIntervalMs, pollRetryMs, pollBackoffMs }) {
    let downSince = null;
    let backoff = pollBackoffMs;
    while (true) {
      signal?.throwIfAborted();
      if (tracker.terminal) return tracker.terminal;
      let job;
      try {
        job = await this.job(id, { signal });
      } catch (error) {
        if (signal?.aborted || !isTransientError(error)) throw error;
        if (downSince === null) {
          downSince = Date.now();
          tracker.deliverLog({ line: `Lost contact with compute server (${error.message}); retrying…`, level: 'warning' });
        }
        const remaining = pollRetryMs - (Date.now() - downSince);
        if (remaining <= 0) throw error;
        await sleep(Math.min(backoff, remaining), signal);
        backoff = Math.min(backoff * 2, 3000);
        continue;
      }
      if (downSince !== null) {
        downSince = null;
        backoff = pollBackoffMs;
        tracker.deliverLog({ line: 'Reconnected to compute server.', level: 'info' });
      }
      const done = tracker.applySnapshot(job);
      if (done) return done;
      await sleep(pollIntervalMs, signal);
    }
  }

  async #json(method, path, options) {
    const response = await this.#request(method, path, options);
    if (!response.ok) throw await this.#error(response);
    return response.json();
  }

  async #request(method, path, { body, signal, headers = {} } = {}) {
    const init = { method, signal, headers: { ...headers }, cache: 'no-store', credentials: 'omit', redirect: 'error' };
    if (this.#token) init.headers.Authorization = `Bearer ${this.#token}`;
    if (body) init.body = body;
    return this.#fetch(this.baseUrl + path, init);
  }

  async #error(response) {
    let payload = null;
    try {
      payload = await response.json();
    } catch {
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
