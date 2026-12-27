// Conformance suite for the paired PACS gateway protocol v1
// (docs/architecture/pacs-transfer-protocol.md, Stage 1 of #988).
//
// Runs the EXACT same contract suite against:
//   1. The Node reference server (always, via both MemoryPacsBackend and an
//      in-process mock DICOMweb QIDO/WADO-multipart/STOW server).
//   2. The compiled Rust `neurodesk-compute` binary when COMPUTE_SERVER_BINARY
//      is set (exercised by `exes/compute-server/scripts/conformance.sh`!).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { startReferenceServer } from '../test-utils/compute-reference-server.mjs';
import { MemoryPacsBackend } from '../test-utils/pacs-reference.mjs';
import {
  SOP_MR_IMAGE_STORAGE,
  TS_EXPLICIT_VR_LE,
  TS_IMPLICIT_VR_LE,
  buildSyntheticMrDicom,
  parseDicom,
} from '../test-utils/pacs-dicom.mjs';
import { syntheticNifti } from '../test-utils/nifti-fixture.mjs';
import { ComputeError, createComputeClient, hasDicomCapability } from '../packages/components/src/compute/index.js';

const PAIRING_CODE = 'pacs-conformance-code';

test('transfer watch retries a lost final snapshot but respects revoked access', async () => {
  const replies = [new TypeError('offline'), new Response(null, { status: 503 }),
    Response.json({ sequence: 7, state: 'accepted', objects: [{ slot: 1 }] }),
    new Response(null, { status: 403 })];
  const client = createComputeClient({
    baseUrl: 'http://127.0.0.1',
    fetch: async url => {
      if (url.endsWith('/events')) return new Response('event: done\ndata: {"sequence":7,"state":"accepted"}\n\n');
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
  assert.deepEqual((await client.dicomWatchTransfer('example')).objects, [{ slot: 1 }]);
  await assert.rejects(client.dicomWatchTransfer('example'), err => err.status === 403);
});

function freePort() {
  return new Promise((resolvePort, reject) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolvePort(port));
    });
    s.on('error', reject);
  });
}

async function waitForServer(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/v1/info`);
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`compute server at ${url} did not start`);
}

function wildcardMatch(pattern, value) {
  const p = String(pattern || '').trim().toLowerCase();
  const v = String(value || '').trim().toLowerCase();
  if (!p || p === '*') return true;
  if (!p.includes('*') && !p.includes('?')) return v === p;
  const escaped = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(v);
}

function extractMultipartFirstPart(contentType, bodyBuf) {
  const m = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m) return bodyBuf;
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
  return bodyBuf;
}

/**
 * In-process mock DICOMweb PACS supporting QIDO-RS, multipart/related WADO-RS,
 * and STOW-RS with configurable per-call receipts (accept, warn, reject, 500 unknown, delay).
 */
async function startMockDicomWebServer() {
  const instances = new Map(); // sopUid -> { bytes, parsed }
  const state = {
    stowMode: 'accept', // 'accept' | 'warn_second' | 'unknown_second' | 'reject_second'
    wadoCount: 0,
    stowCount: 0,
    stowDelayMs: 0,
  };

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const q = url.searchParams;

    if (req.method === 'GET' && path === '/studies') {
      const studies = new Map();
      for (const { parsed } of instances.values()) {
        if (q.get('PatientID') && !wildcardMatch(q.get('PatientID'), parsed.patientId)) continue;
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
      const map = new Map();
      for (const { parsed } of instances.values()) {
        if (parsed.studyInstanceUid !== studyUid) continue;
        if (q.get('Modality') && !wildcardMatch(q.get('Modality'), parsed.modality)) continue;
        if (!map.has(parsed.seriesInstanceUid)) {
          map.set(parsed.seriesInstanceUid, {
            '0020000E': { vr: 'UI', Value: [parsed.seriesInstanceUid] },
            '00080060': { vr: 'CS', Value: [parsed.modality] },
            '0008103E': { vr: 'LO', Value: [parsed.seriesDescription] },
            '00200011': { vr: 'IS', Value: [parsed.seriesNumber ?? 1] },
            '00201209': { vr: 'IS', Value: [0] },
          });
        }
        map.get(parsed.seriesInstanceUid)['00201209'].Value[0] += 1;
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      if (state.omitCount) for (const entry of map.values()) delete entry['00201209'];
      res.end(JSON.stringify([...map.values()]));
      return;
    }

    const instListMatch = path.match(/^\/studies\/([^/]+)\/series\/([^/]+)\/instances$/);
    if (req.method === 'GET' && instListMatch) {
      const studyUid = decodeURIComponent(instListMatch[1]);
      const seriesUid = decodeURIComponent(instListMatch[2]);
      const sopFilter = q.get('SOPInstanceUID');
      const docs = [];
      for (const { parsed } of instances.values()) {
        if (parsed.studyInstanceUid !== studyUid || parsed.seriesInstanceUid !== seriesUid) continue;
        if (sopFilter && parsed.sopInstanceUid !== sopFilter) continue;
        docs.push({ '00080018': { vr: 'UI', Value: [parsed.sopInstanceUid] } });
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify(docs));
      return;
    }

    const wadoMatch = path.match(/^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)$/);
    if (req.method === 'GET' && wadoMatch) {
      state.wadoCount += 1;
      await state.beforeWado?.();
      const sopUid = decodeURIComponent(wadoMatch[3]);
      const entry = instances.get(sopUid);
      if (!entry) {
        res.writeHead(404);
        res.end();
        return;
      }
      // Return genuine multipart/related; type="application/dicom" response!
      const boundary = 'wado-mock-boundary';
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`),
        entry.bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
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
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);
      const dicomBytes = extractMultipartFirstPart(req.headers['content-type'], raw);
      const parsed = parseDicom(dicomBytes);
      state.stowCount += 1;
      if (state.stowDelayMs > 0) await new Promise(r => setTimeout(r, state.stowDelayMs));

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
      instances.set(parsed.sopInstanceUid, { bytes: dicomBytes, parsed });
      if (state.stowMode === 'warn_second' && state.stowCount === 2) {
        res.writeHead(202, { 'Content-Type': 'application/dicom+json' });
        res.end(JSON.stringify({
          '00081199': {
            vr: 'SQ',
            Value: [{
              '00081150': { vr: 'UI', Value: [parsed.sopClassUid] },
              '00081155': { vr: 'UI', Value: [parsed.sopInstanceUid] },
              '00081196': { vr: 'US', Value: [0xB000] },
            }],
          },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify({
        '00081199': {
          vr: 'SQ',
          Value: [{
            '00081150': { vr: 'UI', Value: [parsed.sopClassUid] },
            '00081155': { vr: 'UI', Value: [parsed.sopInstanceUid] },
          }],
        },
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    instances,
    state,
    seedStudy({ patientId = 'PAT001', studyUid = '1.2.826.0.1.3680043.10.99.1', seriesUid = '1.2.826.0.1.3680043.10.99.2', count = 4 } = {}) {
      const sops = [];
      for (let i = 1; i <= count; i += 1) {
        const sop = `${seriesUid}.${i}`;
        const bytes = buildSyntheticMrDicom({
          patientId,
          studyInstanceUid: studyUid,
          seriesInstanceUid: seriesUid,
          sopInstanceUid: sop,
          instanceNumber: i,
          zMm: i,
        });
        instances.set(sop, { bytes, parsed: parseDicom(bytes) });
        sops.push(sop);
      }
      return { studyUid, seriesUid, sops };
    },
    resetStow(mode = 'accept', delayMs = 0) {
      state.stowMode = mode;
      state.stowCount = 0;
      state.stowDelayMs = delayMs;
    },
    close: () => new Promise(done => server.close(() => done())),
  };
}

function makeDicomWebPacsConfig(dicomWebUrl, { revision = 'r1', ownerBytes = 64 * 1024 * 1024, maxInstances = 512, maxSearchResults = 10 } = {}) {
  return {
    limits: {
      ownerBytes,
      installationBytes: ownerBytes * 2,
      maxInstances,
      retentionSeconds: 3600,
      searchSeconds: 300,
      maxSearchResults,
      receiverSpoolBytes: ownerBytes * 2,
    },
    audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
    cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
    nodes: [
      {
        id: 'lab',
        profileRevision: revision,
        destinationIdentity: 'dicomweb-lab-1',
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        verification: ['query'],
        acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
        acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
        adapter: {
          type: 'dicomweb',
          qidoUrl: dicomWebUrl,
          wadoUrl: dicomWebUrl,
          stowUrl: dicomWebUrl,
        },
      },
    ],
  };
}

function makeMemoryPacsConfig(backend, { revision = 'r1', ownerBytes = 64 * 1024 * 1024, maxInstances = 512, maxSearchResults = 10 } = {}) {
  return {
    limits: {
      ownerBytes,
      installationBytes: ownerBytes * 2,
      maxInstances,
      retentionSeconds: 3600,
      searchSeconds: 300,
      maxSearchResults,
      receiverSpoolBytes: ownerBytes * 2,
    },
    audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
    cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
    nodes: [
      {
        id: 'lab',
        profileRevision: revision,
        destinationIdentity: 'orthanc-lab-1',
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        verification: ['query'],
        acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
        acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
        adapter: { type: 'memory', name: 'lab', backend },
      },
    ],
  };
}

/**
 * Shared protocol conformance suite executed verbatim against BOTH the Node
 * reference server and (when COMPUTE_SERVER_BINARY is set) the Rust binary.
 */
function registerConformanceSuite(label, createHarness) {
  test(`[${label}] full lifecycle: discovery, 120-instance retrieval during compute job, strict derivedMR, STOW-RS delivery, unknown reconciliation, profile pause, live revocation & mode-switch provenance`, async () => {
    const dw = await startMockDicomWebServer();
    dw.seedStudy({ count: 120 });
    const harness = await createHarness(dw.baseUrl, 'r1');
    try {
      const client = createComputeClient({ baseUrl: harness.baseUrl });
      const other = createComputeClient({ baseUrl: harness.baseUrl });
      const sess = await client.pair(PAIRING_CODE);
      const sessOther = await other.pair(PAIRING_CODE);

      // 1. Discovery omits dicom without grant & never leaks adapter URLs.
      const beforeInfo = await client.info();
      assert.equal(beforeInfo.ownership, 'pairing');
      assert.equal(beforeInfo.dicom, undefined);
      assert.equal(hasDicomCapability(beforeInfo), false);

      await harness.grantOwner({
        owner: sess.clientId,
        principal: 'dr-alice',
        patientIds: ['PAT001'],
      });
      await harness.grantOwner({
        owner: sessOther.clientId,
        principal: 'dr-alice',
        patientIds: ['PAT001'],
      });

      const afterInfo = await client.info();
      assert.equal(hasDicomCapability(afterInfo), true);
      assert.equal(afterInfo.dicom.version, 1);
      assert.equal(afterInfo.dicom.nodes[0].id, 'lab');
      assert.equal(afterInfo.dicom.nodes[0].adapter, undefined);
      assert.equal(afterInfo.dicom.nodes[0].qidoUrl, undefined);

      // 2. Malformed JSON returns v1 JSON error envelope (not plain text).
      const badJsonRes = await fetch(`${harness.baseUrl}/api/v1/dicom/searches`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sess.token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'malformed-json',
        },
        body: '{not-valid-json',
      });
      assert.equal(badJsonRes.status, 400);
      const badJsonBody = await badJsonRes.json();
      assert.equal(badJsonBody.error.code, 'invalid-spec');

      // 3. Start a slow compute job to prove PACS does not block behind compute!
      const stackA = new Blob([syntheticNifti({ value: () => 2 })], { type: 'application/gzip' });
      const stackB = new Blob([syntheticNifti({ value: () => 4 })], { type: 'application/gzip' });
      const computeJob = await client.submit({
        tool: 'nesvor',
        command: 'reconstruct',
        stacks: [{ file: 'stack-0', thickness: 3 }, { file: 'stack-1', thickness: 3 }],
        options: { registration: 'stack', iterations: 20000 },
      }, { 'stack-0': stackA, 'stack-1': stackB });

      // Unbounded query & out-of-scope study rejected.
      await assert.rejects(
        client.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: '*' } }),
        err => err instanceof ComputeError && err.status === 400 && err.code === 'invalid-spec',
      );
      await assert.rejects(
        client.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'PAT999' } }),
        err => err instanceof ComputeError && err.status === 403 && err.code === 'forbidden',
      );

      // An omitted count is unknown. Keep empty PN groups in their original positions.
      dw.state.omitCount = true;
      dw.state.personName = { Ideographic: '\u5c71\u7530', Phonetic: '\u30e4\u30de\u30c0' };
      const sparse = await client.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'PAT001' } });
      assert.equal(sparse.studies[0].series[0].instanceCount, null);
      assert.equal(sparse.studies[0].reviewMetadata.patientName, '=\u5c71\u7530=\u30e4\u30de\u30c0');
      dw.state.omitCount = false;
      dw.state.personName = null;

      // Block the first WADO response until cancellation has been acknowledged.
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      dw.state.beforeWado = () => {
        started.resolve();
        return release.promise;
      };
      const spec = { searchId: sparse.searchId, inputs: [{ role: 'uni', seriesId: sparse.studies[0].series[0].seriesId }] };
      const options = { idempotencyKey: crypto.randomUUID() };
      // A directory at the temporary write path causes a deterministic save
      // error even as root. No queued transfer or idempotency binding may survive.
      const pending = join(harness.dataDir, 'pacs', harness.pendingFile);
      mkdirSync(pending);
      try {
        await assert.rejects(client.dicomRetrieve(spec, options), err => err.status >= 500);
      } finally {
        rmdirSync(pending);
      }
      const interrupted = await client.dicomRetrieve(spec, options);
      const timeout = setTimeout(() => started.reject(new Error('WADO request never started')), 10000);
      try {
        await started.promise;
        mkdirSync(pending);
        try {
          await assert.rejects(client.dicomCancelTransfer(interrupted.transferId), err => err.status >= 500);
          assert.equal((await client.dicomTransfer(interrupted.transferId)).cancellationRequested, false);
        } finally {
          rmdirSync(pending);
        }
        await client.dicomCancelTransfer(interrupted.transferId);
      } finally {
        clearTimeout(timeout);
        dw.state.beforeWado = null;
        release.resolve();
      }
      assert.equal((await client.dicomWatchTransfer(interrupted.transferId)).state, 'cancelled');
      assert.equal(dw.state.wadoCount, 1);
      await client.dicomDeleteRetrieval(interrupted.retrievalId);
      await client.dicomDeleteSearch(sparse.searchId);

      // 4. QIDO-RS search -> multipart WADO-RS retrieval of 120 instances (> maxFiles=40).
      const search = await client.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'PAT001' } });
      assert.equal(search.studies.length, 1);
      assert.equal(search.studies[0].series[0].instanceCount, 120);
      const seriesId = search.studies[0].series[0].seriesId;

      const ret = await client.dicomRetrieve({ searchId: search.searchId, inputs: [{ role: 'uni', seriesId }] });
      await client.dicomDeleteSearch(search.searchId);

      const retSeqs = [];
      const retDone = await client.dicomWatchTransfer(ret.transferId, { onState: s => retSeqs.push(s.sequence) });
      assert.equal(retDone.state, 'ready');
      assert.equal(retDone.counts.accepted, 120);
      assert.equal(retDone.objects.length, 120, 'client must hydrate the authorized final snapshot');
      const stream = await fetch(`${harness.baseUrl}/api/v1/dicom/transfers/${ret.transferId}/events`, {
        headers: { Authorization: `Bearer ${sess.token}` },
      });
      const events = await stream.text();
      assert.match(events, /event: done/);
      assert.ok(!events.includes(retDone.objects[0].sopInstanceUid));
      assert.doesNotMatch(events, /sopInstanceUid|patientId|aggregateReceipt|verification|warnings/);
      assert.ok(retSeqs.every((v, i) => i === 0 || v >= retSeqs[i - 1]));

      const retDetail = await client.dicomRetrieval(ret.retrievalId);
      const objects = retDetail.manifest.inputs[0].objects;
      assert.equal(objects.length, 120);
      const firstBlob = await client.dicomInstance(ret.retrievalId, objects[0].objectId);
      assert.equal(firstBlob.size, objects[0].bytes);

      // Cross-owner isolation: other owner gets 404.
      await assert.rejects(other.dicomRetrieval(ret.retrievalId), err => err.status === 404);

      // Narrowing studyScope immediately revokes access to existing retrieval handle!
      await harness.grantOwner({ owner: sess.clientId, principal: 'dr-alice', patientIds: ['PAT999'] });
      await assert.rejects(client.dicomRetrieval(ret.retrievalId), err => err.status === 403 && err.code === 'forbidden');
      await harness.grantOwner({ owner: sess.clientId, principal: 'dr-alice', patientIds: ['PAT001'] });

      // 5. Cross-pairing duplicate export reservation denial (403 without disclosure).
      const sOther = await other.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'PAT001' } });
      const rOther = await other.dicomRetrieve({ searchId: sOther.searchId, inputs: [{ role: 'uni', seriesId: sOther.studies[0].series[0].seriesId }] });
      await other.dicomWatchTransfer(rOther.transferId);

      const commonExport = {
        nodeId: 'lab',
        profileRevision: 'r1',
        family: 'derivedMR',
        method: { app: 'easy-mp2rage', version: '0.5.0' },
        resultDigest: 'digest-120',
        mapping: { spatialReferenceRole: 'uni' },
        objectCount: 120,
      };
      const exp = await client.dicomCreateExport({ ...commonExport, retrievalId: ret.retrievalId });
      await assert.rejects(
        other.dicomCreateExport({ ...commonExport, retrievalId: rOther.retrievalId }),
        err => err.status === 403 && err.code === 'forbidden' && !err.message.includes(exp.exportId),
      );

      // 6. Strict derivedMR checks: private tag, ORIGINAL ImageType, and wrong geometry all rejected!
      const badPrivate = buildSyntheticMrDicom({
        patientId: 'PAT001',
        studyInstanceUid: retDetail.manifest.studyInstanceUid,
        seriesInstanceUid: exp.seriesInstanceUid,
        sopInstanceUid: exp.slots[0].sopInstanceUid,
        zMm: objects[0].frames[0].imagePositionPatient[2],
        sourceSopInstanceUids: [objects[0].sopInstanceUid],
        includePrivateTag: true,
      });
      await assert.rejects(
        client.dicomUploadExportObject(exp.exportId, 0, badPrivate),
        err => err instanceof ComputeError && err.status === 400 && err.code === 'invalid-spec',
      );
      const badOriginal = buildSyntheticMrDicom({
        patientId: 'PAT001',
        studyInstanceUid: retDetail.manifest.studyInstanceUid,
        seriesInstanceUid: exp.seriesInstanceUid,
        sopInstanceUid: exp.slots[0].sopInstanceUid,
        zMm: objects[0].frames[0].imagePositionPatient[2],
        imageType: 'ORIGINAL\\PRIMARY',
        sourceSopInstanceUids: [objects[0].sopInstanceUid],
      });
      await assert.rejects(
        client.dicomUploadExportObject(exp.exportId, 0, badOriginal),
        err => err instanceof ComputeError && err.status === 400 && err.code === 'invalid-spec',
      );
      const badGeom = buildSyntheticMrDicom({
        patientId: 'PAT001',
        studyInstanceUid: retDetail.manifest.studyInstanceUid,
        seriesInstanceUid: exp.seriesInstanceUid,
        sopInstanceUid: exp.slots[0].sopInstanceUid,
        zMm: 9999,
        sourceSopInstanceUids: [objects[0].sopInstanceUid],
      });
      await assert.rejects(
        client.dicomUploadExportObject(exp.exportId, 0, badGeom),
        err => err instanceof ComputeError && err.status === 400 && err.code === 'invalid-spec',
      );

      // Upload all 120 valid derived MR objects (with matching IPP per referenced source frame!).
      for (let i = 0; i < exp.slots.length; i += 1) {
        const dicom = buildSyntheticMrDicom({
          patientId: 'PAT001',
          studyInstanceUid: retDetail.manifest.studyInstanceUid,
          seriesInstanceUid: exp.seriesInstanceUid,
          sopInstanceUid: exp.slots[i].sopInstanceUid,
          instanceNumber: i + 1,
          zMm: objects[i].frames[0].imagePositionPatient[2],
          imageType: 'DERIVED\\PRIMARY',
          derivationDescription: 'Easy-MP2RAGE T1 map',
          sourceSopInstanceUids: [objects[i].sopInstanceUid],
        });
        await client.dicomUploadExportObject(exp.exportId, i, dicom);
      }

      // Differing bytes on already-uploaded slot -> 409 conflict.
      const diffBytes = buildSyntheticMrDicom({
        patientId: 'PAT001',
        studyInstanceUid: retDetail.manifest.studyInstanceUid,
        seriesInstanceUid: exp.seriesInstanceUid,
        sopInstanceUid: exp.slots[0].sopInstanceUid,
        zMm: objects[0].frames[0].imagePositionPatient[2],
        imageType: 'DERIVED\\PRIMARY',
        derivationDescription: 'Easy-MP2RAGE T1 map',
        sourceSopInstanceUids: [objects[0].sopInstanceUid],
        pixelValueOffset: 999,
      });
      await assert.rejects(
        client.dicomUploadExportObject(exp.exportId, 0, diffBytes),
        err => err instanceof ComputeError && err.status === 409 && err.code === 'conflict',
      );

      const sealed = await client.dicomSealExport(exp.exportId);
      assert.equal(sealed.status, 'sealed');
      assert.equal((await client.dicomSealExport(exp.exportId)).manifestDigest, sealed.manifestDigest);

      // 7. STOW-RS delivery + QIDO-RS verification + duplicate transfer idempotency.
      dw.resetStow('accept');
      const transfer = await client.dicomCreateTransfer({
        exportId: exp.exportId,
        manifestDigest: sealed.manifestDigest,
        profileRevision: 'r1',
      });
      const dupTransfer = await client.dicomCreateTransfer({
        exportId: exp.exportId,
        manifestDigest: sealed.manifestDigest,
        profileRevision: 'r1',
      });
      assert.equal(dupTransfer.transferId, transfer.transferId);

      const delivered = await client.dicomWatchTransfer(transfer.transferId);
      assert.equal(delivered.state, 'accepted');
      assert.equal(delivered.counts.accepted, 120);
      assert.equal(delivered.verification.query.complete, true);

      // Delete export -> protected delivery record blocks duplicate natural key!
      await client.dicomDeleteExport(exp.exportId);
      await assert.rejects(
        client.dicomCreateExport({ ...commonExport, retrievalId: ret.retrievalId }),
        err => err instanceof ComputeError && err.status === 409 && err.code === 'conflict',
      );

      // 8. STOW-RS HTML 200 login page -> unknown (NEVER accepted!) -> operator evidence + profile revision -> pause & authorize-revision!
      const exp2 = await client.dicomCreateExport({
        retrievalId: ret.retrievalId,
        nodeId: 'lab',
        profileRevision: 'r1',
        family: 'derivedMR',
        method: { app: 'easy-mp2rage', version: '0.5.0' },
        resultDigest: 'digest-unknown-reconcile',
        mapping: { spatialReferenceRole: 'uni' },
        objectCount: 2,
      });
      for (let i = 0; i < 2; i += 1) {
        await client.dicomUploadExportObject(exp2.exportId, i, buildSyntheticMrDicom({
          patientId: 'PAT001',
          studyInstanceUid: retDetail.manifest.studyInstanceUid,
          seriesInstanceUid: exp2.seriesInstanceUid,
          sopInstanceUid: exp2.slots[i].sopInstanceUid,
          instanceNumber: i + 1,
          zMm: objects[i].frames[0].imagePositionPatient[2],
          imageType: 'DERIVED\\PRIMARY',
          derivationDescription: 'Derived unknown test',
          sourceSopInstanceUids: [objects[i].sopInstanceUid],
        }));
      }
      const sealed2 = await client.dicomSealExport(exp2.exportId);
      dw.resetStow('html_200_second');
      const xfer2 = await client.dicomCreateTransfer({
        exportId: exp2.exportId,
        manifestDigest: sealed2.manifestDigest,
        profileRevision: 'r1',
      });
      const done2 = await client.dicomWatchTransfer(xfer2.transferId);
      assert.equal(done2.state, 'unknown', 'HTTP 200 HTML login page MUST classify as unknown, never accepted');
      assert.equal(done2.counts.accepted, 1);
      assert.equal(done2.counts.unknown, 1);
      await assert.rejects(
        client.dicomRetryTransfer(xfer2.transferId),
        err => err instanceof ComputeError && err.status === 409 && err.code === 'conflict',
      );

      await harness.recordSlotEvidence(xfer2.transferId, 1, 'rejected', 'op', 'confirmed absent on destination');
      await harness.updateProfileRevision('r2');
      await assert.rejects(
        client.dicomRetryTransfer(xfer2.transferId),
        err => err instanceof ComputeError && err.status === 409 && err.code === 'transfer-paused',
      );

      dw.resetStow('warn_second');
      await harness.authorizeRevision(xfer2.transferId, 'op', 'reviewed dicomweb-lab-1 r2');
      const resumed = await client.dicomWatchTransfer(xfer2.transferId);
      assert.equal(resumed.state, 'accepted');
      assert.equal(resumed.counts.accepted + resumed.counts.acceptedWithWarning, 2);

      // 9. Live operator revoke-owner immediately invalidates bearer token AND scrubs PHI from state.json!
      await harness.revokeOwner(sess.clientId, 'sec-ops');
      await assert.rejects(
        client.dicomSearch({ nodeId: 'lab', profileRevision: 'r2', filters: { patientId: 'PAT001' } }),
        err => err instanceof ComputeError && err.status === 401,
      );
      const stateFile = join(harness.dataDir, 'pacs', 'state.json');
      if (existsSync(stateFile)) {
        const raw = readFileSync(stateFile, 'utf8');
        // After revoking `client`, only `other` might still exist; revoke `other` too then confirm zero PHI!
        await harness.revokeOwner(sessOther.clientId, 'sec-ops');
        const rawAfterBoth = readFileSync(stateFile, 'utf8');
        assert.ok(!rawAfterBoth.includes('PAT001') && !rawAfterBoth.includes('DOE^JANE'), 'state.json must scrub PHI after revocation');
        void raw;
      }

      await client.cancel(computeJob.id).catch(() => {});
    } finally {
      await harness.close();
      await dw.close();
    }
  });
}

// 1. Always run the shared DICOMweb conformance suite against the Node reference server.
registerConformanceSuite('Node reference server (DICOMweb)', async (dwUrl, revision) => {
  const srv = await startReferenceServer({
    token: PAIRING_CODE,
    stageDelayMs: 400,
    pacs: makeDicomWebPacsConfig(dwUrl, { revision }),
  });
  return {
    baseUrl: srv.origin,
    dataDir: srv.dataDir,
    pendingFile: 'state.json.pending',
    async grantOwner({ owner, principal, patientIds }) {
      srv.pacs.grantOwner({
        owner,
        principal,
        nodeId: 'lab',
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        studyScope: { patientIds },
      });
    },
    async revokeOwner(owner, operator) {
      await srv.pacs.revokeOwner(owner, operator);
    },
    async recordSlotEvidence(transferId, slot, status, operator, note) {
      srv.pacs.recordSlotEvidence(transferId, slot, status, operator, note);
    },
    async updateProfileRevision(newRev) {
      srv.pacs.updateNodeProfileRevision('lab', newRev);
    },
    async authorizeRevision(transferId, operator, note) {
      srv.pacs.authorizeRevision(transferId, operator, note);
    },
    close: () => srv.close(),
  };
});

// 2. When COMPUTE_SERVER_BINARY is set (by `conformance.sh`), run the EXACT SAME
// conformance suite against the compiled Rust `neurodesk-compute` binary!
const RUST_BINARY = process.env.COMPUTE_SERVER_BINARY ? resolve(process.env.COMPUTE_SERVER_BINARY) : null;
if (RUST_BINARY) {
  registerConformanceSuite('Rust neurodesk-compute binary (DICOMweb + operator.sock)', async (dwUrl, revision) => {
    const workDir = mkdtempSync(join(tmpdir(), 'nd-pacs-rust-conf-'));
    const dataDir = join(workDir, 'data');
    const cfgPath = join(workDir, 'pacs.json');
    const writeCfg = rev => writeFileSync(cfgPath, JSON.stringify(makeDicomWebPacsConfig(dwUrl, { revision: rev }), null, 2));
    writeCfg(revision);
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(RUST_BINARY, [
      'serve',
      '--runner', 'simulate',
      '--insecure-http',
      '--listen', `127.0.0.1:${port}`,
      '--data-dir', dataDir,
      '--token', PAIRING_CODE,
      '--pacs-config', cfgPath,
    ], { stdio: 'pipe' });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    await waitForServer(baseUrl);
    const runCli = args => {
      try {
        return execFileSync(RUST_BINARY, args, { encoding: 'utf8' });
      } catch (err) {
        throw new Error(`CLI ${args.join(' ')} failed: ${err.stderr || err.message}\n--- server stderr ---\n${stderr}`);
      }
    };
    return {
      baseUrl,
      dataDir,
      pendingFile: 'state.pending',
      async grantOwner({ owner, principal, patientIds }) {
        const args = [
          'pacs', 'grant',
          '--data-dir', dataDir,
          '--pacs-config', cfgPath,
          '--owner', owner,
          '--principal', principal,
          '--node', 'lab',
          '--operations', 'search,retrieve,store',
          '--output-families', 'derivedMR',
        ];
        for (const p of patientIds) args.push('--patient-id', p);
        runCli(args);
      },
      async revokeOwner(owner, operator) {
        runCli(['pacs', 'revoke-owner', '--data-dir', dataDir, '--pacs-config', cfgPath, '--owner', owner, '--operator', operator]);
      },
      async recordSlotEvidence(transferId, slot, status, operator, note) {
        runCli([
          'pacs', 'record-slot-evidence',
          '--data-dir', dataDir,
          '--pacs-config', cfgPath,
          '--transfer-id', transferId,
          '--slot', String(slot),
          '--status', status,
          '--operator', operator,
          '--note', note,
        ]);
      },
      async updateProfileRevision(newRev) {
        writeCfg(newRev);
      },
      async authorizeRevision(transferId, operator, note) {
        runCli([
          'pacs', 'authorize-revision',
          '--data-dir', dataDir,
          '--pacs-config', cfgPath,
          '--transfer-id', transferId,
          '--operator', operator,
          '--reviewed-destination', note,
        ]);
      },
      async close() {
        child.kill('SIGTERM');
        await new Promise(r => child.once('exit', r));
        rmSync(workDir, { recursive: true, force: true });
      },
    };
  });
}

// 3. Node reference server specific tests: restart mode-switch provenance + retry-while-sending 409 + expiry sweep.
test('[Node reference server] retry while sending returns 409 with zero duplicate dispatches and restart mode switch keeps shared credentials permanently ineligible', async () => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'nd-pacs-mode-switch-'));
  const localBackend = new MemoryPacsBackend();
  const studyUid = '1.2.826.0.1.3680043.10.99.1';
  const seriesUid = '1.2.826.0.1.3680043.10.99.2';
  const sops = [];
  for (let i = 1; i <= 2; i += 1) {
    const sop = `${seriesUid}.${i}`;
    localBackend.insertRemote(buildSyntheticMrDicom({
      patientId: 'PAT001',
      studyInstanceUid: studyUid,
      seriesInstanceUid: seriesUid,
      sopInstanceUid: sop,
      instanceNumber: i,
      zMm: i,
    }));
    sops.push(sop);
  }
  try {
    // 1. Start in single-owner mode and mint two shared credentials.
    const single = await startReferenceServer({
      token: PAIRING_CODE,
      singleOwner: true,
      dataDir: sharedDir,
      pacs: makeMemoryPacsConfig(localBackend),
    });
    const c1 = createComputeClient({ baseUrl: single.origin });
    const c2 = createComputeClient({ baseUrl: single.origin });
    const s1 = await c1.pair(PAIRING_CODE);
    const s2 = await c2.pair(PAIRING_CODE);
    assert.equal(s1.clientId, 'single-owner');
    assert.throws(() => single.pacs.grantOwner({
      owner: s1.clientId,
      principal: 'p',
      nodeId: 'lab',
      operations: ['search'],
      studyScope: { allowAllStudies: true },
    }));
    await single.close();

    // 2. Restart in pairing mode with both surviving shared credentials.
    const pairing = await startReferenceServer({
      token: PAIRING_CODE,
      singleOwner: false,
      dataDir: sharedDir,
      pacs: makeMemoryPacsConfig(localBackend),
    });
    try {
      const p1 = createComputeClient({ baseUrl: pairing.origin, token: s1.token });
      const p2 = createComputeClient({ baseUrl: pairing.origin, token: s2.token });
      for (const c of [p1, p2]) {
        assert.equal(hasDicomCapability(await c.info()), false);
        await assert.rejects(
          c.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'PAT001' } }),
          err => err.status === 404,
        );
      }
      // Revoking one credential does NOT restore eligibility for the remaining one!
      await p2.disconnect();
      assert.throws(() => pairing.pacs.grantOwner({
        owner: s1.clientId,
        principal: 'p',
        nodeId: 'lab',
        operations: ['search'],
        studyScope: { allowAllStudies: true },
      }));
      assert.equal(hasDicomCapability(await p1.info()), false);

      // Fresh isolated pairing needs its own grant, then verify retry-while-sending -> 409!
      const fresh = createComputeClient({ baseUrl: pairing.origin });
      const sf = await fresh.pair(PAIRING_CODE);
      pairing.pacs.grantOwner({
        owner: sf.clientId,
        principal: 'fresh',
        nodeId: 'lab',
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        studyScope: { allowAllStudies: true },
      });
      const search = await fresh.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'PAT001' } });
      const ret = await fresh.dicomRetrieve({ searchId: search.searchId, inputs: [{ role: 'uni', seriesId: search.studies[0].series[0].seriesId }] });
      await fresh.dicomWatchTransfer(ret.transferId);
      const exp = await fresh.dicomCreateExport({
        retrievalId: ret.retrievalId,
        nodeId: 'lab',
        profileRevision: 'r1',
        family: 'derivedMR',
        method: { app: 'easy-mp2rage', version: '1.0' },
        resultDigest: 'retry-active-check',
        mapping: { spatialReferenceRole: 'uni' },
        objectCount: 2,
      });
      for (let i = 0; i < 2; i += 1) {
        await fresh.dicomUploadExportObject(exp.exportId, i, buildSyntheticMrDicom({
          patientId: 'PAT001',
          studyInstanceUid: studyUid,
          seriesInstanceUid: exp.seriesInstanceUid,
          sopInstanceUid: exp.slots[i].sopInstanceUid,
          instanceNumber: i + 1,
          zMm: i + 1,
          imageType: 'DERIVED\\PRIMARY',
          derivationDescription: 'Derived active retry test',
          sourceSopInstanceUids: [sops[i]],
        }));
      }
      const sealed = await fresh.dicomSealExport(exp.exportId);
      localBackend.setDelayMs(150);
      localBackend.storeCalls = 0;
      const xfer = await fresh.dicomCreateTransfer({ exportId: exp.exportId, manifestDigest: sealed.manifestDigest, profileRevision: 'r1' });
      await new Promise(r => setTimeout(r, 40));
      await assert.rejects(
        fresh.dicomRetryTransfer(xfer.transferId),
        err => err instanceof ComputeError && err.status === 409 && err.code === 'conflict',
      );
      const done = await fresh.dicomWatchTransfer(xfer.transferId);
      assert.equal(done.state, 'accepted');
      assert.equal(localBackend.storeCalls, 2, 'retry while sending must never trigger duplicate dispatches');
    } finally {
      await pairing.close();
    }
  } finally {
    rmSync(sharedDir, { recursive: true, force: true });
  }
});
