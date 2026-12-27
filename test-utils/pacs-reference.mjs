// Node reference implementation of the paired PACS gateway protocol
// (docs/architecture/pacs-transfer-protocol.md, Stage 1 of #988).
// Shares the exact wire contract with exes/compute-server/src/pacs/.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  ALLOWED_DERIVED_MR_TAGS,
  ALLOWED_SEG_TAGS,
  ALLOWED_SR_TAGS,
  COERCIBLE_READBACK_ATTRIBUTES,
  IMMUTABLE_READBACK_ATTRIBUTES,
  SOP_COMPREHENSIVE_SR_STORAGE,
  SOP_ENHANCED_SR_STORAGE,
  SOP_MR_IMAGE_STORAGE,
  SOP_SEG_STORAGE,
  TS_EXPLICIT_VR_LE,
  TS_IMPLICIT_VR_LE,
  compareReadBack,
  isAllowedDerivedMrNestedTag,
  isAllowedSegNestedTag,
  isAllowedSrNestedTag,
  isValidUid,
  itemAscii,
  itemDsVec,
  itemF64,
  itemSeq,
  itemU16,
  itemU16Vec,
  itemU32Vec,
  newDicomUid,
  parseDicom,
} from './pacs-dicom.mjs';

const SINGLE_OWNER = 'single-owner';
const TERMINAL_OR_PAUSED = new Set(['ready', 'paused', 'accepted', 'partial', 'cancelled', 'failed', 'unknown']);
const ACTIVE_STATES = new Set(['queued', 'receiving', 'validating', 'sending', 'reconciling']);

function isoNow(clock = Date.now) {
  return new Date(clock()).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isoAt(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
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
  if (mods.length) {
    const studyMods = (study.series || []).map(s => String(s.modality || '').toLowerCase());
    if (!studyMods.some(sm => mods.some(m => m.toLowerCase() === sm))) return false;
  }
  return true;
}

function arraysClose(a, b, tol = 1e-3) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return false;
  return a.every((v, i) => Number.isFinite(v) && Number.isFinite(b[i]) && Math.abs(v - b[i]) <= tol);
}

export function computeDeliveryOutcome(objects, cancellationRequested) {
  if (objects.some(o => o.status === 'unknown')) return 'unknown';
  const accepted = objects.filter(o => o.status === 'accepted' || o.status === 'accepted_with_warning').length;
  if (objects.length > 0 && accepted === objects.length) return 'accepted';
  if (accepted > 0) return 'partial';
  if (cancellationRequested) return 'cancelled';
  return 'failed';
}

class RetrieveFailure extends Error {
  constructor(code, message, partialLocalIds = []) {
    super(message);
    this.code = code;
    this.partialLocalIds = partialLocalIds;
  }
}

export class MemoryPacsBackend {
  constructor() {
    this.remote = new Map();
    this.localCopies = new Map();
    this.storeBehavior = { type: 'accept_all' };
    this.delayMs = 0;
    this.nextOp = 0;
    this.storeCalls = 0;
    this.retrieveCalls = 0;
    this.onVerifyQuery = null;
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

function dicomJsonValue(obj, tag) {
  const entry = obj?.[tag];
  if (!entry || !Array.isArray(entry.Value) || !entry.Value.length) return '';
  const first = entry.Value[0];
  if (first && typeof first === 'object') {
    return ['Alphabetic', 'Ideographic', 'Phonetic']
      .map(key => String(first[key] ?? '').trim()).join('=').replace(/=+$/, '');
  }
  return String(first ?? '').trim();
}

function dicomJsonNumber(obj, tag) {
  const entry = obj?.[tag];
  if (!entry || !Array.isArray(entry.Value) || !entry.Value.length) return null;
  const n = Number(entry.Value[0]);
  return Number.isFinite(n) ? n : null;
}

function extractMultipartDicom(contentType, bodyBuf) {
  const ct = String(contentType || '');
  const lower = ct.toLowerCase();
  if (!lower.includes('multipart/related')) {
    return bodyBuf;
  }
  const m = ct.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m) throw new Error('multipart/related response missing boundary parameter');
  const boundary = m[1] || m[2];
  const delim = Buffer.from(`--${boundary}`);
  let pos = bodyBuf.indexOf(delim);
  while (pos >= 0) {
    pos += delim.length;
    if (bodyBuf.subarray(pos, pos + 2).equals(Buffer.from('--'))) break;
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2;
    else if (bodyBuf[pos] === 0x0a) pos += 1;
    let sep = bodyBuf.indexOf(Buffer.from('\r\n\r\n'), pos);
    let sepLen = 4;
    if (sep < 0) {
      sep = bodyBuf.indexOf(Buffer.from('\n\n'), pos);
      sepLen = 2;
    }
    if (sep < 0) break;
    const partStart = sep + sepLen;
    const next = bodyBuf.indexOf(delim, partStart);
    if (next < 0) break;
    let partEnd = next;
    if (partEnd >= 2 && bodyBuf[partEnd - 2] === 0x0d && bodyBuf[partEnd - 1] === 0x0a) partEnd -= 2;
    else if (partEnd >= 1 && bodyBuf[partEnd - 1] === 0x0a) partEnd -= 1;
    const part = bodyBuf.subarray(partStart, partEnd);
    if (part.length > 0) return Buffer.from(part);
    pos = next;
  }
  throw new Error('multipart/related response contained no DICOM part');
}

function classifyStowResponse(status, bodyText, expectedSopUid) {
  if (status >= 500 || status === 408 || status === 429) {
    return {
      outcome: 'unknown',
      adapterOperationId: null,
      adapterLocalId: null,
      warning: null,
      error: `STOW-RS returned ambiguous HTTP ${status}`,
    };
  }
  if (status >= 400 && status < 500) {
    return {
      outcome: 'rejected',
      adapterOperationId: null,
      adapterLocalId: null,
      warning: null,
      error: `STOW-RS rejected object with HTTP ${status}`,
    };
  }
  if (status !== 200 && status !== 202) {
    return {
      outcome: 'unknown',
      adapterOperationId: null,
      adapterLocalId: null,
      warning: null,
      error: `STOW-RS returned unexpected HTTP ${status}`,
    };
  }
  let doc;
  try {
    doc = JSON.parse(bodyText);
  } catch {
    return {
      outcome: 'unknown',
      adapterOperationId: null,
      adapterLocalId: null,
      warning: null,
      error: 'STOW-RS returned non-JSON receipt',
    };
  }
  const failedSeq = doc?.['00081198']?.Value || [];
  for (const item of failedSeq) {
    const uid = dicomJsonValue(item, '00081155');
    if (!uid || uid === expectedSopUid) {
      const reason = dicomJsonNumber(item, '00081197');
      return {
        outcome: 'rejected',
        adapterOperationId: null,
        adapterLocalId: null,
        warning: null,
        error: reason != null ? `STOW-RS failure reason 0x${reason.toString(16)}` : 'STOW-RS failed SOP instance',
      };
    }
  }
  const refSeq = doc?.['00081199']?.Value || [];
  for (const item of refSeq) {
    const uid = dicomJsonValue(item, '00081155');
    if (uid === expectedSopUid) {
      const warn = dicomJsonNumber(item, '00081196');
      if (warn != null) {
        return {
          outcome: 'accepted_with_warning',
          adapterOperationId: null,
          adapterLocalId: null,
          warning: `STOW-RS warning reason 0x${warn.toString(16)}`,
          error: null,
        };
      }
      return {
        outcome: 'accepted',
        adapterOperationId: null,
        adapterLocalId: null,
        warning: null,
        error: null,
      };
    }
  }
  return {
    outcome: 'unknown',
    adapterOperationId: null,
    adapterLocalId: null,
    warning: null,
    error: 'STOW-RS receipt omitted expected SOPInstanceUID',
  };
}

function createDicomWebAdapter(cfg) {
  const qidoUrl = String(cfg.qidoUrl || '').replace(/\/+$/, '');
  const wadoUrl = String(cfg.wadoUrl || qidoUrl).replace(/\/+$/, '');
  const stowUrl = String(cfg.stowUrl || qidoUrl).replace(/\/+$/, '');
  const authHeader = cfg.bearerToken
    ? `Bearer ${cfg.bearerToken}`
    : (cfg.username ? `Basic ${Buffer.from(`${cfg.username}:${cfg.password || ''}`).toString('base64')}` : null);
  const headers = extra => ({ ...(authHeader ? { Authorization: authHeader } : {}), ...extra });

  const qidoGet = async (url, query = {}) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v != null && String(v).trim() !== '') params.set(k, String(v).trim());
    }
    const qs = params.toString();
    const res = await fetch(`${url}${qs ? `?${qs}` : ''}`, {
      headers: headers({ Accept: 'application/dicom+json' }),
      redirect: 'manual',
    });
    if (res.status === 204) return [];
    if (!res.ok) throw new Error(`QIDO-RS returned ${res.status}`);
    const text = await res.text();
    if (!text.trim()) return [];
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  };

  return {
    kind: 'dicomweb',
    sharedLocalStoreKey: null,
    async find(filters, maxStudies = 50) {
      const cap = Math.max(1, maxStudies) + 1;
      const studyDocs = await qidoGet(`${qidoUrl}/studies`, {
        PatientID: filters.patientId,
        PatientName: filters.patientName,
        StudyDate: filters.studyDate,
        AccessionNumber: filters.accessionNumber,
        StudyInstanceUID: filters.studyInstanceUid,
        StudyDescription: filters.studyDescription,
        ModalitiesInStudy: filters.modality,
        limit: String(cap),
      });
      const studies = [];
      for (const s of studyDocs.slice(0, cap)) {
        const studyUid = dicomJsonValue(s, '0020000D');
        if (!studyUid) continue;
        const seriesDocs = await qidoGet(`${qidoUrl}/studies/${encodeURIComponent(studyUid)}/series`, {
          Modality: filters.modality,
        });
        const series = seriesDocs
          .filter(sr => dicomJsonValue(sr, '0020000E'))
          .map(sr => ({
            seriesInstanceUid: dicomJsonValue(sr, '0020000E'),
            modality: dicomJsonValue(sr, '00080060'),
            seriesDescription: dicomJsonValue(sr, '0008103E'),
            seriesNumber: dicomJsonNumber(sr, '00200011'),
            instanceCount: dicomJsonNumber(sr, '00201209'),
          }));
        studies.push({
          studyInstanceUid: studyUid,
          patientId: dicomJsonValue(s, '00100020'),
          issuerOfPatientId: dicomJsonValue(s, '00100021'),
          patientName: dicomJsonValue(s, '00100010'),
          patientBirthDate: dicomJsonValue(s, '00100030'),
          patientSex: dicomJsonValue(s, '00100040'),
          accessionNumber: dicomJsonValue(s, '00080050'),
          studyDate: dicomJsonValue(s, '00080020'),
          studyDescription: dicomJsonValue(s, '00081030'),
          series,
        });
      }
      return studies;
    },
    async seriesInventory(studyUid, seriesUid) {
      const docs = await qidoGet(
        `${qidoUrl}/studies/${encodeURIComponent(studyUid)}/series/${encodeURIComponent(seriesUid)}/instances`,
      );
      return [...new Set(docs.map(d => dicomJsonValue(d, '00080018')).filter(Boolean))].sort();
    },
    async retrieveInstances(studyUid, seriesUid, sopUids, spoolLimitBytes, stopped = () => false) {
      const out = [];
      let totalBytes = 0;
      for (const sopUid of sopUids) {
        if (stopped()) break;
        const res = await fetch(
          `${wadoUrl}/studies/${encodeURIComponent(studyUid)}/series/${encodeURIComponent(seriesUid)}/instances/${encodeURIComponent(sopUid)}`,
          {
            headers: headers({ Accept: 'multipart/related; type="application/dicom", application/dicom' }),
            redirect: 'manual',
          },
        );
        if (res.status === 404) {
          throw new RetrieveFailure('inventory-changed', `expected instance missing from WADO-RS`, []);
        }
        if (!res.ok) {
          throw new RetrieveFailure('retrieve-failed', `WADO-RS returned ${res.status}`, []);
        }
        const raw = Buffer.from(await res.arrayBuffer());
        const bytes = extractMultipartDicom(res.headers.get('content-type'), raw);
        totalBytes += bytes.length;
        if (totalBytes > spoolLimitBytes) {
          throw new RetrieveFailure('quota-exceeded', 'gateway WADO-RS receiver spool limit exceeded', []);
        }
        out.push({ sopInstanceUid: sopUid, bytes, adapterLocalId: null });
      }
      return out;
    },
    async storeObject(_slot, sopUid, bytes) {
      const boundary = `nd-stow-${newId()}`;
      const head = Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`);
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
      const payload = Buffer.concat([head, Buffer.from(bytes), tail]);
      let res;
      try {
        res = await fetch(`${stowUrl}/studies`, {
          method: 'POST',
          headers: headers({
            'Content-Type': `multipart/related; type="application/dicom"; boundary=${boundary}`,
            Accept: 'application/dicom+json',
          }),
          body: payload,
          redirect: 'manual',
        });
      } catch (err) {
        return { outcome: 'unknown', adapterOperationId: null, adapterLocalId: null, warning: null, error: err?.message || 'STOW-RS transport error' };
      }
      let bodyText;
      try {
        bodyText = await res.text();
      } catch {
        return { outcome: 'unknown', adapterOperationId: null, adapterLocalId: null, warning: null, error: 'STOW-RS body read failed' };
      }
      return classifyStowResponse(res.status, bodyText, sopUid);
    },
    async verifyQuery(studyUid, seriesUid, sopUid) {
      const docs = await qidoGet(
        `${qidoUrl}/studies/${encodeURIComponent(studyUid)}/series/${encodeURIComponent(seriesUid)}/instances`,
        { SOPInstanceUID: sopUid },
      );
      return docs.some(d => dicomJsonValue(d, '00080018') === sopUid);
    },
    async deleteLocal() {},
    async purgeLocalSops() {},
    async listLocalInstances() {
      return [];
    },
  };
}

function createOrthancAdapter(cfg) {
  const baseUrl = cfg.baseUrl.replace(/\/+$/, '');
  const auth = cfg.username ? `Basic ${Buffer.from(`${cfg.username}:${cfg.password || ''}`).toString('base64')}` : null;
  const headers = extra => ({ ...(auth ? { Authorization: auth } : {}), ...extra });

  const getJson = async path => {
    const res = await fetch(`${baseUrl}${path}`, { headers: headers({}) });
    if (!res.ok) throw new Error(`Orthanc GET returned ${res.status}`);
    return res.json();
  };
  const postJson = async (path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Orthanc POST returned ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  };
  const del = async path => {
    const res = await fetch(`${baseUrl}${path}`, { method: 'DELETE', headers: headers({}) });
    if (!res.ok && res.status !== 404) throw new Error(`Orthanc DELETE returned ${res.status}`);
  };
  const pendingJobs = new Set();
  const jobState = async path => {
    const response = await fetch(baseUrl + path, { headers: headers({}), signal: AbortSignal.timeout(3000) });
    if (response.status === 404) {
      pendingJobs.delete(path);
      return 'Missing';
    }
    if (!response.ok) throw new Error('Orthanc job poll failed');
    const { State } = await response.json();
    if (State === 'Success' || State === 'Failure') {
      try {
        await del(path);
        pendingJobs.delete(path);
      } catch {
        pendingJobs.add(path);
      }
    }
    return State;
  };
  const waitForJob = async (id, retrieval) => {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id || '')) throw new Error('Invalid Orthanc job ID');
    const path = `/jobs/${id}`;
    const deadline = Date.now() + (retrieval ? 120000 : 30000);
    while (Date.now() < deadline) {
      const status = await jobState(path).catch(() => 'Unavailable');
      if (['Success', 'Failure', 'Missing'].includes(status)) return status;
      await new Promise(r => setTimeout(r, status === 'Unavailable' ? 500 : 50));
    }
    if (retrieval) await postJson(path + '/cancel', {}).catch(() => {});
    pendingJobs.add(path);
    return 'Timeout';
  };
  const runQuery = async (level, query, maxAnswers = Infinity) => {
    const created = await postJson(`/modalities/${cfg.modality}/query`, { Level: level, Query: query });
    const qid = created.ID;
    try {
      const indices = await getJson(`/queries/${qid}/answers`);
      const out = [];
      for (const idx of indices) {
        if (out.length >= maxAnswers) break;
        out.push(await getJson(`/queries/${qid}/answers/${idx}/content?simplify`));
      }
      return out;
    } finally {
      await del(`/queries/${qid}`).catch(() => {});
    }
  };
  const str = (o, k) => (o?.[k] == null ? '' : String(o[k]).trim());

  return {
    kind: 'orthanc',
    async reapJobs() {
      for (const path of [...pendingJobs]) await jobState(path).catch(() => {});
    },
    sharedLocalStoreKey: `orthanc:${baseUrl}`,
    async find(filters, maxStudies = 50) {
      const cap = Math.max(1, maxStudies) + 1;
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
      }, cap);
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
          instanceCount: str(s, 'NumberOfSeriesRelatedInstances') ? Number.parseInt(str(s, 'NumberOfSeriesRelatedInstances'), 10) : null,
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
        throw new RetrieveFailure('quota-exceeded', 'gateway Orthanc receiver spool limit exceeded', []);
      }
      const created = await postJson(`/modalities/${cfg.modality}/query`, {
        Level: 'Series',
        Query: { StudyInstanceUID: studyUid, SeriesInstanceUID: seriesUid },
      });
      const qid = created.ID;
      try {
        const params = cfg.retrieveMethod === 'c-get'
          ? { RetrieveMethod: 'C-GET' }
          : { TargetAet: cfg.moveTargetAet || (await getJson('/system')).DicomAet };
        const { ID } = await postJson(`/queries/${qid}/retrieve`, { ...params, Synchronous: false });
        if (await waitForJob(ID, true) !== 'Success') throw new Error('Orthanc retrieval failed');
      } finally {
        await del(`/queries/${qid}`).catch(() => {});
      }
      const partialLocalIds = [];
      const collectReceivedIds = async () => {
        const found = await postJson('/tools/find', {
          Level: 'Instance',
          Query: { StudyInstanceUID: studyUid, SeriesInstanceUID: seriesUid },
        }).catch(() => []);
        for (const id of found) {
          if (!partialLocalIds.includes(id)) partialLocalIds.push(id);
        }
      };
      const statsAfter = await getJson('/statistics');
      if (Number(statsAfter.TotalDiskSize || 0) > spoolLimitBytes) {
        await collectReceivedIds();
        throw new RetrieveFailure('quota-exceeded', 'gateway Orthanc receiver spool limit exceeded', partialLocalIds);
      }
      const out = [];
      for (const sopUid of sopUids) {
        const found = await postJson('/tools/find', {
          Level: 'Instance',
          Query: { StudyInstanceUID: studyUid, SeriesInstanceUID: seriesUid, SOPInstanceUID: sopUid },
        });
        const orthancId = found[0];
        if (!orthancId) {
          await collectReceivedIds();
          throw new RetrieveFailure('inventory-changed', `expected instance not received by gateway Orthanc`, partialLocalIds);
        }
        partialLocalIds.push(orthancId);
        const resp = await fetch(`${baseUrl}/instances/${orthancId}/file`, { headers: headers({}) });
        if (!resp.ok) {
          throw new RetrieveFailure('retrieve-failed', `Orthanc instance download returned ${resp.status}`, partialLocalIds);
        }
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
      const status = await waitForJob(jobId, false);
      // A missing receipt cannot rule out a successful remote write.
      return {
        outcome: status === 'Success' ? 'accepted' : 'unknown',
        adapterOperationId: jobId,
        adapterLocalId: localId,
        warning: null,
        error: status === 'Success' ? null : 'Orthanc C-STORE outcome uncertain',
      };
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
    async purgeLocalSops(sopUids, extraLocalIds = []) {
      const deleted = new Set();
      for (const id of extraLocalIds) {
        if (!deleted.has(id)) {
          deleted.add(id);
          await del(`/instances/${id}`);
        }
      }
      for (const sopUid of sopUids) {
        const found = await postJson('/tools/find', {
          Level: 'Instance',
          Query: { SOPInstanceUID: sopUid },
        });
        if (!Array.isArray(found)) throw new Error('Orthanc /tools/find returned non-array');
        for (const id of found) {
          if (typeof id !== 'string') throw new Error('Orthanc /tools/find returned non-string ID');
          if (!deleted.has(id)) {
            deleted.add(id);
            await del(`/instances/${id}`);
          }
        }
        const remaining = await postJson('/tools/find', {
          Level: 'Instance',
          Query: { SOPInstanceUID: sopUid },
        });
        if (!Array.isArray(remaining) || remaining.length > 0) {
          throw new Error(`gateway local Orthanc still retains ${Array.isArray(remaining) ? remaining.length : 'unknown'} stale copy(ies) of requested instance`);
        }
      }
    },
    async listLocalInstances() {
      const ids = await getJson('/instances');
      const out = [];
      for (const id of ids) {
        try {
          const tags = await getJson(`/instances/${id}/simplified-tags`);
          out.push({ localId: id, sopInstanceUid: str(tags, 'SOPInstanceUID') });
        } catch {
          // Instance deleted concurrently.
        }
      }
      return out;
    },
  };
}

function createMemoryAdapter(mem, key) {
  return {
    kind: 'memory',
    sharedLocalStoreKey: `memory:${key}`,
    async find(filters, maxStudies = 50) {
      const cap = Math.max(1, maxStudies) + 1;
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
          if (studies.size >= cap) continue;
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
      mem.retrieveCalls += 1;
      if (mem.delayMs > 0) await new Promise(r => setTimeout(r, mem.delayMs));
      let spool = 0;
      for (const b of mem.localCopies.values()) spool += b.length;
      const out = [];
      const created = [];
      for (const uid of sopUids) {
        const bytes = mem.remote.get(uid);
        if (!bytes) {
          for (const id of created) mem.localCopies.delete(id);
          throw new RetrieveFailure('inventory-changed', `remote instance no longer available`, []);
        }
        spool += bytes.length;
        if (spool > spoolLimitBytes) {
          for (const id of created) mem.localCopies.delete(id);
          throw new RetrieveFailure('quota-exceeded', 'gateway receiver spool limit exceeded', []);
        }
        mem.nextOp += 1;
        const localId = `mem-local-${mem.nextOp}`;
        mem.localCopies.set(localId, bytes);
        created.push(localId);
        out.push({ sopInstanceUid: uid, bytes, adapterLocalId: localId });
      }
      return out;
    },
    async storeObject(slot, sopUid, bytes) {
      mem.storeCalls += 1;
      if (mem.delayMs > 0) await new Promise(r => setTimeout(r, mem.delayMs));
      mem.nextOp += 1;
      const opId = `mem-op-${mem.nextOp}`;
      const localId = `mem-stage-${mem.nextOp}`;
      mem.localCopies.set(localId, Buffer.from(bytes));
      const storedBytes = typeof mem.storeTransform === 'function'
        ? Buffer.from(mem.storeTransform(slot, bytes))
        : Buffer.from(bytes);
      const b = mem.storeBehavior || { type: 'accept_all' };
      if (b.type === 'reject_duplicate' && mem.remote.has(sopUid)) {
        return { outcome: 'rejected', adapterOperationId: opId, adapterLocalId: localId, warning: null, error: `duplicate SOPInstanceUID rejected` };
      }
      if (b.type === 'reject_slot' && b.slot === slot) {
        return { outcome: 'rejected', adapterOperationId: opId, adapterLocalId: localId, warning: null, error: `simulated rejection for slot ${slot}` };
      }
      if (b.type === 'unknown_slot' && b.slot === slot) {
        return { outcome: 'unknown', adapterOperationId: opId, adapterLocalId: localId, warning: null, error: 'lost destination acknowledgement' };
      }
      if (b.type === 'warn_slot' && b.slot === slot) {
        mem.remote.set(sopUid, storedBytes);
        return { outcome: 'accepted_with_warning', adapterOperationId: opId, adapterLocalId: localId, warning: 'destination coerced optional attribute', error: null };
      }
      mem.remote.set(sopUid, storedBytes);
      return { outcome: 'accepted', adapterOperationId: opId, adapterLocalId: localId, warning: null, error: null };
    },
    async verifyQuery(_studyUid, _seriesUid, sopUid) {
      if (typeof mem.onVerifyQuery === 'function') await mem.onVerifyQuery(sopUid);
      return mem.remote.has(sopUid);
    },
    async deleteLocal(localIds) {
      for (const id of localIds) mem.localCopies.delete(id);
    },
    async purgeLocalSops(sopUids, extraLocalIds = []) {
      for (const id of extraLocalIds) mem.localCopies.delete(id);
      const sopSet = new Set(sopUids);
      for (const [localId, bytes] of [...mem.localCopies.entries()]) {
        try {
          if (sopSet.has(parseDicom(bytes).sopInstanceUid)) mem.localCopies.delete(localId);
        } catch {
          // Ignore unparseable entries.
        }
      }
    },
    async listLocalInstances() {
      const out = [];
      for (const [localId, bytes] of mem.localCopies.entries()) {
        try {
          const parsed = parseDicom(bytes);
          out.push({ localId, sopInstanceUid: parsed.sopInstanceUid });
        } catch {
          out.push({ localId, sopInstanceUid: '' });
        }
      }
      return out;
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

export function createPacsGateway({
  dataPath,
  config,
  singleOwner,
  sessions,
  owners,
  persistAuth = null,
  clock = Date.now,
  sweepIntervalMs = 30000,
}) {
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
  const rawState = readJson(statePath, {});
  const state = {
    searches: rawState.searches || {},
    retrievals: rawState.retrievals || {},
    exports: rawState.exports || {},
    transfers: rawState.transfers || {},
    idempotency: rawState.idempotency || {},
    pendingCleanups: rawState.pendingCleanups || [],
    blobRefs: rawState.blobRefs || {},
    pendingUnlinks: rawState.pendingUnlinks || [],
    expiredTombstones: rawState.expiredTombstones || {},
  };
  let grants = readJson(grantsPath, []);
  const protectedDeliveries = readJson(protectedPath, []);
  const listeners = new Map();
  const memoryBackends = new Map();
  const adapters = new Map();
  const activeTransfers = new Set();
  const pauseRequested = new Set();
  const idempotencyLocks = new Map();
  const receiverLocks = new Map();
  let cleanupChain = Promise.resolve();
  let closed = false;

  const nodes = config.nodes.map(n => {
    const merged = {
      acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
      acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
      verification: ['query'],
      outputFamilies: ['derivedMR'],
      allowedCoercions: [],
      pixelTolerance: 1e-3,
      geometryToleranceMm: 1e-3,
      ...n,
    };
    for (const fam of merged.outputFamilies) {
      if (fam === 'derivedMR') {
        if (!merged.acceptedSopClasses.includes(SOP_MR_IMAGE_STORAGE)) {
          throw new Error("PACS node outputFamily 'derivedMR' requires MR Image Storage in acceptedSopClasses");
        }
      } else if (fam === 'seg') {
        if (!merged.acceptedSopClasses.includes(SOP_SEG_STORAGE)) {
          throw new Error("PACS node outputFamily 'seg' requires Segmentation Storage (1.2.840.10008.5.1.4.1.1.66.4) in acceptedSopClasses");
        }
      } else if (fam === 'sr') {
        if (!merged.acceptedSopClasses.includes(SOP_COMPREHENSIVE_SR_STORAGE) && !merged.acceptedSopClasses.includes(SOP_ENHANCED_SR_STORAGE)) {
          throw new Error("PACS node outputFamily 'sr' requires Comprehensive SR or Enhanced SR in acceptedSopClasses");
        }
      } else {
        throw new Error(`unsupported PACS outputFamily '${fam}' (expected 'derivedMR', 'seg', or 'sr')`);
      }
    }
    if (!Number.isFinite(merged.pixelTolerance) || merged.pixelTolerance < 0) {
      throw new Error('PACS node pixelTolerance must be finite and >= 0');
    }
    if (!Number.isFinite(merged.geometryToleranceMm) || merged.geometryToleranceMm < 0) {
      throw new Error('PACS node geometryToleranceMm must be finite and >= 0');
    }
    if ((merged.verification || []).includes('readBack') && !(merged.operations || []).includes('retrieve')) {
      throw new Error("PACS node verification 'readBack' requires 'retrieve' in operations");
    }
    if (merged.destinationProduct !== undefined && merged.destinationProduct !== null) {
      if (!String(merged.destinationProduct.name || '').trim() || !String(merged.destinationProduct.version || '').trim()) {
        throw new Error('PACS node destinationProduct requires non-empty name and version');
      }
    }
    if (merged.viewerProduct !== undefined && merged.viewerProduct !== null) {
      if (!String(merged.viewerProduct.name || '').trim() || !String(merged.viewerProduct.version || '').trim()) {
        throw new Error('PACS node viewerProduct requires non-empty name and version');
      }
    }
    if (String(merged.coercionPolicy || '').trim().toLowerCase() === 'none' && (merged.allowedCoercions || []).length > 0) {
      throw new Error("PACS node coercionPolicy 'none' cannot be combined with non-empty allowedCoercions");
    }
    const immutableSet = new Set(IMMUTABLE_READBACK_ATTRIBUTES.map(a => a.toLowerCase()));
    const coercibleSet = new Set(COERCIBLE_READBACK_ATTRIBUTES.map(a => a.toLowerCase()));
    for (const attr of merged.allowedCoercions || []) {
      const trimmed = String(attr ?? '').trim();
      if (!trimmed) throw new Error('PACS node allowedCoercions entries must be non-empty');
      if (immutableSet.has(trimmed.toLowerCase())) {
        throw new Error(`PACS node allowedCoercions cannot permit immutable attribute '${trimmed}'`);
      }
      if (!coercibleSet.has(trimmed.toLowerCase())) {
        throw new Error(`PACS node allowedCoercions contains unsupported attribute '${trimmed}'`);
      }
    }
    return merged;
  });

  const buildAdapter = node => {
    if (node.adapter.type === 'orthanc') return createOrthancAdapter(node.adapter);
    if (node.adapter.type === 'dicomweb') return createDicomWebAdapter(node.adapter);
    if (node.adapter.type === 'memory') {
      const key = node.adapter.name || node.id;
      const mem = node.adapter.backend || memoryBackends.get(key) || new MemoryPacsBackend();
      memoryBackends.set(key, mem);
      return createMemoryAdapter(mem, key);
    }
    throw new Error(`unsupported adapter type ${node.adapter.type}`);
  };
  for (const node of nodes) adapters.set(node.id, buildAdapter(node));

  class StateWriteError extends Error {}
  const persistState = () => {
    try {
      durableWrite(statePath, state);
    } catch (cause) {
      throw new StateWriteError('Could not save PACS transfer state', { cause });
    }
  };

  const persistChange = (t, previous, retrieval = null, previousStatus = null) => {
    try {
      persistState();
    } catch (error) {
      Object.assign(t, previous);
      if (retrieval) retrieval.status = previousStatus;
      throw error;
    }
  };

  const failWorkerWrite = (id, error) => {
    if (!(error instanceof StateWriteError)) throw error;
    const t = state.transfers[id];
    if (!t) return;
    t.error = { code: 'storage-error', message: 'Could not save PACS transfer state. Restore storage before retry or operator review.' };
    t.state = t.direction === 'retrieval' ? 'failed' : 'paused';
    const ret = state.retrievals[t.resourceId];
    if (ret) Object.assign(ret, { status: 'failed', manifestDigest: null, error: t.error });
    t.sequence += 1;
    emitTransfer(t, true);
  };
  const persistGrants = () => durableWrite(grantsPath, grants);
  const persistProtected = () => durableWrite(protectedPath, protectedDeliveries);
  const writeAudit = (actor, action, destination, resourceId, outcome, protectedIdentifiers = null, details = null) => {
    const entry = { timestamp: isoNow(clock), actor, action, destination, resourceId, outcome };
    if (details) entry.details = details;
    if (config.audit.includeProtectedIdentifiers && protectedIdentifiers) {
      entry.protectedIdentifiers = protectedIdentifiers;
    }
    appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  };

  const withLock = (locks, lockKey, fn) => {
    const prev = locks.get(lockKey) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const chain = prev.then(() => gate);
    locks.set(lockKey, chain);
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        release();
        if (locks.get(lockKey) === chain) locks.delete(lockKey);
      }
    });
  };

  const withIdempotencyLock = (owner, route, key, fn) =>
    withLock(idempotencyLocks, `${owner}:${route}:${key}`, fn);

  // Serialize receiver operations in the reference server. The Rust service
  // additionally permits concurrent downloads on the same receiver.
  const withReceiver = (nodeId, fn) => {
    const adapter = adapters.get(nodeId);
    return adapter?.kind === 'orthanc' ? withLock(receiverLocks, adapter.sharedLocalStoreKey, fn) : fn();
  };

  const isExpired = ts => clock() >= Date.parse(ts);
  const maxObjectUploadBytes = () => config.limits.maxObjectUploadBytes ?? Math.min(config.limits.ownerBytes, 64 * 1024 * 1024);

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

  const recordExpiredTombstone = (kind, id, owner, expiresAt) => {
    const keepSeconds = Math.max(60, config.limits.retentionSeconds || 3600);
    state.expiredTombstones[`${kind}:${id}`] = {
      kind,
      owner,
      expiresAt,
      purgeAt: isoAt(clock() + keepSeconds * 1000),
    };
  };

  const checkExpiredTombstone = (kind, id, owner) => {
    const key = `${kind}:${id}`;
    const t = state.expiredTombstones[key];
    if (!t || t.owner !== owner) return false;
    if (clock() >= Date.parse(t.purgeAt)) {
      delete state.expiredTombstones[key];
      return false;
    }
    return true;
  };

  // Startup reconciliation: orphan blob scan + pause active deliveries on restart.
  let dirty = false;
  for (const fname of readdirSync(blobsDir)) {
    if (fname.endsWith('.pending')) {
      try { unlinkSync(join(blobsDir, fname)); } catch { /* ignore */ }
      continue;
    }
    if (!state.blobRefs[fname] && !state.pendingUnlinks.includes(fname)) {
      state.pendingUnlinks.push(fname);
      dirty = true;
    }
  }
  for (const t of Object.values(state.transfers)) {
    if (ACTIVE_STATES.has(t.state)) {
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

  const transferEvent = t => {
    const { transferId, direction, state, sequence, cancellationRequested, counts } = transferSnapshot(t);
    return { transferId, direction, state, sequence, cancellationRequested, counts };
  };

  const emitTransfer = (t, isDone) => {
    const snap = transferEvent(t);
    const set = listeners.get(t.transferId);
    if (!set) return;
    for (const fn of [...set]) {
      fn('state', snap);
      if (isDone) fn('done', snap);
    }
    if (isDone) set.clear();
  };

  const stagedBytes = owner => {
    let ownerBytes = 0;
    let installBytes = 0;
    for (const r of Object.values(state.retrievals)) {
      for (const inp of r.inputs) {
        for (const o of inp.objects) {
          installBytes += o.bytes;
          if (r.owner === owner) ownerBytes += o.bytes;
        }
      }
    }
    for (const e of Object.values(state.exports)) {
      for (const s of e.slots) {
        installBytes += s.bytes;
        if (e.owner === owner) ownerBytes += s.bytes;
      }
    }
    for (const c of state.pendingCleanups) {
      const b = Number(c.bytes || 0);
      installBytes += b;
      if (c.owner === owner) ownerBytes += b;
    }
    return { ownerBytes, installBytes };
  };

  const storeBlob = (owner, bytes) => {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const { ownerBytes, installBytes } = stagedBytes(owner);
    if (ownerBytes + buf.length > config.limits.ownerBytes) throw new PacsHttpError(413, 'too-large', 'owner PACS staging quota exceeded');
    if (installBytes + buf.length > config.limits.installationBytes) throw new PacsHttpError(413, 'too-large', 'installation PACS staging quota exceeded');
    const hash = sha256Bytes(buf);
    state.pendingUnlinks = state.pendingUnlinks.filter(h => h !== hash);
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

  const studyDescriptorForRetrieval = ret => ({
    studyInstanceUid: ret.studyInstanceUid,
    patientId: ret.patientId,
    series: ret.inputs.map(inp => ({ modality: inp.modality || '' })),
  });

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

  const runCleanups = () => {
    cleanupChain = cleanupChain.then(async () => {
      const snapshot = [...state.pendingCleanups];
      for (const item of snapshot) {
        const stillIndex = state.pendingCleanups.findIndex(c => c.id === item.id);
        if (stillIndex < 0) continue;
        if (item.nodeId && item.adapterLocalIds.length) {
          const adapter = adapters.get(item.nodeId);
          if (adapter) {
            try {
              await withReceiver(item.nodeId, async () => {
                const live = new Set();
                if (adapter.sharedLocalStoreKey) {
                  for (const r of Object.values(state.retrievals)) {
                    if (adapters.get(r.nodeId)?.sharedLocalStoreKey !== adapter.sharedLocalStoreKey) continue;
                    for (const input of r.inputs) {
                      for (const obj of input.objects) live.add(obj.adapterLocalId);
                    }
                  }
                }
                const unused = item.adapterLocalIds.filter(id => !live.has(id));
                if (unused.length) await adapter.deleteLocal(unused);
              });
            } catch {
              continue;
            }
          }
        }
        const idx = state.pendingCleanups.findIndex(c => c.id === item.id);
        if (idx < 0) continue;
        state.pendingCleanups.splice(idx, 1);
        for (const hash of item.blobHashes) {
          if (state.blobRefs[hash]) {
            state.blobRefs[hash] -= 1;
            if (state.blobRefs[hash] <= 0) {
              delete state.blobRefs[hash];
              if (!state.pendingUnlinks.includes(hash)) state.pendingUnlinks.push(hash);
            }
          }
        }
        // Phase 1: persist decremented refcounts & durable pendingUnlinks BEFORE unlinking.
        persistState();
      }
      // Phase 2: physically unlink zero-ref blobs, retaining durable obligation on error!
      if (state.pendingUnlinks.length) {
        const remaining = [];
        let changed = false;
        for (const hash of [...state.pendingUnlinks]) {
          if (state.blobRefs[hash]) {
            changed = true;
            continue;
          }
          try {
            unlinkSync(join(blobsDir, hash));
            changed = true;
          } catch (err) {
            if (err?.code === 'ENOENT') {
              changed = true;
            } else {
              remaining.push(hash);
            }
          }
        }
        state.pendingUnlinks = remaining;
        if (changed) persistState();
      }
    }).catch(() => {});
    return cleanupChain;
  };

  const allActiveSopUidsForStore = storeKey => {
    const allowed = new Set();
    const matchingNodeIds = new Set();
    for (const [nodeId, adapter] of adapters.entries()) {
      if (adapter.sharedLocalStoreKey === storeKey) matchingNodeIds.add(nodeId);
    }
    for (const r of Object.values(state.retrievals)) {
      if (!matchingNodeIds.has(r.nodeId) || ['failed', 'cancelled'].includes(r.status)) continue;
      for (const inp of r.inputs) for (const u of inp.expectedSopInstanceUids) allowed.add(u);
    }
    for (const e of Object.values(state.exports)) {
      if (!matchingNodeIds.has(e.nodeId)) continue;
      for (const s of e.slots) allowed.add(s.sopInstanceUid);
    }
    return allowed;
  };

  // Race-free multi-node quarantine: list instances FIRST, then snapshot allowed
  // SOPs across ALL nodes sharing the adapter store AFTER listing so concurrent
  // retrievals or exports registered during the list call are never quarantined.
  const quarantineUnsolicitedForNode = async nodeId => {
    const adapter = adapters.get(nodeId);
    if (!adapter || !adapter.sharedLocalStoreKey) return [];
    const listed = await adapter.listLocalInstances();
    if (!listed.length) return [];
    const allowed = allActiveSopUidsForStore(adapter.sharedLocalStoreKey);
    const toDelete = [];
    const quarantined = [];
    for (const item of listed) {
      if (!item.sopInstanceUid || !allowed.has(item.sopInstanceUid)) {
        toDelete.push(item.localId);
        quarantined.push(item.sopInstanceUid || item.localId);
      }
    }
    if (toDelete.length) {
      await adapter.deleteLocal(toDelete);
      writeAudit('gateway', 'quarantine-unsolicited', nodeId, null, `deleted:${toDelete.length}`);
    }
    return quarantined;
  };

  const recordProtectedDeliveryIfNeeded = exp => {
    if (!exp.transferId || !state.transfers[exp.transferId]) return;
    const t = state.transfers[exp.transferId];
    const dispatched = t.objects.some(o => o.dispatchIntentPersisted) || t.state !== 'queued';
    if (!dispatched) return;
    const already = protectedDeliveries.some(rec => rec.exportId === exp.exportId && rec.transferId === t.transferId);
    if (already) return;
    const hasAccepted = t.objects.some(o => o.status === 'accepted' || o.status === 'accepted_with_warning');
    const hasIncomplete = t.objects.some(o => ['unsent', 'rejected', 'unknown'].includes(o.status));
    const unresolved = ['unknown', 'partial', 'paused', 'sending', 'reconciling'].includes(t.state)
      || (hasAccepted && hasIncomplete);
    const preventionMs = (config.cleanup.duplicatePreventionSeconds ?? 86400) * 1000;
    protectedDeliveries.push({
      id: newId(),
      exportId: exp.exportId,
      transferId: t.transferId,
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
      preventUntil: unresolved ? null : isoAt(clock() + preventionMs),
      viewerConfirmation: t.verification?.viewer ?? null,
    });
    persistProtected();
  };

  const scrubExport = (owner, id, { ignoreMissing = false, expired = false } = {}) => {
    const exp = state.exports[id];
    if (!exp || exp.owner !== owner) {
      if (ignoreMissing) return;
      throw new PacsHttpError(404, 'not-found', 'no such export');
    }
    const localIds = [];
    if (exp.transferId && state.transfers[exp.transferId]) {
      const t = state.transfers[exp.transferId];
      for (const o of t.objects) if (o.adapterLocalId) localIds.push(o.adapterLocalId);
      recordProtectedDeliveryIfNeeded(exp);
      t.cancellationRequested = true;
      if (expired) recordExpiredTombstone('transfer', t.transferId, t.owner, t.expiresAt);
      listeners.delete(t.transferId);
      delete state.transfers[exp.transferId];
    }
    const blobHashes = exp.slots.map(s => s.sha256).filter(Boolean);
    const totalBytes = exp.slots.reduce((acc, s) => acc + (s.bytes || 0), 0);
    if (expired) recordExpiredTombstone('export', exp.exportId, exp.owner, exp.expiresAt);
    delete state.exports[id];
    if (localIds.length || blobHashes.length) {
      state.pendingCleanups.push({
        id: newId(),
        owner,
        nodeId: exp.nodeId,
        adapterLocalIds: localIds,
        blobHashes,
        bytes: totalBytes,
        createdAt: isoNow(clock),
      });
    }
    persistState();
  };

  const scrubRetrieval = (owner, id, { ignoreMissing = false, expired = false } = {}) => {
    for (const exp of Object.values(state.exports)) {
      if (exp.retrievalId === id && exp.owner === owner) {
        scrubExport(owner, exp.exportId, { ignoreMissing: true, expired });
      }
    }
    const r = state.retrievals[id];
    if (!r || r.owner !== owner) {
      if (ignoreMissing) return;
      throw new PacsHttpError(404, 'not-found', 'no such retrieval');
    }
    const localIds = [];
    const blobHashes = [];
    let totalBytes = 0;
    for (const inp of r.inputs) {
      for (const o of inp.objects) {
        if (o.adapterLocalId) localIds.push(o.adapterLocalId);
        blobHashes.push(o.sha256);
        totalBytes += o.bytes || 0;
      }
    }
    if (state.transfers[r.transferId]) {
      state.transfers[r.transferId].cancellationRequested = true;
      if (expired) recordExpiredTombstone('transfer', r.transferId, r.owner, r.expiresAt);
      listeners.delete(r.transferId);
      delete state.transfers[r.transferId];
    }
    if (expired) recordExpiredTombstone('retrieval', r.retrievalId, r.owner, r.expiresAt);
    delete state.retrievals[id];
    if (localIds.length || blobHashes.length) {
      state.pendingCleanups.push({
        id: newId(),
        owner,
        nodeId: r.nodeId,
        adapterLocalIds: localIds,
        blobHashes,
        bytes: totalBytes,
        createdAt: isoNow(clock),
      });
    }
    persistState();
  };

  const scrubSearch = (owner, id, { ignoreMissing = false, expired = false } = {}) => {
    const s = state.searches[id];
    if (!s || s.owner !== owner) {
      if (ignoreMissing) return;
      throw new PacsHttpError(404, 'not-found', 'no such search');
    }
    if (expired) recordExpiredTombstone('search', s.searchId, s.owner, s.expiresAt);
    delete state.searches[id];
    persistState();
  };

  const sweepExpired = async () => {
    let changed = false;
    for (const [id, s] of Object.entries(state.searches)) {
      if (isExpired(s.expiresAt)) {
        scrubSearch(s.owner, id, { ignoreMissing: true, expired: true });
        changed = true;
      }
    }
    for (const [id, e] of Object.entries(state.exports)) {
      if (isExpired(e.expiresAt)) {
        scrubExport(e.owner, id, { ignoreMissing: true, expired: true });
        changed = true;
      }
    }
    for (const [id, r] of Object.entries(state.retrievals)) {
      if (isExpired(r.expiresAt)) {
        scrubRetrieval(r.owner, id, { ignoreMissing: true, expired: true });
        changed = true;
      }
    }
    for (const [k, b] of Object.entries(state.idempotency)) {
      if (isExpired(b.expiresAt)) {
        delete state.idempotency[k];
        changed = true;
      }
    }
    for (const [k, t] of Object.entries(state.expiredTombstones)) {
      if (clock() >= Date.parse(t.purgeAt)) {
        delete state.expiredTombstones[k];
        changed = true;
      }
    }
    if (changed) persistState();
    await runCleanups();
    const visitedKeys = new Set();
    for (const node of nodes) {
      const adapter = adapters.get(node.id);
      await adapter?.reapJobs?.();
      if (adapter?.sharedLocalStoreKey && !visitedKeys.has(adapter.sharedLocalStoreKey)) {
        visitedKeys.add(adapter.sharedLocalStoreKey);
        await withReceiver(node.id, () => quarantineUnsolicitedForNode(node.id)).catch(() => {});
      }
    }
  };

  const sweeper = sweepIntervalMs > 0
    ? setInterval(() => { if (!closed) void sweepExpired(); }, sweepIntervalMs)
    : null;
  sweeper?.unref?.();

  const isValidDicomDate = s => {
    if (typeof s !== 'string' || !/^\d{8}$/.test(s)) return false;
    const year = Number(s.slice(0, 4));
    const month = Number(s.slice(4, 6));
    const day = Number(s.slice(6, 8));
    if (year < 1900 || month < 1 || month > 12 || day < 1) return false;
    const dt = new Date(Date.UTC(year, month - 1, day));
    return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
  };
  const isValidDicomTime = s => {
    if (typeof s !== 'string' || !/^\d{6}(\.\d{1,6})?$/.test(s)) return false;
    const hour = Number(s.slice(0, 2));
    const minute = Number(s.slice(2, 4));
    const second = Number(s.slice(4, 6));
    return hour <= 23 && minute <= 59 && second <= 60;
  };

  const validateExportObject = (parsed, exp, ret, node) => {
    if (parsed.hasPrivateTags) {
      throw new PacsHttpError(400, 'invalid-spec', 'private DICOM tags are forbidden');
    }
    const allSourceObjs = new Map();
    for (const inp of ret.inputs) {
      for (const obj of inp.objects) allSourceObjs.set(obj.sopInstanceUid, obj);
    }
    const refRole = typeof exp.mapping?.spatialReferenceRole === 'string' ? exp.mapping.spatialReferenceRole : '';
    const refInput = ret.inputs.find(i => i.role === refRole);
    if (!refInput || !refInput.objects.length) {
      throw new PacsHttpError(400, 'invalid-spec', 'spatialReferenceRole does not match a retrieved input');
    }

    if (exp.family === 'derivedMR') {
      if (parsed.sopClassUid !== SOP_MR_IMAGE_STORAGE) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR export requires MR Image Storage SOPClassUID');
      }
      for (const tag of parsed.topLevelTags) {
        if (!ALLOWED_DERIVED_MR_TAGS.has(tag)) {
          throw new PacsHttpError(400, 'invalid-spec', `disallowed DICOM tag (${tag})`);
        }
      }
      for (const [parent, child] of parsed.nestedTags || []) {
        if (!isAllowedDerivedMrNestedTag(parent, child)) {
          throw new PacsHttpError(400, 'invalid-spec', `disallowed nested DICOM tag (${child}) inside (${parent})`);
        }
      }
      const imageTypeParts = Array.isArray(parsed.imageType)
        ? parsed.imageType.map(s => String(s).toUpperCase().trim())
        : String(parsed.imageType || '').toUpperCase().split('\\').map(s => s.trim());
      if (imageTypeParts[0] !== 'DERIVED') {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR object ImageType must begin with DERIVED');
      }
      if (!String(parsed.derivationDescription || '').trim()) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR object requires non-empty DerivationDescription');
      }
      if (!parsed.hasPixelData) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR object requires PixelData');
      }
      if (!(typeof parsed.rescaleSlope === 'number' && Number.isFinite(parsed.rescaleSlope) && parsed.rescaleSlope > 0)) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR requires finite RescaleSlope > 0');
      }
      if (!(typeof parsed.rescaleIntercept === 'number' && Number.isFinite(parsed.rescaleIntercept))) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR requires finite RescaleIntercept');
      }
      if (!String(parsed.rescaleType || '').trim()) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR requires non-empty RescaleType');
      }
      if (!parsed.sourceImageSopUids.length) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR object requires SourceImageSequence referencing retrieved inputs');
      }
      for (const refUid of parsed.sourceImageSopUids) {
        if (!allSourceObjs.has(refUid)) {
          throw new PacsHttpError(400, 'invalid-spec', `SourceImageSequence references SOPInstanceUID not in retrieval`);
        }
      }
      const expectedFor = refInput.objects[0]?.frameOfReferenceUid || '';
      if (!parsed.frameOfReferenceUid || parsed.frameOfReferenceUid !== expectedFor) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR FrameOfReferenceUID does not match spatial reference');
      }
      const refObj = parsed.sourceImageSopUids
        .map(u => refInput.objects.find(o => o.sopInstanceUid === u))
        .find(Boolean);
      if (!refObj) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR SourceImageSequence must reference a frame from spatialReferenceRole');
      }
      const refFrame = refObj.frames?.[0];
      if (!refFrame) {
        throw new PacsHttpError(400, 'invalid-spec', 'referenced source frame geometry missing');
      }
      if (parsed.rows !== refFrame.rows || parsed.columns !== refFrame.columns) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR Rows/Columns do not match referenced source frame');
      }
      if (!arraysClose(parsed.pixelSpacing, refFrame.pixelSpacing, 1e-4)) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR PixelSpacing does not match referenced source frame');
      }
      if (!arraysClose(parsed.imagePositionPatient, refFrame.imagePositionPatient, 1e-3)) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR ImagePositionPatient does not match referenced source frame');
      }
      if (!arraysClose(parsed.imageOrientationPatient, refFrame.imageOrientationPatient, 1e-4)) {
        throw new PacsHttpError(400, 'invalid-spec', 'derivedMR ImageOrientationPatient does not match referenced source frame');
      }
      return { referencedSops: [...parsed.sourceImageSopUids], segmentNumbers: [] };
    }

    if (exp.family === 'seg') {
      if (!isValidDicomDate(parsed.contentDate) || !isValidDicomTime(parsed.contentTime)) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg export requires valid Type 1 ContentDate (0008,0023) and ContentTime (0008,0033)');
      }
      if (parsed.sopClassUid !== SOP_SEG_STORAGE) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg export requires Segmentation Storage SOPClassUID');
      }
      if (parsed.modality.toUpperCase() !== 'SEG') {
        throw new PacsHttpError(400, 'invalid-spec', 'seg export requires Modality=SEG');
      }
      if (!parsed.hasPixelData) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg export must contain PixelData');
      }
      for (const tag of parsed.topLevelTags) {
        if (!ALLOWED_SEG_TAGS.has(tag)) {
          throw new PacsHttpError(400, 'invalid-spec', `disallowed DICOM tag (${tag}) for seg export`);
        }
      }
      for (const [parent, child] of parsed.nestedTags || []) {
        if (!isAllowedSegNestedTag(parent, child)) {
          throw new PacsHttpError(400, 'invalid-spec', `disallowed nested DICOM tag (${child}) inside (${parent}) for seg export`);
        }
      }
      if (String(parsed.imageType?.[0] || '').toUpperCase() !== 'DERIVED') {
        throw new PacsHttpError(400, 'invalid-spec', 'seg ImageType (0008,0008) must begin with DERIVED');
      }
      if (parsed.segmentationType !== 'BINARY') {
        throw new PacsHttpError(400, 'invalid-spec', 'seg export requires SegmentationType=BINARY');
      }
      const expectedFor = refInput.objects[0]?.frameOfReferenceUid || '';
      if (!parsed.frameOfReferenceUid || parsed.frameOfReferenceUid !== expectedFor) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg FrameOfReferenceUID does not match spatial reference series');
      }
      const refFrame0 = refInput.objects[0]?.frames?.[0];
      if (!refFrame0) throw new PacsHttpError(400, 'invalid-spec', 'referenced source frame geometry missing');
      if (parsed.rows !== refFrame0.rows || parsed.columns !== refFrame0.columns) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg dimensions (Rows/Columns) do not match spatial reference series');
      }
      const segSeq = parsed.sequences.get('0062,0002') || [];
      if (!segSeq.length) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg export requires non-empty SegmentSequence (0062,0002)');
      }
      const validSegNums = new Set();
      for (const segItem of segSeq) {
        const segNum = itemU16(segItem, '0062,0004');
        if (!segNum || validSegNums.has(segNum)) {
          throw new PacsHttpError(400, 'invalid-spec', 'SegmentSequence contains zero or duplicate SegmentNumber');
        }
        validSegNums.add(segNum);
        if (!itemAscii(segItem, '0062,0005')) {
          throw new PacsHttpError(400, 'invalid-spec', 'SegmentSequence item missing SegmentLabel (0062,0005)');
        }
        const hasCode = seqTag => {
          const c = itemSeq(segItem, seqTag)?.[0];
          return Boolean(c && itemAscii(c, '0008,0100') && itemAscii(c, '0008,0102') && itemAscii(c, '0008,0104'));
        };
        if (!hasCode('0062,0003') || !hasCode('0062,000f')) {
          throw new PacsHttpError(400, 'invalid-spec', 'SegmentSequence item requires SegmentedPropertyCategoryCodeSequence and SegmentedPropertyTypeCodeSequence');
        }
      }
      for (let expectedNum = 1; expectedNum <= segSeq.length; expectedNum += 1) {
        if (!validSegNums.has(expectedNum)) {
          throw new PacsHttpError(400, 'invalid-spec', `SegmentSequence SegmentNumber values must be contiguous starting at 1 (missing ${expectedNum})`);
        }
      }
      const shared = parsed.sequences.get('5200,9229')?.[0];
      if (!shared) throw new PacsHttpError(400, 'invalid-spec', 'seg export requires SharedFunctionalGroupsSequence (5200,9229)');
      const segIop = itemDsVec(itemSeq(shared, '0020,9116')?.[0], '0020,0037', 6);
      const pmItem = itemSeq(shared, '0028,9110')?.[0];
      const segPs = itemDsVec(pmItem, '0028,0030', 2);
      const segSt = itemDsVec(pmItem, '0018,0050', 1)?.[0] ?? null;
      if (!arraysClose(segIop, refFrame0.imageOrientationPatient, 1e-4)) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg SharedFunctionalGroups ImageOrientationPatient does not match spatial reference series');
      }
      if (!arraysClose(segPs, refFrame0.pixelSpacing, 1e-4)) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg SharedFunctionalGroups PixelSpacing does not match spatial reference series');
      }
      const refIop = refFrame0.imageOrientationPatient;
      const sliceNormal = [
        refIop[1] * refIop[5] - refIop[2] * refIop[4],
        refIop[2] * refIop[3] - refIop[0] * refIop[5],
        refIop[0] * refIop[4] - refIop[1] * refIop[3],
      ];
      let expectedSliceThickness = refInput.objects[0]?.sliceThickness ?? null;
      if (expectedSliceThickness === null) {
        const projs = refInput.objects
          .map(o => o.frames?.[0]?.imagePositionPatient)
          .filter(Boolean)
          .map(p => p[0] * sliceNormal[0] + p[1] * sliceNormal[1] + p[2] * sliceNormal[2])
          .sort((a, b) => a - b);
        const uniq = [];
        for (const p of projs) {
          if (!uniq.length || Math.abs(p - uniq[uniq.length - 1]) >= 1e-3) uniq.push(p);
        }
        expectedSliceThickness = uniq.length >= 2 ? Math.abs(uniq[1] - uniq[0]) : (refInput.objects[0]?.spacingBetweenSlices ?? null);
      }
      if (!Number.isFinite(segSt) || segSt <= 0) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg SharedFunctionalGroups PixelMeasuresSequence requires positive finite SliceThickness (0018,0050)');
      }
      if (expectedSliceThickness !== null) {
        const stTol = Math.max(0.05, node?.geometryToleranceMm ?? 0.05);
        if (Math.abs(segSt - expectedSliceThickness) > stTol) {
          throw new PacsHttpError(400, 'invalid-spec', `seg SharedFunctionalGroups SliceThickness (${segSt}) does not match spatial reference series (${expectedSliceThickness})`);
        }
      }
      const perFrame = parsed.sequences.get('5200,9230') || [];
      if (perFrame.length !== parsed.numberOfFrames) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg PerFrameFunctionalGroupsSequence length must match NumberOfFrames');
      }
      const spatialObjs = new Map(refInput.objects.map(o => [o.sopInstanceUid, o]));
      const refSopsSet = new Set();
      const seenSegPlanes = new Set();
      const frameEntries = [];
      const activeProjs = new Set();
      for (const pf of perFrame) {
        const segNum = itemU16(itemSeq(pf, '0062,000a')?.[0], '0062,000b');
        if (!segNum || !validSegNums.has(segNum)) {
          throw new PacsHttpError(400, 'invalid-spec', 'seg per-frame ReferencedSegmentNumber is invalid or undefined in SegmentSequence');
        }
        const ipp = itemDsVec(itemSeq(pf, '0020,9113')?.[0], '0020,0032', 3);
        if (!ipp) throw new PacsHttpError(400, 'invalid-spec', 'seg per-frame group missing ImagePositionPatient');
        const deriv = itemSeq(pf, '0008,9124')?.[0];
        const srcUid = itemAscii(itemSeq(deriv, '0008,2112')?.[0], '0008,1155');
        if (!srcUid || !spatialObjs.has(srcUid)) {
          throw new PacsHttpError(400, 'invalid-spec', `seg frame references unknown source SOPInstanceUID`);
        }
        const srcFrame = spatialObjs.get(srcUid).frames?.[0];
        if (!srcFrame || !arraysClose(ipp, srcFrame.imagePositionPatient, 1e-3)) {
          throw new PacsHttpError(400, 'invalid-spec', 'seg per-frame ImagePositionPatient does not match referenced source frame');
        }
        const planeKey = `${segNum}:${ipp.map(v => Math.round(v * 1000)).join(',')}`;
        if (seenSegPlanes.has(planeKey)) {
          throw new PacsHttpError(400, 'invalid-spec', 'seg export contains duplicate (SegmentNumber, ImagePositionPatient) frame');
        }
        seenSegPlanes.add(planeKey);
        const projKey = Math.round((ipp[0] * sliceNormal[0] + ipp[1] * sliceNormal[1] + ipp[2] * sliceNormal[2]) * 1000);
        activeProjs.add(projKey);
        const dimIdxVals = itemU32Vec(itemSeq(pf, '0020,9111')?.[0], '0020,9157');
        frameEntries.push({ segNum, projKey, dimIdxVals });
        refSopsSet.add(srcUid);
      }
      const sortedProjs = [...activeProjs].sort((a, b) => a - b);
      const planeRanks = new Map(sortedProjs.map((k, idx) => [k, idx + 1]));
      for (const entry of frameEntries) {
        const expectedRank = planeRanks.get(entry.projKey);
        if (!entry.dimIdxVals || entry.dimIdxVals.length !== 2 || entry.dimIdxVals[0] !== entry.segNum || entry.dimIdxVals[1] !== expectedRank) {
          throw new PacsHttpError(400, 'invalid-spec', `seg per-frame DimensionIndexValues ${JSON.stringify(entry.dimIdxVals)} must equal [${entry.segNum}, ${expectedRank}]`);
        }
      }
      const refSeriesSeq = parsed.sequences.get('0008,1115') || [];
      if (!refSeriesSeq.length) {
        throw new PacsHttpError(400, 'invalid-spec', 'seg export requires ReferencedSeriesSequence (0008,1115)');
      }
      for (const serItem of refSeriesSeq) {
        if (itemAscii(serItem, '0020,000e') !== refInput.seriesInstanceUid) {
          throw new PacsHttpError(400, 'invalid-spec', 'seg ReferencedSeriesSequence references unexpected SeriesInstanceUID');
        }
        for (const inst of itemSeq(serItem, '0008,114a') || []) {
          const uid = itemAscii(inst, '0008,1155') || '';
          if (!spatialObjs.has(uid)) {
            throw new PacsHttpError(400, 'invalid-spec', 'seg ReferencedInstanceSequence contains unknown SOPInstanceUID');
          }
        }
      }
      return {
        referencedSops: [...refSopsSet].sort(),
        segmentNumbers: [...validSegNums].sort((a, b) => a - b),
      };
    }

    if (exp.family === 'sr') {
      if (!isValidDicomDate(parsed.contentDate) || !isValidDicomTime(parsed.contentTime)) {
        throw new PacsHttpError(400, 'invalid-spec', 'sr export requires valid Type 1 ContentDate (0008,0023) and ContentTime (0008,0033)');
      }
      if (parsed.sopClassUid !== SOP_COMPREHENSIVE_SR_STORAGE && parsed.sopClassUid !== SOP_ENHANCED_SR_STORAGE) {
        throw new PacsHttpError(400, 'invalid-spec', 'sr export requires Comprehensive SR or Enhanced SR SOPClassUID');
      }
      if (parsed.modality.toUpperCase() !== 'SR') {
        throw new PacsHttpError(400, 'invalid-spec', 'sr export requires Modality=SR');
      }
      if (parsed.hasPixelData) {
        throw new PacsHttpError(400, 'invalid-spec', 'sr export must not contain PixelData');
      }
      for (const tag of parsed.topLevelTags) {
        if (!ALLOWED_SR_TAGS.has(tag)) {
          throw new PacsHttpError(400, 'invalid-spec', `disallowed DICOM tag (${tag}) for sr export`);
        }
      }
      for (const [parent, child] of parsed.nestedTags || []) {
        if (!isAllowedSrNestedTag(parent, child)) {
          throw new PacsHttpError(400, 'invalid-spec', `disallowed nested DICOM tag (${child}) inside (${parent}) for sr export`);
        }
      }
      if (parsed.valueType !== 'CONTAINER' || parsed.continuityOfContent !== 'SEPARATE') {
        throw new PacsHttpError(400, 'invalid-spec', 'sr root requires ValueType=CONTAINER and ContinuityOfContent=SEPARATE');
      }
      if (parsed.completionFlag !== 'COMPLETE' || parsed.verificationFlag !== 'UNVERIFIED') {
        throw new PacsHttpError(400, 'invalid-spec', 'sr requires CompletionFlag=COMPLETE and VerificationFlag=UNVERIFIED');
      }
      const rootConcept = parsed.sequences.get('0040,a043')?.[0];
      if (!rootConcept || itemAscii(rootConcept, '0008,0100') !== '126000' || itemAscii(rootConcept, '0008,0102') !== 'DCM') {
        throw new PacsHttpError(400, 'invalid-spec', 'sr ConceptNameCodeSequence must be (126000, DCM, Imaging Measurement Report)');
      }
      const tpl = parsed.sequences.get('0040,a504')?.[0];
      if (!tpl || itemAscii(tpl, '0008,0105') !== 'DCMR' || itemAscii(tpl, '0040,db00') !== '1500') {
        throw new PacsHttpError(400, 'invalid-spec', 'sr ContentTemplateSequence must declare MappingResource=DCMR, TemplateIdentifier=1500');
      }
      const allowedEvidenceSeries = new Map();
      for (const [sop, obj] of allSourceObjs.entries()) {
        allowedEvidenceSeries.set(sop, obj.seriesInstanceUid);
      }
      if (exp.referencedSeg) {
        allowedEvidenceSeries.set(exp.referencedSeg.sopInstanceUid, exp.referencedSeg.seriesInstanceUid);
      }
      const evidenceSeq = parsed.sequences.get('0040,a375') || [];
      if (!evidenceSeq.length) {
        throw new PacsHttpError(400, 'invalid-spec', 'sr requires CurrentRequestedProcedureEvidenceSequence (0040,A375)');
      }
      const evidenceSops = new Set();
      for (const studyItem of evidenceSeq) {
        if (itemAscii(studyItem, '0020,000d') !== ret.studyInstanceUid) {
          throw new PacsHttpError(400, 'invalid-spec', 'sr evidence references mismatched StudyInstanceUID');
        }
        for (const serItem of itemSeq(studyItem, '0008,1115') || []) {
          const serUid = itemAscii(serItem, '0020,000e') || '';
          for (const sopItem of itemSeq(serItem, '0008,1199') || []) {
            const uid = itemAscii(sopItem, '0008,1155') || '';
            if (!allowedEvidenceSeries.has(uid)) {
              throw new PacsHttpError(400, 'invalid-spec', `sr evidence references unauthorized SOPInstanceUID`);
            }
            if (serUid !== allowedEvidenceSeries.get(uid)) {
              throw new PacsHttpError(400, 'invalid-spec', 'sr evidence SeriesInstanceUID does not match referenced SOPInstanceUID');
            }
            if (exp.referencedSeg && uid === exp.referencedSeg.sopInstanceUid && itemAscii(sopItem, '0008,1150') !== SOP_SEG_STORAGE) {
              throw new PacsHttpError(400, 'invalid-spec', 'sr evidence entry for companion SEG must declare Segmentation Storage SOPClassUID');
            }
            evidenceSops.add(uid);
          }
        }
      }
      if (!evidenceSops.size) {
        throw new PacsHttpError(400, 'invalid-spec', 'sr evidence must reference at least one source instance');
      }
      const contentSeq = parsed.sequences.get('0040,a730');
      if (!contentSeq) {
        throw new PacsHttpError(400, 'invalid-spec', 'sr requires ContentSequence (0040,A730)');
      }
      const hasValidCode = (item, seqTag) => {
        const c = itemSeq(item, seqTag)?.[0];
        return Boolean(c && itemAscii(c, '0008,0100') && itemAscii(c, '0008,0102') && itemAscii(c, '0008,0104'));
      };
      const itemConceptIs = (item, codeVal, scheme) => {
        const c = itemSeq(item, '0040,a043')?.[0];
        return Boolean(c && itemAscii(c, '0008,0100') === codeVal && itemAscii(c, '0008,0102') === scheme);
      };
      const hasLang = contentSeq.some(i => itemAscii(i, '0040,a010') === 'HAS CONCEPT MOD' && itemConceptIs(i, '121049', 'DCM') && hasValidCode(i, '0040,a168'));
      const hasObsType = contentSeq.some(i => itemAscii(i, '0040,a010') === 'HAS OBS CONTEXT' && itemConceptIs(i, '121005', 'DCM') && hasValidCode(i, '0040,a168'));
      const hasObsName = contentSeq.some(i => itemAscii(i, '0040,a010') === 'HAS OBS CONTEXT' && itemConceptIs(i, '121013', 'DCM') && Boolean(itemAscii(i, '0040,a160')));
      if (!hasLang || !hasObsType || !hasObsName) {
        throw new PacsHttpError(400, 'invalid-spec', 'sr TID 1500 root requires Language (121049), Observer Type (121005), and Device Observer Name (121013) observation context');
      }
      const imgMeas = contentSeq.find(i => itemAscii(i, '0040,a010') === 'CONTAINS' && itemAscii(i, '0040,a040') === 'CONTAINER' && itemConceptIs(i, '126010', 'DCM'));
      if (!imgMeas) {
        throw new PacsHttpError(400, 'invalid-spec', 'sr TID 1500 requires CONTAINS Imaging Measurements (126010, DCM) container');
      }
      const groups = (itemSeq(imgMeas, '0040,a730') || []).filter(i => itemAscii(i, '0040,a010') === 'CONTAINS' && itemAscii(i, '0040,a040') === 'CONTAINER' && itemConceptIs(i, '125007', 'DCM'));
      if (!groups.length) {
        throw new PacsHttpError(400, 'invalid-spec', 'sr TID 1500 Imaging Measurements requires at least one Measurement Group (125007, DCM)');
      }
      for (const grp of groups) {
        const gChildren = itemSeq(grp, '0040,a730') || [];
        const hasTrkId = gChildren.some(i => itemAscii(i, '0040,a010') === 'HAS OBS CONTEXT' && itemAscii(i, '0040,a040') === 'TEXT' && itemConceptIs(i, '112039', 'DCM') && Boolean(itemAscii(i, '0040,a160')));
        const hasTrkUid = gChildren.some(i => itemAscii(i, '0040,a010') === 'HAS OBS CONTEXT' && itemAscii(i, '0040,a040') === 'UIDREF' && itemConceptIs(i, '112040', 'DCM') && isValidUid(itemAscii(i, '0040,a124') || ''));
        if (!hasTrkId || !hasTrkUid) {
          throw new PacsHttpError(400, 'invalid-spec', 'sr Measurement Group requires Tracking Identifier (112039) and Tracking Unique Identifier (112040)');
        }
        const hasSrcSer = gChildren.some(i => itemConceptIs(i, '121232', 'DCM'));
        const hasRefSeg = gChildren.some(i => itemConceptIs(i, '121191', 'DCM'));
        if (hasSrcSer && !hasRefSeg) {
          throw new PacsHttpError(400, 'invalid-spec', 'sr Source series for segmentation (121232, DCM) is only permitted with a Referenced Segment (121191, DCM)');
        }
        if (!gChildren.some(i => itemAscii(i, '0040,a040') === 'NUM')) {
          throw new PacsHttpError(400, 'invalid-spec', 'sr Measurement Group must contain at least one NUM measurement');
        }
      }
      let numCount = 0;
      const contentSops = new Set();
      const walkSr = items => {
        for (const item of items) {
          const rel = itemAscii(item, '0040,a010') || '';
          if (itemConceptIs(item, '363698007', 'SCT') && rel !== 'HAS CONCEPT MOD') {
            throw new PacsHttpError(400, 'invalid-spec', 'sr Finding Site (363698007, SCT) must use relationship HAS CONCEPT MOD');
          }
          if ((itemConceptIs(item, '111001', 'DCM') || itemConceptIs(item, '111002', 'DCM') || itemConceptIs(item, '111003', 'DCM')) && rel !== 'HAS CONCEPT MOD') {
            throw new PacsHttpError(400, 'invalid-spec', 'sr Algorithm Name/Version/Parameters (TID 4019) must use relationship HAS CONCEPT MOD');
          }
          for (const r of itemSeq(item, '0008,1199') || []) {
            const uid = itemAscii(r, '0008,1155') || '';
            if (!evidenceSops.has(uid)) {
              throw new PacsHttpError(400, 'invalid-spec', `sr ContentSequence references SOPInstanceUID absent from CurrentRequestedProcedureEvidenceSequence`);
            }
            const refCls = itemAscii(r, '0008,1150') || '';
            const isSegRef = refCls === SOP_SEG_STORAGE
              || r.has('0062,000b')
              || Boolean(exp.referencedSeg && uid === exp.referencedSeg.sopInstanceUid);
            if (isSegRef) {
              if (!exp.referencedSeg) {
                throw new PacsHttpError(400, 'invalid-spec', 'sr ContentSequence references a SEG instance without mapping.referencedExportId');
              }
              if (uid !== exp.referencedSeg.sopInstanceUid) {
                throw new PacsHttpError(400, 'invalid-spec', 'sr ContentSequence SEG reference does not match companion SEG SOPInstanceUID');
              }
              if (refCls !== SOP_SEG_STORAGE) {
                throw new PacsHttpError(400, 'invalid-spec', 'sr ContentSequence SEG reference must declare Segmentation Storage SOPClassUID');
              }
              const segNums = itemU16Vec(r, '0062,000b');
              if (!segNums) {
                throw new PacsHttpError(400, 'invalid-spec', 'sr ContentSequence SEG reference requires valid ReferencedSegmentNumber (0062,000B)');
              }
              for (const segNum of segNums) {
                if (segNum === 0 || (exp.referencedSeg.segmentNumbers?.length && !exp.referencedSeg.segmentNumbers.includes(segNum))) {
                  throw new PacsHttpError(400, 'invalid-spec', `sr ContentSequence references non-existent SegmentNumber ${segNum} in companion SEG`);
                }
              }
            }
            contentSops.add(uid);
          }
          if (itemAscii(item, '0040,a040') === 'NUM') {
            if (!hasValidCode(item, '0040,a043')) {
              throw new PacsHttpError(400, 'invalid-spec', 'sr NUM item requires coded ConceptNameCodeSequence (0040,A043)');
            }
            const mv = itemSeq(item, '0040,a300')?.[0];
            if (!mv) throw new PacsHttpError(400, 'invalid-spec', 'sr NUM item missing MeasuredValueSequence');
            const dsRaw = itemAscii(mv, '0040,a30a');
            const dsVal = dsRaw !== null && dsRaw !== '' ? Number(dsRaw) : NaN;
            if (!Number.isFinite(dsVal)) {
              throw new PacsHttpError(400, 'invalid-spec', 'sr NUM item has missing or non-finite NumericValue');
            }
            if (mv.has('0040,a161')) {
              const fdVal = itemF64(mv, '0040,a161');
              if (fdVal === null) {
                throw new PacsHttpError(400, 'invalid-spec', 'sr NUM item has non-finite FloatingPointValue');
              }
              const tol = Math.max(1e-6 * Math.max(Math.abs(fdVal), 1), 1e-6);
              if (Math.abs(dsVal - fdVal) > tol) {
                throw new PacsHttpError(400, 'invalid-spec', 'sr NUM item NumericValue (0040,A30A) disagrees with FloatingPointValue (0040,A161)');
              }
            }
            const u = itemSeq(mv, '0040,08ea')?.[0];
            if (!u || !itemAscii(u, '0008,0100') || itemAscii(u, '0008,0102') !== 'UCUM') {
              throw new PacsHttpError(400, 'invalid-spec', 'sr NUM item requires UCUM MeasurementUnitsCodeSequence');
            }
            numCount += 1;
          }
          const children = itemSeq(item, '0040,a730');
          if (children) walkSr(children);
        }
      };
      walkSr(contentSeq);
      if (numCount === 0) {
        throw new PacsHttpError(400, 'invalid-spec', 'sr TID 1500 report must contain at least one coded NUM measurement');
      }
      if (exp.referencedSeg) {
        if (!evidenceSops.has(exp.referencedSeg.sopInstanceUid) || !contentSops.has(exp.referencedSeg.sopInstanceUid)) {
          throw new PacsHttpError(400, 'invalid-spec', 'sr with mapping.referencedExportId must reference the companion SEG in both evidence and ContentSequence');
        }
      }
      return { referencedSops: [...evidenceSops].sort(), segmentNumbers: [] };
    }

    throw new PacsHttpError(400, 'invalid-spec', `unsupported export family '${exp.family}'`);
  };

  const runRetrieval = transferId => withReceiver(state.transfers[transferId]?.nodeId, async () => {
    if (activeTransfers.has(transferId)) return;
    activeTransfers.add(transferId);
    try {
      const t = state.transfers[transferId];
      if (!t || t.cancellationRequested || t.state !== 'queued') return;
      const r = state.retrievals[t.resourceId];
      if (!r || isExpired(r.expiresAt)) return;
      const node = nodes.find(n => n.id === r.nodeId);
      if (!isArchiveEligible(r.owner, null) || !node || node.profileRevision !== t.profileRevision) {
        t.state = 'paused';
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        return;
      }
      let grant;
      try {
        ({ grant } = requireGrant(r.owner, r.nodeId, 'retrieve'));
      } catch {
        t.state = 'paused';
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        return;
      }
      if (!studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(r))) {
        t.state = 'paused';
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        return;
      }

      const adapter = adapters.get(r.nodeId);
      await quarantineUnsolicitedForNode(r.nodeId).catch(() => {});

      r.status = 'receiving';
      t.state = 'receiving';
      t.sequence += 1;
      persistState();
      emitTransfer(t, false);

      const clearRetrievalAndQueueCleanup = (extraLocalIds = [], extraHashes = [], extraBytes = 0) => {
        const localSet = new Set(extraLocalIds);
        const hashes = [...extraHashes];
        let totalBytes = extraBytes;
        r.identityEstablished = false;
        for (const inp of r.inputs) {
          for (const o of inp.objects) {
            if (o.adapterLocalId) {
              localSet.add(o.adapterLocalId);
              totalBytes += o.bytes * 2;
            } else {
              totalBytes += o.bytes;
            }
            hashes.push(o.sha256);
          }
          inp.receivedSopInstanceUids = [];
          inp.objects = [];
        }
        for (const o of t.objects) o.status = 'unsent';
        const localArr = [...localSet];
        if (localArr.length || hashes.length) {
          state.pendingCleanups.push({
            id: newId(),
            owner: r.owner,
            nodeId: r.nodeId,
            adapterLocalIds: localArr,
            blobHashes: hashes,
            bytes: totalBytes,
            createdAt: isoNow(clock),
          });
        }
      };

      let authoritativeIdentity = r.identityEstablished
        ? { patientId: r.patientId, issuerOfPatientId: r.issuerOfPatientId, originalAttributes: r.originalAttributes }
        : null;
      for (const inp of r.inputs) {
        const have = new Set(inp.receivedSopInstanceUids);
        const missing = inp.expectedSopInstanceUids.filter(u => !have.has(u));
        if (!missing.length) continue;
        if (!state.transfers[transferId] || t.cancellationRequested || t.state === 'paused') {
          clearRetrievalAndQueueCleanup();
          r.status = 'cancelled';
          if (t.state !== 'paused') t.state = 'cancelled';
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          void runCleanups();
          return;
        }
        // Recheck the current scope before each series and each WADO request.
        let liveGrant;
        const authorized = () => {
          try {
            const current = requireGrant(r.owner, r.nodeId, 'retrieve');
            liveGrant = current.grant;
            return isArchiveEligible(r.owner, null) && current.node.profileRevision === t.profileRevision
              && studyScopeAllowsStudy(liveGrant.studyScope, studyDescriptorForRetrieval(r));
          } catch {
            return false;
          }
        };
        if (!authorized()) {
          t.state = 'paused';
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          return;
        }
        let items;
        try {
          items = await adapters.get(r.nodeId).retrieveInstances(r.studyInstanceUid, inp.seriesInstanceUid, missing, config.limits.receiverSpoolBytes,
            () => {
              if (!state.transfers[transferId] || t.cancellationRequested || t.state === 'paused') return true;
              if (authorized()) return false;
              t.state = 'paused';
              return true;
            });
        } catch (err) {
          const code = err instanceof RetrieveFailure ? err.code : 'retrieve-failed';
          const partial = err instanceof RetrieveFailure ? err.partialLocalIds : [];
          clearRetrievalAndQueueCleanup(partial);
          r.status = 'failed';
          r.error = { code, message: code === 'quota-exceeded' ? 'gateway receiver spool limit exceeded' : (code === 'inventory-changed' ? 'remote series inventory changed' : 'retrieval failed') };
          t.state = 'failed';
          t.error = r.error;
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          void runCleanups();
          return;
        }
        const batchLocalIds = items.map(it => it.adapterLocalId).filter(Boolean);
        if (!state.transfers[transferId] || t.cancellationRequested || t.state === 'paused') {
          clearRetrievalAndQueueCleanup(batchLocalIds);
          r.status = 'cancelled';
          if (t.state !== 'paused') t.state = 'cancelled';
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          void runCleanups();
          return;
        }
        for (const item of items) {
          let parsed;
          try {
            parsed = parseDicom(item.bytes);
          } catch (err) {
            clearRetrievalAndQueueCleanup(batchLocalIds);
            r.status = 'failed';
            r.error = { code: 'invalid-dicom', message: err.message };
            t.state = 'failed';
            t.error = r.error;
            t.sequence += 1;
            persistState();
            emitTransfer(t, true);
            void runCleanups();
            return;
          }
          if (parsed.sopInstanceUid !== item.sopInstanceUid || parsed.studyInstanceUid !== r.studyInstanceUid || parsed.seriesInstanceUid !== inp.seriesInstanceUid) {
            clearRetrievalAndQueueCleanup(batchLocalIds);
            r.status = 'failed';
            r.error = { code: 'mixed-identity', message: 'retrieved object identity mismatch' };
            t.state = 'failed';
            t.error = r.error;
            t.sequence += 1;
            persistState();
            emitTransfer(t, true);
            void runCleanups();
            return;
          }
          if (!studyScopeAllowsStudy(liveGrant.studyScope, { studyInstanceUid: parsed.studyInstanceUid, patientId: parsed.patientId, series: [{ modality: parsed.modality }] })) {
            clearRetrievalAndQueueCleanup(batchLocalIds);
            r.status = 'failed';
            r.error = { code: 'forbidden', message: 'retrieved instance outside authorized study scope' };
            t.state = 'failed';
            t.error = r.error;
            t.sequence += 1;
            persistState();
            emitTransfer(t, true);
            void runCleanups();
            return;
          }
          // Authoritative patient identity derived from actual retrieved DICOM objects;
          // reject mixed-patient series rather than trusting QIDO/C-FIND metadata.
          if (!authoritativeIdentity) {
            authoritativeIdentity = {
              patientId: parsed.patientId,
              issuerOfPatientId: parsed.issuerOfPatientId,
              originalAttributes: parsed.originalAttributes,
            };
          } else if (
            authoritativeIdentity.patientId !== parsed.patientId
            || authoritativeIdentity.issuerOfPatientId !== parsed.issuerOfPatientId
            || JSON.stringify(authoritativeIdentity.originalAttributes) !== JSON.stringify(parsed.originalAttributes)
          ) {
            clearRetrievalAndQueueCleanup(batchLocalIds);
            r.status = 'failed';
            r.error = { code: 'mixed-identity', message: 'retrieved series contains conflicting patient attributes' };
            t.state = 'failed';
            t.error = r.error;
            t.sequence += 1;
            persistState();
            emitTransfer(t, true);
            void runCleanups();
            return;
          }
          if (!inp.modality && parsed.modality) inp.modality = parsed.modality;
          let hash;
          try {
            hash = storeBlob(r.owner, item.bytes);
          } catch (err) {
            clearRetrievalAndQueueCleanup(batchLocalIds);
            r.status = 'failed';
            r.error = { code: err instanceof PacsHttpError && err.code === 'too-large' ? 'quota-exceeded' : 'storage-error', message: err.message };
            t.state = 'failed';
            t.error = r.error;
            t.sequence += 1;
            persistState();
            emitTransfer(t, true);
            void runCleanups();
            return;
          }
          const existing = inp.objects.find(o => o.sopInstanceUid === parsed.sopInstanceUid);
          if (existing) {
            if (existing.sha256 !== hash) {
              clearRetrievalAndQueueCleanup(batchLocalIds, [hash], item.bytes.length);
              r.status = 'failed';
              r.error = { code: 'conflict', message: 'conflicting bytes for recorded SOPInstanceUID' };
              t.state = 'failed';
              t.error = r.error;
              t.sequence += 1;
              persistState();
              emitTransfer(t, true);
              void runCleanups();
              return;
            }
            state.blobRefs[hash] -= 1;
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
            sliceThickness: parsed.sliceThickness ?? null,
            spacingBetweenSlices: parsed.spacingBetweenSlices ?? null,
            adapterLocalId: item.adapterLocalId || null,
          });
          const slotObj = t.objects.find(o => o.sopInstanceUid === parsed.sopInstanceUid);
          if (slotObj) slotObj.status = 'accepted';
          t.sequence += 1;
        }
        if (authoritativeIdentity) {
          r.patientId = authoritativeIdentity.patientId;
          r.issuerOfPatientId = authoritativeIdentity.issuerOfPatientId;
          r.originalAttributes = authoritativeIdentity.originalAttributes;
          r.identityEstablished = true;
        }
        persistState();
        emitTransfer(t, false);
      }

      if (authoritativeIdentity) {
        r.patientId = authoritativeIdentity.patientId;
        r.issuerOfPatientId = authoritativeIdentity.issuerOfPatientId;
        r.originalAttributes = authoritativeIdentity.originalAttributes;
      }

      // Re-verify live grant & studyScope against authoritative retrieved patient metadata.
      try {
        const { grant: liveGrant } = requireGrant(r.owner, r.nodeId, 'retrieve');
        if (!studyScopeAllowsStudy(liveGrant.studyScope, studyDescriptorForRetrieval(r))) {
          throw new Error('outside scope');
        }
      } catch {
        r.status = 'failed';
        r.error = { code: 'forbidden', message: 'retrieved study outside authorized scope' };
        t.state = 'failed';
        t.error = r.error;
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        return;
      }

      await quarantineUnsolicitedForNode(r.nodeId).catch(() => {});

      if (!state.retrievals[r.retrievalId] || !state.transfers[transferId]) {
        return;
      }
      if (t.cancellationRequested || t.state === 'paused') {
        clearRetrievalAndQueueCleanup([]);
        if (t.state !== 'paused') {
          r.status = 'cancelled';
          t.state = 'cancelled';
        }
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        void runCleanups();
        return;
      }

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
    } catch (error) {
      failWorkerWrite(transferId, error);
    } finally {
      pauseRequested.delete(transferId);
      activeTransfers.delete(transferId);
    }
  });

  const runDelivery = transferId => withReceiver(state.transfers[transferId]?.nodeId, async () => {
    if (activeTransfers.has(transferId)) return;
    activeTransfers.add(transferId);
    try {
      const t = state.transfers[transferId];
      if (!t || !['queued', 'reconciling'].includes(t.state)) return;
      const exp = state.exports[t.resourceId];
      const ret = exp ? state.retrievals[exp.retrievalId] : null;
      if (!exp || !ret || isExpired(exp.expiresAt)) {
        t.state = 'paused';
        t.sequence += 1;
        persistState();
        emitTransfer(t, true);
        return;
      }
      const adapter = adapters.get(t.nodeId);
      const checkDispatchAuth = () => {
        if (pauseRequested.has(transferId) || !state.transfers[transferId] || t.state === 'paused') return false;
        if (isExpired(exp.expiresAt) || isExpired(t.expiresAt)) return false;
        if (!isArchiveEligible(t.owner, null)) return false;
        try {
          const { grant, node } = requireGrant(t.owner, t.nodeId, 'store', exp.family);
          if (!studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) return false;
          if (node.destinationIdentity !== exp.destinationIdentity) return false;
          if (exp.family === 'sr' && exp.referencedSeg?.destinationIdentity && exp.referencedSeg.destinationIdentity !== node.destinationIdentity) {
            return false;
          }
          if (node.profileRevision === exp.profileRevision) return true;
          return t.revisionAuthorizations.some(a => a.profileRevision === node.profileRevision && a.manifestDigest === exp.manifestDigest);
        } catch {
          return false;
        }
      };
      const checkRetrieveVerifyGrant = () => {
        try {
          const { grant } = requireGrant(t.owner, t.nodeId, 'retrieve');
          return studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret));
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

      // If reconciling, promote unresolved dispatch intents then probe destination query.
      if (t.state === 'reconciling') {
        for (const obj of t.objects) {
          if (obj.status === 'unsent' && obj.dispatchIntentPersisted) {
            obj.status = 'unknown';
            obj.error = 'prior dispatch intent unresolved';
          }
        }
        const node = nodes.find(n => n.id === t.nodeId);
        if (node?.verification?.includes('query')) {
          for (const obj of t.objects) {
            if (obj.status === 'unknown') {
              if (!checkDispatchAuth()) {
                t.state = 'paused';
                t.sequence += 1;
                persistState();
                emitTransfer(t, true);
                return;
              }
              const reconcileAdapter = adapters.get(t.nodeId);
              if (!reconcileAdapter) {
                t.state = 'paused';
                t.sequence += 1;
                persistState();
                emitTransfer(t, true);
                return;
              }
              const found = await reconcileAdapter.verifyQuery(ret.studyInstanceUid, exp.seriesInstanceUid, obj.sopInstanceUid).catch(() => false);
              if (found) {
                obj.status = 'accepted';
                obj.error = null;
                t.sequence += 1;
                persistState();
                emitTransfer(t, false);
              }
            }
          }
        }
        if (t.objects.some(o => o.status === 'unknown')) {
          t.state = 'unknown';
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          return;
        }
      }

      t.state = 'sending';
      t.sequence += 1;
      persistState();
      emitTransfer(t, false);

      let lastOpId = null;
      for (const obj of t.objects) {
        if (obj.status !== 'unsent') continue;
        if (!state.transfers[transferId] || t.cancellationRequested || t.state === 'paused') break;
        if (!checkDispatchAuth()) {
          t.state = 'paused';
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          return;
        }
        const slotAdapter = adapters.get(t.nodeId);
        if (!slotAdapter) {
          t.state = 'paused';
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          return;
        }
        obj.dispatchIntentPersisted = true;
        try {
          persistState();
        } catch (error) {
          obj.dispatchIntentPersisted = false;
          throw error;
        }

        const slotRec = exp.slots[obj.slot];
        const bytes = readFileSync(join(blobsDir, slotRec.sha256));
        let receipt;
        try {
          receipt = await slotAdapter.storeObject(obj.slot, obj.sopInstanceUid, bytes);
        } catch (err) {
          receipt = { outcome: 'unknown', adapterOperationId: null, adapterLocalId: null, warning: null, error: err?.message || 'store failed' };
        }
        if (receipt.adapterOperationId) lastOpId = receipt.adapterOperationId;
        obj.status = receipt.outcome;
        obj.adapterOperationId = receipt.adapterOperationId || null;
        obj.adapterLocalId = receipt.adapterLocalId || null;
        obj.warning = receipt.warning || null;
        obj.error = receipt.error || null;
        if (receipt.warning) t.warnings.push(`slot ${obj.slot}: ${receipt.warning}`);
        t.aggregateReceipt = { granularity: 'per-object', adapter: slotAdapter.kind, operationId: lastOpId };
        t.sequence += 1;
        persistState();
        emitTransfer(t, false);
      }

      const node = nodes.find(n => n.id === t.nodeId);
      const allAccepted = t.state !== 'paused'
        && t.objects.length > 0
        && t.objects.every(o => o.status === 'accepted' || o.status === 'accepted_with_warning');
      if (allAccepted && node?.verification?.includes('query')) {
        let found = 0;
        let querySource = 'unknown';
        for (const o of t.objects) {
          if (!checkDispatchAuth()) {
            t.state = 'paused';
            t.sequence += 1;
            persistState();
            emitTransfer(t, true);
            return;
          }
          const qAdapter = adapters.get(t.nodeId);
          if (!qAdapter) {
            t.state = 'paused';
            t.sequence += 1;
            persistState();
            emitTransfer(t, true);
            return;
          }
          querySource = qAdapter.kind;
          if (await qAdapter.verifyQuery(ret.studyInstanceUid, exp.seriesInstanceUid, o.sopInstanceUid).catch(() => false)) found += 1;
        }
        t.verification.query = {
          verifiedAt: isoNow(clock),
          source: querySource,
          expected: t.objects.length,
          found,
          complete: found === t.objects.length,
        };
      }

      let readBackCoerced = false;
      let readBackEscalated = false;
      if (allAccepted && node?.verification?.includes('readBack')) {
        if (!checkDispatchAuth()) {
          t.state = 'paused';
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          return;
        }
        const rbAdapter = adapters.get(t.nodeId);
        if (!rbAdapter) {
          t.state = 'paused';
          t.sequence += 1;
          persistState();
          emitTransfer(t, true);
          return;
        }
        const expected = t.objects.length;
        const sops = t.objects.map(o => o.sopInstanceUid);
        const staleLocalIds = t.objects.map(o => o.adapterLocalId).filter(Boolean);
        if (!checkRetrieveVerifyGrant()) {
          readBackEscalated = true;
          t.verification.readBack = {
            verifiedAt: isoNow(clock),
            source: rbAdapter.kind,
            expected,
            verified: 0,
            complete: false,
            retryable: true,
            maxPixelDelta: 0,
            maxGeometryDeltaMm: 0,
            coercions: [],
            escalations: [{
              slot: null,
              sopInstanceUid: null,
              attribute: 'ReadBackAuthorization',
              kind: 'retrieve-not-authorized',
              detail: 'owner grant or node configuration does not authorize retrieve for read-back verification',
            }],
          };
        } else {
          let staleCleanupErr = null;
          try {
            if (rbAdapter.kind === 'orthanc' && Object.values(state.retrievals).some(r =>
              adapters.get(r.nodeId)?.sharedLocalStoreKey === rbAdapter.sharedLocalStoreKey
              && r.inputs.some(input => input.objects.some(obj => sops.includes(obj.sopInstanceUid))))) {
              throw new Error('Gateway copy is in use by another retrieval. Retry verification after it is released.');
            }
            await rbAdapter.purgeLocalSops(sops, staleLocalIds);
            for (const o of t.objects) o.adapterLocalId = null;
            persistState();
          } catch (err) {
            staleCleanupErr = err.message;
          }
          if (staleCleanupErr) {
            readBackEscalated = true;
            t.verification.readBack = {
              verifiedAt: isoNow(clock),
              source: rbAdapter.kind,
              expected,
              verified: 0,
              complete: false,
              retryable: true,
              maxPixelDelta: 0,
              maxGeometryDeltaMm: 0,
              coercions: [],
              escalations: [{
                slot: null,
                sopInstanceUid: null,
                attribute: 'LocalAdapterCopy',
                kind: 'local-copy-cleanup-failed',
                detail: staleCleanupErr,
              }],
            };
          } else {
            if (!checkDispatchAuth() || !checkRetrieveVerifyGrant()) {
              t.state = 'paused';
              t.sequence += 1;
              persistState();
              emitTransfer(t, true);
              return;
            }
            const rbAdapterLive = adapters.get(t.nodeId);
            if (!rbAdapterLive) {
              t.state = 'paused';
              t.sequence += 1;
              persistState();
              emitTransfer(t, true);
              return;
            }
            try {
              const remoteInstances = await rbAdapterLive.retrieveInstances(
                ret.studyInstanceUid,
                exp.seriesInstanceUid,
                sops,
                config.limits.receiverSpoolBytes,
                () => t.cancellationRequested || !checkDispatchAuth() || !checkRetrieveVerifyGrant(),
              );
              if (rbAdapterLive.kind === 'dicomweb' && remoteInstances.length < sops.length) {
                t.state = t.cancellationRequested ? computeDeliveryOutcome(t.objects, true) : 'paused';
                t.sequence += 1;
                persistState();
                emitTransfer(t, true);
                return;
              }
              const rbLocalIds = remoteInstances.map(inst => inst.adapterLocalId).filter(Boolean);
              if (rbLocalIds.length) {
                try {
                  await rbAdapterLive.deleteLocal(rbLocalIds);
                } catch {
                  state.pendingCleanups.push({
                    id: newId(),
                    owner: t.owner,
                    nodeId: t.nodeId,
                    adapterLocalIds: rbLocalIds,
                    blobHashes: [],
                    estimatedBytes: 0,
                    tombstoneKeys: [],
                    createdAt: isoNow(clock),
                  });
                  persistState();
                }
              }
              const remoteMap = new Map(remoteInstances.map(inst => [inst.sopInstanceUid, inst.bytes]));
              let verified = 0;
              let maxPixelDelta = 0;
              let maxGeometryDeltaMm = 0;
              const coercions = [];
              const escalations = [];
              for (const o of t.objects) {
                const remoteBytes = remoteMap.get(o.sopInstanceUid);
                if (!remoteBytes) {
                  escalations.push({
                    slot: o.slot,
                    sopInstanceUid: o.sopInstanceUid,
                    attribute: 'RemoteObject',
                    kind: 'missing-remote-instance',
                    detail: 'delivered SOPInstanceUID was not returned by destination read-back',
                  });
                  continue;
                }
                const sealedHash = exp.slots[o.slot]?.sha256;
                let sealedBytes;
                try {
                  sealedBytes = readFileSync(join(blobsDir, sealedHash));
                } catch {
                  escalations.push({
                    slot: o.slot,
                    sopInstanceUid: o.sopInstanceUid,
                    attribute: 'LocalObject',
                    kind: 'local-blob-missing',
                    detail: 'sealed local object could not be read for read-back comparison',
                  });
                  continue;
                }
                const cmp = compareReadBack(
                  sealedBytes,
                  remoteBytes,
                  node.allowedCoercions || [],
                  node.pixelTolerance ?? 1e-3,
                  node.geometryToleranceMm ?? 1e-3,
                );
                if (cmp.maxPixelDelta > maxPixelDelta) maxPixelDelta = cmp.maxPixelDelta;
                if (cmp.maxGeometryDeltaMm > maxGeometryDeltaMm) maxGeometryDeltaMm = cmp.maxGeometryDeltaMm;
                for (const diff of cmp.coercions) coercions.push({ slot: o.slot, sopInstanceUid: o.sopInstanceUid, ...diff });
                for (const diff of cmp.escalations) escalations.push({ slot: o.slot, sopInstanceUid: o.sopInstanceUid, ...diff });
                if (cmp.verified) verified += 1;
              }
              readBackCoerced = coercions.length > 0;
              readBackEscalated = escalations.length > 0 || verified < expected;
              const onlyMissingRemote = escalations.length > 0
                && escalations.every(e => e.attribute === 'RemoteObject' && e.kind === 'missing-remote-instance');
              t.verification.readBack = {
                verifiedAt: isoNow(clock),
                source: rbAdapterLive.kind,
                expected,
                verified,
                complete: verified === expected && escalations.length === 0,
                retryable: onlyMissingRemote,
                maxPixelDelta,
                maxGeometryDeltaMm,
                coercions,
                escalations,
              };
            } catch (err) {
              if (err?.partialLocalIds?.length) {
                try {
                  await rbAdapterLive.deleteLocal(err.partialLocalIds);
                } catch {
                  state.pendingCleanups.push({
                    id: newId(),
                    owner: t.owner,
                    nodeId: t.nodeId,
                    adapterLocalIds: err.partialLocalIds,
                    blobHashes: [],
                    estimatedBytes: 0,
                    tombstoneKeys: [],
                    createdAt: isoNow(clock),
                  });
                  persistState();
                }
              }
              readBackEscalated = true;
              t.verification.readBack = {
                verifiedAt: isoNow(clock),
                source: rbAdapterLive.kind,
                expected,
                verified: 0,
                complete: false,
                retryable: true,
                maxPixelDelta: 0,
                maxGeometryDeltaMm: 0,
                coercions: [],
                escalations: [{
                  slot: null,
                  sopInstanceUid: null,
                  attribute: 'ReadBackRetrieve',
                  kind: err?.code || 'retrieve-failed',
                  detail: err?.message || 'read-back retrieval failed',
                }],
              };
            }
          }
        }
        const rbWarn = 'read-back verification escalated unexpected differences';
        if (readBackEscalated) {
          if (!t.warnings.includes(rbWarn)) t.warnings.push(rbWarn);
        } else {
          t.warnings = t.warnings.filter(w => w !== rbWarn);
        }
      }

      if (pauseRequested.has(transferId)) t.state = 'paused';
      if (t.state !== 'paused') {
        t.state = computeDeliveryOutcome(t.objects, t.cancellationRequested);
      }
      t.sequence += 1;
      persistState();
      emitTransfer(t, true);
      if (readBackCoerced) writeAudit(t.owner, 'delivery-readback-coercion', t.nodeId, t.transferId, 'coerced');
      if (readBackEscalated) writeAudit(t.owner, 'delivery-readback-escalated', t.nodeId, t.transferId, 'escalated');
      writeAudit(t.owner, 'delivery-complete', t.nodeId, t.transferId, t.state);
    } catch (error) {
      failWorkerWrite(transferId, error);
    } finally {
      pauseRequested.delete(transferId);
      activeTransfers.delete(transferId);
    }
  });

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
    createdAt: exp.createdAt,
    expiresAt: exp.expiresAt,
  });

  const priorDeliveriesFor = exp => {
    const out = [];
    for (const other of Object.values(state.exports)) {
      if (other.exportId === exp.exportId || other.owner !== exp.owner) continue;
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
    createdAt: exp.createdAt,
    expiresAt: exp.expiresAt,
  });

  const requireKey = request => {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.length || key.length > 128) {
      throw new PacsHttpError(400, 'invalid-spec', 'Idempotency-Key is required (1 to 128 characters)');
    }
    return key;
  };

  const readJsonBody = async request => {
    const ct = String(request.headers['content-type'] || '').toLowerCase();
    if (ct && !ct.includes('application/json')) {
      throw new PacsHttpError(400, 'invalid-spec', 'Expected application/json Content-Type');
    }
    try {
      return await new Response(Readable.toWeb(request)).json();
    } catch {
      throw new PacsHttpError(400, 'invalid-spec', 'Expected JSON request body');
    }
  };

  const readBytesBody = async (request, maxBytes) => {
    const chunks = [];
    let total = 0;
    for await (const chunk of request) {
      total += chunk.length;
      if (total > maxBytes) throw new PacsHttpError(413, 'too-large', 'uploaded DICOM object exceeds maximum allowed size');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };

  const api = {
    close() {
      closed = true;
      if (sweeper) clearInterval(sweeper);
    },

    sweepExpired,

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
        const families = node.outputFamilies.filter(f => (g.outputFamilies || []).includes(f));
        const acceptedSopClasses = (node.acceptedSopClasses || []).filter(cls => (
          (cls === SOP_MR_IMAGE_STORAGE && families.includes('derivedMR'))
          || (cls === SOP_SEG_STORAGE && families.includes('seg'))
          || ((cls === SOP_COMPREHENSIVE_SR_STORAGE || cls === SOP_ENHANCED_SR_STORAGE) && families.includes('sr'))
        ));
        exposedNodes.push({
          id: node.id,
          profileRevision: node.profileRevision,
          operations: ops,
          outputFamilies: families,
          acceptedSopClasses,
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
      persistAuth?.();
      grants = grants.filter(g => g.owner !== owner);
      persistGrants();
      api.onOwnerDisconnected(owner);
      for (const id of Object.keys(state.exports)) {
        if (state.exports[id]?.owner === owner) scrubExport(owner, id, { ignoreMissing: true });
      }
      for (const id of Object.keys(state.retrievals)) {
        if (state.retrievals[id]?.owner === owner) scrubRetrieval(owner, id, { ignoreMissing: true });
      }
      for (const id of Object.keys(state.searches)) {
        if (state.searches[id]?.owner === owner) scrubSearch(owner, id, { ignoreMissing: true });
      }
      writeAudit(operator, 'operator-revoke-owner', null, owner, 'ok');
      return runCleanups();
    },

    onOwnerDisconnected(owner) {
      for (const t of Object.values(state.transfers)) {
        if (t.owner === owner && ACTIVE_STATES.has(t.state)) {
          t.state = 'paused';
          t.sequence += 1;
          emitTransfer(t, true);
          listeners.delete(t.transferId);
        }
      }
      persistState();
      writeAudit(owner, 'session-disconnect-halt', null, null, 'paused');
    },

    updateNodeProfileRevision(nodeId, newRevision, newAdapterConfig = null) {
      const node = nodes.find(n => n.id === nodeId);
      if (!node) throw new Error('unknown node');
      node.profileRevision = newRevision;
      if (newAdapterConfig) {
        node.adapter = newAdapterConfig;
        adapters.set(node.id, buildAdapter(node));
      }
      for (const t of Object.values(state.transfers)) {
        if (t.direction === 'delivery' && t.nodeId === nodeId && t.profileRevision !== newRevision && ['queued', 'sending', 'reconciling'].includes(t.state)) {
          if (activeTransfers.has(t.transferId)) {
            pauseRequested.add(t.transferId);
            continue;
          }
          t.state = 'paused';
          t.sequence += 1;
          emitTransfer(t, true);
        }
      }
      persistState();
    },

    authorizeRevision(transferId, operator, reviewedDestination) {
      if (activeTransfers.has(transferId)) {
        throw new PacsHttpError(409, 'conflict', 'delivery transfer worker is currently active; wait for it to pause before authorizing');
      }
      const t = state.transfers[transferId];
      if (!t || t.direction !== 'delivery') throw new PacsHttpError(404, 'not-found', 'no such delivery transfer');
      if (t.state !== 'paused') throw new PacsHttpError(409, 'conflict', 'transfer is not paused');
      if (!isArchiveEligible(t.owner, null)) throw new PacsHttpError(403, 'forbidden', 'owner ineligible in current mode');
      const node = nodes.find(n => n.id === t.nodeId);
      const exp = state.exports[t.resourceId];
      if (!node || !exp) throw new PacsHttpError(404, 'not-found', 'no such export or node');
      if (
        exp.destinationIdentity !== node.destinationIdentity
        || (exp.referencedSeg?.destinationIdentity && exp.referencedSeg.destinationIdentity !== node.destinationIdentity)
      ) {
        throw new PacsHttpError(409, 'conflict', 'destination identity changed; create a new export for the new archive instead of resuming');
      }
      if (t.objects.some(o => o.status === 'unknown')) {
        throw new PacsHttpError(409, 'conflict', 'reconcile all unknown slot outcomes before resuming a paused delivery');
      }
      const previous = structuredClone(t);
      t.error = null;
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
      persistChange(t, previous);
      writeAudit(operator, 'authorize-revision-resume', t.nodeId, transferId, 'resumed');
      queueMicrotask(() => { void runDelivery(transferId); });
      return transferSnapshot(t);
    },

    recordSlotEvidence(transferId, slot, status, operator, note) {
      const t = state.transfers[transferId];
      if (!t || t.direction !== 'delivery') throw new PacsHttpError(404, 'not-found', 'no such delivery transfer');
      const obj = t.objects.find(o => o.slot === slot);
      if (!obj) throw new PacsHttpError(400, 'invalid-spec', 'unknown slot');
      const previous = structuredClone(t);
      obj.status = status;
      obj.error = status === 'accepted' ? null : note;
      // Preserve Paused state until an operator explicitly authorizes revision/resume.
      if (t.state !== 'paused') {
        t.state = computeDeliveryOutcome(t.objects, t.cancellationRequested);
      }
      t.sequence += 1;
      persistChange(t, previous);
      writeAudit(operator, 'record-slot-evidence', t.nodeId, transferId, 'reconciled');
      return transferSnapshot(t);
    },

    recordViewerConfirmation(transferId, {
      operator,
      viewerProduct,
      viewerVersion,
      patientVerified = false,
      studyVerified = false,
      geometryVerified = false,
      unitsVerified = false,
      notes = '',
    }) {
      const op = String(operator || '').trim();
      const prod = String(viewerProduct || '').trim();
      const ver = String(viewerVersion || '').trim();
      if (!op || !prod || !ver) {
        throw new PacsHttpError(400, 'invalid-spec', 'operator, viewerProduct and viewerVersion are required');
      }
      if (state.expiredTombstones[`transfer:${transferId}`]) {
        throw new PacsHttpError(410, 'expired', 'delivery transfer has expired');
      }
      const t = state.transfers[transferId];
      if (!t || t.direction !== 'delivery') throw new PacsHttpError(404, 'not-found', 'no such delivery transfer');
      if (isExpired(t.expiresAt)) {
        throw new PacsHttpError(410, 'expired', 'delivery transfer has expired');
      }
      if (t.state !== 'accepted') {
        throw new PacsHttpError(409, 'conflict', 'viewer confirmation can only be recorded for an accepted delivery transfer');
      }
      const node = nodes.find(n => n.id === t.nodeId);
      if (node?.viewerProduct) {
        if (String(node.viewerProduct.name).trim() !== prod || String(node.viewerProduct.version).trim() !== ver) {
          throw new PacsHttpError(
            400,
            'invalid-spec',
            `viewerProduct/viewerVersion must match configured node viewer '${node.viewerProduct.name} ${node.viewerProduct.version}'`,
          );
        }
      }
      const complete = Boolean(patientVerified && studyVerified && geometryVerified && unitsVerified);
      const evidence = {
        confirmedAt: isoNow(clock),
        operator: op,
        viewerProduct: prod,
        viewerVersion: ver,
        patientVerified: Boolean(patientVerified),
        studyVerified: Boolean(studyVerified),
        geometryVerified: Boolean(geometryVerified),
        unitsVerified: Boolean(unitsVerified),
        complete,
        notes: String(notes || '').trim(),
      };
      // Write audit record (with product/version/flags, zero PHI) BEFORE mutating/persisting state!
      writeAudit(op, 'delivery-viewer-confirmed', t.nodeId, transferId, complete ? 'confirmed' : 'partial', null, {
        viewerProduct: prod,
        viewerVersion: ver,
        patientVerified: Boolean(patientVerified),
        studyVerified: Boolean(studyVerified),
        geometryVerified: Boolean(geometryVerified),
        unitsVerified: Boolean(unitsVerified),
        complete,
      });
      t.verification.viewer = evidence;
      t.sequence += 1;
      persistState();
      const seriesUid = state.exports[t.resourceId]?.seriesInstanceUid || null;
      let protChanged = false;
      for (const rec of protectedDeliveries) {
        if (rec.transferId === transferId || (seriesUid && rec.seriesInstanceUid === seriesUid)) {
          rec.viewerConfirmation = evidence;
          protChanged = true;
        }
      }
      if (protChanged) persistProtected();
      emitTransfer(t, false);
      return transferSnapshot(t);
    },

    resolveProtectedDelivery(recordId, operator, remediationStatus) {
      const rec = protectedDeliveries.find(r => r.id === recordId);
      if (!rec) throw new PacsHttpError(404, 'not-found', 'no such protected delivery record');
      rec.remediationStatus = remediationStatus;
      if (['resolved', 'cleared', 'closed'].includes(remediationStatus)) {
        rec.preventUntil = isoNow(clock);
      }
      persistProtected();
      writeAudit(operator, 'resolve-protected-delivery', null, recordId, remediationStatus);
      return { ...rec };
    },

    listAllTransfers() {
      return Object.values(state.transfers).map(transferSnapshot);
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
        const resource = route[1];

        if (resource === 'searches' && route.length === 2 && request.method === 'POST') {
          const key = requireKey(request);
          const body = await readJsonBody(request);
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PacsHttpError(400, 'invalid-spec', 'body must be an object');
          for (const k of Object.keys(body)) if (!['nodeId', 'profileRevision', 'filters'].includes(k)) throw new PacsHttpError(400, 'invalid-spec', `unknown field '${k}'`);
          if (typeof body.nodeId !== 'string' || typeof body.profileRevision !== 'string' || !body.filters || typeof body.filters !== 'object' || Array.isArray(body.filters)) {
            throw new PacsHttpError(400, 'invalid-spec', 'nodeId, profileRevision and filters are required');
          }
          const allowedFilterKeys = new Set(['patientId', 'patientName', 'studyDate', 'accessionNumber', 'studyInstanceUid', 'studyDescription', 'modality']);
          for (const fk of Object.keys(body.filters)) if (!allowedFilterKeys.has(fk)) throw new PacsHttpError(400, 'invalid-spec', `unknown filter '${fk}'`);
          if (!hasMeaningfulFilter(body.filters)) throw new PacsHttpError(400, 'invalid-spec', 'unbounded search rejected');
          const reqDigest = sha256Json(body);
          return await withIdempotencyLock(owner, 'searches', key, async () => {
            const { grant, node } = requireGrant(owner, body.nodeId, 'search');
            const existingId = checkIdempotency(owner, 'searches', key, reqDigest);
            if (existingId && state.searches[existingId] && !isExpired(state.searches[existingId].expiresAt)) {
              if (!studyScopeAllowsQuery(grant.studyScope, body.filters)) {
                throw new PacsHttpError(403, 'forbidden', 'filters outside authorized study scope');
              }
              const orig = state.searches[existingId];
              const filtered = {
                ...orig,
                studies: orig.studies.filter(s => studyScopeAllowsStudy(grant.studyScope, s)),
              };
              return json(response, 201, searchResponse(filtered));
            }
            if (node.profileRevision !== body.profileRevision) throw new PacsHttpError(409, 'profile-changed', 'node profileRevision changed');
            if (!studyScopeAllowsQuery(grant.studyScope, body.filters)) throw new PacsHttpError(403, 'forbidden', 'filters outside authorized study scope');
            const maxResults = config.limits.maxSearchResults ?? 50;
            const rawStudies = await adapters.get(body.nodeId).find(body.filters, maxResults);
            const authorized = rawStudies.filter(s => studyScopeAllowsStudy(grant.studyScope, s));
            if (authorized.length > maxResults) throw new PacsHttpError(400, 'too-many-results', `search returned ${authorized.length} studies (limit ${maxResults})`);
            const searchId = newId();
            const expiresAt = isoAt(clock() + config.limits.searchSeconds * 1000);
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
            };
            saveIdempotency(owner, 'searches', key, reqDigest, searchId, expiresAt);
            state.searches[searchId] = rec;
            persistState();
            writeAudit(owner, 'search', node.id, searchId, 'ok');
            return json(response, 201, searchResponse(rec));
          });
        }

        if (resource === 'searches' && route.length === 3 && request.method === 'DELETE') {
          scrubSearch(owner, route[2]);
          writeAudit(owner, 'delete-search', null, route[2], 'deleted');
          return json(response, 202, { status: 'deleting' });
        }

        if (resource === 'retrievals' && route.length === 2 && request.method === 'POST') {
          const key = requireKey(request);
          const body = await readJsonBody(request);
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PacsHttpError(400, 'invalid-spec', 'body must be an object');
          for (const k of Object.keys(body)) if (!['searchId', 'inputs'].includes(k)) throw new PacsHttpError(400, 'invalid-spec', `unknown field '${k}'`);
          if (typeof body.searchId !== 'string' || !Array.isArray(body.inputs) || !body.inputs.length) {
            throw new PacsHttpError(400, 'invalid-spec', 'searchId and non-empty inputs are required');
          }
          const seenRoles = new Set();
          for (const inp of body.inputs) {
            if (!inp?.role || !String(inp.role).trim() || !inp?.seriesId) throw new PacsHttpError(400, 'invalid-spec', 'each input requires role and seriesId');
            if (seenRoles.has(inp.role)) throw new PacsHttpError(400, 'invalid-spec', `duplicate role '${inp.role}'`);
            seenRoles.add(inp.role);
          }
          const reqDigest = sha256Json(body);
          return await withIdempotencyLock(owner, 'retrievals', key, async () => {
            const existingId = checkIdempotency(owner, 'retrievals', key, reqDigest);
            if (existingId && state.retrievals[existingId]) {
              const ret = state.retrievals[existingId];
              const { grant } = requireGrant(owner, ret.nodeId, 'retrieve');
              if (!studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
                throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
              }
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
            if (!search || search.owner !== owner) {
              if (checkExpiredTombstone('search', body.searchId, owner)) {
                throw new PacsHttpError(410, 'expired', 'search handle has expired');
              }
              throw new PacsHttpError(404, 'not-found', 'no such search');
            }
            if (isExpired(search.expiresAt)) {
              scrubSearch(owner, search.searchId, { ignoreMissing: true, expired: true });
              throw new PacsHttpError(410, 'expired', 'search handle has expired');
            }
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
              resolvedSeries.push({ role: inp.role, seriesInstanceUid: match.sr.seriesInstanceUid, modality: match.sr.modality || '' });
            }
            if (!studyScopeAllowsStudy(grant.studyScope, study)) {
              throw new PacsHttpError(403, 'forbidden', 'study outside authorized study scope');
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
                modality: item.modality,
                seriesInstanceUid: item.seriesInstanceUid,
                expectedSopInstanceUids: expected,
                receivedSopInstanceUids: [],
                objects: [],
              });
            }

            const retrievalId = newId();
            const transferId = newId();
            const expiresAt = isoAt(clock() + config.limits.retentionSeconds * 1000);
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
            };
            saveIdempotency(owner, 'retrievals', key, reqDigest, retrievalId, expiresAt);
            state.retrievals[retrievalId] = ret;
            state.transfers[transferId] = transfer;
            try {
              persistState();
            } catch (error) {
              delete state.retrievals[retrievalId];
              delete state.transfers[transferId];
              delete state.idempotency[owner + ':retrievals:' + key];
              throw error;
            }
            writeAudit(owner, 'retrieval-create', node.id, retrievalId, 'queued', { patientId: study.patientId, studyInstanceUid: study.studyInstanceUid });
            queueMicrotask(() => { void runRetrieval(transferId); });
            return json(response, 202, { retrievalId, transferId, nodeId: node.id, profileRevision: node.profileRevision, status: 'queued', expiresAt });
          });
        }

        if (resource === 'retrievals' && route.length === 3 && request.method === 'GET') {
          const ret = state.retrievals[route[2]];
          if (!ret || ret.owner !== owner) {
            if (checkExpiredTombstone('retrieval', route[2], owner)) throw new PacsHttpError(410, 'expired', 'retrieval has expired');
            throw new PacsHttpError(404, 'not-found', 'no such retrieval');
          }
          if (isExpired(ret.expiresAt)) {
            scrubRetrieval(owner, ret.retrievalId, { ignoreMissing: true, expired: true });
            void runCleanups();
            throw new PacsHttpError(410, 'expired', 'retrieval has expired');
          }
          const { grant } = requireGrant(owner, ret.nodeId, 'retrieve');
          if (!studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
            throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
          }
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
          scrubRetrieval(owner, route[2]);
          writeAudit(owner, 'delete-retrieval', null, route[2], 'deleting');
          queueMicrotask(() => { void runCleanups(); });
          return json(response, 202, { status: 'deleting' });
        }

        if (resource === 'retrievals' && route.length === 5 && route[3] === 'instances' && request.method === 'GET') {
          const ret = state.retrievals[route[2]];
          if (!ret || ret.owner !== owner) {
            if (checkExpiredTombstone('retrieval', route[2], owner)) throw new PacsHttpError(410, 'expired', 'retrieval has expired');
            throw new PacsHttpError(404, 'not-found', 'no such retrieval');
          }
          if (isExpired(ret.expiresAt)) {
            scrubRetrieval(owner, ret.retrievalId, { ignoreMissing: true, expired: true });
            void runCleanups();
            throw new PacsHttpError(410, 'expired', 'retrieval has expired');
          }
          const { grant } = requireGrant(owner, ret.nodeId, 'retrieve');
          if (!studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
            throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
          }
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
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PacsHttpError(400, 'invalid-spec', 'body must be an object');
          const allowed = new Set(['retrievalId', 'nodeId', 'profileRevision', 'family', 'method', 'resultDigest', 'mapping', 'objectCount']);
          for (const k of Object.keys(body)) if (!allowed.has(k)) throw new PacsHttpError(400, 'invalid-spec', `unknown field '${k}'`);
          if (!body.retrievalId || !body.nodeId || !body.profileRevision || !body.family || !body.method || !body.resultDigest || !body.mapping || !Number.isInteger(body.objectCount)) {
            throw new PacsHttpError(400, 'invalid-spec', 'missing required export reservation field');
          }
          if (body.objectCount < 1) throw new PacsHttpError(400, 'invalid-spec', 'objectCount must be >= 1');
          if (body.objectCount > config.limits.maxInstances) throw new PacsHttpError(413, 'too-large', 'objectCount exceeds maxInstances');
          const reqDigest = sha256Json(body);
          return await withIdempotencyLock(owner, 'exports', key, async () => {
            const { grant, node } = requireGrant(owner, body.nodeId, 'store', body.family);
            const existingId = checkIdempotency(owner, 'exports', key, reqDigest);
            if (existingId && state.exports[existingId] && !isExpired(state.exports[existingId].expiresAt)) {
              const existingExp = state.exports[existingId];
              const ret = state.retrievals[existingExp.retrievalId];
              if (!ret || !studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
                throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
              }
              return json(response, 201, exportReservationResponse(existingExp));
            }
            if (node.profileRevision !== body.profileRevision) throw new PacsHttpError(409, 'profile-changed', 'node profileRevision changed');
            const ret = state.retrievals[body.retrievalId];
            if (!ret || ret.owner !== owner) {
              if (checkExpiredTombstone('retrieval', body.retrievalId, owner)) throw new PacsHttpError(410, 'expired', 'retrieval has expired');
              throw new PacsHttpError(404, 'not-found', 'no such retrieval');
            }
            if (isExpired(ret.expiresAt)) {
              scrubRetrieval(owner, ret.retrievalId, { ignoreMissing: true, expired: true });
              void runCleanups();
              throw new PacsHttpError(410, 'expired', 'retrieval has expired');
            }
            if (!studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
              throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
            }
            if (ret.status !== 'ready') throw new PacsHttpError(409, 'conflict', 'retrieval is not ready');
            let referencedSeg = null;
            if (body.family === 'derivedMR' || body.family === 'seg' || body.family === 'sr') {
              const spatialRole = typeof body.mapping?.spatialReferenceRole === 'string' ? body.mapping.spatialReferenceRole : '';
              if (!spatialRole) throw new PacsHttpError(400, 'invalid-spec', `mapping.spatialReferenceRole is required for ${body.family}`);
              if (!ret.inputs.some(i => i.role === spatialRole)) {
                throw new PacsHttpError(400, 'invalid-spec', `mapping.spatialReferenceRole '${spatialRole}' is not in the parent retrieval`);
              }
              if (Array.isArray(body.mapping?.contributingRoles)) {
                for (const r of body.mapping.contributingRoles) {
                  if (typeof r !== 'string' || !ret.inputs.some(i => i.role === r)) {
                    throw new PacsHttpError(400, 'invalid-spec', `mapping.contributingRoles references unknown role '${r}'`);
                  }
                }
              }
              if ((body.family === 'seg' || body.family === 'sr') && body.objectCount !== 1) {
                throw new PacsHttpError(400, 'invalid-spec', `${body.family} export requires objectCount == 1`);
              }
              if (body.family === 'sr' && body.mapping?.referencedExportId !== undefined) {
                const refExpId = typeof body.mapping.referencedExportId === 'string' ? body.mapping.referencedExportId.trim() : '';
                if (!refExpId) throw new PacsHttpError(400, 'invalid-spec', 'mapping.referencedExportId must be a non-empty string');
                const segExp = state.exports[refExpId];
                if (!segExp || segExp.owner !== owner) {
                  throw new PacsHttpError(400, 'invalid-spec', 'mapping.referencedExportId does not refer to a known export owned by this pairing');
                }
                if (isExpired(segExp.expiresAt)) {
                  throw new PacsHttpError(410, 'expired', 'referenced SEG export has expired');
                }
                if (
                  segExp.family !== 'seg'
                  || segExp.retrievalId !== ret.retrievalId
                  || segExp.nodeId !== node.id
                  || segExp.destinationIdentity !== node.destinationIdentity
                ) {
                  throw new PacsHttpError(400, 'invalid-spec', "mapping.referencedExportId must reference a 'seg' export for the same retrieval, node, and destination identity");
                }
                if (segExp.status !== 'sealed' || !segExp.manifestDigest || !segExp.slots[0]?.sha256) {
                  throw new PacsHttpError(409, 'conflict', "mapping.referencedExportId must reference a sealed 'seg' export");
                }
                referencedSeg = {
                  exportId: segExp.exportId,
                  seriesInstanceUid: segExp.seriesInstanceUid,
                  sopInstanceUid: segExp.slots[0].sopInstanceUid,
                  destinationIdentity: segExp.destinationIdentity,
                  manifestDigest: segExp.manifestDigest,
                  segmentNumbers: [...(segExp.slots[0].segmentNumbers || [])],
                };
              }
            } else {
              throw new PacsHttpError(400, 'invalid-spec', `unsupported export family '${body.family}'`);
            }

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

            // Close expiry-to-sweep gap: promote any expired dispatched export before checking duplicates.
            for (const other of Object.values(state.exports)) {
              if (other.naturalKeyDigest === naturalKeyDigest && isExpired(other.expiresAt)) {
                scrubExport(other.owner, other.exportId, { ignoreMissing: true, expired: true });
              }
            }

            if (protectedDeliveries.some(rec => rec.naturalKeyDigest === naturalKeyDigest && (!rec.preventUntil || clock() < Date.parse(rec.preventUntil)))) {
              throw new PacsHttpError(409, 'conflict', 'protected delivery record already exists for this result');
            }

            const dup = Object.values(state.exports).find(e => !isExpired(e.expiresAt) && e.naturalKeyDigest === naturalKeyDigest);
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
            if (referencedSeg) {
              forbiddenUids.add(referencedSeg.seriesInstanceUid);
              forbiddenUids.add(referencedSeg.sopInstanceUid);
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
              segmentNumbers: [],
            }));
            const expiresMs = Math.min(clock() + config.limits.retentionSeconds * 1000, Date.parse(ret.expiresAt));
            const expiresAt = isoAt(expiresMs);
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
              referencedSeg,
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
            };
            saveIdempotency(owner, 'exports', key, reqDigest, exportId, expiresAt);
            state.exports[exportId] = exp;
            persistState();
            writeAudit(owner, 'export-reserve', node.id, exportId, 'staging');
            return json(response, 201, exportReservationResponse(exp));
          });
        }

        if (resource === 'exports' && route.length === 5 && route[3] === 'objects' && request.method === 'POST') {
          const exp = state.exports[route[2]];
          if (!exp || exp.owner !== owner) {
            if (checkExpiredTombstone('export', route[2], owner)) throw new PacsHttpError(410, 'expired', 'export has expired');
            throw new PacsHttpError(404, 'not-found', 'no such export');
          }
          if (isExpired(exp.expiresAt)) {
            scrubExport(owner, exp.exportId, { ignoreMissing: true, expired: true });
            void runCleanups();
            throw new PacsHttpError(410, 'expired', 'export has expired');
          }
          const { grant, node } = requireGrant(owner, exp.nodeId, 'store', exp.family);
          const ret = state.retrievals[exp.retrievalId];
          if (!ret || isExpired(ret.expiresAt)) throw new PacsHttpError(410, 'expired', 'parent retrieval has expired');
          if (!studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
            throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
          }
          if (exp.status !== 'staging') throw new PacsHttpError(409, 'conflict', 'export is not in staging state');
          if (!/^\d+$/.test(route[4])) throw new PacsHttpError(400, 'invalid-spec', 'invalid slot index');
          const slotIndex = Number(route[4]);
          if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= exp.slots.length) {
            throw new PacsHttpError(400, 'invalid-spec', 'slot out of range');
          }
          const bytes = await readBytesBody(request, maxObjectUploadBytes());
          if (!bytes.length) throw new PacsHttpError(400, 'invalid-spec', 'empty DICOM object');
          let parsed;
          try { parsed = parseDicom(bytes); } catch (err) { throw new PacsHttpError(400, 'invalid-spec', `invalid DICOM: ${err.message}`); }
          const slot = exp.slots[slotIndex];
          if (parsed.seriesInstanceUid !== exp.seriesInstanceUid || parsed.sopInstanceUid !== slot.sopInstanceUid) {
            throw new PacsHttpError(400, 'invalid-spec', 'DICOM UIDs do not match reserved export slot');
          }
          const { referencedSops, segmentNumbers } = validateExportObject(parsed, exp, ret, node);
          if (!node.acceptedSopClasses.includes(parsed.sopClassUid)) throw new PacsHttpError(400, 'invalid-spec', 'SOPClassUID not accepted by destination');
          if (!node.acceptedTransferSyntaxes.includes(parsed.transferSyntaxUid)) throw new PacsHttpError(400, 'invalid-spec', 'TransferSyntaxUID not accepted by destination');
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
          slot.sourceImageSopUids = referencedSops;
          slot.segmentNumbers = segmentNumbers;
          persistState();
          return json(response, 200, { exportId: exp.exportId, slot: slotIndex, bytes: slot.bytes, sha256: storedHash, sopInstanceUid: slot.sopInstanceUid });
        }

        if (resource === 'exports' && route.length === 4 && route[3] === 'seal' && request.method === 'POST') {
          const exp = state.exports[route[2]];
          if (!exp || exp.owner !== owner) {
            if (checkExpiredTombstone('export', route[2], owner)) throw new PacsHttpError(410, 'expired', 'export has expired');
            throw new PacsHttpError(404, 'not-found', 'no such export');
          }
          if (isExpired(exp.expiresAt)) {
            scrubExport(owner, exp.exportId, { ignoreMissing: true, expired: true });
            void runCleanups();
            throw new PacsHttpError(410, 'expired', 'export has expired');
          }
          const { grant, node } = requireGrant(owner, exp.nodeId, 'store', exp.family);
          const ret = state.retrievals[exp.retrievalId];
          if (!ret || isExpired(ret.expiresAt)) throw new PacsHttpError(410, 'expired', 'parent retrieval has expired');
          if (!studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
            throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
          }
          if (exp.status === 'sealed') return json(response, 200, sealedExportResponse(exp, ret));
          if (exp.status !== 'staging') throw new PacsHttpError(409, 'conflict', 'export cannot be sealed');
          if (exp.slots.some(s => !s.sha256)) throw new PacsHttpError(409, 'conflict', 'all reserved slots must be uploaded before sealing');
          // Re-verify staged objects at seal time & reject duplicate spatial planes!
          const seenPlanes = new Set();
          for (const slot of exp.slots) {
            const bytes = readFileSync(join(blobsDir, slot.sha256));
            const parsed = parseDicom(bytes);
            if (!node.acceptedSopClasses.includes(parsed.sopClassUid) || !node.acceptedTransferSyntaxes.includes(parsed.transferSyntaxUid)) {
              throw new PacsHttpError(409, 'profile-changed', 'destination acceptance profile no longer matches staged object');
            }
            validateExportObject(parsed, exp, ret, node);
            if (exp.family === 'derivedMR') {
              if (Array.isArray(parsed.imagePositionPatient) && parsed.imagePositionPatient.length === 3) {
                const planeKey = parsed.imagePositionPatient.map(v => Math.round(v * 1000)).join(',');
                if (seenPlanes.has(planeKey)) {
                  throw new PacsHttpError(400, 'invalid-spec', 'derivedMR export contains duplicate spatial plane (ImagePositionPatient)');
                }
                seenPlanes.add(planeKey);
              }
            }
          }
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
          scrubExport(owner, route[2]);
          writeAudit(owner, 'delete-export', null, route[2], 'deleting');
          queueMicrotask(() => { void runCleanups(); });
          return json(response, 202, { status: 'deleting' });
        }

        if (resource === 'transfers' && route.length === 2 && request.method === 'POST') {
          const key = requireKey(request);
          const body = await readJsonBody(request);
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PacsHttpError(400, 'invalid-spec', 'body must be an object');
          for (const k of Object.keys(body)) if (!['exportId', 'manifestDigest', 'profileRevision'].includes(k)) throw new PacsHttpError(400, 'invalid-spec', `unknown field '${k}'`);
          if (!body.exportId || !body.manifestDigest || !body.profileRevision) throw new PacsHttpError(400, 'invalid-spec', 'exportId, manifestDigest and profileRevision are required');
          const reqDigest = sha256Json(body);
          return await withIdempotencyLock(owner, 'transfers', key, async () => {
            const existingTid = checkIdempotency(owner, 'transfers', key, reqDigest);
            if (existingTid && state.transfers[existingTid]) {
              const existingT = state.transfers[existingTid];
              const exp = state.exports[existingT.resourceId];
              const ret = exp ? state.retrievals[exp.retrievalId] : null;
              if (exp) {
                const { grant } = requireGrant(owner, exp.nodeId, 'store', exp.family);
                if (ret && !studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
                  throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
                }
              }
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
            if (!exp || exp.owner !== owner) {
              if (checkExpiredTombstone('export', body.exportId, owner)) throw new PacsHttpError(410, 'expired', 'export has expired');
              throw new PacsHttpError(404, 'not-found', 'no such export');
            }
            if (isExpired(exp.expiresAt)) {
              scrubExport(owner, exp.exportId, { ignoreMissing: true, expired: true });
              void runCleanups();
              throw new PacsHttpError(410, 'expired', 'export has expired');
            }
            if (exp.status !== 'sealed') throw new PacsHttpError(409, 'conflict', 'export must be sealed');
            if (exp.manifestDigest !== body.manifestDigest) throw new PacsHttpError(409, 'conflict', 'manifestDigest mismatch');
            const { grant, node } = requireGrant(owner, exp.nodeId, 'store', exp.family);
            const ret = state.retrievals[exp.retrievalId];
            if (!ret || isExpired(ret.expiresAt)) throw new PacsHttpError(410, 'expired', 'parent retrieval has expired');
            if (!studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
              throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
            }

            if (exp.family === 'sr' && exp.referencedSeg) {
              const segRef = exp.referencedSeg;
              const liveAccepted = Object.values(state.transfers).some(t => (
                t.direction === 'delivery'
                && t.owner === owner
                && t.nodeId === exp.nodeId
                && t.resourceId === segRef.exportId
                && t.state === 'accepted'
                && state.exports[segRef.exportId]?.destinationIdentity === node.destinationIdentity
              ));
              const protAccepted = protectedDeliveries.some(p => (
                p.owner === owner
                && p.destinationIdentity === node.destinationIdentity
                && p.family === 'seg'
                && p.seriesInstanceUid === segRef.seriesInstanceUid
                && (p.sopInstanceUids || []).includes(segRef.sopInstanceUid)
                && p.outcome === 'accepted'
              ));
              if (
                (!liveAccepted && !protAccepted)
                || exp.destinationIdentity !== node.destinationIdentity
                || (segRef.destinationIdentity && segRef.destinationIdentity !== node.destinationIdentity)
              ) {
                throw new PacsHttpError(409, 'conflict', 'companion SEG export must be accepted by the same destination identity before delivering a referencing SR');
              }
            }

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
            if (
              node.profileRevision !== body.profileRevision
              || node.profileRevision !== exp.profileRevision
              || node.destinationIdentity !== exp.destinationIdentity
            ) {
              throw new PacsHttpError(409, 'profile-changed', 'destination profileRevision or destinationIdentity changed');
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
            };
            exp.transferId = transferId;
            saveIdempotency(owner, 'transfers', key, reqDigest, transferId, transfer.expiresAt);
            state.transfers[transferId] = transfer;
            try {
              persistState();
            } catch (error) {
              exp.transferId = null;
              delete state.transfers[transferId];
              delete state.idempotency[owner + ':transfers:' + key];
              throw error;
            }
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
          });
        }

        if (resource === 'transfers' && route.length === 3 && request.method === 'GET') {
          const t = state.transfers[route[2]];
          if (!t || t.owner !== owner) {
            if (checkExpiredTombstone('transfer', route[2], owner)) throw new PacsHttpError(410, 'expired', 'transfer has expired');
            throw new PacsHttpError(404, 'not-found', 'no such transfer');
          }
          if (isExpired(t.expiresAt)) throw new PacsHttpError(410, 'expired', 'transfer has expired');
          return json(response, 200, transferSnapshot(t));
        }

        if (resource === 'transfers' && route.length === 4 && route[3] === 'events' && request.method === 'GET') {
          const t = state.transfers[route[2]];
          if (!t || t.owner !== owner) {
            if (checkExpiredTombstone('transfer', route[2], owner)) throw new PacsHttpError(410, 'expired', 'transfer has expired');
            throw new PacsHttpError(404, 'not-found', 'no such transfer');
          }
          if (isExpired(t.expiresAt)) throw new PacsHttpError(410, 'expired', 'transfer has expired');
          response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
          const send = (name, data) => response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
          // Subscribe BEFORE snapshotting to avoid losing transitions between snapshot and subscribe.
          if (!listeners.has(t.transferId)) listeners.set(t.transferId, new Set());
          let lastSeq = 0;
          let keepalive = null;
          const listener = (name, data) => {
            if (name === 'state' && data.sequence <= lastSeq) return;
            if (data.sequence > lastSeq) lastSeq = data.sequence;
            send(name, data);
            if (name === 'done') {
              if (keepalive) clearInterval(keepalive);
              listeners.get(t.transferId)?.delete(listener);
              response.end();
            }
          };
          listeners.get(t.transferId).add(listener);
          const snap = transferEvent(t);
          lastSeq = snap.sequence;
          send('state', snap);
          if (TERMINAL_OR_PAUSED.has(t.state)) {
            listeners.get(t.transferId)?.delete(listener);
            send('done', snap);
            response.end();
            return null;
          }
          keepalive = setInterval(() => response.write(': keepalive\n\n'), 15000);
          request.on('close', () => {
            if (keepalive) clearInterval(keepalive);
            listeners.get(t.transferId)?.delete(listener);
          });
          return null;
        }

        if (resource === 'transfers' && route.length === 4 && route[3] === 'cancel' && request.method === 'POST') {
          const t = state.transfers[route[2]];
          if (!t || t.owner !== owner) {
            if (checkExpiredTombstone('transfer', route[2], owner)) throw new PacsHttpError(410, 'expired', 'transfer has expired');
            throw new PacsHttpError(404, 'not-found', 'no such transfer');
          }
          if (isExpired(t.expiresAt)) throw new PacsHttpError(410, 'expired', 'transfer has expired');
          let emitDone = false;
          if (!t.cancellationRequested) {
            const previous = { state: t.state, sequence: t.sequence, cancellationRequested: false };
            const retrieval = state.retrievals[t.resourceId];
            const previousStatus = retrieval?.status;
            t.cancellationRequested = true;
            if (t.state === 'queued') {
              t.state = 'cancelled';
              emitDone = true;
              if (t.direction === 'retrieval' && state.retrievals[t.resourceId]) state.retrievals[t.resourceId].status = 'cancelled';
            }
            t.sequence += 1;
            persistChange(t, previous, retrieval, previousStatus);
          }
          if (emitDone) emitTransfer(t, true);
          writeAudit(owner, 'transfer-cancel', t.nodeId, t.transferId, 'ok');
          return json(response, 200, transferSnapshot(t));
        }

        if (resource === 'transfers' && route.length === 4 && route[3] === 'retry' && request.method === 'POST') {
          const key = requireKey(request);
          const id = route[2];
          const reqDigest = sha256Json({ transferId: id });
          return await withIdempotencyLock(owner, `retry:${id}`, key, async () => {
            const existingId = checkIdempotency(owner, `retry:${id}`, key, reqDigest);
            if (existingId && state.transfers[existingId]) {
              if (state.transfers[existingId].state === 'paused') throw new PacsHttpError(409, 'transfer-paused', 'transfer is paused');
              return json(response, 202, transferSnapshot(state.transfers[existingId]));
            }
            const t = state.transfers[id];
            if (!t || t.owner !== owner) {
              if (checkExpiredTombstone('transfer', id, owner)) throw new PacsHttpError(410, 'expired', 'transfer has expired');
              throw new PacsHttpError(404, 'not-found', 'no such transfer');
            }
            if (isExpired(t.expiresAt)) throw new PacsHttpError(410, 'expired', 'transfer has expired');

            if (t.direction === 'retrieval') {
              if (ACTIVE_STATES.has(t.state) || activeTransfers.has(id)) {
                throw new PacsHttpError(409, 'conflict', 'retrieval transfer is already active');
              }
              if (!['failed', 'cancelled'].includes(t.state)) return json(response, 202, transferSnapshot(t));
              const { grant, node } = requireGrant(owner, t.nodeId, 'retrieve');
              if (node.profileRevision !== t.profileRevision) throw new PacsHttpError(409, 'profile-changed', 'node profileRevision changed');
              const ret = state.retrievals[t.resourceId];
              if (!ret || !studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
                throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
              }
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
              writeAudit(owner, 'retrieval-retry', t.nodeId, id, 'queued');
              queueMicrotask(() => { void runRetrieval(id); });
              return json(response, 202, transferSnapshot(t));
            }

            if (t.state === 'paused') throw new PacsHttpError(409, 'transfer-paused', 'delivery transfer is paused; operator authorization required');
            if (ACTIVE_STATES.has(t.state) || activeTransfers.has(id)) {
              throw new PacsHttpError(409, 'conflict', 'delivery transfer is currently active; wait for it to finish before retrying');
            }
            const exp = state.exports[t.resourceId];
            const ret = exp ? state.retrievals[exp.retrievalId] : null;
            if (!exp || !ret) throw new PacsHttpError(404, 'not-found', 'no such export');
            const { grant, node } = requireGrant(owner, t.nodeId, 'store', exp.family);
            if (!studyScopeAllowsStudy(grant.studyScope, studyDescriptorForRetrieval(ret))) {
              throw new PacsHttpError(403, 'forbidden', 'study outside authorized scope');
            }
            if (
              node.profileRevision !== t.profileRevision
              || node.destinationIdentity !== exp.destinationIdentity
              || (exp.referencedSeg?.destinationIdentity && exp.referencedSeg.destinationIdentity !== node.destinationIdentity)
            ) {
              t.state = 'paused';
              t.sequence += 1;
              persistState();
              emitTransfer(t, true);
              throw new PacsHttpError(409, 'transfer-paused', 'destination profileRevision or destinationIdentity changed; delivery paused');
            }
            if (t.objects.some(o => o.status === 'unknown')) {
              throw new PacsHttpError(409, 'conflict', 'cannot retry delivery while any slot has an unknown outcome');
            }
            if (t.objects.some(o => o.status === 'unsent' && o.dispatchIntentPersisted)) {
              throw new PacsHttpError(409, 'conflict', 'cannot retry delivery while a slot has persisted dispatch intent without confirmed outcome');
            }
            if (t.state === 'accepted') {
              const needsReadBack = (node.verification || []).includes('readBack')
                && (!t.verification?.readBack || t.verification.readBack.retryable === true);
              if (!needsReadBack) return json(response, 202, transferSnapshot(t));
            }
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
            writeAudit(owner, 'delivery-retry', t.nodeId, id, 'queued');
            queueMicrotask(() => { void runDelivery(id); });
            return json(response, 202, transferSnapshot(t));
          });
        }

        throw new PacsHttpError(404, 'not-found', 'no such endpoint');
      } catch (err) {
        if (err instanceof PacsHttpError) return fail(response, err.status, err.code, err.message);
        return fail(response, 503, 'runner-unavailable', 'PACS gateway upstream unavailable');
      }
    },
  };

  void runCleanups();
  return api;
}
