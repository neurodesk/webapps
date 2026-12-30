import { defineElement, upgradeProperties } from './define.js';
import { createComputeClient, describeConnectionError, normalizeBaseUrl } from '../compute/client.js';
import { PAIRING_CODE_REJECTED } from '../compute/errors.js';
import { bindInfoTooltips, renderInfoIcon } from '../ui/bindInfoTooltips.js';

let nextId = 0;

const SETUP = 'Download and set up compute server';
const IDLE_MESSAGES = {
  jobs: 'Not connected. Processing runs on the compute server you name here.',
  gateway: 'Not connected. Start a PACS gateway, then enter its address and pairing code.',
};
const JOBS_HINT = 'Keep this tab open and save results: finished jobs are deleted after 1 hour by default. ';
const JOBS_HELP = 'The server ties your jobs to this tab. If you close the tab or disconnect, you lose access to them, '
  + 'even to a job that is still running, and pairing again does not bring them back. '
  + 'The Standalone dialog shows how to make the server keep finished jobs longer.';

/** Whether `info` describes a real non-cluster server started explicitly with `--cpu`. */
function isCpuOnly(info) {
  return Boolean(info?.cpu) && !info.simulated && info.runner !== 'slurm';
}

/** The GPU of the jobs: the tool's own, which older servers do not tell apart from the server's. */
function jobGpu(info, tool) {
  return tool?.gpu ?? info.gpu;
}

function describeGpu(info, tool) {
  const gpu = jobGpu(info, tool);
  // Older servers do not say `gpuOptional`, so their GPU is shown for every tool.
  const unused = tool?.gpuRequired === false && tool.gpuOptional === false;
  if (gpu?.available && !unused) return gpu.name || 'GPU available';
  if (info.runner === 'slurm') return '';
  if (isCpuOnly(info)) {
    return tool?.gpuRequired === false && !tool.gpuOptional ? 'no GPU needed' : 'CPU';
  }
  const missing = gpu?.name ? `cannot use ${gpu.name}` : 'no GPU visible';
  if (tool?.gpuOptional) return `${missing}, runs on the CPU`;
  return tool?.gpuRequired === false ? 'no GPU needed' : missing;
}

/** Paired credentials live in tab session storage and are cleared on disconnect. */
export function defineComputeConnection(view = globalThis.window) {
  return defineElement('nd-compute-connection', window => class extends window.HTMLElement {
    static observedAttributes = ['disabled'];
    #address;
    #token;
    #connect;
    #disconnect;
    #message;
    #startupMessage;
    #jobsHint;
    #setup;
    #jobs = true;
    #setupSteps = '';
    #client = null;
    #info = null;
    #ownerId = '';
    #state = 'idle';
    #controller = null;
    #detectController = null;
    #detectGeneration = 0;
    #userTouched = false;
    #connectionStarted = false;
    #restoredAddress = false;
    #createClient = createComputeClient;
    #autodetect = true;
    #fetch = null;
    #beforeDisconnect = null;

    connectedCallback() {
      upgradeProperties(this, ['disabled']);
      this.#initialize();
      this.#address.addEventListener('input', this.#onUserInput);
      this.#address.addEventListener('change', this.#onUserInput);
      this.#token.addEventListener('input', this.#onUserInput);
      this.#token.addEventListener('change', this.#onUserInput);
      this.#connect.addEventListener('click', this.#onConnect);
      this.#disconnect.addEventListener('click', this.#onDisconnect);
      this.#setup.addEventListener('click', this.#onSetup);
      bindInfoTooltips(this);
      this.#restore();
    }

    disconnectedCallback() {
      this.#address?.removeEventListener('input', this.#onUserInput);
      this.#address?.removeEventListener('change', this.#onUserInput);
      this.#token?.removeEventListener('input', this.#onUserInput);
      this.#token?.removeEventListener('change', this.#onUserInput);
      this.#connect?.removeEventListener('click', this.#onConnect);
      this.#disconnect?.removeEventListener('click', this.#onDisconnect);
      this.#setup?.removeEventListener('click', this.#onSetup);
      this.#cancelDetect();
      this.#controller?.abort();
    }

    attributeChangedCallback() {
      if (this.#address) this.#sync();
    }

    configure({ createClient, autodetect, fetch, tool, jobs, setupSteps, beforeDisconnect } = {}) {
      if (tool !== undefined) this.setAttribute('tool', tool);
      if (createClient) this.#createClient = createClient;
      if (autodetect !== undefined) this.#autodetect = Boolean(autodetect);
      if (fetch) this.#fetch = fetch;
      const previousIdle = this.#idleMessage();
      if (jobs !== undefined) this.#jobs = Boolean(jobs);
      if (setupSteps !== undefined) this.#setupSteps = typeof setupSteps === 'string' ? setupSteps : '';
      if (beforeDisconnect !== undefined) this.#beforeDisconnect = typeof beforeDisconnect === 'function' ? beforeDisconnect : null;
      if (this.#address) {
        if (jobs !== undefined && this.#state === 'idle' && this.#message.className === 'nd-message' && this.#message.textContent === previousIdle) {
          this.#message.textContent = this.#idleMessage();
        }
        this.#sync();
      }
      return this;
    }

    get disabled() {
      return this.hasAttribute('disabled');
    }

    set disabled(value) {
      this.toggleAttribute('disabled', Boolean(value));
    }

    get state() {
      return this.#state;
    }

    get client() {
      return this.#state === 'connected' || this.#state === 'simulated' ? this.#client : null;
    }

    get info() {
      return this.#info;
    }

    get ownerId() {
      return this.#state === 'connected' || this.#state === 'simulated' ? this.#ownerId : '';
    }

    get address() {
      this.#initialize();
      return this.#address.value;
    }

    set address(value) {
      this.#initialize();
      this.#userTouched = true;
      this.#cancelDetect();
      this.#address.value = value ?? '';
    }

    get token() {
      this.#initialize();
      return this.#token.value;
    }

    set token(value) {
      this.#initialize();
      this.#userTouched = true;
      this.#cancelDetect();
      this.#token.value = value ?? '';
    }

    get addressInput() {
      this.#initialize();
      return this.#address;
    }

    get tokenInput() {
      this.#initialize();
      return this.#token;
    }

    get message() {
      this.#initialize();
      return this.#message;
    }

    #cancelDetect() {
      this.#detectGeneration += 1;
      this.#detectController?.abort();
      this.#detectController = null;
    }

    #canAdoptDetected() {
      return this.#autodetect
        && this.isConnected
        && this.#state === 'idle'
        && !this.#userTouched
        && !this.#connectionStarted
        && !this.#restoredAddress
        && !this.#address?.value
        && !this.#token?.value;
    }

    /** Probe the page's own origin; adopt it when a compute server answers. */
    async detect() {
      this.#initialize();
      if (!this.#canAdoptDetected()) return false;
      const origin = this.ownerDocument.defaultView?.location?.origin;
      if (!origin || !/^https?:/.test(origin)) return false;
      this.#cancelDetect();
      const generation = this.#detectGeneration;
      const controller = new AbortController();
      this.#detectController = controller;
      try {
        const client = this.#createClient({ baseUrl: origin, fetch: this.#fetch || undefined });
        const info = await client.info({ signal: controller.signal });
        if (controller.signal.aborted || generation !== this.#detectGeneration || !this.#canAdoptDetected()) return false;
        if (info?.service !== 'neurodesk-compute') return false;
        this.#address.value = origin;
        this.#persist();
        this.#sync();
        this.#show('info', `This page is served by a compute server at ${new URL(origin).host}. Enter its pairing code to connect.`);
        return true;
      } catch {
        return false;
      } finally {
        if (this.#detectController === controller) this.#detectController = null;
      }
    }

    async connect() {
      this.#initialize();
      this.#connectionStarted = true;
      this.#cancelDetect();
      this.#controller?.abort();
      const controller = new AbortController();
      this.#controller = controller;
      let baseUrl = '';
      try {
        baseUrl = normalizeBaseUrl(this.#address.value);
      } catch (error) {
        this.#set('error', describeConnectionError(error).message);
        return null;
      }
      this.#address.value = baseUrl;
      this.#set('connecting', `Connecting to ${new URL(baseUrl).host}…`);
      const pairingCode = this.#token.value.trim();
      const savedToken = this.#session(baseUrl);
      const savedOwner = savedToken ? this.#sessionOwner(baseUrl) : '';
      const client = this.#createClient({ baseUrl, token: savedToken, clientId: savedOwner, fetch: this.#fetch || undefined });
      try {
        let ownerId = savedOwner;
        if (!savedToken) {
          const paired = await client.pair(pairingCode, { signal: controller.signal });
          ownerId = typeof paired?.clientId === 'string'
            ? paired.clientId
            : (typeof client.clientId === 'string' ? client.clientId : '');
          this.#session(baseUrl, client.token);
          this.#sessionOwner(baseUrl, ownerId);
          this.#token.value = '';
        }
        const info = await client.info({ signal: controller.signal });
        if (controller.signal.aborted) return null;
        if (info?.service !== 'neurodesk-compute') throw new Error(`${baseUrl} is not a Neurodesk compute server`);
        if (!Array.isArray(info.tools)) {
          this.#session(baseUrl, '');
          this.#sessionOwner(baseUrl, '');
          this.#set('error', this.#pairingProblem(pairingCode, savedToken));
          return null;
        }
        this.#token.value = '';
        this.#session(baseUrl, client.token);
        if (ownerId) this.#sessionOwner(baseUrl, ownerId);
        this.#client = client;
        this.#info = info;
        this.#ownerId = info.ownership === 'pairing' ? ownerId : '';
        this.#persist();
        this.#set(this.#jobs && info.simulated ? 'simulated' : 'connected', this.#describe(info));
        return client;
      } catch (error) {
        if (controller.signal.aborted) return null;
        if (error.status === 401) {
          this.#session(baseUrl, '');
          this.#sessionOwner(baseUrl, '');
          this.#set('error', this.#pairingProblem(pairingCode, savedToken));
          return null;
        }
        const pageOrigin = this.ownerDocument.defaultView?.location?.origin || '';
        const isDesktopOffline = Boolean(this.ownerDocument.documentElement?.hasAttribute('data-neurodesk-offline'));
        const setupSteps = this.#setup.hidden ? this.#setupSteps : SETUP;
        this.#set('error', describeConnectionError(error, { pageOrigin, baseUrl, isDesktopOffline, setupSteps }).message);
        return null;
      }
    }

    async disconnect() {
      if (this.#beforeDisconnect) {
        const allow = await this.#beforeDisconnect();
        if (allow === false) return false;
      }
      this.#cancelDetect();
      this.#controller?.abort();
      const client = this.#client;
      if (client) {
        this.#session(client.baseUrl, '');
        this.#sessionOwner(client.baseUrl, '');
      }
      this.#token.value = '';
      this.#persist();
      this.#client = null;
      this.#info = null;
      this.#ownerId = '';
      this.#set('idle', this.#idleMessage());
      try {
        await client?.disconnect();
      } catch (error) {
        this.#show('warning', `Local credentials cleared. Server session revocation failed: ${error.message}`);
      }
    }

    /** Clears stored and in-memory session state when the server rejects a previously paired token. */
    invalidateSession(message = 'This pairing is no longer valid. Enter the pairing code to connect again.') {
      this.#cancelDetect();
      this.#controller?.abort();
      const rawUrl = this.#client?.baseUrl || this.#address?.value;
      if (rawUrl) {
        let baseUrl = rawUrl;
        try { baseUrl = normalizeBaseUrl(rawUrl); } catch { /* keep raw key if unnormalizable */ }
        this.#session(baseUrl, '');
        this.#sessionOwner(baseUrl, '');
      }
      this.#token.value = '';
      this.#client = null;
      this.#info = null;
      this.#ownerId = '';
      this.#set('error', message);
    }

    setDisabled(value) {
      this.disabled = value;
    }

    #pairingProblem(pairingCode, savedToken) {
      if (savedToken) return 'This tab is no longer paired with the server. Enter the pairing code to connect again.';
      if (pairingCode) return PAIRING_CODE_REJECTED;
      return 'Enter the pairing code. The server prints it after “pair code:” when it starts.';
    }

    #tool(info) {
      if (!this.#jobs) return undefined;
      const selected = this.getAttribute('tool');
      return selected ? info?.tools?.find(item => item.id === selected) : info?.tools?.[0];
    }

    #idleMessage() {
      return this.#jobs ? IDLE_MESSAGES.jobs : IDLE_MESSAGES.gateway;
    }

    /** Whether the connected server runs on the processor on purpose (`--cpu`, not simulated or Slurm). */
    get cpuOnly() {
      return isCpuOnly(this.#info);
    }

    /** Whether the connected server lacks the GPU this app's jobs need. Slurm jobs get theirs from the cluster. */
    get missingGpu() {
      const info = this.#info;
      if (!info || info.simulated || info.runner === 'slurm' || this.cpuOnly) return false;
      const tool = this.#tool(info);
      return Boolean(tool?.gpuRequired) && !jobGpu(info, tool)?.available;
    }

    get startupWarning() {
      switch (this.#tool(this.#info)?.startupWarning) {
        case 'unconfirmed':
          return 'The Apptainer check timed out at startup. You can still try a job.';
        case 'low-space':
          return 'Apptainer reported low temporary space at startup. Check disk space before uploading.';
        case 'missing-image':
          return 'The Apptainer image was missing at startup. Check the server before uploading.';
        case 'failed':
          return 'Apptainer failed its startup check. Run neurodesk-compute doctor before uploading.';
        default:
          return '';
      }
    }

    #describe(info) {
      const selected = this.getAttribute('tool');
      const tool = this.#tool(info);
      const parts = [`Connected to ${new URL(this.#client.baseUrl).host}`];
      if (this.#jobs) {
        if (selected && !tool) parts.push(`${selected} unavailable`);
        if (tool) parts.push(`${tool.id} ${tool.version}`);
        parts.push([info.runner || 'unknown runner', describeGpu(info, tool)].filter(Boolean).join(', '));
      }
      const text = parts.join(' · ');
      if (this.#jobs && info.simulated) return `${text}. Simulated mode: results are placeholders, not scientific results.`;
      if (this.#jobs && this.cpuOnly && (tool?.gpuRequired || tool?.gpuOptional)) {
        return `${text}. Slower than a GPU.`;
      }
      if (this.missingGpu) return `${text}. These jobs normally need an NVIDIA GPU. Run ./neurodesk-compute doctor on the server to check it.`;
      return text;
    }

    #restore() {
      const location = this.ownerDocument.defaultView?.location;
      const storage = this.#storage();
      const key = this.getAttribute('storage-key') || 'nd-compute-connection';
      try {
        const saved = storage ? JSON.parse(storage.getItem(key) || 'null') : null;
        if (saved?.address) {
          this.#restoredAddress = true;
          this.#cancelDetect();
          this.#address.value = saved.address;
        }
        this.#persist();
      } catch {
        storage?.removeItem(key);
      }
      if (location?.search) {
        const params = new URLSearchParams(location.search);
        if (params.has('token')) {
          params.delete('token');
          const query = params.toString();
          this.ownerDocument.defaultView.history?.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
        }
      }
      if (!this.#address.value) void this.detect();
      else if (this.#session(this.#address.value)) {
        this.#show('info', this.#jobs
          ? 'A paired session is available in this tab. Connect to recover its jobs.'
          : 'A paired session is available in this tab. Select Connect to reconnect.');
      }
      this.#sync();
    }

    #session(baseUrl, token) {
      try {
        const storage = this.ownerDocument.defaultView.sessionStorage;
        const key = `${this.getAttribute('storage-key') || 'nd-compute-connection'}.session.${baseUrl}`;
        if (token === '') storage.removeItem(key);
        else if (token !== undefined) storage.setItem(key, token);
        return storage.getItem(key) || '';
      } catch {
        return '';
      }
    }

    #sessionOwner(baseUrl, ownerId) {
      try {
        const storage = this.ownerDocument.defaultView.sessionStorage;
        const key = `${this.getAttribute('storage-key') || 'nd-compute-connection'}.owner.${baseUrl}`;
        if (ownerId === '') storage.removeItem(key);
        else if (ownerId !== undefined) storage.setItem(key, ownerId);
        return storage.getItem(key) || '';
      } catch {
        return '';
      }
    }

    #persist() {
      const storage = this.#storage();
      if (!storage) return;
      const key = this.getAttribute('storage-key') || 'nd-compute-connection';
      storage.setItem(key, JSON.stringify({ address: this.#address.value }));
    }

    #storage() {
      try {
        return this.ownerDocument.defaultView?.localStorage || null;
      } catch {
        return null;
      }
    }

    #set(state, message) {
      this.#state = state;
      this.dataset.state = state;
      const tone = { connected: this.missingGpu ? 'warning' : 'success', simulated: 'warning', error: 'error', connecting: 'info', idle: '', info: 'info' }[state] ?? '';
      this.#show(tone, message);
      if (state === 'connected' && this.startupWarning) {
        this.#startupMessage.textContent = this.startupWarning;
        this.#message.after(this.#startupMessage);
      } else {
        this.#startupMessage.remove();
      }
      this.#sync();
      this.dispatchEvent(new window.CustomEvent('nd-compute-change', {
        bubbles: true,
        composed: true,
        detail: { state, client: this.client, info: this.#info, ownerId: this.ownerId },
      }));
    }

    #show(tone, message) {
      this.#message.className = `nd-message${tone ? ` ${tone}` : ''}`;
      this.#message.textContent = message;
    }

    #sync() {
      const busy = this.#state === 'connecting';
      const connected = this.#state === 'connected' || this.#state === 'simulated';
      this.#address.disabled = this.disabled || busy || connected;
      this.#token.disabled = this.disabled || busy || connected;
      this.#connect.disabled = this.disabled || busy;
      this.#connect.hidden = connected;
      this.#disconnect.hidden = !connected;
      this.#disconnect.disabled = this.disabled;
      // The code is spent once the tab is paired.
      this.#token.closest('.nd-field').hidden = connected;
      this.#setup.hidden = !this.#jobs || connected || this.#servedHere();
      this.#setup.disabled = this.disabled;
      // A single-owner server shows every pairing the same projects and keeps them.
      this.#jobsHint.hidden = !this.#jobs || !connected || this.#info?.ownership === 'single';
    }

    /** Whether this page comes from the compute server it names, so one is already set up. */
    #servedHere() {
      try {
        return normalizeBaseUrl(this.#address.value) === this.ownerDocument.defaultView?.location?.origin;
      } catch {
        return false;
      }
    }

    #initialize() {
      if (this.#address) return;
      const doc = this.ownerDocument;
      const id = `nd-compute-${++nextId}`;
      const field = (label, input, hint) => {
        const wrapper = doc.createElement('div');
        wrapper.className = 'nd-field';
        const text = doc.createElement('label');
        text.htmlFor = input.id;
        text.textContent = label;
        wrapper.append(text, input);
        if (hint) {
          const help = doc.createElement('p');
          help.className = 'nd-hint';
          help.textContent = hint;
          wrapper.append(help);
        }
        return wrapper;
      };
      this.#address = doc.createElement('input');
      this.#address.type = 'text';
      this.#address.id = `${id}-address`;
      this.#address.placeholder = 'https://compute.clinic.local:8765';
      this.#address.autocomplete = 'url';
      this.#address.spellcheck = false;
      this.#token = doc.createElement('input');
      this.#token.type = 'password';
      this.#token.id = `${id}-token`;
      this.#token.autocomplete = 'off';
      this.#connect = doc.createElement('button');
      this.#connect.type = 'button';
      this.#connect.className = 'nd-btn nd-btn-secondary';
      this.#connect.textContent = 'Connect';
      this.#disconnect = doc.createElement('button');
      this.#disconnect.type = 'button';
      this.#disconnect.className = 'nd-btn nd-btn-secondary';
      this.#disconnect.textContent = 'Disconnect';
      this.#disconnect.hidden = true;
      const row = doc.createElement('div');
      row.className = 'nd-row';
      row.append(this.#connect, this.#disconnect);
      const status = doc.createElement('div');
      status.setAttribute('role', 'status');
      this.#message = doc.createElement('p');
      this.#message.className = 'nd-message';
      this.#message.textContent = this.#idleMessage();
      status.append(this.#message);
      this.#startupMessage = doc.createElement('p');
      this.#startupMessage.className = 'nd-message warning';
      this.#jobsHint = doc.createElement('p');
      this.#jobsHint.className = 'nd-hint';
      this.#jobsHint.append(JOBS_HINT, renderInfoIcon(JOBS_HELP, { label: 'About keeping results', button: true }, doc));
      this.#setup = doc.createElement('button');
      this.#setup.type = 'button';
      this.#setup.className = 'nd-btn nd-btn-secondary nd-btn-sm';
      this.#setup.textContent = SETUP;
      this.append(
        field('Server address', this.#address, 'Printed when the server starts, or a cloud machine’s public address: https://…:8765.'),
        field('Pairing code', this.#token, 'The server prints it after “pair code:” when it starts.'),
        row,
        status,
        this.#jobsHint,
        this.#setup,
      );
      this.dataset.state = this.#state;
      this.#sync();
      this.#address.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void this.connect();
        }
      });
      this.#token.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void this.connect();
        }
      });
    }

    #onUserInput = () => {
      this.#userTouched = true;
      this.#cancelDetect();
    };

    #onConnect = () => {
      void this.connect();
    };

    #onDisconnect = () => {
      this.disconnect();
    };

    // The shell's Standalone dialog holds the setup steps (registry/standalone.json, computeServer).
    #onSetup = () => {
      // Safari does not focus a clicked button; the dialog returns focus to what had it.
      this.#setup.focus({ preventScroll: true });
      this.ownerDocument.querySelector('[data-neurodesk-shell-control="standalone"]')?.click();
    };
  }, view);
}

/** Whether this page is served by a neurodesk-compute server (marked by the packager, or at the origin root via `--www`). */
export function isServedByComputeServer(doc = globalThis.document) {
  if (!doc) return false;
  if (doc.querySelector?.('meta[name="neurodesk-compute"]')) return true;
  const href = doc.defaultView?.location?.href;
  if (!href) return false;
  try {
    const url = new URL('.', href);
    return /^https?:$/.test(url.protocol) && url.pathname === '/';
  } catch {
    return false;
  }
}

export function createComputeConnection(config = {}, doc = globalThis.document) {
  defineComputeConnection(doc.defaultView);
  const element = doc.createElement('nd-compute-connection');
  if (config.id) element.id = config.id;
  if (config.storageKey) element.setAttribute('storage-key', config.storageKey);
  element.configure(config);
  if (config.disabled) element.disabled = true;
  return element;
}
