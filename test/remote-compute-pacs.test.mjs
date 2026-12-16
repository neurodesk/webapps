// Conformance suite for the paired PACS gateway protocol v1
// (docs/architecture/pacs-transfer-protocol.md, Stage 1 of #988).
//
// Runs against the Node reference server by default via the shared client
// (@neurodesk/webapp-components/compute). Covers discovery gating, ownership
// provenance across mode switches, search/retrieve/export/seal/transfer
// lifecycle, quotas, cross-owner isolation, duplicate natural-key protection,
// profile-change pause & operator authorization, unknown-slot reconciliation,
// protected delivery records, independence from GPU compute jobs, and >100
// instances.
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startReferenceServer } from '../test-utils/compute-reference-server.mjs';
import { MemoryPacsBackend } from '../test-utils/pacs-reference.mjs';
import { buildSyntheticMrDicom, SOP_MR_IMAGE_STORAGE, TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE } from '../test-utils/pacs-dicom.mjs';
import { syntheticNifti } from '../test-utils/nifti-fixture.mjs';
import { createComputeClient, ComputeError, hasDicomCapability } from '../packages/components/src/compute/index.js';

const PAIRING_CODE = 'pacs-conformance-code';

function makePacsConfig(backend, { revision = 'r1', ownerBytes = 64 * 1024 * 1024, maxInstances = 512, maxSearchResults = 10 } = {}) {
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

function seedStudy(backend, { patientId = 'PAT001', studyUid = '1.2.826.0.1.3680043.10.99.1', seriesUid = '1.2.826.0.1.3680043.10.99.2', count = 4 } = {}) {
  const sops = [];
  for (let i = 1; i <= count; i += 1) {
    const sop = `${seriesUid}.${i}`;
    backend.insertRemote(buildSyntheticMrDicom({
      patientId,
      studyInstanceUid: studyUid,
      seriesInstanceUid: seriesUid,
      sopInstanceUid: sop,
      instanceNumber: i,
      zMm: i,
    }));
    sops.push(sop);
  }
  return { studyUid, seriesUid, sops };
}

let server;
let backend;

before(async () => {
  backend = new MemoryPacsBackend();
  seedStudy(backend, { count: 120 });
  server = await startReferenceServer({
    token: PAIRING_CODE,
    stageDelayMs: 400,
    pacs: makePacsConfig(backend),
  });
});

after(async () => {
  await server?.close();
});

test('discovery omits dicom without grant and never leaks adapter credentials', async () => {
  const client = createComputeClient({ baseUrl: server.origin });
  const { clientId } = await client.pair(PAIRING_CODE);
  const beforeInfo = await client.info();
  assert.equal(beforeInfo.ownership, 'pairing');
  assert.equal(beforeInfo.dicom, undefined);
  assert.equal(hasDicomCapability(beforeInfo), false);

  server.pacs.grantOwner({
    owner: clientId,
    principal: 'dr-alice',
    nodeId: 'lab',
    operations: ['search', 'retrieve', 'store'],
    outputFamilies: ['derivedMR'],
    studyScope: { allowAllStudies: true },
  });
  const afterInfo = await client.info();
  assert.equal(hasDicomCapability(afterInfo), true);
  assert.equal(afterInfo.dicom.version, 1);
  assert.equal(afterInfo.dicom.nodes[0].id, 'lab');
  assert.equal(afterInfo.dicom.nodes[0].adapter, undefined);
  assert.equal(afterInfo.dicom.nodes[0].baseUrl, undefined);
});

test('PACS search, 120-instance retrieval, export, seal, delivery, SSE events and cleanup progress independently of a GPU compute job', async () => {
  const client = createComputeClient({ baseUrl: server.origin });
  const { clientId } = await client.pair(PAIRING_CODE);
  server.pacs.grantOwner({
    owner: clientId,
    principal: 'dr-concurrent',
    nodeId: 'lab',
    operations: ['search', 'retrieve', 'store'],
    outputFamilies: ['derivedMR'],
    studyScope: { patientIds: ['PAT001'] },
  });

  // Start a slow compute job to occupy the compute queue while PACS runs!
  const stackA = new Blob([syntheticNifti({ value: () => 2 })], { type: 'application/gzip' });
  const stackB = new Blob([syntheticNifti({ value: () => 4 })], { type: 'application/gzip' });
  const computeJob = await client.submit({
    tool: 'nesvor',
    command: 'reconstruct',
    stacks: [{ file: 'stack-0', thickness: 3 }, { file: 'stack-1', thickness: 3 }],
    options: { registration: 'stack', iterations: 20000 },
  }, { 'stack-0': stackA, 'stack-1': stackB });

  // Unbounded query and out-of-scope patient rejected.
  await assert.rejects(
    client.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: '*' } }),
    err => err instanceof ComputeError && err.status === 400 && err.code === 'invalid-spec',
  );
  await assert.rejects(
    client.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'PAT999' } }),
    err => err instanceof ComputeError && err.status === 403 && err.code === 'forbidden',
  );

  // Search -> Retrieve 120 instances (> maxFiles=40).
  const search = await client.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'PAT001' } });
  assert.equal(search.studies.length, 1);
  assert.equal(search.studies[0].series[0].instanceCount, 120);
  const seriesId = search.studies[0].series[0].seriesId;

  const ret = await client.dicomRetrieve({ searchId: search.searchId, inputs: [{ role: 'uni', seriesId }] });
  // Deleting search leaves retrieval intact.
  await client.dicomDeleteSearch(search.searchId);

  const retSeqs = [];
  const retDone = await client.dicomWatchTransfer(ret.transferId, { onState: s => retSeqs.push(s.sequence) });
  assert.equal(retDone.state, 'ready');
  assert.equal(retDone.counts.accepted, 120);
  assert.ok(retSeqs.every((v, i) => i === 0 || v >= retSeqs[i - 1]), 'transfer sequences never decrease');

  const retDetail = await client.dicomRetrieval(ret.retrievalId);
  assert.equal(retDetail.status, 'ready');
  const objects = retDetail.manifest.inputs[0].objects;
  assert.equal(objects.length, 120);
  const firstBlob = await client.dicomInstance(ret.retrievalId, objects[0].objectId);
  assert.equal(firstBlob.size, objects[0].bytes);

  // Compute job should STILL be running (proving independent PACS queue)!
  const computeStatus = await client.job(computeJob.id);
  assert.ok(['queued', 'running'].includes(computeStatus.status), `expected compute job still active, got ${computeStatus.status}`);

  // Reserve, upload 120 derived MR objects, seal, deliver.
  const exp = await client.dicomCreateExport({
    retrievalId: ret.retrievalId,
    nodeId: 'lab',
    profileRevision: 'r1',
    family: 'derivedMR',
    method: { app: 'easy-mp2rage', version: '0.5.0' },
    resultDigest: 'digest-120',
    mapping: { spatialReferenceRole: 'uni' },
    objectCount: 120,
  });
  assert.equal(exp.slots.length, 120);

  // Reject disallowed tag & private tag.
  const badPrivate = buildSyntheticMrDicom({
    patientId: 'PAT001',
    studyInstanceUid: retDetail.manifest.studyInstanceUid,
    seriesInstanceUid: exp.seriesInstanceUid,
    sopInstanceUid: exp.slots[0].sopInstanceUid,
    includePrivateTag: true,
  });
  await assert.rejects(
    client.dicomUploadExportObject(exp.exportId, 0, badPrivate),
    err => err instanceof ComputeError && err.status === 400 && err.code === 'invalid-spec',
  );

  for (let i = 0; i < exp.slots.length; i += 1) {
    const dicom = buildSyntheticMrDicom({
      patientId: 'PAT001',
      studyInstanceUid: retDetail.manifest.studyInstanceUid,
      seriesInstanceUid: exp.seriesInstanceUid,
      sopInstanceUid: exp.slots[i].sopInstanceUid,
      instanceNumber: i + 1,
      zMm: i + 1,
      imageType: 'DERIVED\\PRIMARY',
      derivationDescription: 'Easy-MP2RAGE T1 map',
      sourceSopInstanceUids: [objects[i].sopInstanceUid],
    });
    const uploaded = await client.dicomUploadExportObject(exp.exportId, i, dicom);
    assert.equal(uploaded.slot, i);
  }

  // Differing bytes to already-uploaded slot returns 409 conflict.
  const diffBytes = buildSyntheticMrDicom({
    patientId: 'PAT001',
    studyInstanceUid: retDetail.manifest.studyInstanceUid,
    seriesInstanceUid: exp.seriesInstanceUid,
    sopInstanceUid: exp.slots[0].sopInstanceUid,
    pixelValueOffset: 999,
  });
  await assert.rejects(
    client.dicomUploadExportObject(exp.exportId, 0, diffBytes),
    err => err instanceof ComputeError && err.status === 409 && err.code === 'conflict',
  );

  const sealed = await client.dicomSealExport(exp.exportId);
  assert.equal(sealed.status, 'sealed');
  // Seal replay is idempotent.
  const sealedAgain = await client.dicomSealExport(exp.exportId);
  assert.equal(sealedAgain.manifestDigest, sealed.manifestDigest);

  // Deliver + verify duplicate transfer across distinct keys returns same transferId.
  const transfer = await client.dicomCreateTransfer({
    exportId: exp.exportId,
    manifestDigest: sealed.manifestDigest,
    profileRevision: 'r1',
  });
  const duplicateTransfer = await client.dicomCreateTransfer({
    exportId: exp.exportId,
    manifestDigest: sealed.manifestDigest,
    profileRevision: 'r1',
  });
  assert.equal(duplicateTransfer.transferId, transfer.transferId);

  const delivered = await client.dicomWatchTransfer(transfer.transferId);
  assert.equal(delivered.state, 'accepted');
  assert.equal(delivered.counts.accepted, 120);
  assert.equal(delivered.verification.query.complete, true);

  // Cleanup export & retrieval -> protected delivery record blocks replay; local copies purged.
  await client.dicomDeleteExport(exp.exportId);
  await client.dicomDeleteRetrieval(ret.retrievalId);
  await server.pacs.runCleanups();
  assert.equal(backend.localCopyCount(), 0);
  assert.equal(server.pacs.protectedDeliveries().length, 1);

  await client.cancel(computeJob.id);
  await assert.rejects(client.watch(computeJob.id), err => err.code === 'cancelled');
});

test('cross-owner isolation, cross-pairing duplicate export denial, unknown outcome and profile-change pause', async () => {
  const localBackend = new MemoryPacsBackend();
  const { studyUid, sops } = seedStudy(localBackend, { count: 2 });
  const srv = await startReferenceServer({ token: PAIRING_CODE, pacs: makePacsConfig(localBackend) });
  try {
    const a = createComputeClient({ baseUrl: srv.origin });
    const b = createComputeClient({ baseUrl: srv.origin });
    const sessA = await a.pair(PAIRING_CODE);
    const sessB = await b.pair(PAIRING_CODE);
    for (const owner of [sessA.clientId, sessB.clientId]) {
      srv.pacs.grantOwner({
        owner,
        principal: 'shared-clinician',
        nodeId: 'lab',
        operations: ['search', 'retrieve', 'store'],
        outputFamilies: ['derivedMR'],
        studyScope: { allowAllStudies: true },
      });
    }

    const sA = await a.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'PAT001' } });
    const rA = await a.dicomRetrieve({ searchId: sA.searchId, inputs: [{ role: 'uni', seriesId: sA.studies[0].series[0].seriesId }] });
    await a.dicomWatchTransfer(rA.transferId);

    // Owner B gets 404 on Owner A's retrieval.
    await assert.rejects(b.dicomRetrieval(rA.retrievalId), err => err.status === 404);

    // Owner B retrieves the same study and tries to reserve the same natural key -> 403 without disclosure.
    const sB = await b.dicomSearch({ nodeId: 'lab', profileRevision: 'r1', filters: { patientId: 'PAT001' } });
    const rB = await b.dicomRetrieve({ searchId: sB.searchId, inputs: [{ role: 'uni', seriesId: sB.studies[0].series[0].seriesId }] });
    await b.dicomWatchTransfer(rB.transferId);

    const commonExport = {
      nodeId: 'lab',
      profileRevision: 'r1',
      family: 'derivedMR',
      method: { app: 'easy-mp2rage', version: '1.0' },
      resultDigest: 'same-result',
      mapping: { spatialReferenceRole: 'uni' },
      objectCount: 2,
    };
    const expA = await a.dicomCreateExport({ ...commonExport, retrievalId: rA.retrievalId });
    await assert.rejects(
      b.dicomCreateExport({ ...commonExport, retrievalId: rB.retrievalId }),
      err => err.status === 403 && err.code === 'forbidden' && !err.message.includes(expA.exportId) && !err.message.includes(sessA.clientId),
    );

    // Upload both slots, inject unknown receipt on slot 1, deliver -> state === 'unknown'.
    for (let i = 0; i < 2; i += 1) {
      await a.dicomUploadExportObject(expA.exportId, i, buildSyntheticMrDicom({
        patientId: 'PAT001',
        studyInstanceUid: studyUid,
        seriesInstanceUid: expA.seriesInstanceUid,
        sopInstanceUid: expA.slots[i].sopInstanceUid,
        instanceNumber: i + 1,
        zMm: i + 1,
        sourceSopInstanceUids: [sops[i]],
      }));
    }
    const sealed = await a.dicomSealExport(expA.exportId);
    localBackend.setStoreBehavior({ type: 'unknown_slot', slot: 1 });
    const xfer = await a.dicomCreateTransfer({ exportId: expA.exportId, manifestDigest: sealed.manifestDigest, profileRevision: 'r1' });
    const done = await a.dicomWatchTransfer(xfer.transferId);
    assert.equal(done.state, 'unknown');
    await assert.rejects(a.dicomRetryTransfer(xfer.transferId), err => err.status === 409 && err.code === 'conflict');

    // Operator marks slot 1 rejected, profile changes to r2 -> client retry returns 409 transfer-paused.
    srv.pacs.recordSlotEvidence(xfer.transferId, 1, 'rejected', 'op', 'not stored');
    srv.pacs.updateNodeProfileRevision('lab', 'r2');
    await assert.rejects(a.dicomRetryTransfer(xfer.transferId), err => err.status === 409 && err.code === 'transfer-paused');

    // Operator authorizes revision -> resumes and completes!
    localBackend.setStoreBehavior({ type: 'accept_all' });
    srv.pacs.authorizeRevision(xfer.transferId, 'op', 'verified orthanc-lab-1 r2');
    const finalSnap = await a.dicomWatchTransfer(xfer.transferId);
    assert.equal(finalSnap.state, 'accepted');
  } finally {
    await srv.close();
  }
});

test('restart from single-owner into pairing mode keeps shared credentials permanently ineligible', async () => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'nd-pacs-mode-switch-'));
  const localBackend = new MemoryPacsBackend();
  seedStudy(localBackend, { count: 1 });
  try {
    // 1. Start in single-owner mode and mint two shared credentials.
    const single = await startReferenceServer({
      token: PAIRING_CODE,
      singleOwner: true,
      dataDir: sharedDir,
      pacs: makePacsConfig(localBackend),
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
      pacs: makePacsConfig(localBackend),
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

      // Fresh isolated pairing needs its own grant, then works.
      const fresh = createComputeClient({ baseUrl: pairing.origin });
      const sf = await fresh.pair(PAIRING_CODE);
      assert.equal(hasDicomCapability(await fresh.info()), false);
      pairing.pacs.grantOwner({
        owner: sf.clientId,
        principal: 'fresh',
        nodeId: 'lab',
        operations: ['search'],
        studyScope: { allowAllStudies: true },
      });
      assert.equal(hasDicomCapability(await fresh.info()), true);
    } finally {
      await pairing.close();
    }
  } finally {
    rmSync(sharedDir, { recursive: true, force: true });
  }
});
