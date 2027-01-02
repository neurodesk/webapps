import { createServer as createHttpServer } from 'node:http';
import { parseDicom as defaultParseDicom } from './pacs-dicom.mjs';

export function wildcardMatch(pattern, value) {
  const p = String(pattern || '').trim().toLowerCase();
  const v = String(value || '').trim().toLowerCase();
  if (!p || p === '*') return true;
  if (!p.includes('*') && !p.includes('?')) return v === p;
  const escaped = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(v);
}

/** Extract all non-empty binary parts from a multipart/related HTTP body. */
export function extractMultipartParts(contentType, bodyBuf) {
  const match = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!match) return bodyBuf.length ? [Buffer.from(bodyBuf)] : [];
  const delim = Buffer.from(`--${match[1] || match[2]}`);
  const parts = [];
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
    if (part.length > 0) parts.push(Buffer.from(part));
    pos = next;
  }
  return parts.length ? parts : (bodyBuf.length ? [Buffer.from(bodyBuf)] : []);
}

function normalizeRecord(input, parseFn) {
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const bytes = Buffer.from(input);
    const parsed = parseFn(bytes);
    return { bytes, parsed };
  }
  const bytes = Buffer.from(input.bytes);
  if (input.parsed) return { bytes, parsed: input.parsed };
  const parsed = {
    studyInstanceUid: input.studyUid,
    seriesInstanceUid: input.seriesUid,
    sopInstanceUid: input.sopUid,
    sopClassUid: input.sopClassUid ?? '1.2.840.10008.5.1.4.1.1.4',
    patientId: input.patientId,
    issuerOfPatientId: input.issuer ?? '',
    modality: input.modality ?? 'MR',
    seriesDescription: input.seriesDescription ?? '',
    seriesNumber: input.seriesNumber ?? 1,
    studyDate: input.studyDate ?? '20260101',
    studyDescription: input.studyDescription ?? 'Brain MP2RAGE',
    originalAttributes: {
      patientName: input.patientName ?? '',
      patientBirthDate: input.patientBirthDate ?? '19800101',
      patientSex: input.patientSex ?? 'F',
      accessionNumber: input.accessionNumber ?? 'ACC100',
    },
  };
  return { bytes, parsed };
}

/**
 * In-process mock DICOMweb PACS supporting QIDO-RS, multipart/related WADO-RS,
 * and STOW-RS with configurable receipt / coercion / tamper / duplicate policies.
 */
export async function startMockDicomWebServer({
  basePath = '',
  initialInstances = [],
  parseDicom = defaultParseDicom,
  includeSopClassInInstances = false,
  caseInsensitivePatientId = false,
} = {}) {
  const prefix = basePath.replace(/\/+$/, '');
  const instances = new Map(); // sopUid -> { bytes, parsed }
  const state = {
    stowMode: 'accept', // 'accept' | 'warn_second' | 'unknown_second' | 'reject_second' | 'html_200_second'
    mode: { kind: 'clean' }, // 'clean' | 'coerce-patient-name' | 'tamper-pixel' | 'reject-duplicate'
    wadoCount: 0,
    stowCount: 0,
    stowDelayMs: 0,
    omitCount: false,
    personName: undefined,
    beforeWado: undefined,
  };

  function insertInstance(input) {
    const rec = normalizeRecord(input, parseDicom);
    instances.set(rec.parsed.sopInstanceUid, rec);
    return rec.parsed;
  }

  for (const raw of initialInstances) insertInstance(raw);

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const rawPath = url.pathname;
    if (prefix && !rawPath.startsWith(`${prefix}/`) && rawPath !== prefix) {
      res.writeHead(404).end();
      return;
    }
    const path = prefix ? rawPath.slice(prefix.length) : rawPath;
    const q = url.searchParams;

    if (req.method === 'GET' && path === '/studies') {
      const studies = new Map();
      const pidQuery = q.get('PatientID');
      const pidNeedle = caseInsensitivePatientId && pidQuery
        ? pidQuery.replace(/\*/g, '').toLowerCase()
        : null;
      for (const { parsed } of instances.values()) {
        if (pidQuery) {
          if (caseInsensitivePatientId) {
            if (!String(parsed.patientId || '').toLowerCase().includes(pidNeedle)) continue;
          } else if (!wildcardMatch(pidQuery, parsed.patientId)) {
            continue;
          }
        }
        if (q.get('StudyInstanceUID') && !wildcardMatch(q.get('StudyInstanceUID'), parsed.studyInstanceUid)) continue;
        if (q.get('ModalitiesInStudy') && !wildcardMatch(q.get('ModalitiesInStudy'), parsed.modality)) continue;
        if (!studies.has(parsed.studyInstanceUid)) {
          studies.set(parsed.studyInstanceUid, {
            '0020000D': { vr: 'UI', Value: [parsed.studyInstanceUid] },
            '00100020': { vr: 'LO', Value: [parsed.patientId] },
            '00100021': { vr: 'LO', Value: [parsed.issuerOfPatientId] },
            '00100010': { vr: 'PN', Value: [state.personName ?? { Alphabetic: parsed.originalAttributes.patientName }] },
            '00100030': { vr: 'DA', Value: [parsed.originalAttributes.patientBirthDate] },
            '00100040': { vr: 'CS', Value: [parsed.originalAttributes.patientSex] },
            '00080050': { vr: 'SH', Value: [parsed.originalAttributes.accessionNumber] },
            '00080020': { vr: 'DA', Value: [parsed.studyDate] },
            '00081030': { vr: 'LO', Value: [parsed.studyDescription] },
          });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify([...studies.values()]));
      return;
    }

    const seriesMatch = path.match(/^\/studies\/([^/]+)\/series$/);
    if (req.method === 'GET' && seriesMatch) {
      const studyUid = decodeURIComponent(seriesMatch[1]);
      const seriesMap = new Map();
      for (const { parsed } of instances.values()) {
        if (parsed.studyInstanceUid !== studyUid) continue;
        if (q.get('Modality') && !wildcardMatch(q.get('Modality'), parsed.modality)) continue;
        if (!seriesMap.has(parsed.seriesInstanceUid)) {
          seriesMap.set(parsed.seriesInstanceUid, {
            '0020000E': { vr: 'UI', Value: [parsed.seriesInstanceUid] },
            '00080060': { vr: 'CS', Value: [parsed.modality] },
            '0008103E': { vr: 'LO', Value: [parsed.seriesDescription] },
            '00200011': { vr: 'IS', Value: [parsed.seriesNumber ?? 1] },
            '00201209': { vr: 'IS', Value: [0] },
          });
        }
        seriesMap.get(parsed.seriesInstanceUid)['00201209'].Value[0] += 1;
      }
      if (state.omitCount) {
        for (const entry of seriesMap.values()) delete entry['00201209'];
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify([...seriesMap.values()]));
      return;
    }

    const instListMatch = path.match(/^\/studies\/([^/]+)\/series\/([^/]+)\/instances$/);
    if (req.method === 'GET' && instListMatch) {
      const studyUid = decodeURIComponent(instListMatch[1]);
      const seriesUid = decodeURIComponent(instListMatch[2]);
      const filterSop = q.get('SOPInstanceUID');
      const items = [];
      for (const { parsed } of instances.values()) {
        if (parsed.studyInstanceUid !== studyUid || parsed.seriesInstanceUid !== seriesUid) continue;
        if (filterSop && parsed.sopInstanceUid !== filterSop) continue;
        const doc = { '00080018': { vr: 'UI', Value: [parsed.sopInstanceUid] } };
        if (includeSopClassInInstances) doc['00080016'] = { vr: 'UI', Value: [parsed.sopClassUid] };
        items.push(doc);
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify(items));
      return;
    }

    const wadoMatch = path.match(/^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)$/);
    if (req.method === 'GET' && wadoMatch) {
      state.wadoCount += 1;
      await state.beforeWado?.();
      const sopUid = decodeURIComponent(wadoMatch[3]);
      const rec = instances.get(sopUid);
      if (!rec) {
        res.writeHead(404).end();
        return;
      }
      const boundary = 'nd-dicomweb-boundary';
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`, 'ascii'),
        rec.bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`, 'ascii'),
      ]);
      res.writeHead(200, {
        'Content-Type': `multipart/related; type="application/dicom"; boundary=${boundary}`,
        'Content-Length': body.length,
      });
      res.end(body);
      return;
    }

    if (req.method === 'POST' && path === '/studies') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);
      const parts = extractMultipartParts(req.headers['content-type'], rawBody);
      state.stowCount += 1;
      if (state.stowDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.stowDelayMs));

      if (state.stowMode === 'html_200_second' && state.stowCount === 2) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>Sign in</body></html>');
        return;
      }
      if (state.stowMode === 'unknown_second' && state.stowCount === 2) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('simulated upstream gateway timeout');
        return;
      }

      const storedRefs = [];
      for (const part of parts) {
        const parsed = parseDicom(part);
        if (state.stowMode === 'reject_second' && state.stowCount === 2) {
          res.writeHead(202, { 'Content-Type': 'application/dicom+json' });
          res.end(JSON.stringify({
            '00081198': {
              vr: 'SQ',
              Value: [{
                '00081150': { vr: 'UI', Value: [parsed.sopClassUid] },
                '00081155': { vr: 'UI', Value: [parsed.sopInstanceUid] },
                '00081197': { vr: 'US', Value: [0xC000] },
              }],
            },
          }));
          return;
        }
        if (state.mode.kind === 'reject-duplicate' && instances.has(parsed.sopInstanceUid)) {
          res.writeHead(409, { 'Content-Type': 'application/dicom+json' });
          res.end(JSON.stringify({
            '00081198': {
              vr: 'SQ',
              Value: [{
                '00081150': { vr: 'UI', Value: [parsed.sopClassUid] },
                '00081155': { vr: 'UI', Value: [parsed.sopInstanceUid] },
                '00081197': { vr: 'US', Value: [0x0111] },
              }],
            },
          }));
          return;
        }
        const stored = Buffer.from(part);
        if (state.mode.kind === 'coerce-patient-name') {
          const needle = Buffer.from('DOE^JANE', 'ascii');
          const repl = Buffer.from('DOE^COER', 'ascii');
          const idx = stored.indexOf(needle);
          if (idx >= 0) repl.copy(stored, idx);
        } else if (state.mode.kind === 'tamper-pixel') {
          stored[stored.length - 2] ^= 0xFF;
        }
        instances.set(parsed.sopInstanceUid, { bytes: stored, parsed });
        storedRefs.push({
          '00081150': { vr: 'UI', Value: [parsed.sopClassUid] },
          '00081155': { vr: 'UI', Value: [parsed.sopInstanceUid] },
          ...(state.stowMode === 'warn_second' && state.stowCount === 2
            ? { '00081196': { vr: 'US', Value: [0xB000] } }
            : {}),
        });
      }

      const status = state.stowMode === 'warn_second' && state.stowCount === 2 ? 202 : 200;
      res.writeHead(status, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify({ '00081199': { vr: 'SQ', Value: storedRefs } }));
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}${prefix}`;

  return {
    baseUrl,
    url: baseUrl,
    instances,
    state,
    insertInstance,
    listSeriesInstances(seriesUid) {
      return [...instances.values()]
        .filter((rec) => rec.parsed.seriesInstanceUid === seriesUid)
        .map((rec) => new Uint8Array(rec.bytes));
    },
    setMode(next) {
      state.mode = next;
    },
    resetStow(mode = 'accept', delayMs = 0) {
      state.stowMode = mode;
      state.stowCount = 0;
      state.stowDelayMs = delayMs;
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
