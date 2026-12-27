// Real two-Orthanc integration suite for Stage 1 of #988.
// Uses two pinned Orthanc 25.6.3 containers (TESTPACS + private GWORTHANC) and
// exercises BOTH the Rust `neurodesk-compute` binary and the Node reference
// server through `@neurodesk/webapp-components/compute`.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { startTwoOrthancPair } from '../test-utils/orthanc-harness.mjs';
import { startReferenceServer } from '../test-utils/compute-reference-server.mjs';
import {
  buildSyntheticMrDicom,
  parseDicom,
  SOP_MR_IMAGE_STORAGE,
  TS_EXPLICIT_VR_LE,
  TS_IMPLICIT_VR_LE,
} from '../test-utils/pacs-dicom.mjs';
import { syntheticNifti } from '../test-utils/nifti-fixture.mjs';
import { createComputeClient, ComputeError, hasDicomCapability } from '../packages/components/src/compute/index.js';

const INSTANCE_COUNT = 150;
const PAIRING_CODE = 'orthanc-integration-secret';
const STUDY_UID = '1.2.826.0.1.3680043.10.777.1';
const SERIES_UID = '1.2.826.0.1.3680043.10.777.2';
const STUDY2_UID = '1.2.826.0.1.3680043.10.778.1';
const SERIES2_UID = '1.2.826.0.1.3680043.10.778.2';

function freePort() {
  return new Promise((resolvePort, reject) => {
    const s = createServer();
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
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`compute server at ${url} did not start`);
}

let orthanc = null;
const sourceSops = [];
const sourceBytesBySop = new Map();

before(async () => {
  orthanc = await startTwoOrthancPair();
  // Seed TEST_PACS with 150 classic MR instances for PAT001 and 1 instance for PAT002.
  for (let i = 1; i <= INSTANCE_COUNT; i += 1) {
    const sop = `${SERIES_UID}.${i}`;
    const bytes = buildSyntheticMrDicom({
      patientId: 'PAT001',
      issuerOfPatientId: 'HOSP',
      patientName: 'DOE^JANE',
      studyInstanceUid: STUDY_UID,
      seriesInstanceUid: SERIES_UID,
      sopInstanceUid: sop,
      instanceNumber: i,
      zMm: i,
      pixelValueOffset: 200,
    });
    await orthanc.uploadToPacs(bytes);
    sourceSops.push(sop);
    sourceBytesBySop.set(sop, bytes);
  }
  await orthanc.uploadToPacs(buildSyntheticMrDicom({
    patientId: 'PAT002',
    issuerOfPatientId: 'HOSP',
    patientName: 'OTHER^PATIENT',
    studyInstanceUid: STUDY2_UID,
    seriesInstanceUid: SERIES2_UID,
    sopInstanceUid: `${SERIES2_UID}.1`,
    instanceNumber: 1,
    zMm: 1,
  }));
});

after(() => {
  orthanc?.close();
});

function buildPacsConfig(orthancPair) {
  return {
    limits: {
      ownerBytes: 64 * 1024 * 1024,
      installationBytes: 128 * 1024 * 1024,
      maxInstances: 512,
      retentionSeconds: 3600,
      searchSeconds: 300,
      maxSearchResults: 10,
      receiverSpoolBytes: 64 * 1024 * 1024,
    },
    audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
    cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
    nodes: [
      {
        id: 'hospital',
        profileRevision: 'r1',
        destinationIdentity: 'orthanc-testpacs-1',
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        verification: ['query'],
        acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
        acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE],
        adapter: {
          type: 'orthanc',
          baseUrl: orthancPair.gwUrl,
          username: orthancPair.gwUser,
          password: orthancPair.gwPass,
          modality: orthancPair.modality,
          retrieveMethod: 'c-move',
        },
      },
    ],
  };
}

async function runFullOrthancWorkflow({ baseUrl, grantOwner, resultTag }) {
  const client = createComputeClient({ baseUrl });
  const other = createComputeClient({ baseUrl });
  const sess = await client.pair(PAIRING_CODE);
  await other.pair(PAIRING_CODE);

  assert.equal(hasDicomCapability(await client.info()), false);
  await grantOwner(sess.clientId);
  const info = await client.info();
  assert.equal(hasDicomCapability(info), true);
  assert.equal(info.dicom.nodes[0].id, 'hospital');
  assert.equal(info.dicom.nodes[0].adapter, undefined);

  // Occupy the compute queue with a long job while PACS transfers run.
  const stackA = new Blob([syntheticNifti({ value: () => 2 })], { type: 'application/gzip' });
  const stackB = new Blob([syntheticNifti({ value: () => 4 })], { type: 'application/gzip' });
  const computeJob = await client.submit({
    tool: 'nesvor',
    command: 'reconstruct',
    stacks: [{ file: 'stack-0', thickness: 3 }, { file: 'stack-1', thickness: 3 }],
    options: { registration: 'stack', iterations: 20000 },
  }, { 'stack-0': stackA, 'stack-1': stackB });

  // Study scope blocks PAT002; allows PAT001.
  await assert.rejects(
    client.dicomSearch({ nodeId: 'hospital', profileRevision: 'r1', filters: { patientId: 'PAT002' } }),
    err => err instanceof ComputeError && err.status === 403 && err.code === 'forbidden',
  );

  // C-FIND search.
  const search = await client.dicomSearch({ nodeId: 'hospital', profileRevision: 'r1', filters: { patientId: 'PAT001' } });
  assert.equal(search.studies.length, 1);
  assert.equal(search.studies[0].studyInstanceUid, STUDY_UID);
  const series = search.studies[0].series.find(s => s.seriesInstanceUid === SERIES_UID);
  assert.ok(series);
  assert.equal(series.instanceCount, INSTANCE_COUNT);

  // Inject an unsolicited C-STORE instance directly into GW_ORTHANC before retrieval completes!
  await orthanc.uploadUnsolicitedToGateway(buildSyntheticMrDicom({
    patientId: 'UNSOLICITED',
    studyInstanceUid: '1.2.826.0.1.3680043.10.999.1',
    seriesInstanceUid: '1.2.826.0.1.3680043.10.999.2',
    sopInstanceUid: '1.2.826.0.1.3680043.10.999.3',
  }));

  // C-MOVE retrieval of all 150 instances.
  const ret = await client.dicomRetrieve({ searchId: search.searchId, inputs: [{ role: 'uni', seriesId: series.seriesId }] });
  const retDone = await client.dicomWatchTransfer(ret.transferId);
  assert.equal(retDone.state, 'ready');
  assert.equal(retDone.counts.accepted, INSTANCE_COUNT);

  // Verify unsolicited instance was quarantined (removed from GW_ORTHANC) and never exposed!
  const retDetail = await client.dicomRetrieval(ret.retrievalId);
  assert.equal(retDetail.manifest.inputs[0].objects.length, INSTANCE_COUNT);
  assert.equal(await orthanc.gwInstanceCount(), INSTANCE_COUNT);

  // Orthanc deduplicates copies by SOP. Deleting a second retrieval must
  // keep the receiver copies owned by the first until its own deletion.
  const second = await client.dicomRetrieve({ searchId: search.searchId, inputs: [{ role: 'uni', seriesId: series.seriesId }] });
  assert.notEqual(second.retrievalId, ret.retrievalId);
  assert.equal((await client.dicomWatchTransfer(second.transferId)).state, 'ready');
  await client.dicomDeleteRetrieval(second.retrievalId);

  // Cross-owner isolation: other paired client gets 404.
  await assert.rejects(other.dicomRetrieval(ret.retrievalId), err => err.status === 404);

  // Compute job is still alive or completed independently — PACS did not block on compute.
  await client.cancel(computeJob.id);

  // Export, upload 150 derived MR objects, seal, and C-STORE deliver to TEST_PACS.
  const objects = retDetail.manifest.inputs[0].objects;
  const exp = await client.dicomCreateExport({
    retrievalId: ret.retrievalId,
    nodeId: 'hospital',
    profileRevision: 'r1',
    family: 'derivedMR',
    method: { app: 'easy-mp2rage', version: '0.5.0' },
    resultDigest: `orthanc-result-${resultTag}`,
    mapping: { spatialReferenceRole: 'uni' },
    objectCount: INSTANCE_COUNT,
  });

  const sentBySop = new Map();
  for (let i = 0; i < exp.slots.length; i += 1) {
    const sop = exp.slots[i].sopInstanceUid;
    const dicom = buildSyntheticMrDicom({
      patientId: 'PAT001',
      issuerOfPatientId: 'HOSP',
      patientName: 'DOE^JANE',
      studyInstanceUid: STUDY_UID,
      seriesInstanceUid: exp.seriesInstanceUid,
      sopInstanceUid: sop,
      instanceNumber: i + 1,
      zMm: objects[i].frames[0].imagePositionPatient[2],
      imageType: 'DERIVED\\PRIMARY',
      derivationDescription: `Derived ${resultTag}`,
      sourceSopInstanceUids: [objects[i].sopInstanceUid],
      pixelValueOffset: 500,
    });
    sentBySop.set(sop, dicom);
    await client.dicomUploadExportObject(exp.exportId, i, dicom);
  }
  const sealed = await client.dicomSealExport(exp.exportId);
  const transfer = await client.dicomCreateTransfer({
    exportId: exp.exportId,
    manifestDigest: sealed.manifestDigest,
    profileRevision: 'r1',
  });
  const delivered = await client.dicomWatchTransfer(transfer.transferId);
  assert.equal(delivered.state, 'accepted');
  assert.equal(delivered.counts.accepted, INSTANCE_COUNT);
  assert.equal(delivered.verification.query.complete, true);

  // Independent read-back from TEST_PACS: verify derived object & untouched original!
  const sampleDerivedSop = exp.slots[0].sopInstanceUid;
  const foundDerived = await orthanc.pacsFindSop(sampleDerivedSop);
  assert.equal(foundDerived.length, 1);
  const readBackBytes = await orthanc.pacsDownloadInstance(foundDerived[0]);
  const parsedDerived = parseDicom(readBackBytes);
  assert.equal(parsedDerived.sopInstanceUid, sampleDerivedSop);
  assert.equal(parsedDerived.seriesInstanceUid, exp.seriesInstanceUid);
  assert.equal(parsedDerived.studyInstanceUid, STUDY_UID);
  assert.equal(parsedDerived.patientId, 'PAT001');
  assert.deepEqual(parsedDerived.sourceImageSopUids, [objects[0].sopInstanceUid]);

  const foundOrig = await orthanc.pacsFindSop(sourceSops[0]);
  assert.equal(foundOrig.length, 1);
  const origBytesAfter = await orthanc.pacsDownloadInstance(foundOrig[0]);
  assert.deepEqual(origBytesAfter, sourceBytesBySop.get(sourceSops[0]));

  assert.equal(await orthanc.gwInstanceCount(), 2 * INSTANCE_COUNT, 'original and staged export still own their copies');

  // Delete export & retrieval and confirm GW_ORTHANC is completely purged while TEST_PACS keeps both!
  await client.dicomDeleteExport(exp.exportId);
  await client.dicomDeleteRetrieval(ret.retrievalId);
  for (let i = 0; i < 40; i += 1) {
    if ((await orthanc.gwInstanceCount()) === 0) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(await orthanc.gwInstanceCount(), 0, 'gateway Orthanc copies must be purged after deletion');
  const history = await fetch(`${orthanc.gwUrl}/jobs`, { headers: { Authorization: orthanc.gwAuth } });
  assert.deepEqual(await history.json(), [], 'private receiver retained completed jobs');
  assert.equal((await orthanc.pacsFindSop(sampleDerivedSop)).length, 1, 'remote TESTPACS derived object must remain');
  assert.equal((await orthanc.pacsFindSop(sourceSops[0])).length, 1, 'remote TESTPACS original object must remain');
}

test('Node reference server passes full two-Orthanc 150-instance workflow', async () => {
  const srv = await startReferenceServer({
    token: PAIRING_CODE,
    stageDelayMs: 50,
    pacs: buildPacsConfig(orthanc),
  });
  try {
    await runFullOrthancWorkflow({
      baseUrl: srv.origin,
      resultTag: 'node-ref',
      grantOwner: async owner => {
        srv.pacs.grantOwner({
          owner,
          principal: 'dr-orthanc',
          nodeId: 'hospital',
          operations: ['search', 'retrieve', 'store'],
          outputFamilies: ['derivedMR'],
          studyScope: { patientIds: ['PAT001'] },
        });
      },
    });
  } finally {
    await srv.close();
  }
});

test('Rust neurodesk-compute binary passes full two-Orthanc 150-instance workflow', async () => {
  const candidates = [
    process.env.COMPUTE_SERVER_BINARY,
    'exes/compute-server/target/release/neurodesk-compute',
    'exes/compute-server/target/debug/neurodesk-compute',
  ].filter(Boolean).map(p => resolve(p));
  const binary = candidates.find(p => existsSync(p));
  assert.ok(binary, `expected built binary at one of: ${candidates.join(', ')}`);
  const workDir = mkdtempSync(join(tmpdir(), 'nd-rust-orthanc-'));
  const cfgPath = join(workDir, 'pacs.json');
  writeFileSync(cfgPath, JSON.stringify(buildPacsConfig(orthanc), null, 2));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(binary, [
    'serve',
    '--runner', 'simulate',
    '--insecure-http',
    '--listen', `127.0.0.1:${port}`,
    '--data-dir', join(workDir, 'data'),
    '--token', PAIRING_CODE,
    '--pacs-config', cfgPath,
  ], { stdio: 'pipe' });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    await waitForServer(baseUrl);
    await runFullOrthancWorkflow({
      baseUrl,
      resultTag: 'rust-bin',
      grantOwner: async owner => {
        execFileSync(binary, [
          'pacs', 'grant',
          '--data-dir', join(workDir, 'data'),
          '--pacs-config', cfgPath,
          '--owner', owner,
          '--principal', 'dr-orthanc',
          '--node', 'hospital',
          '--operations', 'search,retrieve,store',
          '--output-families', 'derivedMR',
          '--patient-id', 'PAT001',
        ], { encoding: 'utf8' });
      },
    });
  } catch (err) {
    throw new Error(`${err.stack || err.message}\n--- server stderr ---\n${stderr}`);
  } finally {
    child.kill('SIGTERM');
    await new Promise(r => child.once('exit', r));
    rmSync(workDir, { recursive: true, force: true });
  }
});
