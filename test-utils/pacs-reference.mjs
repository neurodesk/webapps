// Node reference implementation of the paired PACS gateway protocol
// (docs/architecture/pacs-transfer-protocol.md, Stage 1 of #988).
// Shares the exact wire contract with exes/compute-server/src/pacs/.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  ALLOWED_DERIVED_MR_TAGS,
  SOP_MR_IMAGE_STORAGE,
  TS_EXPLICIT_VR_LE,
  TS_IMPLICIT_VR_LE,
  newDicomUid,
  parseDicom,
} from './pacs-dicom.mjs';

const SINGLE_OWNER = 'single-owner';
const TERMINAL_OR_PAUSED = new Set(['ready', 'paused', 'accepted', 'partial', 'cancelled', 'failed', 'unknown']);

function isoNow(clock = Date.now) {
  return new Date(clock()).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function newId() {
  return randomBytes(16).toString('hex');
}

function sha256Bytes(data) {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function sha256Json(value) {
  return sha256Bytes(Buffer.from(JSON.stringify(canonicalize(value))));
}

function durableWrite(path, value) {
  const tmp = `${path}.pending`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

function wildcardMatch(pattern, value) {
  const p = String(pattern || '').trim().toLowerCase();
  const v = String(value || '').trim().toLowerCase();
  if (!p || p === '*') return true;
  if (!p.includes('*') && !p.includes('?')) return v === p;
  const escaped = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(v);
}

function hasMeaningfulFilter(filters) {
  return Object.values(filters || {}).some(v => typeof v === 'string' && /[^\s*?]/.test(v));
}

function studyScopeAllowsQuery(scope, filters) {
  if (scope?.allowAllStudies) return true;
  const pIds = scope?.patientIds || [];
  const sUids = scope?.studyInstanceUids || [];
  const mods = scope?.modalities || [];
  if (!pIds.length && !sUids.length && !mods.length) return false;
  if (filters.patientId && !/[*?]/.test(filters.patientId) && pIds.length && !pIds.includes(filters.patientId)) return false;
  if (filters.studyInstanceUid && !/[*?]/.test(filters.studyInstanceUid) && sUids.length && !sUids.includes(filters.studyInstanceUid)) return false;
  return true;
}

function studyScopeAllowsStudy(scope, study) {
  if (scope?.allowAllStudies) return true;
  const pIds = scope?.patientIds || [];
  const sUids = scope?.studyInstanceUids || [];
  const mods = scope?.modalities || [];
  if (!pIds.length && !sUids.length && !mods.length) return false;
  if (pIds.length && !pIds.includes(study.patientId)) return false;
  if (sUids.length && !sUids.includes(study.studyInstanceUid)) return false;
  if (mods.length && !study.series.some(s => mods.some(m => m.toLowerCase() === String(s.modality || '').toLowerCase()))) return false;
  return true;
}

export function computeDeliveryOutcome(objects, cancellationRequested) {
  if (objects.some(o => o.status === 'unknown')) return 'unknown';
  const accepted = objects.filter(o => o.status === 'accepted' || o.status === 'accepted_with_warning').length;
  if (objects.length > 0 && accepted === objects.length) return 'accepted';
  if (accepted > 0) return 'partial';
  if (cancellationRequested) return 'cancelled';
  return 'failed';
}

export class MemoryPacsBackend {
  constructor() {
    this.remote = new Map();
    this.localCopies = new Map();
    this.storeBehavior = { type: 'accept_all' };
    this.delayMs = 0;
    this.nextOp = 0;
  }

  insertRemote(bytes) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const parsed = parseDicom(buf);
    this.remote.set(parsed.sopInstanceUid, buf);
    return parsed.sopInstanceUid;
  }

  removeRemote(sopUid) {
    this.remote.delete(sopUid);
  }

  remoteContains(sopUid) {
    return this.remote.has(sopUid);
  }

  remoteBytes(sopUid) {
    return this.remote.get(sopUid) ?? null;
  }

  localCopyCount() {
    return this.localCopies.size;
  }

  setStoreBehavior(behavior) {
    this.storeBehavior = behavior;
  }

  setDelayMs(ms) {
    this.delayMs = ms;
  }
}

function createOrthancAdapter(cfg) {
  const baseUrl = cfg.baseUrl.replace(/\/+$/, '');
  const auth = cfg.username ? `Basic ${Buffer.from(`${cfg.username}:${cfg.password || ''}`).toString('base64')}` : null;
  const headers = extra => ({ ...(auth ? { Authorization: auth } : {}), ...extra });

  const getJson = async path => {
    const res = await fetch(`${baseUrl}${path}`, { headers: headers({}) });
    if (!res.ok) throw new Error(`Orthanc GET ${path} returned ${res.status}`);
    return res.json();
  };
  const postJson = async (path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Orthanc POST ${path} returned ${res.status}: ${await res.text()}`);
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  };
  const del = async path => {
    const res = await fetch(`${baseUrl}${path}`, { method: 'DELETE', headers: headers({}) });
    if (!res.ok && res.status !== 404) throw new Error(`Orthanc DELETE ${path} returned ${res.status}`);
  };
  const runQuery = async (level, query) => {
    const created = await postJson(`/modalities/${cfg.modality}/query`, { Level: level, Query: query });
    const qid = created.ID;
    const indices = await getJson(`/queries/${qid}/answers`);
    const out = [];
    for (const idx of indices) {
      out.push(await getJson(`/queries/${qid}/answers/${idx}/content?simplify`));
    }
    await del(`/queries/${qid}`).catch(() => {});
    return out;
  };
  const str = (o, k) => (o?.[k] == null ? '' : String(o[k]).trim());

  return {
    kind: 'orthanc',
    async find(filters) {
      const studyAnswers = await runQuery('Study', {
        PatientID: filters.patientId || '',
        PatientName: filters.patientName || '',
        IssuerOfPatientID: '',
        PatientBirthDate: '',
        PatientSex: '',
        StudyDate: filters.studyDate || '',
        AccessionNumber: filters.accessionNumber || '',
        StudyInstanceUID: filters.studyInstanceUid || '',
        StudyDescription: filters.studyDescription || '',
        ModalitiesInStudy: filters.modality || '',
      });
      const studies = [];
      for (const ans of studyAnswers) {
        const studyUid = str(ans, 'StudyInstanceUID');
        if (!studyUid) continue;
        const seriesAnswers = await runQuery('Series', {
          StudyInstanceUID: studyUid,
          SeriesInstanceUID: '',
          Modality: filters.modality || '',
          SeriesDescription: '',
          SeriesNumber: '',
          NumberOfSeriesRelatedInstances: '',
        });
        const series = seriesAnswers.filter(s => str(s, 'SeriesInstanceUID')).map(s => ({
          seriesInstanceUid: str(s, 'SeriesInstanceUID'),
          modality: str(s, 'Modality'),
          seriesDescription: str(s, 'SeriesDescription'),
          seriesNumber: Number.isFinite(Number.parseInt(str(s, 'SeriesNumber'), 10)) ? Number.parseInt(str(s, 'SeriesNumber'), 10) : null,
          instanceCount: Number.parseInt(str(s, 'NumberOfSeriesRelatedInstances'), 10) || 0,
        }));
        studies.push({
          studyInstanceUid: studyUid,
          patientId: str(ans, 'PatientID'),
          issuerOfPatientId: str(ans, 'IssuerOfPatientID'),
          patientName: str(ans, 'PatientName'),
          patientBirthDate: str(ans, 'PatientBirthDate'),
          patientSex: str(ans, 'PatientSex'),
          accessionNumber: str(ans, 'AccessionNumber'),
          studyDate: str(ans, 'StudyDate'),
          studyDescription: str(ans, 'StudyDescription'),
          series,
        });
      }
      return studies;
    },
    async seriesInventory(studyUid, seriesUid) {
      const answers = await runQuery('Instance', {
        StudyInstanceUID: studyUid,
        SeriesInstanceUID: seriesUid,
        SOPInstanceUID: '',
      });
      return [...new Set(answers.map(a => str(a, 'SOPInstanceUID')).filter(Boolean))].sort();
    },
    async retrieveInstances(studyUid, seriesUid, sopUids, spoolLimitBytes) {
      const stats = await getJson('/statistics');
      if (Number(stats.TotalDiskSize || 0) > spoolLimitBytes) {
        throw new Error('quota-exceeded: gateway Orthanc receiver spool limit exceeded');
      }
      const created = await postJson(`/modalities/${cfg.modality}/query`, {
        Level: 'Series',
        Query: { StudyInstanceUID: studyUid, SeriesInstanceUID: seriesUid },
      });
      const qid = created.ID;
      try {
        if ((cfg.retrieveMethod || 'c-move') === 'c-get') {
          await postJson(`/queries/${qid}/retrieve`, { RetrieveMethod: 'C-GET', Synchronous: true });
        } else {
          const aet = cfg.moveTargetAet || (await getJson('/system')).DicomAet;
          await postJson(`/queries/${qid}/retrieve`, { TargetAet: aet, Synchronous: true });
        }
      } finally {
        await del(`/queries/${qid}`).catch(() => {});
      }
      const statsAfter = await getJson('/statistics');
      if (Number(statsAfter.TotalDiskSize || 0) > spoolLimitBytes) {
        throw new Error('quota-exceeded: gateway Orthanc receiver spool limit exceeded');
      }
      const out = [];
      for (const sopUid of sopUids) {
        const found = await postJson('/tools/find', {
          Level: 'Instance',
          Query: { StudyInstanceUID: studyUid, SeriesInstanceUID: seriesUid, SOPInstanceUID: sopUid },
        });
        const orthancId = found[0];
        if (!orthancId) throw new Error(`inventory-changed: expected instance ${sopUid} not received by gateway Orthanc`);
        const resp = await fetch(`${baseUrl}/instances/${orthancId}/file`, { headers: headers({}) });
        if (!resp.ok) throw new Error(`Orthanc instance download returned ${resp.status}`);
        out.push({ sopInstanceUid: sopUid, bytes: Buffer.from(await resp.arrayBuffer()), adapterLocalId: orthancId });
      }
      return out;
    },
    async storeObject(_slot, _sopUid, bytes) {
      const up = await fetch(`${baseUrl}/instances`, {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/dicom' }),
        body: bytes,
      });
      if (!up.ok) throw new Error(`Orthanc stage upload returned ${up.status}`);
      const { ID: localId } = await up.json();
      let jobId = null;
      try {
        const job = await postJson(`/modalities/${cfg.modality}/store`, { Resources: [localId], Synchronous: false });
        jobId = job.ID || null;
      } catch (err) {
        return { outcome: 'unknown', adapterOperationId: null, adapterLocalId: localId, warning: null, error: err.message };
      }
      if (!jobId) return { outcome: 'unknown', adapterOperationId: null, adapterLocalId: localId, warning: null, error: 'missing Orthanc job ID' };
      for (let i = 0; i < 600; i += 1) {
        const job = await getJson(`/jobs/${jobId}`);
        if (job.State === 'Success') return { outcome: 'accepted', adapterOperationId: jobId, adapterLocalId: localId, warning: null, error: null };
        if (job.State === 'Failure') return { outcome: 'rejected', adapterOperationId: jobId, adapterLocalId: localId, warning: null, error: job.ErrorDescription || 'Orthanc C-STORE failed' };
        await new Promise(r => setTimeout(r, 50));
      }
      return { outcome: 'unknown', adapterOperationId: jobId, adapterLocalId: localId, warning: null, error: 'Orthanc C-STORE timed out' };
    },
    async verifyQuery(studyUid, seriesUid, sopUid) {
      const answers = await runQuery('Instance', {
        StudyInstanceUID: studyUid,
        SeriesInstanceUID: seriesUid,
        SOPInstanceUID: sopUid,
      });
      return answers.some(a => str(a, 'SOPInstanceUID') === sopUid);
    },
    async deleteLocal(localIds) {
      for (const id of localIds) await del(`/instances/${id}`);
    },
    async quarantineUnsolicited(allowedSopUids) {
      const ids = await getJson('/instances');
      const quarantined = [];
      for (const id of ids) {
        let tags;
        try { tags = await getJson(`/instances/${id}/simplified-tags`); } catch { continue; }
        const sopUid = str(tags, 'SOPInstanceUID');
        if (!allowedSopUids.has(sopUid)) {
          await del(`/instances/${id}`);
          quarantined.push(sopUid || id);
        }
      }
      return quarantined;
    },
  };
}

function createMemoryAdapter(mem) {
  return {
    kind: 'memory',
    async find(filters) {
      const studies = new Map();
      const seriesMap = new Map();
      for (const bytes of mem.remote.values()) {
        let p;
        try { p = parseDicom(bytes); } catch { continue; }
        if (filters.patientId && !wildcardMatch(filters.patientId, p.patientId)) continue;
        if (filters.patientName && !wildcardMatch(filters.patientName, p.originalAttributes.patientName)) continue;
        if (filters.studyDate && !wildcardMatch(filters.studyDate, p.studyDate)) continue;
        if (filters.accessionNumber && !wildcardMatch(filters.accessionNumber, p.originalAttributes.accessionNumber)) continue;
        if (filters.studyInstanceUid && !wildcardMatch(filters.studyInstanceUid, p.studyInstanceUid)) continue;
        if (filters.studyDescription && !wildcardMatch(filters.studyDescription, p.studyDescription)) continue;
        if (filters.modality && !wildcardMatch(filters.modality, p.modality)) continue;
        if (!studies.has(p.studyInstanceUid)) {
          studies.set(p.studyInstanceUid, {
            studyInstanceUid: p.studyInstanceUid,
            patientId: p.patientId,
            issuerOfPatientId: p.issuerOfPatientId,
            patientName: p.originalAttributes.patientName,
            patientBirthDate: p.originalAttributes.patientBirthDate,
            patientSex: p.originalAttributes.patientSex,
            accessionNumber: p.originalAttributes.accessionNumber,
            studyDate: p.studyDate,
            studyDescription: p.studyDescription,
            series: [],
          });
        }
        const skey = `${p.studyInstanceUid}::${p.seriesInstanceUid}`;
        if (!seriesMap.has(skey)) {
          const entry = {
            seriesInstanceUid: p.seriesInstanceUid,
            modality: p.modality,
            seriesDescription: p.seriesDescription,
            seriesNumber: p.seriesNumber,
            instanceCount: 0,
          };
          seriesMap.set(skey, entry);
          studies.get(p.studyInstanceUid).series.push(entry);
        }
        seriesMap.get(skey).instanceCount += 1;
      }
      return [...studies.values()];
    },
    async seriesInventory(studyUid, seriesUid) {
      const uids = [];
      for (const bytes of mem.remote.values()) {
        try {
          const p = parseDicom(bytes);
          if (p.studyInstanceUid === studyUid && p.seriesInstanceUid === seriesUid) uids.push(p.sopInstanceUid);
        } catch { /* ignore */ }
      }
      return uids.sort();
    },
    async retrieveInstances(_studyUid, _seriesUid, sopUids, spoolLimitBytes) {
      if (mem.delayMs > 0) await new Promise(r => setTimeout(r, mem.delayMs));
      let spool = 0;
      for (const b of mem.localCopies.values()) spool += b.length;
      const out = [];
      for (const uid of sopUids) {
        const bytes = mem.remote.get(uid);
        if (!bytes) throw new Error(`inventory-changed: remote instance ${uid} no longer available`);
        spool += bytes.length;
        if (spool > spoolLimitBytes) throw new Error('quota-exceeded: gateway receiver spool limit exceeded');
        mem.nextOp += 1;
        const localId = `mem-local-${mem.nextOp}`;
        mem.localCopies.set(localId, bytes);
        out.push({ sopInstanceUid: uid, bytes, adapterLocalId: localId });
      }
      return out;
    },
    async storeObject(slot, sopUid, bytes) {
      if (mem.delayMs > 0) await new Promise(r => setTimeout(r, mem.delayMs));
      mem.nextOp += 1;
      const opId = `mem-op-${mem.nextOp}`;
      const localId = `mem-stage-${mem.nextOp}`;
      mem.localCopies.set(localId, Buffer.from(bytes));
      const b = mem.storeBehavior || { type: 'accept_all' };
      if (b.type === 'reject_slot' && b.slot === slot) {
        return { outcome: 'rejected', adapterOperationId: opId, adapterLocalId: localId, warning: null, error: `simulated rejection for slot ${slot}` };
      }
      if (b.type === 'unknown_slot' && b.slot === slot) {
        return { outcome: 'unknown', adapterOperationId: opId, adapterLocalId: localId, warning: null, error: 'lost destination acknowledgement' };
      }
      if (b.type === 'warn_slot' && b.slot === slot) {
        mem.remote.set(sopUid, Buffer.from(bytes));
        return { outcome: 'accepted_with_warning', adapterOperationId: opId, adapterLocalId: localId, warning: 'destination coerced optional attribute', error: null };
      }
      mem.remote.set(sopUid, Buffer.from(bytes));
      return { outcome: 'accepted', adapterOperationId: opId, adapterLocalId: localId, warning: null, error: null };
    },
    async verifyQuery(_studyUid, _seriesUid, sopUid) {
      return mem.remote.has(sopUid);
    },
    async deleteLocal(localIds) {
      for (const id of localIds) mem.localCopies.delete(id);
    },
    async quarantineUnsolicited() {
      return [];
    },
  };
}

class PacsHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createPacsGateway({ dataPath, config, singleOwner, sessions, owners, clock = Date.now }) {
  if (!config.audit?.enabled || !(config.audit.retentionDays > 0)) {
    throw new Error('PACS config requires enabled audit policy with retentionDays > 0');
  }
  if (!config.cleanup?.enabled) {
    throw new Error('PACS config requires enabled cleanup policy');
  }
  if (!(config.limits?.receiverSpoolBytes > 0)) {
    throw new Error('PACS config requires receiverSpoolBytes > 0');
  }

  const dir = join(dataPath, 'pacs');
  const blobsDir = join(dir, 'blobs');
  mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
  const statePath = join(dir, 'state.json');
  const grantsPath = join(dir, 'grants.json');
  const protectedPath = join(dir, 'protected-deliveries.json');
  const auditPath = join(dir, 'audit.jsonl');

  const readJson = (p, fallback) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback);
  const state = readJson(statePath, {
    searches: {},
    retrievals: {},
    exports: {},
    transfers: {},
    idempotency: {},
    pendingCleanups: [],
    blobRefs: {},
  });
  let grants = readJson(grantsPath, []);
  const protectedDeliveries = readJson(protectedPath, []);
  const listeners = new Map();
  const memoryBackends = new Map();
  const adapters = new Map();
  const nodes = config.nodes.map(n => ({
    acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
    acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
    verification: ['query'],
    outputFamilies: ['derivedMR'],
    ...n,
  }));

  for (const node of nodes) {
    if (node.adapter.type === 'orthanc') {
      adapters.set(node.id, createOrthancAdapter(node.adapter));
    } else if (node.adapter.type === 'memory') {
      const key = node.adapter.name || node.id;
      const mem = node.adapter.backend || memoryBackends.get(key) || new MemoryPacsBackend();
      memoryBackends.set(key, mem);
      adapters.set(node.id, createMemoryAdapter(mem));
    } else {
      throw new Error(`unsupported adapter type ${node.adapter.type}`);
    }
  }

  const persistState = () => durableWrite(statePath, state);
  const persistGrants = () => durableWrite(grantsPath, grants);
  const persistProtected = () => durableWrite(protectedPath, protectedDeliveries);
  const writeAudit = (actor, action, destination, resourceId, outcome, protectedIdentifiers = null) => {
    const entry = { timestamp: isoNow(clock), actor, action, destination, resourceId, outcome };
    if (config.audit.includeProtectedIdentifiers && protectedIdentifiers) {
      entry.protectedIdentifiers = protectedIdentifiers;
    }
    appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  };

  const isExpired = ts => clock() >= Date.parse(ts);

  const isArchiveEligible = (owner, presentedToken = null) => {
    if (singleOwner || !owner || owner === SINGLE_OWNER) return false;
    const prov = owners.get(owner);
    if (!prov || prov.createdMode !== 'pairing' || prov.sharedEver || prov.issuedCredentials !== 1) return false;
    const live = [...sessions.entries()].filter(([, s]) => s.owner === owner);
    if (live.length !== 1) return false;
    if (live[0][1].createdMode !== 'pairing') return false;
    if (presentedToken !== null && live[0][0] !== presentedToken) return false;
    return true;
  };

  // Startup reconciliation: pause queued/active transfers on mode/eligibility loss or restart.
  let dirty = false;
  for (const t of Object.values(state.transfers)) {
    if (['queued', 'receiving', 'validating', 'sending', 'reconciling'].includes(t.state)) {
      const eligible = isArchiveEligible(t.owner, null);
      if (!eligible || t.direction === 'delivery') {
        for (const obj of t.objects) {
          if (obj.dispatchIntentPersisted && obj.status === 'unsent') {
            obj.status = 'unknown';
            obj.error = 'gateway restarted after persisting dispatch intent; reconcile before retry';
          }
        }
        t.state = 'paused';
        t.sequence += 1;
        dirty = true;
      } else if (t.direction === 'retrieval') {
        t.state = 'failed';
        t.error = { code: 'interrupted', message: 'retrieval interrupted by gateway restart' };
        t.sequence += 1;
        if (state.retrievals[t.resourceId]) {
          state.retrievals[t.resourceId].status = 'failed';
          state.retrievals[t.resourceId].error = t.error;
        }
        dirty = true;
      }
    }
  }
  if (dirty) persistState();

  const emitTransfer = (t, isDone) => {
    const snap = transferSnapshot(t);
    const set = listeners.get(t.transferId);
    if (!set) return;
    for (const fn of set) {
      fn('state', snap);
      if (isDone) fn('done', snap);
    }
    if (isDone) set.clear();
  };

  const transferSnapshot = t => {
    const counts = { total: t.objects.length, unsent: 0, accepted: 0, acceptedWithWarning: 0, rejected: 0, unknown: 0 };
    for (const o of t.objects) {
      if (o.status === 'unsent') counts.unsent += 1;
      else if (o.status === 'accepted') counts.accepted += 1;
      else if (o.status === 'accepted_with_warning') counts.acceptedWithWarning += 1;
      else if (o.status === 'rejected') counts.rejected += 1;
      else if (o.status === 'unknown') counts.unknown += 1;
    }
    return {
      transferId: t.transferId,
      direction: t.direction,
      resourceId: t.resourceId,
      nodeId: t.nodeId,
      profileRevision: t.profileRevision,
      state: t.state,
      sequence: t.sequence,
      expiresAt: t.expiresAt,
      cancellationRequested: t.cancellationRequested,
      counts,
      objects: t.objects.map(({ adapterLocalId: _omit, ...rest }) => rest),
      aggregateReceipt: t.aggregateReceipt,
      verification: t.verification,
      warnings: t.warnings,
      error: t.error,
    };
  };

  const stagedBytes = owner => {
    let ownerBytes = 0;
    let installBytes = 0;
    for (const r of Object.values(state.retrievals)) {
      if (r.deleted) continue;
      for (const inp of r.inputs) {
        for (const o of inp.objects) {
          installBytes += o.bytes;
          if (r.owner === owner) ownerBytes += o.bytes;
        }
      }
    }
    for (const e of Object.values(state.exports)) {
      if (e.deleted) continue;
      for (const s of e.slots) {
        installBytes += s.bytes;
        if (e.owner === owner) ownerBytes += s.bytes;
      }
    }
    return { ownerBytes, installBytes };
  };

  const storeBlob = (owner, bytes) => {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const { ownerBytes, installBytes } = stagedBytes(owner);
    if (ownerBytes + buf.length > config.limits.ownerBytes) throw new PacsHttpError(413, 'too-large', 'owner PACS staging quota exceeded');
    if (installBytes + buf.length > config.limits.installationBytes) throw new PacsHttpError(413, 'too-large', 'installation PACS staging quota exceeded');
    const hash = sha256Bytes(buf);
    const path = join(blobsDir, hash);
    if (!existsSync(path)) {
      const tmp = `${path}.pending`;
      writeFileSync(tmp, buf, { mode: 0o600 });
      renameSync(tmp, path);
    }
    state.blobRefs[hash] = (state.blobRefs[hash] || 0) + 1;
    return hash;
  };

  const requireEligible = (owner, token) => {
    if (!isArchiveEligible(owner, token)) throw new PacsHttpError(404, 'not-found', 'no such endpoint');
  };

  const requireGrant = (owner, nodeId, op, family = null) => {
    const node = nodes.find(n => n.id === nodeId);
    if (!node) throw new PacsHttpError(403, 'forbidden', 'node is not authorized for this owner');
    if (!node.operations.includes(op)) throw new PacsHttpError(403, 'forbidden', 'operation is not enabled on this node');
    if (op === 'store' && config.cleanup.allowProtectedDeliveryRecords === false) {
      throw new PacsHttpError(403, 'forbidden', 'send disabled when protected delivery retention is forbidden');
    }
    if (family && !node.outputFamilies.includes(family)) throw new PacsHttpError(403, 'forbidden', 'output family not enabled on node');
    const grant = grants.find(g => g.owner === owner && g.nodeId === nodeId);
    if (!grant) throw new PacsHttpError(403, 'forbidden', 'no active grant for this node');
    if (!grant.operations.includes(op)) throw new PacsHttpError(403, 'forbidden', 'operation not permitted by grant');
    if (family && !(grant.outputFamilies || []).includes(family)) throw new PacsHttpError(403, 'forbidden', 'output family not permitted by grant');
    return { grant, node };
  };

  const checkIdempotency = (owner, route, key, reqDigest) => {
    const k = `${owner}:${route}:${key}`;
    const b = state.idempotency[k];
    if (!b || isExpired(b.expiresAt)) return null;
    if (b.requestDigest !== reqDigest) throw new PacsHttpError(409, 'conflict', 'Idempotency-Key already identifies a different request body');
    return b.resourceId;
  };

  const saveIdempotency = (owner, route, key, requestDigest, resourceId, expiresAt) => {
    state.idempotency[`${owner}:${route}:${key}`] = { requestDigest, resourceId, expiresAt };
  };

  const runCleanups = async () => {
    const remaining = [];
    for (const item of state.pendingCleanups) {
      if (item.nodeId && item.adapterLocalIds.length) {
        const adapter = adapters.get(item.nodeId);
        if (adapter) {
          try {
            await adapter.deleteLocal(item.adapterLocalIds);
          } catch {
            remaining.push(item);
            continue;
          }
        }
      }
      for (const hash of item.blobHashes) {
        if (state.blobRefs[hash]) {
          state.blobRefs[hash] -= 1;
          if (state.blobRefs[hash] <= 0) {
            delete state.blobRefs[hash];
            rmSync(join(blobsDir, hash), { force: true });
          }
        }
      }
    }
    state.pendingCleanups = remaining;
    persistState();
  };

  const allActiveSopUids = nodeId => {
    const allowed = new Set();
    for (const r of Object.values(state.retrievals)) {
      if (r.deleted || r.nodeId !== nodeId) continue;
      for (const inp of r.inputs) for (const u of inp.expectedSopInstanceUids) allowed.add(u);
    }
    for (const e of Object.values(state.exports)) {
      if (e.deleted || e.nodeId !== nodeId) continue;
      for (const s of e.slots) allowed.add(s.sopInstanceUid);
    }
    return allowed;
  };

  const runRetrieval = async transferId => {
    const t = state.transfers[transferId];
    if (!t || t.deleted || t.cancellationRequested || t.state !== 'queued') return;
    const r = state.retrievals[t.resourceId];
    if (!r || r.deleted || isExpired(r.expiresAt)) return;
    const node = nodes.find(n => n.id === r.nodeId);
    if (!isArchiveEligible(r.owner, null) || !node || node.profileRevision !== t.profileRevision) {
      t.state = 'paused';
      t.sequence += 1;
      persistState();
      emitTransfer(t, true);
      return;
    }
    try {
      requireGrant(r.owner, r.nodeId, 'retrieve');
    } catch {
      t.state = 'paused';
      t.sequence += 1;
      persistState();
      emitTransfer(t, true);
      return;
    }

    const adapter = adapters.get(r.nodeId);
    r.status = 'receiving';
    t.state = 'receiving';
    t.sequence += 1;
    persistState();
    emitTransfer(t, false);

    const receivedLocalIds = [];
    for (const inp of r.inputs) {
      const have = new Set(inp.receivedSopInstanceUids);
      const missing = inp.expectedSopInstanceUids.filter(u => !have.has(u));
      if (!missing.length) continue;
      if (t.deleted || t.cancellationRequested || t.state === 'paused') {
        await adapter.deleteLocal(receivedLocalIds).catch(() => {});
        r.status = 'cancelled';
        t.state = 'cancelled';
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        return;
      }
      let items;
      try {
        items = await adapter.retrieveInstances(r.studyInstanceUid, inp.seriesInstanceUid, missing, config.limits.receiverSpoolBytes);
      } catch (err) {
        const code = err.message.startsWith('quota-exceeded')
          ? 'quota-exceeded'
          : (err.message.startsWith('inventory-changed') ? 'inventory-changed' : 'retrieve-failed');
        if (code === 'quota-exceeded') await adapter.deleteLocal(receivedLocalIds).catch(() => {});
        r.status = 'failed';
        r.error = { code, message: err.message };
        t.state = 'failed';
        t.error = r.error;
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        return;
      }
      if (t.deleted || t.cancellationRequested || t.state === 'paused') {
        for (const it of items) if (it.adapterLocalId) receivedLocalIds.push(it.adapterLocalId);
        await adapter.deleteLocal(receivedLocalIds).catch(() => {});
        r.status = 'cancelled';
        t.state = 'cancelled';
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        return;
      }
      for (const item of items) {
        if (item.adapterLocalId) receivedLocalIds.push(item.adapterLocalId);
        let parsed;
        try {
          parsed = parseDicom(item.bytes);
        } catch (err) {
          r.status = 'failed';
          r.error = { code: 'invalid-dicom', message: err.message };
          t.state = 'failed';
          t.error = r.error;
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          return;
        }
        if (parsed.sopInstanceUid !== item.sopInstanceUid || parsed.studyInstanceUid !== r.studyInstanceUid || parsed.seriesInstanceUid !== inp.seriesInstanceUid) {
          r.status = 'failed';
          r.error = { code: 'mixed-identity', message: 'retrieved object identity mismatch' };
          t.state = 'failed';
          t.error = r.error;
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          return;
        }
        let hash;
        try {
          hash = storeBlob(r.owner, item.bytes);
        } catch (err) {
          await adapter.deleteLocal(receivedLocalIds).catch(() => {});
          r.status = 'failed';
          r.error = { code: 'quota-exceeded', message: err.message };
          t.state = 'failed';
          t.error = r.error;
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          return;
        }
        const existing = inp.objects.find(o => o.sopInstanceUid === parsed.sopInstanceUid);
        if (existing) {
          if (existing.sha256 !== hash) {
            r.status = 'failed';
            r.error = { code: 'conflict', message: 'conflicting bytes for recorded SOPInstanceUID' };
            t.state = 'failed';
            t.error = r.error;
            t.sequence += 1;
            persistState();
            emitTransfer(t, true);
            return;
          }
          continue;
        }
        inp.receivedSopInstanceUids.push(parsed.sopInstanceUid);
        const frames = Array.from({ length: Math.max(1, parsed.numberOfFrames) }, (_, idx) => ({
          number: idx + 1,
          rows: parsed.rows,
          columns: parsed.columns,
          pixelSpacing: parsed.pixelSpacing,
          imagePositionPatient: parsed.imagePositionPatient,
          imageOrientationPatient: parsed.imageOrientationPatient,
        }));
        inp.objects.push({
          objectId: newId(),
          bytes: item.bytes.length,
          sha256: hash,
          seriesInstanceUid: parsed.seriesInstanceUid,
          sopClassUid: parsed.sopClassUid,
          sopInstanceUid: parsed.sopInstanceUid,
          frameOfReferenceUid: parsed.frameOfReferenceUid,
          transferSyntaxUid: parsed.transferSyntaxUid,
          frames,
          adapterLocalId: item.adapterLocalId || null,
        });
        const slotObj = t.objects.find(o => o.sopInstanceUid === parsed.sopInstanceUid);
        if (slotObj) slotObj.status = 'accepted';
        t.sequence += 1;
      }
      persistState();
      emitTransfer(t, false);
    }

    await adapter.quarantineUnsolicited(allActiveSopUids(r.nodeId)).catch(() => {});

    r.status = 'validating';
    t.state = 'validating';
    t.sequence += 1;
    persistState();
    emitTransfer(t, false);

    for (const inp of r.inputs) {
      inp.receivedSopInstanceUids.sort();
      inp.objects.sort((a, b) => a.sopInstanceUid.localeCompare(b.sopInstanceUid));
      if (JSON.stringify(inp.receivedSopInstanceUids) !== JSON.stringify(inp.expectedSopInstanceUids)) {
        r.status = 'failed';
        r.error = { code: 'incomplete-inventory', message: 'received inventory does not match frozen inventory' };
        t.state = 'failed';
        t.error = r.error;
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        return;
      }
    }
    r.manifestDigest = sha256Json(retrievalManifest(r, null));
    r.status = 'ready';
    r.error = null;
    t.state = 'ready';
    t.sequence += 1;
    persistState();
    emitTransfer(t, true);
    writeAudit(r.owner, 'retrieval-ready', r.nodeId, r.retrievalId, 'ready');
  };

  const runDelivery = async transferId => {
    const t = state.transfers[transferId];
    if (!t || t.deleted || !['queued', 'reconciling'].includes(t.state)) return;
    const exp = state.exports[t.resourceId];
    const ret = exp ? state.retrievals[exp.retrievalId] : null;
    if (!exp || !ret || exp.deleted || isExpired(exp.expiresAt)) {
      t.state = 'paused';
      t.sequence += 1;
      persistState();
      emitTransfer(t, true);
      return;
    }
    const adapter = adapters.get(t.nodeId);
    const checkDispatchAuth = () => {
      if (!isArchiveEligible(t.owner, null)) return false;
      try {
        const { node } = requireGrant(t.owner, t.nodeId, 'store', exp.family);
        if (node.profileRevision === exp.profileRevision) return true;
        return t.revisionAuthorizations.some(a => a.profileRevision === node.profileRevision && a.manifestDigest === exp.manifestDigest);
      } catch {
        return false;
      }
    };
    if (!checkDispatchAuth()) {
      t.state = 'paused';
      t.sequence += 1;
      persistState();
      emitTransfer(t, true);
      return;
    }

    t.state = 'sending';
    t.sequence += 1;
    persistState();
    emitTransfer(t, false);

    let lastOpId = null;
    for (const obj of t.objects) {
      if (obj.status !== 'unsent') continue;
      if (t.deleted || t.cancellationRequested || t.state === 'paused') break;
      if (!checkDispatchAuth()) {
        t.state = 'paused';
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        return;
      }
      obj.dispatchIntentPersisted = true;
      persistState();

      const slotRec = exp.slots[obj.slot];
      const bytes = readFileSync(join(blobsDir, slotRec.sha256));
      let receipt;
      try {
        receipt = await adapter.storeObject(obj.slot, obj.sopInstanceUid, bytes);
      } catch (err) {
        receipt = { outcome: 'unknown', adapterOperationId: null, adapterLocalId: null, warning: null, error: err.message };
      }
      if (receipt.adapterOperationId) lastOpId = receipt.adapterOperationId;
      obj.status = receipt.outcome;
      obj.adapterOperationId = receipt.adapterOperationId || null;
      obj.adapterLocalId = receipt.adapterLocalId || null;
      obj.warning = receipt.warning || null;
      obj.error = receipt.error || null;
      if (receipt.warning) t.warnings.push(`slot ${obj.slot}: ${receipt.warning}`);
      t.aggregateReceipt = { granularity: 'per-object', adapter: adapter.kind, operationId: lastOpId };
      t.sequence += 1;
      persistState();
      emitTransfer(t, false);
    }

    const node = nodes.find(n => n.id === t.nodeId);
    const allAccepted = t.objects.every(o => o.status === 'accepted' || o.status === 'accepted_with_warning');
    if (allAccepted && node?.verification?.includes('query')) {
      let found = 0;
      for (const o of t.objects) {
        if (await adapter.verifyQuery(ret.studyInstanceUid, exp.seriesInstanceUid, o.sopInstanceUid).catch(() => false)) found += 1;
      }
      t.verification.query = {
        verifiedAt: isoNow(clock),
        source: adapter.kind,
        expected: t.objects.length,
        found,
        complete: found === t.objects.length,
      };
    }

    if (t.state !== 'paused') {
      t.state = computeDeliveryOutcome(t.objects, t.cancellationRequested);
    }
    t.sequence += 1;
    persistState();
    emitTransfer(t, true);
    writeAudit(t.owner, 'delivery-complete', t.nodeId, t.transferId, t.state);
  };

  const retrievalManifest = (r, digest) => ({
    manifestDigest: digest,
    retrievalId: r.retrievalId,
    nodeId: r.nodeId,
    profileRevision: r.profileRevision,
    destinationIdentity: r.destinationIdentity,
    patientId: r.patientId,
    issuerOfPatientId: r.issuerOfPatientId,
    studyInstanceUid: r.studyInstanceUid,
    originalAttributes: r.originalAttributes,
    inputs: r.inputs.map(inp => ({
      role: inp.role,
      seriesInstanceUid: inp.seriesInstanceUid,
      expectedSopInstanceUids: inp.expectedSopInstanceUids,
      receivedSopInstanceUids: inp.receivedSopInstanceUids,
      objects: inp.objects.map(({ adapterLocalId: _omit, ...rest }) => rest),
    })),
  });

  const searchResponse = rec => ({
    searchId: rec.searchId,
    nodeId: rec.nodeId,
    profileRevision: rec.profileRevision,
    expiresAt: rec.expiresAt,
    studies: rec.studies.map(s => ({
      studyHandle: s.studyHandle,
      studyInstanceUid: s.studyInstanceUid,
      reviewMetadata: {
        patientId: s.patientId,
        issuerOfPatientId: s.issuerOfPatientId,
        patientName: s.originalAttributes.patientName,
        patientBirthDate: s.originalAttributes.patientBirthDate,
        patientSex: s.originalAttributes.patientSex,
        accessionNumber: s.originalAttributes.accessionNumber,
        studyDate: s.studyDate,
        studyDescription: s.studyDescription,
      },
      series: s.series,
    })),
  });

  const exportReservationResponse = exp => ({
    exportId: exp.exportId,
    retrievalId: exp.retrievalId,
    nodeId: exp.nodeId,
    profileRevision: exp.profileRevision,
    family: exp.family,
    status: exp.status,
    seriesInstanceUid: exp.seriesInstanceUid,
    slots: exp.slots.map(s => ({ slot: s.slot, sopInstanceUid: s.sopInstanceUid })),
    expiresAt: exp.expiresAt,
  });

  const priorDeliveriesFor = exp => {
    const out = [];
    for (const other of Object.values(state.exports)) {
      if (other.exportId === exp.exportId || other.deleted || other.owner !== exp.owner) continue;
      if (other.sourceInventoryDigest === exp.sourceInventoryDigest && other.family === exp.family && other.destinationIdentity === exp.destinationIdentity && other.transferId) {
        const t = state.transfers[other.transferId];
        if (t) out.push({ exportId: other.exportId, transferId: t.transferId, seriesInstanceUid: other.seriesInstanceUid, state: t.state, createdAt: t.createdAt });
      }
    }
    for (const rec of protectedDeliveries) {
      if (rec.owner === exp.owner && rec.sourceInventoryDigest === exp.sourceInventoryDigest && rec.family === exp.family && rec.destinationIdentity === exp.destinationIdentity) {
        out.push({ protectedRecordId: rec.id, seriesInstanceUid: rec.seriesInstanceUid, state: rec.outcome, createdAt: rec.createdAt });
      }
    }
    return out;
  };

  const sealedExportResponse = (exp, ret) => ({
    exportId: exp.exportId,
    status: exp.status,
    manifestDigest: exp.manifestDigest,
    nodeId: exp.nodeId,
    profileRevision: exp.profileRevision,
    family: exp.family,
    seriesInstanceUid: exp.seriesInstanceUid,
    objectCount: exp.slots.length,
    reviewMetadata: {
      patientId: ret.patientId,
      issuerOfPatientId: ret.issuerOfPatientId,
      patientName: ret.originalAttributes.patientName,
      patientBirthDate: ret.originalAttributes.patientBirthDate,
      patientSex: ret.originalAttributes.patientSex,
      accessionNumber: ret.originalAttributes.accessionNumber,
      studyInstanceUid: ret.studyInstanceUid,
    },
    priorDeliveries: priorDeliveriesFor(exp),
    expiresAt: exp.expiresAt,
  });

  const markExportDeleted = (owner, id, ignoreMissing = false) => {
    const exp = state.exports[id];
    if (!exp || exp.owner !== owner || exp.deleted) {
      if (ignoreMissing) return;
      throw new PacsHttpError(404, 'not-found', 'no such export');
    }
    const localIds = [];
    if (exp.transferId && state.transfers[exp.transferId]) {
      const t = state.transfers[exp.transferId];
      for (const o of t.objects) if (o.adapterLocalId) localIds.push(o.adapterLocalId);
      const dispatched = t.objects.some(o => o.dispatchIntentPersisted) || t.state !== 'queued';
      if (dispatched) {
        const unresolved = ['unknown', 'partial', 'paused', 'sending', 'reconciling'].includes(t.state);
        const preventionMs = (config.cleanup.duplicatePreventionSeconds ?? 86400) * 1000;
        protectedDeliveries.push({
          id: newId(),
          owner: exp.owner,
          principal: exp.principal,
          naturalKeyDigest: exp.naturalKeyDigest,
          sourceInventoryDigest: exp.sourceInventoryDigest,
          requestKeyDigest: exp.requestKeyDigest,
          destinationIdentity: exp.destinationIdentity,
          family: exp.family,
          seriesInstanceUid: exp.seriesInstanceUid,
          sopInstanceUids: exp.slots.map(s => s.sopInstanceUid),
          operationIds: t.objects.map(o => o.adapterOperationId).filter(Boolean),
          slots: t.objects.map(({ adapterLocalId: _omit, ...rest }) => rest),
          outcome: t.state,
          remediationStatus: unresolved ? 'requires-operator-review' : 'closed',
          createdAt: isoNow(clock),
          preventUntil: unresolved ? null : new Date(clock() + preventionMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
        });
        persistProtected();
      }
      t.cancellationRequested = true;
      t.deleted = true;
    }
    exp.deleted = true;
    state.pendingCleanups.push({
      id: newId(),
      nodeId: exp.nodeId,
      adapterLocalIds: localIds,
      blobHashes: exp.slots.map(s => s.sha256).filter(Boolean),
      createdAt: isoNow(clock),
    });
    persistState();
  };

  const markRetrievalDeleted = (owner, id, ignoreMissing = false) => {
    for (const exp of Object.values(state.exports)) {
      if (exp.retrievalId === id && exp.owner === owner && !exp.deleted) markExportDeleted(owner, exp.exportId, true);
    }
    const r = state.retrievals[id];
    if (!r || r.owner !== owner || r.deleted) {
      if (ignoreMissing) return;
      throw new PacsHttpError(404, 'not-found', 'no such retrieval');
    }
    r.deleted = true;
    const localIds = [];
    const blobHashes = [];
    for (const inp of r.inputs) {
      for (const o of inp.objects) {
        if (o.adapterLocalId) localIds.push(o.adapterLocalId);
        blobHashes.push(o.sha256);
      }
    }
    if (state.transfers[r.transferId]) {
      state.transfers[r.transferId].cancellationRequested = true;
      state.transfers[r.transferId].deleted = true;
    }
    state.pendingCleanups.push({
      id: newId(),
      nodeId: r.nodeId,
      adapterLocalIds: localIds,
      blobHashes,
      createdAt: isoNow(clock),
    });
    persistState();
  };

  const markSearchDeleted = (owner, id, ignoreMissing = false) => {
    const s = state.searches[id];
    if (!s || s.owner !== owner || s.deleted) {
      if (ignoreMissing) return;
      throw new PacsHttpError(404, 'not-found', 'no such search');
    }
    s.deleted = true;
    s.studies = [];
    persistState();
  };

  const requireKey = request => {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.length || key.length > 128) {
      throw new PacsHttpError(400, 'invalid-spec', 'Idempotency-Key is required (1 to 128 characters)');
    }
    return key;
  };

  const readJsonBody = async request => {
    try {
      return await new Response(Readable.toWeb(request)).json();
    } catch {
      throw new PacsHttpError(400, 'invalid-spec', 'Expected JSON request body');
    }
  };

  const readBytesBody = async request => Buffer.from(await new Response(Readable.toWeb(request)).arrayBuffer());

  // Public API exposed to compute-reference-server & tests.
  const api = {
    infoForOwner(owner, token) {
      if (!isArchiveEligible(owner, token)) return null;
      const ownerGrants = grants.filter(g => g.owner === owner);
      if (!ownerGrants.length) return null;
      const exposedNodes = [];
      for (const node of nodes) {
        const g = ownerGrants.find(item => item.nodeId === node.id);
        if (!g) continue;
        const ops = node.operations.filter(op => g.operations.includes(op) && (op !== 'store' || config.cleanup.allowProtectedDeliveryRecords !== false));
        if (!ops.length) continue;
        exposedNodes.push({
          id: node.id,
          profileRevision: node.profileRevision,
          operations: ops,
          outputFamilies: node.outputFamilies.filter(f => (g.outputFamilies || []).includes(f)),
          verification: node.verification,
        });
      }
      if (!exposedNodes.length) return null;
      return {
        version: 1,
        nodes: exposedNodes,
        limits: {
          ownerBytes: config.limits.ownerBytes,
          maxInstances: config.limits.maxInstances,
          retentionSeconds: config.limits.retentionSeconds,
          searchSeconds: config.limits.searchSeconds,
        },
      };
    },

    grantOwner(grant) {
      if (!isArchiveEligible(grant.owner, null)) {
        throw new PacsHttpError(403, 'forbidden', 'owner is ineligible for PACS grants');
      }
      const node = nodes.find(n => n.id === grant.nodeId);
      if (!node) throw new PacsHttpError(400, 'invalid-spec', 'unknown PACS node');
      grants = grants.filter(g => !(g.owner === grant.owner && g.nodeId === grant.nodeId));
      grants.push({
        outputFamilies: [],
        grantedAt: isoNow(clock),
        grantedBy: 'operator',
        ...grant,
      });
      persistGrants();
      writeAudit(grant.grantedBy || 'operator', 'grant-created', grant.nodeId, grant.owner, 'ok');
    },

    revokeOwner(owner, operator = 'operator') {
      for (const [tok, s] of [...sessions.entries()]) {
        if (s.owner === owner) sessions.delete(tok);
      }
      grants = grants.filter(g => g.owner !== owner);
      persistGrants();
      api.onOwnerDisconnected(owner);
      for (const e of Object.values(state.exports)) if (e.owner === owner && !e.deleted) markExportDeleted(owner, e.exportId, true);
      for (const r of Object.values(state.retrievals)) if (r.owner === owner && !r.deleted) markRetrievalDeleted(owner, r.retrievalId, true);
      for (const s of Object.values(state.searches)) if (s.owner === owner && !s.deleted) markSearchDeleted(owner, s.searchId, true);
      writeAudit(operator, 'operator-revoke-owner', null, owner, 'ok');
      return runCleanups();
    },

    onOwnerDisconnected(owner) {
      for (const t of Object.values(state.transfers)) {
        if (t.owner === owner && ['queued', 'receiving', 'validating', 'sending', 'reconciling'].includes(t.state)) {
          t.state = 'paused';
          t.sequence += 1;
          emitTransfer(t, true);
          listeners.delete(t.transferId);
        }
      }
      persistState();
      writeAudit(owner, 'session-disconnect-halt', null, null, 'paused');
    },

    updateNodeProfileRevision(nodeId, newRevision) {
      const node = nodes.find(n => n.id === nodeId);
      if (!node) throw new Error('unknown node');
      node.profileRevision = newRevision;
      for (const t of Object.values(state.transfers)) {
        if (t.direction === 'delivery' && t.nodeId === nodeId && t.profileRevision !== newRevision && ['queued', 'sending', 'reconciling'].includes(t.state)) {
          t.state = 'paused';
          t.sequence += 1;
          emitTransfer(t, true);
        }
      }
      persistState();
    },

    authorizeRevision(transferId, operator, reviewedDestination) {
      const t = state.transfers[transferId];
      if (!t || t.deleted || t.direction !== 'delivery') throw new PacsHttpError(404, 'not-found', 'no such delivery transfer');
      if (t.state !== 'paused') throw new PacsHttpError(409, 'conflict', 'transfer is not paused');
      if (!isArchiveEligible(t.owner, null)) throw new PacsHttpError(403, 'forbidden', 'owner ineligible in current mode');
      const node = nodes.find(n => n.id === t.nodeId);
      const exp = state.exports[t.resourceId];
      if (t.objects.some(o => o.status === 'unknown')) {
        throw new PacsHttpError(409, 'conflict', 'reconcile all unknown slot outcomes before resuming a paused delivery');
      }
      for (const o of t.objects) {
        if (o.status === 'rejected') {
          o.status = 'unsent';
          o.dispatchIntentPersisted = false;
          o.error = null;
        }
      }
      t.revisionAuthorizations.push({
        manifestDigest: exp.manifestDigest,
        profileRevision: node.profileRevision,
        operator,
        authorizedAt: isoNow(clock),
        reviewedDestination,
      });
      t.profileRevision = node.profileRevision;
      t.state = 'reconciling';
      t.sequence += 1;
      persistState();
      writeAudit(operator, 'authorize-revision-resume', t.nodeId, transferId, 'resumed');
      queueMicrotask(() => { void runDelivery(transferId); });
      return transferSnapshot(t);
    },

    recordSlotEvidence(transferId, slot, status, operator, note) {
      const t = state.transfers[transferId];
      if (!t || t.deleted || t.direction !== 'delivery') throw new PacsHttpError(404, 'not-found', 'no such delivery transfer');
      const obj = t.objects.find(o => o.slot === slot);
      if (!obj) throw new PacsHttpError(400, 'invalid-spec', 'unknown slot');
      obj.status = status;
      obj.error = status === 'accepted' ? null : note;
      t.state = computeDeliveryOutcome(t.objects, t.cancellationRequested);
      t.sequence += 1;
      persistState();
      writeAudit(operator, 'record-slot-evidence', t.nodeId, transferId, 'reconciled');
      return transferSnapshot(t);
    },

    listAllTransfers() {
      return Object.values(state.transfers).filter(t => !t.deleted).map(transferSnapshot);
    },

    protectedDeliveries() {
      return [...protectedDeliveries];
    },

    memoryBackend(key) {
      return memoryBackends.get(key) || null;
    },

    runCleanups,

    async handleRoute(request, response, route, owner, token, json, fail) {
      try {
        requireEligible(owner, token);
        // route[0] === 'dicom'
        const resource = route[1];
        if (resource === 'searches' && route.length === 2 && request.method === 'POST') {
          const key = requireKey(request);
          const body = await readJsonBody(request);
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PacsHttpError(400, 'invalid-spec', 'body must be an object');
          for (const k of Object.keys(body)) if (!['nodeId', 'profileRevision', 'filters'].includes(k)) throw new PacsHttpError(400, 'invalid-spec', `unknown field '${k}'`);
          if (typeof body.nodeId !== 'string' || typeof body.profileRevision !== 'string' || !body.filters || typeof body.filters !== 'object') {
            throw new PacsHttpError(400, 'invalid-spec', 'nodeId, profileRevision and filters are required');
          }
          const allowedFilterKeys = new Set(['patientId', 'patientName', 'studyDate', 'accessionNumber', 'studyInstanceUid', 'studyDescription', 'modality']);
          for (const fk of Object.keys(body.filters)) if (!allowedFilterKeys.has(fk)) throw new PacsHttpError(400, 'invalid-spec', `unknown filter '${fk}'`);
          if (!hasMeaningfulFilter(body.filters)) throw new PacsHttpError(400, 'invalid-spec', 'unbounded search rejected');
          const reqDigest = sha256Json(body);
          const existingId = checkIdempotency(owner, 'searches', key, reqDigest);
          if (existingId && state.searches[existingId] && !state.searches[existingId].deleted && !isExpired(state.searches[existingId].expiresAt)) {
            return json(response, 201, searchResponse(state.searches[existingId]));
          }
          const { grant, node } = requireGrant(owner, body.nodeId, 'search');
          if (node.profileRevision !== body.profileRevision) throw new PacsHttpError(409, 'profile-changed', 'node profileRevision changed');
          if (!studyScopeAllowsQuery(grant.studyScope, body.filters)) throw new PacsHttpError(403, 'forbidden', 'filters outside authorized study scope');
          const rawStudies = await adapters.get(body.nodeId).find(body.filters);
          const authorized = rawStudies.filter(s => studyScopeAllowsStudy(grant.studyScope, s));
          const maxResults = config.limits.maxSearchResults ?? 50;
          if (authorized.length > maxResults) throw new PacsHttpError(400, 'too-many-results', `search returned ${authorized.length} studies (limit ${maxResults})`);
          const searchId = newId();
          const expiresAt = new Date(clock() + config.limits.searchSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
          const rec = {
            searchId,
            owner,
            nodeId: node.id,
            profileRevision: node.profileRevision,
            createdAt: isoNow(clock),
            expiresAt,
            studies: authorized.map(s => ({
              studyHandle: newId(),
              studyInstanceUid: s.studyInstanceUid,
              patientId: s.patientId,
              issuerOfPatientId: s.issuerOfPatientId,
              originalAttributes: {
                patientName: s.patientName,
                patientBirthDate: s.patientBirthDate,
                patientSex: s.patientSex,
                accessionNumber: s.accessionNumber,
              },
              studyDate: s.studyDate,
              studyDescription: s.studyDescription,
              series: s.series.map(sr => ({ seriesId: newId(), ...sr })),
            })),
            deleted: false,
          };
          saveIdempotency(owner, 'searches', key, reqDigest, searchId, expiresAt);
          state.searches[searchId] = rec;
          persistState();
          writeAudit(owner, 'search', node.id, searchId, 'ok');
          return json(response, 201, searchResponse(rec));
        }

        if (resource === 'searches' && route.length === 3 && request.method === 'DELETE') {
          markSearchDeleted(owner, route[2]);
          writeAudit(owner, 'delete-search', null, route[2], 'deleted');
          return json(response, 202, { status: 'deleting' });
        }

        if (resource === 'retrievals' && route.length === 2 && request.method === 'POST') {
          const key = requireKey(request);
          const body = await readJsonBody(request);
          for (const k of Object.keys(body || {})) if (!['searchId', 'inputs'].includes(k)) throw new PacsHttpError(400, 'invalid-spec', `unknown field '${k}'`);
          if (typeof body?.searchId !== 'string' || !Array.isArray(body?.inputs) || !body.inputs.length) {
            throw new PacsHttpError(400, 'invalid-spec', 'searchId and non-empty inputs are required');
          }
          const seenRoles = new Set();
          for (const inp of body.inputs) {
            if (!inp?.role || !String(inp.role).trim() || !inp?.seriesId) throw new PacsHttpError(400, 'invalid-spec', 'each input requires role and seriesId');
            if (seenRoles.has(inp.role)) throw new PacsHttpError(400, 'invalid-spec', `duplicate role '${inp.role}'`);
            seenRoles.add(inp.role);
          }
          const reqDigest = sha256Json(body);
          const existingId = checkIdempotency(owner, 'retrievals', key, reqDigest);
          if (existingId && state.retrievals[existingId] && !state.retrievals[existingId].deleted) {
            const ret = state.retrievals[existingId];
            return json(response, 202, {
              retrievalId: ret.retrievalId,
              transferId: ret.transferId,
              nodeId: ret.nodeId,
              profileRevision: ret.profileRevision,
              status: ret.status,
              expiresAt: ret.expiresAt,
            });
          }
          const search = state.searches[body.searchId];
          if (!search || search.owner !== owner || search.deleted) throw new PacsHttpError(404, 'not-found', 'no such search');
          if (isExpired(search.expiresAt)) throw new PacsHttpError(410, 'expired', 'search handle has expired');
          const { grant, node } = requireGrant(owner, search.nodeId, 'retrieve');
          if (node.profileRevision !== search.profileRevision) throw new PacsHttpError(409, 'profile-changed', 'node profileRevision changed since search');

          let study = null;
          const resolvedSeries = [];
          for (const inp of body.inputs) {
            let match = null;
            for (const st of search.studies) {
              const sr = st.series.find(s => s.seriesId === inp.seriesId);
              if (sr) { match = { st, sr }; break; }
            }
            if (!match) throw new PacsHttpError(400, 'invalid-spec', `unknown seriesId '${inp.seriesId}'`);
            if (study && study.studyHandle !== match.st.studyHandle) throw new PacsHttpError(400, 'invalid-spec', 'all retrieval inputs must belong to one study');
            study = match.st;
            resolvedSeries.push({ role: inp.role, seriesInstanceUid: match.sr.seriesInstanceUid });
          }

          const adapter = adapters.get(node.id);
          const frozenInputs = [];
          let totalInstances = 0;
          for (const item of resolvedSeries) {
            const expected = await adapter.seriesInventory(study.studyInstanceUid, item.seriesInstanceUid);
            if (!expected.length) throw new PacsHttpError(400, 'invalid-spec', 'series has no instances');
            totalInstances += expected.length;
            if (totalInstances > config.limits.maxInstances) throw new PacsHttpError(413, 'too-large', 'maxInstances exceeded');
            frozenInputs.push({
              role: item.role,
              seriesInstanceUid: item.seriesInstanceUid,
              expectedSopInstanceUids: expected,
              receivedSopInstanceUids: [],
              objects: [],
            });
          }

          const retrievalId = newId();
          const transferId = newId();
          const expiresAt = new Date(clock() + config.limits.retentionSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
          const objects = [];
          let slotIdx = 0;
          for (const inp of frozenInputs) {
            for (const uid of inp.expectedSopInstanceUids) {
              objects.push({ slot: slotIdx++, sopInstanceUid: uid, status: 'unsent', dispatchIntentPersisted: false, adapterOperationId: null, adapterLocalId: null, warning: null, error: null });
            }
          }
          const ret = {
            retrievalId,
            transferId,
            owner,
            principal: grant.principal,
            nodeId: node.id,
            profileRevision: node.profileRevision,
            destinationIdentity: node.destinationIdentity,
            patientId: study.patientId,
            issuerOfPatientId: study.issuerOfPatientId,
            studyInstanceUid: study.studyInstanceUid,
            originalAttributes: study.originalAttributes,
            status: 'queued',
            createdAt: isoNow(clock),
            expiresAt,
            inputs: frozenInputs,
            manifestDigest: null,
            error: null,
            deleted: false,
          };
          const transfer = {
            transferId,
            owner,
            principal: grant.principal,
            direction: 'retrieval',
            resourceId: retrievalId,
            nodeId: node.id,
            profileRevision: node.profileRevision,
            state: 'queued',
            sequence: 1,
            createdAt: isoNow(clock),
            expiresAt,
            cancellationRequested: false,
            objects,
            aggregateReceipt: null,
            verification: { query: null, readBack: null, commitment: null, viewer: null },
            warnings: [],
            error: null,
            revisionAuthorizations: [],
            deleted: false,
          };
          saveIdempotency(owner, 'retrievals', key, reqDigest, retrievalId, expiresAt);
          state.retrievals[retrievalId] = ret;
          state.transfers[transferId] = transfer;
          persistState();
          writeAudit(owner, 'retrieval-create', node.id, retrievalId, 'queued', { patientId: study.patientId, studyInstanceUid: study.studyInstanceUid });
          queueMicrotask(() => { void runRetrieval(transferId); });
          return json(response, 202, { retrievalId, transferId, nodeId: node.id, profileRevision: node.profileRevision, status: 'queued', expiresAt });
        }

        if (resource === 'retrievals' && route.length === 3 && request.method === 'GET') {
          const ret = state.retrievals[route[2]];
          if (!ret || ret.owner !== owner || ret.deleted) throw new PacsHttpError(404, 'not-found', 'no such retrieval');
          if (isExpired(ret.expiresAt)) throw new PacsHttpError(410, 'expired', 'retrieval has expired');
          return json(response, 200, {
            retrievalId: ret.retrievalId,
            transferId: ret.transferId,
            nodeId: ret.nodeId,
            profileRevision: ret.profileRevision,
            status: ret.status,
            expiresAt: ret.expiresAt,
            error: ret.error,
            manifest: ret.status === 'ready' ? retrievalManifest(ret, ret.manifestDigest) : null,
          });
        }

        if (resource === 'retrievals' && route.length === 3 && request.method === 'DELETE') {
          markRetrievalDeleted(owner, route[2]);
          writeAudit(owner, 'delete-retrieval', null, route[2], 'deleting');
          queueMicrotask(() => { void runCleanups(); });
          return json(response, 202, { status: 'deleting' });
        }

        if (resource === 'retrievals' && route.length === 5 && route[3] === 'instances' && request.method === 'GET') {
          const ret = state.retrievals[route[2]];
          if (!ret || ret.owner !== owner || ret.deleted) throw new PacsHttpError(404, 'not-found', 'no such retrieval');
          if (isExpired(ret.expiresAt)) throw new PacsHttpError(410, 'expired', 'retrieval has expired');
          if (ret.status !== 'ready') throw new PacsHttpError(409, 'conflict', 'retrieval is not ready');
          let obj = null;
          for (const inp of ret.inputs) {
            obj = inp.objects.find(o => o.objectId === route[4]);
            if (obj) break;
          }
          if (!obj) throw new PacsHttpError(404, 'not-found', 'no such instance');
          const bytes = readFileSync(join(blobsDir, obj.sha256));
          response.writeHead(200, {
            'Content-Type': 'application/dicom',
            'Content-Length': bytes.length,
            'X-Content-Type-Options': 'nosniff',
            'X-Content-SHA256': obj.sha256,
          });
          response.end(bytes);
          return null;
        }

        if (resource === 'exports' && route.length === 2 && request.method === 'POST') {
          const key = requireKey(request);
          const body = await readJsonBody(request);
          const allowed = new Set(['retrievalId', 'nodeId', 'profileRevision', 'family', 'method', 'resultDigest', 'mapping', 'objectCount']);
          for (const k of Object.keys(body || {})) if (!allowed.has(k)) throw new PacsHttpError(400, 'invalid-spec', `unknown field '${k}'`);
          if (!body?.retrievalId || !body?.nodeId || !body?.profileRevision || !body?.family || !body?.method || !body?.resultDigest || !body?.mapping || !Number.isInteger(body?.objectCount)) {
            throw new PacsHttpError(400, 'invalid-spec', 'missing required export reservation field');
          }
          if (body.objectCount < 1) throw new PacsHttpError(400, 'invalid-spec', 'objectCount must be >= 1');
          if (body.objectCount > config.limits.maxInstances) throw new PacsHttpError(413, 'too-large', 'objectCount exceeds maxInstances');
          const reqDigest = sha256Json(body);
          const existingId = checkIdempotency(owner, 'exports', key, reqDigest);
          if (existingId && state.exports[existingId] && !state.exports[existingId].deleted && !isExpired(state.exports[existingId].expiresAt)) {
            return json(response, 201, exportReservationResponse(state.exports[existingId]));
          }
          const { grant, node } = requireGrant(owner, body.nodeId, 'store', body.family);
          if (node.profileRevision !== body.profileRevision) throw new PacsHttpError(409, 'profile-changed', 'node profileRevision changed');
          const ret = state.retrievals[body.retrievalId];
          if (!ret || ret.owner !== owner || ret.deleted) throw new PacsHttpError(404, 'not-found', 'no such retrieval');
          if (isExpired(ret.expiresAt)) throw new PacsHttpError(410, 'expired', 'retrieval has expired');
          if (ret.status !== 'ready') throw new PacsHttpError(409, 'conflict', 'retrieval is not ready');

          const canonicalSource = ret.inputs
            .map(i => ({ role: i.role, sopInstanceUids: [...i.expectedSopInstanceUids].sort() }))
            .sort((a, b) => a.role.localeCompare(b.role));
          const sourceInventoryDigest = sha256Json(canonicalSource);
          const naturalKeyDigest = sha256Json({
            principal: grant.principal,
            sourceInventory: canonicalSource,
            mapping: body.mapping,
            method: body.method,
            resultDigest: body.resultDigest,
            family: body.family,
            destinationIdentity: node.destinationIdentity,
          });

          if (protectedDeliveries.some(rec => rec.naturalKeyDigest === naturalKeyDigest && (!rec.preventUntil || clock() < Date.parse(rec.preventUntil)))) {
            throw new PacsHttpError(409, 'conflict', 'protected delivery record already exists for this result');
          }

          const dup = Object.values(state.exports).find(e => !e.deleted && !isExpired(e.expiresAt) && e.naturalKeyDigest === naturalKeyDigest);
          if (dup) {
            if (dup.owner !== owner) throw new PacsHttpError(403, 'forbidden', 'existing reservation belongs to another pairing; operator resolution required');
            if (dup.slots.length !== body.objectCount) throw new PacsHttpError(409, 'conflict', 'conflicting objectCount for existing reservation');
            saveIdempotency(owner, 'exports', key, reqDigest, dup.exportId, dup.expiresAt);
            persistState();
            return json(response, 201, exportReservationResponse(dup));
          }

          const forbiddenUids = new Set([ret.studyInstanceUid]);
          for (const inp of ret.inputs) {
            forbiddenUids.add(inp.seriesInstanceUid);
            for (const u of inp.expectedSopInstanceUids) forbiddenUids.add(u);
          }
          const allocUid = () => {
            let u = newDicomUid();
            while (forbiddenUids.has(u)) u = newDicomUid();
            forbiddenUids.add(u);
            return u;
          };

          const exportId = newId();
          const seriesInstanceUid = allocUid();
          const slots = Array.from({ length: body.objectCount }, (_, slot) => ({
            slot,
            sopInstanceUid: allocUid(),
            sha256: null,
            bytes: 0,
            sopClassUid: null,
            transferSyntaxUid: null,
            sourceImageSopUids: [],
          }));
          const expiresMs = Math.min(clock() + config.limits.retentionSeconds * 1000, Date.parse(ret.expiresAt));
          const expiresAt = new Date(expiresMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
          const exp = {
            exportId,
            retrievalId: ret.retrievalId,
            owner,
            principal: grant.principal,
            nodeId: node.id,
            profileRevision: node.profileRevision,
            destinationIdentity: node.destinationIdentity,
            family: body.family,
            method: body.method,
            resultDigest: body.resultDigest,
            mapping: body.mapping,
            naturalKeyDigest,
            sourceInventoryDigest,
            requestKeyDigest: sha256Bytes(Buffer.from(key)),
            seriesInstanceUid,
            status: 'staging',
            slots,
            manifestDigest: null,
            transferId: null,
            createdAt: isoNow(clock),
            expiresAt,
            deleted: false,
          };
          saveIdempotency(owner, 'exports', key, reqDigest, exportId, expiresAt);
          state.exports[exportId] = exp;
          persistState();
          writeAudit(owner, 'export-reserve', node.id, exportId, 'staging');
          return json(response, 201, exportReservationResponse(exp));
        }

        if (resource === 'exports' && route.length === 5 && route[3] === 'objects' && request.method === 'POST') {
          const exp = state.exports[route[2]];
          if (!exp || exp.owner !== owner || exp.deleted) throw new PacsHttpError(404, 'not-found', 'no such export');
          if (isExpired(exp.expiresAt)) throw new PacsHttpError(410, 'expired', 'export has expired');
          if (exp.status !== 'staging') throw new PacsHttpError(409, 'conflict', 'export is not in staging state');
          const slotIndex = Number(route[4]);
          if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= exp.slots.length) {
            throw new PacsHttpError(400, 'invalid-spec', 'slot out of range');
          }
          const bytes = await readBytesBody(request);
          if (!bytes.length) throw new PacsHttpError(400, 'invalid-spec', 'empty DICOM object');
          let parsed;
          try { parsed = parseDicom(bytes); } catch (err) { throw new PacsHttpError(400, 'invalid-spec', `invalid DICOM: ${err.message}`); }
          const slot = exp.slots[slotIndex];
          if (parsed.seriesInstanceUid !== exp.seriesInstanceUid || parsed.sopInstanceUid !== slot.sopInstanceUid) {
            throw new PacsHttpError(400, 'invalid-spec', 'DICOM UIDs do not match reserved export slot');
          }
          if (parsed.hasPrivateTags) throw new PacsHttpError(400, 'invalid-spec', 'private DICOM tags are forbidden');
          if (exp.family === 'derivedMR') {
            for (const tag of parsed.topLevelTags) {
              if (!ALLOWED_DERIVED_MR_TAGS.has(tag)) throw new PacsHttpError(400, 'invalid-spec', `disallowed DICOM tag (${tag})`);
            }
          }
          const node = nodes.find(n => n.id === exp.nodeId);
          if (!node.acceptedSopClasses.includes(parsed.sopClassUid)) throw new PacsHttpError(400, 'invalid-spec', 'SOPClassUID not accepted by destination');
          if (!node.acceptedTransferSyntaxes.includes(parsed.transferSyntaxUid)) throw new PacsHttpError(400, 'invalid-spec', 'TransferSyntaxUID not accepted by destination');
          const ret = state.retrievals[exp.retrievalId];
          if (
            parsed.studyInstanceUid !== ret.studyInstanceUid
            || parsed.patientId !== ret.patientId
            || parsed.issuerOfPatientId !== ret.issuerOfPatientId
            || JSON.stringify(parsed.originalAttributes) !== JSON.stringify(ret.originalAttributes)
          ) {
            throw new PacsHttpError(400, 'invalid-spec', 'serialized patient/study attributes mismatch source context');
          }
          for (const inp of ret.inputs) {
            if (inp.expectedSopInstanceUids.includes(parsed.sopInstanceUid) || inp.seriesInstanceUid === parsed.seriesInstanceUid) {
              throw new PacsHttpError(400, 'invalid-spec', 'source UID reuse is forbidden');
            }
          }
          const digest = sha256Bytes(bytes);
          if (slot.sha256) {
            if (slot.sha256 === digest) {
              return json(response, 200, { exportId: exp.exportId, slot: slotIndex, bytes: slot.bytes, sha256: digest, sopInstanceUid: slot.sopInstanceUid });
            }
            throw new PacsHttpError(409, 'conflict', 'slot already contains differing bytes');
          }
          const storedHash = storeBlob(owner, bytes);
          slot.sha256 = storedHash;
          slot.bytes = bytes.length;
          slot.sopClassUid = parsed.sopClassUid;
          slot.transferSyntaxUid = parsed.transferSyntaxUid;
          slot.sourceImageSopUids = parsed.sourceImageSopUids;
          persistState();
          return json(response, 200, { exportId: exp.exportId, slot: slotIndex, bytes: slot.bytes, sha256: storedHash, sopInstanceUid: slot.sopInstanceUid });
        }

        if (resource === 'exports' && route.length === 4 && route[3] === 'seal' && request.method === 'POST') {
          const exp = state.exports[route[2]];
          if (!exp || exp.owner !== owner || exp.deleted) throw new PacsHttpError(404, 'not-found', 'no such export');
          if (isExpired(exp.expiresAt)) throw new PacsHttpError(410, 'expired', 'export has expired');
          const ret = state.retrievals[exp.retrievalId];
          if (exp.status === 'sealed') return json(response, 200, sealedExportResponse(exp, ret));
          if (exp.status !== 'staging') throw new PacsHttpError(409, 'conflict', 'export cannot be sealed');
          if (exp.slots.some(s => !s.sha256)) throw new PacsHttpError(409, 'conflict', 'all reserved slots must be uploaded before sealing');
          const manifestVal = {
            sourceContextDigest: ret.manifestDigest,
            mapping: exp.mapping,
            method: exp.method,
            resultDigest: exp.resultDigest,
            profileRevision: exp.profileRevision,
            family: exp.family,
            seriesInstanceUid: exp.seriesInstanceUid,
            slots: exp.slots.map(s => ({
              slot: s.slot,
              sopInstanceUid: s.sopInstanceUid,
              bytes: s.bytes,
              sha256: s.sha256,
              sourceImageSopUids: s.sourceImageSopUids,
            })),
          };
          exp.manifestDigest = sha256Json(manifestVal);
          exp.status = 'sealed';
          persistState();
          writeAudit(owner, 'export-seal', exp.nodeId, exp.exportId, 'sealed');
          return json(response, 200, sealedExportResponse(exp, ret));
        }

        if (resource === 'exports' && route.length === 3 && request.method === 'DELETE') {
          markExportDeleted(owner, route[2]);
          writeAudit(owner, 'delete-export', null, route[2], 'deleting');
          queueMicrotask(() => { void runCleanups(); });
          return json(response, 202, { status: 'deleting' });
        }

        if (resource === 'transfers' && route.length === 2 && request.method === 'POST') {
          const key = requireKey(request);
          const body = await readJsonBody(request);
          for (const k of Object.keys(body || {})) if (!['exportId', 'manifestDigest', 'profileRevision'].includes(k)) throw new PacsHttpError(400, 'invalid-spec', `unknown field '${k}'`);
          if (!body?.exportId || !body?.manifestDigest || !body?.profileRevision) throw new PacsHttpError(400, 'invalid-spec', 'exportId, manifestDigest and profileRevision are required');
          const reqDigest = sha256Json(body);
          const existingTid = checkIdempotency(owner, 'transfers', key, reqDigest);
          if (existingTid && state.transfers[existingTid] && !state.transfers[existingTid].deleted) {
            const existingT = state.transfers[existingTid];
            if (existingT.state === 'paused') throw new PacsHttpError(409, 'transfer-paused', 'delivery transfer is paused');
            return json(response, 202, {
              transferId: existingT.transferId,
              exportId: existingT.resourceId,
              direction: existingT.direction,
              state: existingT.state,
              sequence: existingT.sequence,
              expiresAt: existingT.expiresAt,
            });
          }
          const exp = state.exports[body.exportId];
          if (!exp || exp.owner !== owner || exp.deleted) throw new PacsHttpError(404, 'not-found', 'no such export');
          if (isExpired(exp.expiresAt)) throw new PacsHttpError(410, 'expired', 'export has expired');
          if (exp.status !== 'sealed') throw new PacsHttpError(409, 'conflict', 'export must be sealed');
          if (exp.manifestDigest !== body.manifestDigest) throw new PacsHttpError(409, 'conflict', 'manifestDigest mismatch');
          const { node } = requireGrant(owner, exp.nodeId, 'store', exp.family);

          if (exp.transferId && state.transfers[exp.transferId]) {
            const existingT = state.transfers[exp.transferId];
            if (existingT.state === 'paused') throw new PacsHttpError(409, 'transfer-paused', 'delivery transfer is paused pending operator authorization');
            saveIdempotency(owner, 'transfers', key, reqDigest, existingT.transferId, existingT.expiresAt);
            persistState();
            return json(response, 202, {
              transferId: existingT.transferId,
              exportId: existingT.resourceId,
              direction: existingT.direction,
              state: existingT.state,
              sequence: existingT.sequence,
              expiresAt: existingT.expiresAt,
            });
          }
          if (node.profileRevision !== body.profileRevision || node.profileRevision !== exp.profileRevision) {
            throw new PacsHttpError(409, 'profile-changed', 'destination profileRevision changed');
          }
          const transferId = newId();
          const transfer = {
            transferId,
            owner,
            principal: exp.principal,
            direction: 'delivery',
            resourceId: exp.exportId,
            nodeId: exp.nodeId,
            profileRevision: exp.profileRevision,
            state: 'queued',
            sequence: 1,
            createdAt: isoNow(clock),
            expiresAt: exp.expiresAt,
            cancellationRequested: false,
            objects: exp.slots.map(s => ({ slot: s.slot, sopInstanceUid: s.sopInstanceUid, status: 'unsent', dispatchIntentPersisted: false, adapterOperationId: null, adapterLocalId: null, warning: null, error: null })),
            aggregateReceipt: null,
            verification: { query: null, readBack: null, commitment: null, viewer: null },
            warnings: [],
            error: null,
            revisionAuthorizations: [],
            deleted: false,
          };
          exp.transferId = transferId;
          saveIdempotency(owner, 'transfers', key, reqDigest, transferId, transfer.expiresAt);
          state.transfers[transferId] = transfer;
          persistState();
          writeAudit(owner, 'delivery-create', exp.nodeId, transferId, 'queued');
          queueMicrotask(() => { void runDelivery(transferId); });
          return json(response, 202, {
            transferId,
            exportId: exp.exportId,
            direction: 'delivery',
            state: 'queued',
            sequence: 1,
            expiresAt: transfer.expiresAt,
          });
        }

        if (resource === 'transfers' && route.length === 3 && request.method === 'GET') {
          const t = state.transfers[route[2]];
          if (!t || t.owner !== owner || t.deleted) throw new PacsHttpError(404, 'not-found', 'no such transfer');
          if (isExpired(t.expiresAt)) throw new PacsHttpError(410, 'expired', 'transfer has expired');
          return json(response, 200, transferSnapshot(t));
        }

        if (resource === 'transfers' && route.length === 4 && route[3] === 'events' && request.method === 'GET') {
          const t = state.transfers[route[2]];
          if (!t || t.owner !== owner || t.deleted) throw new PacsHttpError(404, 'not-found', 'no such transfer');
          if (isExpired(t.expiresAt)) throw new PacsHttpError(410, 'expired', 'transfer has expired');
          response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
          const send = (name, data) => response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
          const snap = transferSnapshot(t);
          send('state', snap);
          if (TERMINAL_OR_PAUSED.has(t.state)) {
            send('done', snap);
            response.end();
            return null;
          }
          if (!listeners.has(t.transferId)) listeners.set(t.transferId, new Set());
          const listener = (name, data) => {
            send(name, data);
            if (name === 'done') {
              clearInterval(keepalive);
              response.end();
            }
          };
          listeners.get(t.transferId).add(listener);
          const keepalive = setInterval(() => response.write(': keepalive\n\n'), 15000);
          request.on('close', () => {
            clearInterval(keepalive);
            listeners.get(t.transferId)?.delete(listener);
          });
          return null;
        }

        if (resource === 'transfers' && route.length === 4 && route[3] === 'cancel' && request.method === 'POST') {
          const t = state.transfers[route[2]];
          if (!t || t.owner !== owner || t.deleted) throw new PacsHttpError(404, 'not-found', 'no such transfer');
          if (isExpired(t.expiresAt)) throw new PacsHttpError(410, 'expired', 'transfer has expired');
          let emitDone = false;
          if (!t.cancellationRequested) {
            t.cancellationRequested = true;
            if (t.state === 'queued') {
              t.state = 'cancelled';
              emitDone = true;
              if (t.direction === 'retrieval' && state.retrievals[t.resourceId]) state.retrievals[t.resourceId].status = 'cancelled';
            }
            t.sequence += 1;
            persistState();
          }
          if (emitDone) emitTransfer(t, true);
          writeAudit(owner, 'transfer-cancel', t.nodeId, t.transferId, 'ok');
          return json(response, 200, transferSnapshot(t));
        }

        if (resource === 'transfers' && route.length === 4 && route[3] === 'retry' && request.method === 'POST') {
          const key = requireKey(request);
          const id = route[2];
          const reqDigest = sha256Json({ transferId: id });
          const existingId = checkIdempotency(owner, `retry:${id}`, key, reqDigest);
          if (existingId && state.transfers[existingId] && !state.transfers[existingId].deleted) {
            if (state.transfers[existingId].state === 'paused') throw new PacsHttpError(409, 'transfer-paused', 'transfer is paused');
            return json(response, 202, transferSnapshot(state.transfers[existingId]));
          }
          const t = state.transfers[id];
          if (!t || t.owner !== owner || t.deleted) throw new PacsHttpError(404, 'not-found', 'no such transfer');
          if (isExpired(t.expiresAt)) throw new PacsHttpError(410, 'expired', 'transfer has expired');

          if (t.direction === 'retrieval') {
            if (!['failed', 'cancelled'].includes(t.state)) return json(response, 202, transferSnapshot(t));
            const { node } = requireGrant(owner, t.nodeId, 'retrieve');
            if (node.profileRevision !== t.profileRevision) throw new PacsHttpError(409, 'profile-changed', 'node profileRevision changed');
            const ret = state.retrievals[t.resourceId];
            const adapter = adapters.get(t.nodeId);
            for (const inp of ret.inputs) {
              const live = await adapter.seriesInventory(ret.studyInstanceUid, inp.seriesInstanceUid);
              if (JSON.stringify(live) !== JSON.stringify(inp.expectedSopInstanceUids)) {
                throw new PacsHttpError(409, 'conflict', 'remote series inventory changed; start a fresh search');
              }
            }
            ret.status = 'queued';
            ret.error = null;
            t.state = 'queued';
            t.cancellationRequested = false;
            t.error = null;
            t.sequence += 1;
            saveIdempotency(owner, `retry:${id}`, key, reqDigest, id, t.expiresAt);
            persistState();
            queueMicrotask(() => { void runRetrieval(id); });
            return json(response, 202, transferSnapshot(t));
          }

          if (t.state === 'paused') throw new PacsHttpError(409, 'transfer-paused', 'delivery transfer is paused; operator authorization required');
          const exp = state.exports[t.resourceId];
          const { node } = requireGrant(owner, t.nodeId, 'store', exp.family);
          if (node.profileRevision !== t.profileRevision) {
            t.state = 'paused';
            t.sequence += 1;
            persistState();
            emitTransfer(t, true);
            throw new PacsHttpError(409, 'transfer-paused', 'destination profileRevision changed; delivery paused');
          }
          if (t.objects.some(o => o.status === 'unknown')) {
            throw new PacsHttpError(409, 'conflict', 'cannot retry delivery while any slot has an unknown outcome');
          }
          if (t.state === 'accepted') return json(response, 202, transferSnapshot(t));
          for (const o of t.objects) {
            if (o.status === 'rejected') {
              o.status = 'unsent';
              o.dispatchIntentPersisted = false;
              o.error = null;
            }
          }
          t.state = 'queued';
          t.cancellationRequested = false;
          t.sequence += 1;
          saveIdempotency(owner, `retry:${id}`, key, reqDigest, id, t.expiresAt);
          persistState();
          queueMicrotask(() => { void runDelivery(id); });
          return json(response, 202, transferSnapshot(t));
        }

        throw new PacsHttpError(404, 'not-found', 'no such endpoint');
      } catch (err) {
        if (err instanceof PacsHttpError) return fail(response, err.status, err.code, err.message);
        return fail(response, 503, 'runner-unavailable', err?.message || 'PACS gateway error');
      }
    },
  };

  void runCleanups();
  return api;
}
