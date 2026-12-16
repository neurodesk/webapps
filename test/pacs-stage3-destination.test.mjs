import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startReferenceServer } from '../test-utils/compute-reference-server.mjs';
import { compareReadBack, encodeElement } from '../test-utils/pacs-dicom.mjs';
import { ComputeClient } from '../packages/components/src/compute/client.js';
import {
  SOP_MR_IMAGE_STORAGE,
  TS_EXPLICIT_VR_LE,
  TS_IMPLICIT_VR_LE,
  buildSourceContext,
  computeResultDigest,
  encodeDicomPart10,
  formatDs,
  serializeDerivedMrSeries,
  u16Bytes,
} from '../packages/components/src/pacs/index.js';
import { parseComputeOrigins, startOfflineServer } from '../packages/desktop/src/server.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

function makeClassicMrSlice({
  patientId = 'PAT001',
  issuer = 'HOSP',
  patientName = 'DOE^JANE',
  studyUid,
  seriesUid,
  sopUid,
  frameOfRef,
  seriesDescription = 'MP2RAGE_UNI',
  instanceNumber = 1,
  zMm = 0,
  rows = 4,
  cols = 4,
  pixels = null,
}) {
  const pix = pixels || new Uint16Array(rows * cols).map((_, i) => 1000 + i + instanceNumber * 10);
  return encodeDicomPart10({
    metaElements: [
      { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0, 1]) },
      { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0002, elem: 0x0003, vr: 'UI', value: sopUid },
      { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
    ],
    datasetElements: [
      { group: 0x0008, elem: 0x0005, vr: 'CS', value: 'ISO_IR 192' },
      { group: 0x0008, elem: 0x0008, vr: 'CS', value: 'ORIGINAL\\PRIMARY\\M\\ND' },
      { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0008, elem: 0x0018, vr: 'UI', value: sopUid },
      { group: 0x0008, elem: 0x0020, vr: 'DA', value: '20260101' },
      { group: 0x0008, elem: 0x0050, vr: 'SH', value: 'ACC100' },
      { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
      { group: 0x0008, elem: 0x0070, vr: 'LO', value: 'NeurodeskTest' },
      { group: 0x0008, elem: 0x1030, vr: 'LO', value: 'Brain MP2RAGE' },
      { group: 0x0008, elem: 0x103E, vr: 'LO', value: seriesDescription },
      { group: 0x0010, elem: 0x0010, vr: 'PN', value: patientName },
      { group: 0x0010, elem: 0x0020, vr: 'LO', value: patientId },
      { group: 0x0010, elem: 0x0021, vr: 'LO', value: issuer },
      { group: 0x0010, elem: 0x0030, vr: 'DA', value: '19800101' },
      { group: 0x0010, elem: 0x0040, vr: 'CS', value: 'F' },
      { group: 0x0018, elem: 0x0020, vr: 'CS', value: 'GR' },
      { group: 0x0018, elem: 0x0021, vr: 'CS', value: 'SP' },
      { group: 0x0018, elem: 0x0022, vr: 'CS', value: 'PFP' },
      { group: 0x0018, elem: 0x0023, vr: 'CS', value: '3D' },
      { group: 0x0018, elem: 0x0050, vr: 'DS', value: '1' },
      { group: 0x0018, elem: 0x0080, vr: 'DS', value: '4300' },
      { group: 0x0018, elem: 0x0081, vr: 'DS', value: '2.9' },
      { group: 0x0018, elem: 0x0088, vr: 'DS', value: '1' },
      { group: 0x0018, elem: 0x0091, vr: 'IS', value: '1' },
      { group: 0x0018, elem: 0x5100, vr: 'CS', value: 'HFS' },
      { group: 0x0020, elem: 0x000D, vr: 'UI', value: studyUid },
      { group: 0x0020, elem: 0x000E, vr: 'UI', value: seriesUid },
      { group: 0x0020, elem: 0x0011, vr: 'IS', value: '1' },
      { group: 0x0020, elem: 0x0013, vr: 'IS', value: String(instanceNumber) },
      { group: 0x0020, elem: 0x0032, vr: 'DS', value: `0\\0\\${formatDs(zMm)}` },
      { group: 0x0020, elem: 0x0037, vr: 'DS', value: '1\\0\\0\\0\\1\\0' },
      { group: 0x0020, elem: 0x0052, vr: 'UI', value: frameOfRef },
      { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
      { group: 0x0028, elem: 0x0004, vr: 'CS', value: 'MONOCHROME2' },
      { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(rows) },
      { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(cols) },
      { group: 0x0028, elem: 0x0030, vr: 'DS', value: '1\\1' },
      { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
      { group: 0x0028, elem: 0x0101, vr: 'US', value: u16Bytes(16) },
      { group: 0x0028, elem: 0x0102, vr: 'US', value: u16Bytes(15) },
      { group: 0x0028, elem: 0x0103, vr: 'US', value: u16Bytes(0) },
      { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: new Uint8Array(pix.buffer, pix.byteOffset, pix.byteLength) },
    ],
  });
}

/**
 * Minimal DICOMweb PACS mock supporting QIDO-RS, WADO-RS, STOW-RS, plus
 * configurable read-back byte coercion / tampering and duplicate-UID policies.
 */
async function startMockDicomWebPacs(initialInstances) {
  const store = new Map();
  let mode = { kind: 'clean' }; // 'clean' | 'coerce-station' | 'tamper-pixel' | 'reject-duplicate'
  for (const inst of initialInstances) {
    store.set(inst.sopUid, { ...inst, bytes: Buffer.from(inst.bytes) });
  }
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    if (req.method === 'GET' && path === '/dicom-web/studies') {
      const studyMap = new Map();
      for (const inst of store.values()) {
        if (!studyMap.has(inst.studyUid)) {
          studyMap.set(inst.studyUid, {
            '0020000D': { vr: 'UI', Value: [inst.studyUid] },
            '00100020': { vr: 'LO', Value: [inst.patientId] },
            '00100021': { vr: 'LO', Value: [inst.issuer] },
            '00100010': { vr: 'PN', Value: [{ Alphabetic: inst.patientName }] },
            '00100030': { vr: 'DA', Value: ['19800101'] },
            '00100040': { vr: 'CS', Value: ['F'] },
            '00080050': { vr: 'SH', Value: ['ACC100'] },
            '00080020': { vr: 'DA', Value: ['20260101'] },
            '00081030': { vr: 'LO', Value: ['Brain MP2RAGE'] },
          });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify([...studyMap.values()]));
      return;
    }
    const serMatch = /^\/dicom-web\/studies\/([^/]+)\/series$/.exec(path);
    if (req.method === 'GET' && serMatch) {
      const studyUid = decodeURIComponent(serMatch[1]);
      const seriesMap = new Map();
      for (const inst of store.values()) {
        if (inst.studyUid !== studyUid) continue;
        const entry = seriesMap.get(inst.seriesUid) || {
          '0020000E': { vr: 'UI', Value: [inst.seriesUid] },
          '00080060': { vr: 'CS', Value: ['MR'] },
          '0008103E': { vr: 'LO', Value: [inst.seriesDescription] },
          '00200011': { vr: 'IS', Value: [1] },
          '00201209': { vr: 'IS', Value: [0] },
        };
        entry['00201209'].Value[0] += 1;
        seriesMap.set(inst.seriesUid, entry);
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify([...seriesMap.values()]));
      return;
    }
    const instListMatch = /^\/dicom-web\/studies\/([^/]+)\/series\/([^/]+)\/instances$/.exec(path);
    if (req.method === 'GET' && instListMatch) {
      const studyUid = decodeURIComponent(instListMatch[1]);
      const seriesUid = decodeURIComponent(instListMatch[2]);
      const filterSop = url.searchParams.get('SOPInstanceUID');
      const items = [...store.values()]
        .filter(i => i.studyUid === studyUid && i.seriesUid === seriesUid && (!filterSop || i.sopUid === filterSop))
        .map(i => ({ '00080018': { vr: 'UI', Value: [i.sopUid] } }));
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
      res.end(JSON.stringify(items));
      return;
    }
    const instGetMatch = /^\/dicom-web\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)$/.exec(path);
    if (req.method === 'GET' && instGetMatch) {
      const sopUid = decodeURIComponent(instGetMatch[3]);
      const item = store.get(sopUid);
      if (!item) {
        res.writeHead(404).end();
        return;
      }
      const boundary = 'nd-wado-boundary';
      const head = Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`, 'ascii');
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'ascii');
      res.writeHead(200, { 'Content-Type': `multipart/related; type="application/dicom"; boundary=${boundary}` });
      res.end(Buffer.concat([head, item.bytes, tail]));
      return;
    }
    if (req.method === 'POST' && path === '/dicom-web/studies') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      const ct = String(req.headers['content-type'] || '');
      const bm = /boundary=([^;\s]+)/i.exec(ct);
      let dcm = body;
      if (bm) {
        const marker = Buffer.from(`--${bm[1].replace(/^"|"$/g, '')}`, 'ascii');
        const first = body.indexOf(marker);
        const hdrEnd = body.indexOf(Buffer.from('\r\n\r\n', 'ascii'), first);
        const next = body.indexOf(marker, hdrEnd + 4);
        dcm = body.subarray(hdrEnd + 4, next - 2);
      }
      const { parseDicom } = await import('../test-utils/pacs-dicom.mjs');
      const parsed = parseDicom(dcm);
      if (mode.kind === 'reject-duplicate' && store.has(parsed.sopInstanceUid)) {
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
      let stored = Buffer.from(dcm);
      if (mode.kind === 'coerce-patient-name') {
        const needle = Buffer.from('DOE^JANE', 'ascii');
        const repl = Buffer.from('DOE^COER', 'ascii');
        const idx = stored.indexOf(needle);
        if (idx >= 0) repl.copy(stored, idx);
      } else if (mode.kind === 'tamper-pixel') {
        stored[stored.length - 2] ^= 0xFF;
      }
      store.set(parsed.sopInstanceUid, {
        patientId: parsed.patientId,
        issuer: parsed.issuerOfPatientId,
        patientName: parsed.originalAttributes.patientName,
        studyUid: parsed.studyInstanceUid,
        seriesUid: parsed.seriesInstanceUid,
        sopUid: parsed.sopInstanceUid,
        seriesDescription: parsed.seriesDescription,
        bytes: stored,
      });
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
    res.writeHead(404).end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/dicom-web`,
    store,
    setMode(next) { mode = next; },
    async close() { await new Promise(r => server.close(r)); },
  };
}

/**
 * Generates an ephemeral root CA + leaf certificate for 127.0.0.1 / localhost
 * using OpenSSL so tests verify REAL CA-trusted HTTPS (rejectUnauthorized: true).
 */
function generateTrustedTestCerts(dir) {
  const caKey = join(dir, 'ca.key.pem');
  const caCert = join(dir, 'ca.cert.pem');
  const srvKey = join(dir, 'server.key.pem');
  const srvCsr = join(dir, 'server.csr.pem');
  const srvCert = join(dir, 'server.cert.pem');
  const extFile = join(dir, 'san.cnf');
  writeFileSync(extFile, [
    'basicConstraints=CA:FALSE',
    'keyUsage=digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ].join('\n'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '2', '-subj', '/CN=Neurodesk Stage3 Test CA'], { stdio: 'ignore' });
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', srvKey, '-out', srvCsr, '-subj', '/CN=127.0.0.1'], { stdio: 'ignore' });
  execFileSync('openssl', ['x509', '-req', '-in', srvCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', srvCert, '-days', '2', '-extfile', extFile], { stdio: 'ignore' });
  return { caCertPem: readFileSync(caCert, 'utf8'), srvCert, srvKey };
}

/**
 * Fetch-compatible adapter backed by Node `https` with explicit CA verification
 * (`rejectUnauthorized: true` — zero TLS bypasses).
 */
function createTrustedHttpsFetch(caPem, extraHeaders = {}) {
  return async (url, init = {}) => {
    const parsed = new URL(url);
    const bodyBuf = init.body === undefined || init.body === null
      ? null
      : Buffer.isBuffer(init.body)
        ? init.body
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
          : typeof init.body === 'string'
            ? Buffer.from(init.body, 'utf8')
            : Buffer.from(await init.body.arrayBuffer());
    return new Promise((resolveReq, rejectReq) => {
      const req = https.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: init.method || 'GET',
        headers: { ...extraHeaders, ...(init.headers || {}) },
        ca: caPem,
        rejectUnauthorized: true,
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const hdrs = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const item of v) hdrs.append(k, item);
            else if (v !== undefined) hdrs.set(k, v);
          }
          resolveReq({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            statusText: res.statusMessage || '',
            headers: hdrs,
            body: null,
            async text() { return buf.toString('utf8'); },
            async json() { return JSON.parse(buf.toString('utf8')); },
            async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); },
            async blob() { return new Blob([buf]); },
          });
        });
      });
      req.on('error', rejectReq);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };
}

async function waitForHttpsReady(baseUrl, caPem) {
  const f = createTrustedHttpsFetch(caPem);
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await f(`${baseUrl}/api/v1/info`);
      if (r.status === 200) return;
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`HTTPS server at ${baseUrl} did not become ready`);
}

function findRustBinary() {
  if (process.env.COMPUTE_SERVER_BINARY && existsSync(process.env.COMPUTE_SERVER_BINARY)) {
    return process.env.COMPUTE_SERVER_BINARY;
  }
  const releaseBin = join(repoRoot, 'exes/compute-server/target/release/neurodesk-compute');
  if (existsSync(releaseBin)) return releaseBin;
  const debugBin = join(repoRoot, 'exes/compute-server/target/debug/neurodesk-compute');
  if (existsSync(debugBin)) return debugBin;
  return null;
}

test('Stage 3: Node reference gateway enforces read-back coercion/escalation, viewer confirmation, strict-origins CORS, and desktop origin policy', async () => {
  const work = mkdtempSync(join(tmpdir(), 'nd-pacs-stage3-node-'));
  const studyUid = '1.2.826.0.1.3680043.10.310.1';
  const seriesUid = '1.2.826.0.1.3680043.10.310.2';
  const frameOfRef = '1.2.826.0.1.3680043.10.310.99';
  const sops = ['1.2.826.0.1.3680043.10.310.3.1', '1.2.826.0.1.3680043.10.310.3.2'];
  const srcInstances = sops.map((sopUid, idx) => ({
    patientId: 'PAT001',
    issuer: 'HOSP',
    patientName: 'DOE^JANE',
    studyUid,
    seriesUid,
    sopUid,
    seriesDescription: 'MP2RAGE_UNI',
    bytes: makeClassicMrSlice({ studyUid, seriesUid, sopUid, frameOfRef, instanceNumber: idx + 1, zMm: idx }),
  }));
  const dicomWeb = await startMockDicomWebPacs(srcInstances);
  const allowedOrigin = 'https://pacs-apps.hospital.example';
  const srv = await startReferenceServer({
    token: 'stage3-pair',
    dataDir: join(work, 'gw'),
    allowOrigins: [allowedOrigin],
    strictOrigins: true,
    pacs: {
      limits: { ownerBytes: 2e7, installationBytes: 4e7, maxInstances: 64, retentionSeconds: 3600, searchSeconds: 300, maxSearchResults: 20, receiverSpoolBytes: 2e7 },
      audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
      cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
      nodes: [{
        id: 'hosp',
        profileRevision: 'r3',
        destinationIdentity: 'hosp-dicomweb-1',
        destinationProduct: { name: 'MockDICOMweb', version: '1.0' },
        viewerProduct: { name: 'Orthanc Stone Web Viewer', version: '25.6.3' },
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        verification: ['query', 'readBack'],
        acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
        acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
        duplicatePolicy: 'reject-duplicate',
        coercionPolicy: 'PatientName normalization only',
        allowedCoercions: ['PatientName'],
        adapter: { type: 'dicomweb', qidoUrl: dicomWeb.baseUrl, wadoUrl: dicomWeb.baseUrl, stowUrl: dicomWeb.baseUrl },
      }],
    },
  });

  try {
    // 1. Strict-origin CORS check: built-in public origin is rejected (204 with no CORS headers on OPTIONS, 403 on GET);
    //    server's own origin and explicit --allow-origin are admitted with PNA header.
    const deniedPre = await fetch(`${srv.origin}/api/v1/info`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://webapps.neurodesk.org', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Private-Network': 'true' },
    });
    assert.equal(deniedPre.status, 204, 'denied OPTIONS preflight must return 204 without CORS headers (matching Rust)');
    assert.equal(deniedPre.headers.get('access-control-allow-origin'), null);
    assert.equal(deniedPre.headers.get('access-control-allow-private-network'), null);
    const deniedGet = await fetch(`${srv.origin}/api/v1/info`, { headers: { Origin: 'https://webapps.neurodesk.org' } });
    assert.equal(deniedGet.status, 403);

    const ownOriginGet = await fetch(`${srv.origin}/api/v1/info`, { headers: { Origin: srv.origin } });
    assert.equal(ownOriginGet.status, 200, 'strict-origins must admit the server own origin (matching Rust)');
    assert.equal(ownOriginGet.headers.get('access-control-allow-origin'), srv.origin);

    const okPre = await fetch(`${srv.origin}/api/v1/info`, {
      method: 'OPTIONS',
      headers: { Origin: allowedOrigin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Private-Network': 'true' },
    });
    assert.equal(okPre.status, 204);
    assert.equal(okPre.headers.get('access-control-allow-origin'), allowedOrigin);
    assert.equal(okPre.headers.get('access-control-allow-private-network'), 'true');

    // 2. Pair, grant, search, retrieve, build SourceContext.
    const client = new ComputeClient({ baseUrl: srv.origin });
    const paired = await client.pair('stage3-pair');
    srv.pacs.grantOwner({
      owner: paired.clientId,
      principal: 'hosp-user',
      nodeId: 'hosp',
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      studyScope: { allowAllStudies: true },
      grantedBy: 'ops',
    });
    const search = await client.dicomSearch({ nodeId: 'hosp', profileRevision: 'r3', filters: { patientId: 'PAT001' } });
    const retCreate = await client.dicomRetrieve({ searchId: search.searchId, inputs: [{ role: 'uni', seriesId: search.studies[0].series[0].seriesId }] });
    let ret = null;
    for (let i = 0; i < 40; i += 1) {
      ret = await client.dicomRetrieval(retCreate.retrievalId);
      if (ret.status === 'ready') break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(ret.status, 'ready');
    const roleBytes = [];
    for (const obj of ret.manifest.inputs[0].objects) {
      roleBytes.push(new Uint8Array(await (await client.dicomInstance(ret.retrievalId, obj.objectId)).arrayBuffer()));
    }
    const ctx = await buildSourceContext({ retrieval: ret, roleSeriesBytes: { uni: roleBytes } });
    const dims = [4, 4, 2];
    const t1 = Float32Array.from({ length: 32 }, (_, i) => 900 + i * 25);

    const runDelivery = async (mode, tag) => {
      dicomWeb.setMode(mode);
      const digest = await computeResultDigest({ data: t1, dims, affine: ctx.roles.uni.affine, units: 'ms', method: { name: 'easy-mp2rage', version: `stage3-${tag}` } });
      const exp = await client.dicomCreateExport({
        retrievalId: ret.retrievalId,
        nodeId: 'hosp',
        profileRevision: 'r3',
        family: 'derivedMR',
        method: { name: 'easy-mp2rage', version: `stage3-${tag}` },
        resultDigest: digest,
        mapping: { spatialReferenceRole: 'uni' },
        objectCount: 2,
      });
      const serialized = await serializeDerivedMrSeries({
        data: t1,
        dims,
        affine: ctx.roles.uni.affine,
        sourceContext: ctx,
        spatialReferenceRole: 'uni',
        reservation: exp,
        method: { name: 'easy-mp2rage', version: `stage3-${tag}` },
      });
      for (const s of serialized.slots) {
        await client.dicomUploadExportObject(exp.exportId, s.slot, s.bytes);
      }
      const sealed = await client.dicomSealExport(exp.exportId);
      const tx = await client.dicomCreateTransfer({ exportId: exp.exportId, manifestDigest: sealed.manifestDigest, profileRevision: 'r3' });
      return client.dicomWatchTransfer(tx.transferId);
    };

    // 3. Permitted coercion on PatientName -> readBack complete=true, 2 coercions recorded WITHOUT raw PHI!
    const coerced = await runDelivery({ kind: 'coerce-patient-name' }, 'coerced');
    assert.equal(coerced.state, 'accepted');
    assert.equal(coerced.verification.query.complete, true);
    assert.equal(coerced.verification.readBack.complete, true);
    assert.equal(coerced.verification.readBack.verified, 2);
    assert.equal(coerced.verification.readBack.coercions.length, 2);
    assert.equal(coerced.verification.readBack.coercions[0].attribute, 'PatientName');
    assert.equal(coerced.verification.readBack.escalations.length, 0);
    assert.doesNotMatch(JSON.stringify(coerced), /DOE\^COER|DOE\^JANE/, 'transfer payload must not echo PHI');

    // 4. Operator viewer confirmation validates viewerProduct/version, writes audit details, and persists on transfer.
    assert.throws(
      () => srv.pacs.recordViewerConfirmation(coerced.transferId, {
        operator: 'physicist-1',
        viewerProduct: 'Wrong Viewer',
        viewerVersion: '0.0',
        patientVerified: true,
        studyVerified: true,
        geometryVerified: true,
        unitsVerified: true,
      }),
      /must match configured node viewer/i,
    );
    const confirmed = srv.pacs.recordViewerConfirmation(coerced.transferId, {
      operator: 'physicist-1',
      viewerProduct: 'Orthanc Stone Web Viewer',
      viewerVersion: '25.6.3',
      patientVerified: true,
      studyVerified: true,
      geometryVerified: true,
      unitsVerified: true,
      notes: 'Verified T1 map under PAT001',
    });
    assert.equal(confirmed.verification.viewer.complete, true);
    assert.equal(confirmed.verification.viewer.viewerProduct, 'Orthanc Stone Web Viewer');
    const auditLog = readFileSync(join(work, 'gw', 'pacs', 'audit.jsonl'), 'utf8');
    assert.match(auditLog, /"action":"delivery-viewer-confirmed"/);
    assert.match(auditLog, /"viewerProduct":"Orthanc Stone Web Viewer"/);
    assert.match(auditLog, /"unitsVerified":true/);

    // 5. Shared hostile compareReadBack vectors (parity with Rust dicom.rs).
    const makeVec = ({
      modality = 'MR',
      issuer = 'HOSP',
      sliceThickness = '1',
      spacingBetween = '1',
      orientation = '1\\0\\0\\0\\1\\0',
      bitsStored = 16,
      highBit = 15,
      slope = '1',
      rescaleType = 'ms',
      zeroPixels = false,
      extra = [],
    } = {}) => {
      const sopUid = '1.2.826.0.1.3680043.10.901.3.1';
      const ds = [
        { group: 0x0008, elem: 0x0008, vr: 'CS', value: 'DERIVED\\SECONDARY' },
        { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
        { group: 0x0008, elem: 0x0018, vr: 'UI', value: sopUid },
        { group: 0x0008, elem: 0x0020, vr: 'DA', value: '20260101' },
        { group: 0x0008, elem: 0x0060, vr: 'CS', value: modality },
        { group: 0x0010, elem: 0x0010, vr: 'PN', value: 'DOE^JANE' },
        { group: 0x0010, elem: 0x0020, vr: 'LO', value: 'PAT001' },
        { group: 0x0010, elem: 0x0021, vr: 'LO', value: issuer },
        ...(sliceThickness !== null ? [{ group: 0x0018, elem: 0x0050, vr: 'DS', value: sliceThickness }] : []),
        ...(spacingBetween !== null ? [{ group: 0x0018, elem: 0x0088, vr: 'DS', value: spacingBetween }] : []),
        { group: 0x0020, elem: 0x000d, vr: 'UI', value: '1.2.826.0.1.3680043.10.901.1' },
        { group: 0x0020, elem: 0x000e, vr: 'UI', value: '1.2.826.0.1.3680043.10.901.2' },
        { group: 0x0020, elem: 0x0032, vr: 'DS', value: '0\\0\\0' },
        { group: 0x0020, elem: 0x0037, vr: 'DS', value: orientation },
        { group: 0x0020, elem: 0x0052, vr: 'UI', value: '1.2.826.0.1.3680043.10.901.99' },
        { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
        { group: 0x0028, elem: 0x0004, vr: 'CS', value: 'MONOCHROME2' },
        { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(4) },
        { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(4) },
        { group: 0x0028, elem: 0x0030, vr: 'DS', value: '1\\1' },
        { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
        { group: 0x0028, elem: 0x0101, vr: 'US', value: u16Bytes(bitsStored) },
        { group: 0x0028, elem: 0x0102, vr: 'US', value: u16Bytes(highBit) },
        { group: 0x0028, elem: 0x0103, vr: 'US', value: u16Bytes(0) },
        { group: 0x0028, elem: 0x1052, vr: 'DS', value: '0' },
        ...(slope !== null ? [{ group: 0x0028, elem: 0x1053, vr: 'DS', value: slope }] : []),
        { group: 0x0028, elem: 0x1054, vr: 'LO', value: rescaleType },
        ...extra,
        { group: 0x7fe0, elem: 0x0010, vr: 'OW', value: new Uint8Array(new Uint16Array(16).map((_, i) => (zeroPixels ? 0 : 100 + i)).buffer) },
      ];
      return encodeDicomPart10({
        metaElements: [
          { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0, 1]) },
          { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
          { group: 0x0002, elem: 0x0003, vr: 'UI', value: sopUid },
          { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
        ],
        datasetElements: ds,
      });
    };
    const baseVec = makeVec();
    const zeroVec = makeVec({ zeroPixels: true });
    const hostileVectors = [
      ['NaN RescaleSlope', baseVec, makeVec({ slope: 'NaN' }), 1e-3],
      ['NaN SliceThickness', baseVec, makeVec({ sliceThickness: 'NaN' }), 1e-3],
      ['Removed RescaleSlope', baseVec, makeVec({ slope: null }), 1e-3],
      ['Slope 1->1000 on zero slice', zeroVec, makeVec({ slope: '1000', zeroPixels: true }), 1e-3],
      ['BitsStored/HighBit 16/15->12/11', baseVec, makeVec({ bitsStored: 12, highBit: 11 }), 1e-3],
      ['Modality MR->OT', baseVec, makeVec({ modality: 'OT' }), 1e-3],
      ['IssuerOfPatientID changed', baseVec, makeVec({ issuer: 'OTHER' }), 1e-3],
      ['SpacingBetweenSlices 1->9', baseVec, makeVec({ spacingBetween: '9' }), 1e-3],
      ['StudyTime added', baseVec, makeVec({ extra: [{ group: 0x0008, elem: 0x0030, vr: 'TM', value: '120000' }] }), 1e-3],
      ['ReferringPhysicianName added', baseVec, makeVec({ extra: [{ group: 0x0008, elem: 0x0090, vr: 'PN', value: 'DR^SMITH' }] }), 1e-3],
      ['LossyImageCompression added', baseVec, makeVec({ extra: [{ group: 0x0028, elem: 0x2110, vr: 'CS', value: '01' }] }), 1e-3],
      ['PixelPaddingValue added', baseVec, makeVec({ extra: [{ group: 0x0028, elem: 0x0120, vr: 'US', value: u16Bytes(0) }] }), 1e-3],
      ['WindowCenter added', baseVec, makeVec({ extra: [{ group: 0x0028, elem: 0x1050, vr: 'DS', value: '500' }] }), 1e-3],
      ['RealWorldValueMappingSequence added', baseVec, Buffer.concat([makeVec().subarray(0, makeVec().length - 44), encodeElement(0x0040, 0x9096, 'SQ', Buffer.alloc(0)), makeVec().subarray(makeVec().length - 44)]), 1e-3],
      ['25 deg rotation under geomTolMm=0.5', baseVec, makeVec({ orientation: '0.9063\\0.4226\\0\\-0.4226\\0.9063\\0' }), 0.5],
    ];
    for (const [label, sealedBuf, remoteBuf, geomTol] of hostileVectors) {
      const cmp = compareReadBack(sealedBuf, remoteBuf, [], 1e-3, geomTol);
      assert.equal(cmp.verified, false, `Node compareReadBack must reject: ${label}`);
      assert.ok(cmp.escalations.length > 0, `Node compareReadBack must record escalation for: ${label}`);
    }
    const unitsCmp = compareReadBack(baseVec, makeVec({ rescaleType: 'SECRET_PHI_TEXT' }), [], 1e-3, 1e-3);
    assert.equal(unitsCmp.verified, false);
    assert.doesNotMatch(JSON.stringify(unitsCmp), /SECRET_PHI_TEXT/, 'RescaleType escalation must not echo remote text');

    // Round 2 parity vectors: SourceImageSequence structural checks, dropped pixel tags,
    // empty & hex DS strings, zero remote echo on charset error, and allowlisted StudyTime/WindowCenter!
    const makeSeqElem = items => {
      const chunks = items.map(item => {
        const hdr = Buffer.alloc(8);
        hdr.writeUInt16LE(0xFFFE, 0);
        hdr.writeUInt16LE(0xE000, 2);
        hdr.writeUInt32LE(item.length, 4);
        return Buffer.concat([hdr, item]);
      });
      return encodeElement(0x0008, 0x2112, 'SQ', Buffer.concat(chunks));
    };
    const mrItem = Buffer.concat([
      encodeElement(0x0008, 0x1150, 'UI', SOP_MR_IMAGE_STORAGE),
      encodeElement(0x0008, 0x1155, 'UI', '1.2.826.0.1.3680043.10.901.9.1'),
    ]);
    const ctItem = Buffer.concat([
      encodeElement(0x0008, 0x1150, 'UI', '1.2.840.10008.5.1.4.1.1.2'),
      encodeElement(0x0008, 0x1155, 'UI', '1.2.826.0.1.3680043.10.901.9.1'),
    ]);
    const noClassItem = encodeElement(0x0008, 0x1155, 'UI', '1.2.826.0.1.3680043.10.901.9.1');
    const frameItem = Buffer.concat([mrItem, encodeElement(0x0008, 0x1160, 'IS', '1')]);
    const withSq = items => Buffer.concat([baseVec.subarray(0, baseVec.length - 44), makeSeqElem(items), baseVec.subarray(baseVec.length - 44)]);
    const sealedSq = withSq([mrItem]);
    for (const [label, remoteBuf] of [
      ['SourceImageSequence MR->CT', withSq([ctItem])],
      ['SourceImageSequence missing SOPClassUID', withSq([noClassItem])],
      ['SourceImageSequence added ReferencedFrameNumber', withSq([frameItem])],
      ['SourceImageSequence duplicate item', withSq([mrItem, mrItem])],
    ]) {
      const c = compareReadBack(sealedSq, remoteBuf, [], 1e-3, 1e-3);
      assert.equal(c.verified, false, `Node must reject ${label}`);
      assert.ok(c.escalations.some(e => e.attribute === 'SourceImageSequence'));
    }

    assert.equal(compareReadBack(baseVec, makeVec({ sliceThickness: '' }), [], 1e-3, 1e-3).verified, false, 'empty SliceThickness must escalate');
    assert.equal(compareReadBack(baseVec, makeVec({ slope: '0x1' }), [], 1e-3, 1e-3).verified, false, 'hex DS string 0x1 must escalate');

    const baseNodeBuf = Buffer.from(baseVec);
    for (const [label, g, e] of [
      ['BitsAllocated dropped', 0x0028, 0x0100],
      ['SamplesPerPixel dropped', 0x0028, 0x0002],
      ['PixelRepresentation dropped', 0x0028, 0x0103],
    ]) {
      const needle = Buffer.from([g & 0xff, g >> 8, e & 0xff, e >> 8, 0x55, 0x53, 2, 0]);
      const idx = baseNodeBuf.indexOf(needle);
      assert.ok(idx > 0, `${label} needle must exist`);
      const stripped = Buffer.concat([baseNodeBuf.subarray(0, idx), baseNodeBuf.subarray(idx + 10)]);
      assert.equal(compareReadBack(baseNodeBuf, stripped, [], 1e-3, 1e-3).verified, false, `Node must reject ${label}`);
    }

    const badCsCmp = compareReadBack(baseVec, makeVec({ extra: [{ group: 0x0008, elem: 0x0005, vr: 'CS', value: 'SECRET_PHI_CHARSET' }] }), [], 1e-3, 1e-3);
    assert.equal(badCsCmp.verified, false);
    assert.doesNotMatch(JSON.stringify(badCsCmp), /SECRET_PHI_CHARSET/);

    const allowedCoerceCmp = compareReadBack(
      baseVec,
      makeVec({
        extra: [
          { group: 0x0008, elem: 0x0030, vr: 'TM', value: '120000' },
          { group: 0x0028, elem: 0x1050, vr: 'DS', value: '500' },
        ],
      }),
      ['StudyTime', 'WindowCenter'],
      1e-3,
      1e-3,
    );
    assert.equal(allowedCoerceCmp.verified, true, 'allowlisted StudyTime/WindowCenter must pass in Node');
    assert.equal(allowedCoerceCmp.coercions.length, 2);

    // 5b. Pixel tampering on remote archive -> readBack escalated and FINAL (retryable=false)!
    const tampered = await runDelivery({ kind: 'tamper-pixel' }, 'tampered');
    assert.equal(tampered.verification.readBack.complete, false);
    assert.equal(tampered.verification.readBack.retryable, false);
    assert.equal(tampered.verification.readBack.verified, 0);
    assert.ok(tampered.verification.readBack.escalations.some(e => e.attribute === 'PixelData'));
    assert.ok(tampered.warnings.some(w => w.includes('read-back')));

    // 6. Desktop destination policy: offline server sets data-neurodesk-offline and parseComputeOrigins enforces exact origin.
    const desktopRoot = join(work, 'desktop-bundle');
    writeFileSync(join(work, 'dummy.txt'), 'ok');
    const siteDir = join(desktopRoot, 'site');
    execFileSync('mkdir', ['-p', siteDir]);
    writeFileSync(join(siteDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    const offline = await startOfflineServer(desktopRoot);
    try {
      const html = await (await fetch(`${offline.origin}/`)).text();
      assert.match(html, /<html data-neurodesk-offline>/);
      const admitted = parseComputeOrigins(`${srv.origin}`);
      assert.equal(admitted.has(new URL(srv.origin).origin), true);
      assert.equal(admitted.has(new URL(dicomWeb.baseUrl).origin), false, 'desktop policy must not admit PACS backend directly');
    } finally {
      offline.close();
    }
  } finally {
    await srv.close();
    await dicomWeb.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test('Stage 3: Rust neurodesk-compute serves CA-trusted HTTPS with --strict-origins, read-back verification, and live operator viewer confirmation', async t => {
  const binary = findRustBinary();
  if (!binary) {
    t.skip('neurodesk-compute binary not built (set COMPUTE_SERVER_BINARY)');
    return;
  }
  const work = mkdtempSync(join(tmpdir(), 'nd-pacs-stage3-rust-'));
  const studyUid = '1.2.826.0.1.3680043.10.320.1';
  const seriesUid = '1.2.826.0.1.3680043.10.320.2';
  const frameOfRef = '1.2.826.0.1.3680043.10.320.99';
  const sops = ['1.2.826.0.1.3680043.10.320.3.1', '1.2.826.0.1.3680043.10.320.3.2'];
  const srcInstances = sops.map((sopUid, idx) => ({
    patientId: 'PAT001',
    issuer: 'HOSP',
    patientName: 'DOE^JANE',
    studyUid,
    seriesUid,
    sopUid,
    seriesDescription: 'MP2RAGE_UNI',
    bytes: makeClassicMrSlice({ studyUid, seriesUid, sopUid, frameOfRef, instanceNumber: idx + 1, zMm: idx }),
  }));
  const dicomWeb = await startMockDicomWebPacs(srcInstances);
  const { caCertPem, srvCert, srvKey } = generateTrustedTestCerts(work);
  const dataDir = join(work, 'data');
  const pacsConfigPath = join(work, 'pacs.json');
  writeFileSync(pacsConfigPath, JSON.stringify({
    limits: { ownerBytes: 2e7, installationBytes: 4e7, maxInstances: 64, retentionSeconds: 3600, searchSeconds: 300, maxSearchResults: 20, receiverSpoolBytes: 2e7 },
    audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
    cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
    nodes: [{
      id: 'hosp',
      profileRevision: 'r3',
      destinationIdentity: 'hosp-dicomweb-rust',
      destinationProduct: { name: 'MockDICOMweb', version: '1.0' },
      viewerProduct: { name: 'Orthanc Stone Web Viewer', version: '25.6.3' },
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      verification: ['query', 'readBack'],
      acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
      acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
      duplicatePolicy: 'reject-duplicate',
      coercionPolicy: 'none',
      allowedCoercions: [],
      adapter: { type: 'dicomweb', qidoUrl: dicomWeb.baseUrl, wadoUrl: dicomWeb.baseUrl, stowUrl: dicomWeb.baseUrl },
    }],
  }, null, 2));

  // Pick a free loopback port.
  const port = Number(execFileSync(process.execPath, [
    '-e',
    "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); });",
  ], { encoding: 'utf8' }).trim());
  const baseUrl = `https://127.0.0.1:${port}`;
  const allowedOrigin = 'https://pacs-apps.hospital.example';
  const child = spawn(binary, [
    'serve',
    '--runner', 'simulate',
    '--listen', `127.0.0.1:${port}`,
    '--data-dir', dataDir,
    '--token', 'stage3-rust-secret',
    '--tls-cert', srvCert,
    '--tls-key', srvKey,
    '--strict-origins',
    '--allow-origin', allowedOrigin,
    '--pacs-config', pacsConfigPath,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  try {
    await waitForHttpsReady(baseUrl, caCertPem);

    // 1. Default system trust (without our ephemeral CA) MUST reject the HTTPS connection.
    await assert.rejects(fetch(`${baseUrl}/api/v1/info`), /fetch failed|self-signed|certificate|unable to verify/i);

    // 2. CA-trusted client enforces strict CORS: public built-in origin denied (204 without CORS headers on OPTIONS, 403 on GET),
    //    server's own origin and allowedOrigin admitted with PNA header.
    const deniedFetch = createTrustedHttpsFetch(caCertPem, { Origin: 'https://webapps.neurodesk.org' });
    const deniedPre = await deniedFetch(`${baseUrl}/api/v1/info`, {
      method: 'OPTIONS',
      headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Private-Network': 'true' },
    });
    assert.equal(deniedPre.status, 204);
    assert.equal(deniedPre.headers.get('access-control-allow-origin'), null);
    assert.equal(deniedPre.headers.get('access-control-allow-private-network'), null);
    const deniedRes = await deniedFetch(`${baseUrl}/api/v1/info`);
    assert.equal(deniedRes.status, 403);

    const ownFetch = createTrustedHttpsFetch(caCertPem, { Origin: baseUrl });
    const ownRes = await ownFetch(`${baseUrl}/api/v1/info`);
    assert.equal(ownRes.status, 200, 'Rust strict-origins must admit server own origin');
    assert.equal(ownRes.headers.get('access-control-allow-origin'), baseUrl);

    const okFetch = createTrustedHttpsFetch(caCertPem, { Origin: allowedOrigin });
    const preRes = await okFetch(`${baseUrl}/api/v1/info`, {
      method: 'OPTIONS',
      headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Private-Network': 'true' },
    });
    assert.equal(preRes.status, 204);
    assert.equal(preRes.headers.get('access-control-allow-origin'), allowedOrigin);
    assert.equal(preRes.headers.get('access-control-allow-private-network'), 'true');

    // 3. Full retrieve -> derivedMR export -> deliver -> query + readBack over CA-trusted HTTPS!
    const client = new ComputeClient({ baseUrl, fetch: okFetch });
    const paired = await client.pair('stage3-rust-secret');
    execFileSync(binary, [
      'pacs', 'grant',
      '--data-dir', dataDir,
      '--pacs-config', pacsConfigPath,
      '--owner', paired.clientId,
      '--principal', 'hosp-user',
      '--node', 'hosp',
      '--operations', 'search,retrieve,store',
      '--output-families', 'derivedMR',
      '--allow-all-studies',
    ], { stdio: 'pipe' });

    const search = await client.dicomSearch({ nodeId: 'hosp', profileRevision: 'r3', filters: { patientId: 'PAT001' } });
    const retCreate = await client.dicomRetrieve({ searchId: search.searchId, inputs: [{ role: 'uni', seriesId: search.studies[0].series[0].seriesId }] });
    let ret = null;
    for (let i = 0; i < 40; i += 1) {
      ret = await client.dicomRetrieval(retCreate.retrievalId);
      if (ret.status === 'ready') break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(ret.status, 'ready');
    const roleBytes = [];
    for (const obj of ret.manifest.inputs[0].objects) {
      roleBytes.push(new Uint8Array(await (await client.dicomInstance(ret.retrievalId, obj.objectId)).arrayBuffer()));
    }
    const ctx = await buildSourceContext({ retrieval: ret, roleSeriesBytes: { uni: roleBytes } });
    const dims = [4, 4, 2];
    const t1 = Float32Array.from({ length: 32 }, (_, i) => 1000 + i * 20);
    const digest = await computeResultDigest({ data: t1, dims, affine: ctx.roles.uni.affine, units: 'ms', method: { name: 'easy-mp2rage', version: '0.8.20261124' } });
    const exp = await client.dicomCreateExport({
      retrievalId: ret.retrievalId,
      nodeId: 'hosp',
      profileRevision: 'r3',
      family: 'derivedMR',
      method: { name: 'easy-mp2rage', version: '0.8.20261124' },
      resultDigest: digest,
      mapping: { spatialReferenceRole: 'uni' },
      objectCount: 2,
    });
    const serialized = await serializeDerivedMrSeries({
      data: t1,
      dims,
      affine: ctx.roles.uni.affine,
      sourceContext: ctx,
      spatialReferenceRole: 'uni',
      reservation: exp,
      method: { name: 'easy-mp2rage', version: '0.8.20261124' },
    });
    for (const s of serialized.slots) {
      await client.dicomUploadExportObject(exp.exportId, s.slot, s.bytes);
    }
    const sealed = await client.dicomSealExport(exp.exportId);
    const tx = await client.dicomCreateTransfer({ exportId: exp.exportId, manifestDigest: sealed.manifestDigest, profileRevision: 'r3' });
    let snap = null;
    for (let i = 0; i < 60; i += 1) {
      snap = await client.dicomTransfer(tx.transferId);
      if (['accepted', 'partial', 'failed', 'cancelled', 'unknown'].includes(snap.state)) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(snap.state, 'accepted');
    assert.equal(snap.verification.query.complete, true);
    assert.equal(snap.verification.readBack.complete, true);
    assert.equal(snap.verification.readBack.verified, 2);
    assert.equal(snap.verification.readBack.escalations.length, 0);

    // 4. Record viewer confirmation via CLI over live operator.sock and read it back over HTTPS!
    const cliOut = execFileSync(binary, [
      'pacs', 'record-viewer-confirmation',
      '--data-dir', dataDir,
      '--pacs-config', pacsConfigPath,
      '--transfer-id', tx.transferId,
      '--operator', 'physicist-1',
      '--viewer-product', 'Orthanc Stone Web Viewer',
      '--viewer-version', '25.6.3',
      '--patient-verified',
      '--study-verified',
      '--geometry-verified',
      '--units-verified',
      '--notes', 'Verified over CA-trusted HTTPS',
    ], { encoding: 'utf8' });
    const parsedCli = JSON.parse(cliOut);
    assert.equal(parsedCli.verification.viewer.complete, true);

    const afterViewer = await client.dicomTransfer(tx.transferId);
    assert.equal(afterViewer.verification.viewer.complete, true);
    assert.equal(afterViewer.verification.viewer.viewerProduct, 'Orthanc Stone Web Viewer');
  } finally {
    child.kill('SIGTERM');
    await new Promise(r => child.once('exit', r));
    await dicomWeb.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test('Stage 3: Node reference gateway rechecks authorization before readBack and supports retry-triggered readBack after operator settlement', async () => {
  const work = mkdtempSync(join(tmpdir(), 'nd-pacs-stage3-auth-'));
  const studyUid = '1.2.826.0.1.3680043.10.330.1';
  const seriesUid = '1.2.826.0.1.3680043.10.330.2';
  const frameOfRef = '1.2.826.0.1.3680043.10.330.99';
  const srcSop = '1.2.826.0.1.3680043.10.330.3.1';
  const srv = await startReferenceServer({
    dataPath: work,
    singleOwner: false,
    token: 'stage3-auth-pair',
    pacs: {
      limits: { ownerBytes: 2e7, installationBytes: 4e7, maxInstances: 64, retentionSeconds: 3600, searchSeconds: 300, maxSearchResults: 20, receiverSpoolBytes: 2e7 },
      audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
      cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
      nodes: [{
        id: 'mem-qual',
        profileRevision: 'r3',
        destinationIdentity: 'mem-qual',
        viewerProduct: { name: 'Orthanc Stone Web Viewer', version: '25.6.3' },
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        verification: ['query', 'readBack'],
        acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
        acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
        duplicatePolicy: 'reject-duplicate',
        coercionPolicy: 'none',
        allowedCoercions: [],
        adapter: { type: 'memory', name: 'mem-qual' },
      }],
    },
  });

  try {
    const mem = srv.pacs.memoryBackend('mem-qual');
    mem.insertRemote(makeClassicMrSlice({ studyUid, seriesUid, sopUid: srcSop, frameOfRef, instanceNumber: 1, zMm: 0 }));

    const client = new ComputeClient({ baseUrl: srv.origin });
    const paired = await client.pair('stage3-auth-pair');
    srv.pacs.grantOwner({
      owner: paired.clientId,
      principal: 'hosp-user',
      nodeId: 'mem-qual',
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      studyScope: { allowAllStudies: true },
      grantedBy: 'ops',
    });

    const search = await client.dicomSearch({ nodeId: 'mem-qual', profileRevision: 'r3', filters: { patientId: 'PAT001' } });
    const retCreate = await client.dicomRetrieve({ searchId: search.searchId, inputs: [{ role: 'uni', seriesId: search.studies[0].series[0].seriesId }] });
    let ret = null;
    for (let i = 0; i < 40; i += 1) {
      ret = await client.dicomRetrieval(retCreate.retrievalId);
      if (ret.status === 'ready') break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(ret.status, 'ready');
    const roleBytes = [new Uint8Array(await (await client.dicomInstance(ret.retrievalId, ret.manifest.inputs[0].objects[0].objectId)).arrayBuffer())];
    const ctx = await buildSourceContext({ retrieval: ret, roleSeriesBytes: { uni: roleBytes } });
    const dims = [4, 4, 1];
    const t1 = Float32Array.from({ length: 16 }, (_, i) => 1000 + i * 10);
    const digest = await computeResultDigest({ data: t1, dims, affine: ctx.roles.uni.affine, units: 'ms', method: { name: 'easy-mp2rage', version: '0.8' } });
    const exp = await client.dicomCreateExport({
      retrievalId: ret.retrievalId, nodeId: 'mem-qual', profileRevision: 'r3', family: 'derivedMR',
      method: { name: 'easy-mp2rage', version: '0.8' }, resultDigest: digest, mapping: { spatialReferenceRole: 'uni' }, objectCount: 1,
    });
    const serialized = await serializeDerivedMrSeries({
      data: t1, dims, affine: ctx.roles.uni.affine, sourceContext: ctx, spatialReferenceRole: 'uni', reservation: exp,
      method: { name: 'easy-mp2rage', version: '0.8' },
    });
    await client.dicomUploadExportObject(exp.exportId, 0, serialized.slots[0].bytes);
    const sealed = await client.dicomSealExport(exp.exportId);

    // 1. Disconnect during verifyQuery -> MUST pause and fire 0 outbound readBack retrieves!
    const callsBeforeDelivery = mem.retrieveCalls;
    mem.onVerifyQuery = async () => {
      await client.disconnect();
    };
    const tx = await client.dicomCreateTransfer({ exportId: exp.exportId, manifestDigest: sealed.manifestDigest, profileRevision: 'r3' });
    let paused = null;
    for (let i = 0; i < 60; i += 1) {
      paused = srv.pacs.listAllTransfers().find(t => t.transferId === tx.transferId && t.state === 'paused');
      if (paused) break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(paused, 'transfer must pause when owner disconnects during verifyQuery');
    assert.equal(mem.retrieveCalls, callsBeforeDelivery, 'disconnect during verifyQuery must not fire any outbound readBack retrieve');
    assert.throws(
      () => srv.pacs.recordViewerConfirmation(tx.transferId, {
        operator: 'physicist-1',
        viewerProduct: 'Orthanc Stone Web Viewer',
        viewerVersion: '25.6.3',
        patientVerified: true,
        studyVerified: true,
        geometryVerified: true,
        unitsVerified: true,
      }),
      /accepted delivery transfer/i,
    );

    // 2. Unknown slot settled via recordSlotEvidence -> retry triggers readBack verification!
    mem.onVerifyQuery = null;
    const client2 = new ComputeClient({ baseUrl: srv.origin });
    const paired2 = await client2.pair('stage3-auth-pair');
    srv.pacs.grantOwner({
      owner: paired2.clientId,
      principal: 'hosp-user-2',
      nodeId: 'mem-qual',
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      studyScope: { allowAllStudies: true },
      grantedBy: 'ops',
    });
    const search2 = await client2.dicomSearch({ nodeId: 'mem-qual', profileRevision: 'r3', filters: { patientId: 'PAT001' } });
    const ret2Create = await client2.dicomRetrieve({ searchId: search2.searchId, inputs: [{ role: 'uni', seriesId: search2.studies[0].series[0].seriesId }] });
    let ret2 = null;
    for (let i = 0; i < 40; i += 1) {
      ret2 = await client2.dicomRetrieval(ret2Create.retrievalId);
      if (ret2.status === 'ready') break;
      await new Promise(r => setTimeout(r, 20));
    }
    const roleBytes2 = [new Uint8Array(await (await client2.dicomInstance(ret2.retrievalId, ret2.manifest.inputs[0].objects[0].objectId)).arrayBuffer())];
    const ctx2 = await buildSourceContext({ retrieval: ret2, roleSeriesBytes: { uni: roleBytes2 } });
    const exp2 = await client2.dicomCreateExport({
      retrievalId: ret2.retrievalId, nodeId: 'mem-qual', profileRevision: 'r3', family: 'derivedMR',
      method: { name: 'easy-mp2rage', version: '0.8' }, resultDigest: digest, mapping: { spatialReferenceRole: 'uni' }, objectCount: 1,
    });
    const ser2 = await serializeDerivedMrSeries({
      data: t1, dims, affine: ctx2.roles.uni.affine, sourceContext: ctx2, spatialReferenceRole: 'uni', reservation: exp2,
      method: { name: 'easy-mp2rage', version: '0.8' },
    });
    await client2.dicomUploadExportObject(exp2.exportId, 0, ser2.slots[0].bytes);
    const sealed2 = await client2.dicomSealExport(exp2.exportId);
    mem.setStoreBehavior({ type: 'unknown_slot', slot: 0 });
    const tx2 = await client2.dicomCreateTransfer({ exportId: exp2.exportId, manifestDigest: sealed2.manifestDigest, profileRevision: 'r3' });
    const unk = await client2.dicomWatchTransfer(tx2.transferId);
    assert.equal(unk.state, 'unknown');
    mem.insertRemote(ser2.slots[0].bytes);
    mem.setStoreBehavior({ type: 'accept_all' });
    const settled = srv.pacs.recordSlotEvidence(tx2.transferId, 0, 'accepted', 'ops-1', 'confirmed on archive');
    assert.equal(settled.state, 'accepted');
    assert.equal(settled.verification.readBack, null);

    // Transient unavailable instance on readBack -> retryable=true; restoring & retrying succeeds and clears warning!
    mem.removeRemote(ser2.slots[0].sopInstanceUid);
    await client2.dicomRetryTransfer(tx2.transferId);
    const rbMiss = await client2.dicomWatchTransfer(tx2.transferId);
    assert.equal(rbMiss.verification.readBack.complete, false);
    assert.equal(rbMiss.verification.readBack.retryable, true);

    mem.insertRemote(ser2.slots[0].bytes);
    await client2.dicomRetryTransfer(tx2.transferId);
    const rbDone = await client2.dicomWatchTransfer(tx2.transferId);
    assert.equal(rbDone.verification.readBack.complete, true);
    assert.equal(rbDone.verification.readBack.retryable, false);
    assert.equal(rbDone.warnings.some(w => w.includes('read-back')), false, 'stale read-back warning must clear on retry success');
    srv.pacs.recordViewerConfirmation(tx2.transferId, {
      operator: 'physicist-1',
      viewerProduct: 'Orthanc Stone Web Viewer',
      viewerVersion: '25.6.3',
      patientVerified: true,
      studyVerified: true,
      geometryVerified: false,
      unitsVerified: false,
    });
    await client2.dicomDeleteExport(exp2.exportId);
    const prot = srv.pacs.protectedDeliveries().find(r => r.transferId === tx2.transferId);
    assert.equal(prot?.viewerConfirmation?.viewerProduct, 'Orthanc Stone Web Viewer');
  } finally {
    await srv.close();
    rmSync(work, { recursive: true, force: true });
  }
});
