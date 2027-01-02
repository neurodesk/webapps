// Browser security & destination-policy smoke test for Stage 3 (#988):
// Runs in real Chromium with ZERO browser security flags disabled!
// Verifies:
//   1. Disallowed origin against a `--strict-origins` PACS gateway is blocked by
//      real browser CORS enforcement; UI shows actionable `--allow-origin` /
//      Local network access guidance and keeps archive controls hidden.
//   2. Simulated browser Local Network Access permission denial (`failed` fetch)
//      shows actionable Local network access guidance and keeps archive controls hidden.
//   3. Desktop offline server (`data-neurodesk-offline`) blocked connection surfaces
//      `NEURODESK_COMPUTE_ORIGINS` guidance.
//   4. Admitted origin completes Easy-MP2RAGE PACS retrieve -> WASM T1 -> send ->
//      `readBack` verification end-to-end and renders `read-back verified` status.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { launchChromium } from '../test-utils/browser-launch.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';
import { startReferenceServer } from '../test-utils/compute-reference-server.mjs';
import { readNifti } from '../packages/easy-mp2rage/src/nifti.js';
import {
  SOP_MR_IMAGE_STORAGE,
  TS_EXPLICIT_VR_LE,
  encodeDicomPart10,
  formatDs,
  u16Bytes,
} from '../packages/components/src/pacs/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const phantomDir = join(repoRoot, 'apps/easy-mp2rage/tools/phantom');

function niftiToClassicSlices(nii, meta) {
  const [nx, ny, nz] = nii.dims;
  const nt = nii.dims[3] || 1;
  const aff = Array.from(nii.affine);
  const colVecLps = [-aff[0], -aff[4], aff[8]];
  const rowVecLps = [-aff[1], -aff[5], aff[9]];
  const sliceVecLps = [-aff[2], -aff[6], aff[10]];
  const originLps = [-aff[3], -aff[7], aff[11]];
  const colSp = Math.hypot(...colVecLps);
  const rowSp = Math.hypot(...rowVecLps);
  const sliceSp = Math.hypot(...sliceVecLps);
  const iop = [...colVecLps.map(v => v / colSp), ...rowVecLps.map(v => v / rowSp)];

  const slices = [];
  let instNum = 1;
  for (let t = 0; t < nt; t += 1) {
    for (let k = 0; k < nz; k += 1) {
      const ipp = [
        originLps[0] + sliceVecLps[0] * k,
        originLps[1] + sliceVecLps[1] * k,
        originLps[2] + sliceVecLps[2] * k,
      ];
      const sopUid = `${meta.sopPrefix}.${instNum}`;
      const pxBuf = new Uint8Array(ny * nx * 2);
      const view = new DataView(pxBuf.buffer);
      const base = nx * ny * (k + nz * t);
      for (let j = 0; j < ny; j += 1) {
        for (let i = 0; i < nx; i += 1) {
          const val = Math.max(0, Math.min(65535, Math.round(nii.data[base + i + nx * j])));
          view.setUint16((j * nx + i) * 2, val, true);
        }
      }
      slices.push(encodeDicomPart10({
        metaElements: [
          { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0, 1]) },
          { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
          { group: 0x0002, elem: 0x0003, vr: 'UI', value: sopUid },
          { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
          { group: 0x0002, elem: 0x0012, vr: 'UI', value: '1.2.826.0.1.3680043.10.1' },
        ],
        datasetElements: [
          { group: 0x0008, elem: 0x0008, vr: 'CS', value: meta.imageType },
          { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
          { group: 0x0008, elem: 0x0018, vr: 'UI', value: sopUid },
          { group: 0x0008, elem: 0x0020, vr: 'DA', value: '20260115' },
          { group: 0x0008, elem: 0x0030, vr: 'TM', value: '101500' },
          { group: 0x0008, elem: 0x0050, vr: 'SH', value: 'ACC-STAGE3' },
          { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
          { group: 0x0008, elem: 0x0070, vr: 'LO', value: 'SIEMENS' },
          { group: 0x0008, elem: 0x1030, vr: 'LO', value: 'MP2RAGE Stage 3 Study' },
          { group: 0x0008, elem: 0x103E, vr: 'LO', value: meta.seriesDescription },
          { group: 0x0010, elem: 0x0010, vr: 'PN', value: 'STAGE3^PATIENT' },
          { group: 0x0010, elem: 0x0020, vr: 'LO', value: 'STG3-PAT01' },
          { group: 0x0010, elem: 0x0021, vr: 'LO', value: 'HOSP-STG3' },
          { group: 0x0010, elem: 0x0030, vr: 'DA', value: '19850601' },
          { group: 0x0010, elem: 0x0040, vr: 'CS', value: 'F' },
          { group: 0x0018, elem: 0x0020, vr: 'CS', value: 'GR\\IR' },
          { group: 0x0018, elem: 0x0021, vr: 'CS', value: 'SP\\MP' },
          { group: 0x0018, elem: 0x0023, vr: 'CS', value: '3D' },
          { group: 0x0018, elem: 0x0050, vr: 'DS', value: formatDs(sliceSp) },
          { group: 0x0018, elem: 0x0080, vr: 'DS', value: '4300' },
          { group: 0x0018, elem: 0x0081, vr: 'DS', value: '2.98' },
          { group: 0x0018, elem: 0x0086, vr: 'IS', value: String(t + 1) },
          { group: 0x0018, elem: 0x0088, vr: 'DS', value: formatDs(sliceSp) },
          { group: 0x0020, elem: 0x000D, vr: 'UI', value: meta.studyUid },
          { group: 0x0020, elem: 0x000E, vr: 'UI', value: meta.seriesUid },
          { group: 0x0020, elem: 0x0011, vr: 'IS', value: String(meta.seriesNumber) },
          { group: 0x0020, elem: 0x0013, vr: 'IS', value: String(instNum) },
          { group: 0x0020, elem: 0x0032, vr: 'DS', value: ipp.map(formatDs).join('\\') },
          { group: 0x0020, elem: 0x0037, vr: 'DS', value: iop.map(formatDs).join('\\') },
          { group: 0x0020, elem: 0x0052, vr: 'UI', value: meta.frameOfRef },
          { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
          { group: 0x0028, elem: 0x0004, vr: 'CS', value: 'MONOCHROME2' },
          { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(ny) },
          { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(nx) },
          { group: 0x0028, elem: 0x0030, vr: 'DS', value: `${formatDs(rowSp)}\\${formatDs(colSp)}` },
          { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
          { group: 0x0028, elem: 0x0101, vr: 'US', value: u16Bytes(16) },
          { group: 0x0028, elem: 0x0102, vr: 'US', value: u16Bytes(15) },
          { group: 0x0028, elem: 0x0103, vr: 'US', value: u16Bytes(0) },
          { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: pxBuf },
        ],
      }));
      instNum += 1;
    }
  }
  return slices;
}

const work = mkdtempSync(join(tmpdir(), 'nd-pacs-stage3-browser-'));
const distDir = join(repoRoot, 'apps/easy-mp2rage/dist');
const allowedSite = await serveSite(distDir);
const deniedSite = await serveSite(distDir);

const gateway = await startReferenceServer({
  token: 'stage3-browser-pair',
  dataDir: join(work, 'gw'),
  allowOrigins: [allowedSite.origin],
  strictOrigins: true,
  pacs: {
    limits: { ownerBytes: 5e7, installationBytes: 1e8, maxInstances: 256, retentionSeconds: 3600, searchSeconds: 300, maxSearchResults: 20, receiverSpoolBytes: 5e7 },
    audit: { enabled: true, retentionDays: 30, includeProtectedIdentifiers: false },
    cleanup: { enabled: true, duplicatePreventionSeconds: 3600, allowProtectedDeliveryRecords: true },
    nodes: [{
      id: 'hosp',
      profileRevision: 'r3',
      destinationIdentity: 'hosp-stage3-browser',
      destinationProduct: { name: 'ReferencePACS', version: '1.0' },
      viewerProduct: { name: 'Orthanc Stone Web Viewer', version: '25.6.3' },
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      verification: ['query', 'readBack'],
      acceptedSopClasses: [SOP_MR_IMAGE_STORAGE],
      acceptedTransferSyntaxes: [TS_EXPLICIT_VR_LE],
      duplicatePolicy: 'reject-duplicate',
      coercionPolicy: 'none',
      allowedCoercions: [],
      adapter: { type: 'memory', name: 'hosp' },
    }],
  },
});

const mem = gateway.pacs.memoryBackend('hosp');
const studyUid = '1.2.826.0.1.3680043.10.910.1';
const frameOfRef = '1.2.826.0.1.3680043.10.910.99';
const loadNii = async name => {
  const b = readFileSync(join(phantomDir, name));
  return readNifti(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const uniNii = await loadNii('phantom_UNI.nii.gz');
const inv2Nii = await loadNii('phantom_INV2.nii.gz');
const saNii = await loadNii('phantom_SA2RAGE.nii.gz');
for (const bytes of [
  ...niftiToClassicSlices(uniNii, { studyUid, seriesUid: '1.2.826.0.1.3680043.10.910.2.1', sopPrefix: '1.2.826.0.1.3680043.10.910.3.1', frameOfRef, seriesDescription: 'MP2RAGE_UNI', seriesNumber: 10, imageType: 'DERIVED\\PRIMARY\\M\\UNI' }),
  ...niftiToClassicSlices(inv2Nii, { studyUid, seriesUid: '1.2.826.0.1.3680043.10.910.2.2', sopPrefix: '1.2.826.0.1.3680043.10.910.3.2', frameOfRef, seriesDescription: 'MP2RAGE_INV2', seriesNumber: 11, imageType: 'ORIGINAL\\PRIMARY\\M\\ND' }),
  ...niftiToClassicSlices(saNii, { studyUid, seriesUid: '1.2.826.0.1.3680043.10.910.2.3', sopPrefix: '1.2.826.0.1.3680043.10.910.3.3', frameOfRef, seriesDescription: 'SA2RAGE_B1', seriesNumber: 12, imageType: 'ORIGINAL\\PRIMARY\\M\\ND' }),
]) {
  mem.insertRemote(bytes);
}

// Launch real Chromium with ZERO security flags disabled!
const browser = await launchChromium();

try {
  // 1. Disallowed origin is blocked by real browser CORS enforcement.
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(deniedSite.origin, { waitUntil: 'networkidle' });
    await page.locator('#pacsSection > summary').click();
    await page.locator('nd-compute-connection input[type="text"]').fill(gateway.origin);
    await page.locator('nd-compute-connection input[type="password"]').fill('stage3-browser-pair');
    await page.locator('#mp2ragePacs').getByRole('button', { name: 'Connect', exact: true }).click();
    const errMsg = page.locator('nd-compute-connection [role="status"]');
    await expect(errMsg).toContainText(/--allow-origin|Local network access/i, { timeout: 10000 });
    await expect(page.locator('#mp2ragePacs button:has-text("Search PACS")')).toBeHidden();
    await ctx.close();
  }

  // 2. Simulated browser Local Network Access permission denial (net::ERR_FAILED).
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await ctx.route(/\/api\/v1\//, route => route.abort('failed'));
    await page.goto(allowedSite.origin, { waitUntil: 'networkidle' });
    await page.locator('#pacsSection > summary').click();
    await page.locator('nd-compute-connection input[type="text"]').fill(gateway.origin);
    await page.locator('nd-compute-connection input[type="password"]').fill('stage3-browser-pair');
    await page.locator('#mp2ragePacs').getByRole('button', { name: 'Connect', exact: true }).click();
    const errMsg = page.locator('nd-compute-connection [role="status"]');
    await expect(errMsg).toContainText(/Local network access/i, { timeout: 10000 });
    await expect(page.locator('#mp2ragePacs button:has-text("Search PACS")')).toBeHidden();
    await ctx.close();
  }

  // 3. Desktop offline mode (`data-neurodesk-offline`) blocked destination surfaces NEURODESK_COMPUTE_ORIGINS.
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await ctx.route(/\/api\/v1\//, route => route.abort('blockedbyclient'));
    await page.goto(allowedSite.origin, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.documentElement.setAttribute('data-neurodesk-offline', ''));
    await page.locator('#pacsSection > summary').click();
    await page.locator('nd-compute-connection input[type="text"]').fill(gateway.origin);
    await page.locator('nd-compute-connection input[type="password"]').fill('stage3-browser-pair');
    await page.locator('#mp2ragePacs').getByRole('button', { name: 'Connect', exact: true }).click();
    const errMsg = page.locator('nd-compute-connection [role="status"]');
    await expect(errMsg).toContainText(/NEURODESK_COMPUTE_ORIGINS/, { timeout: 10000 });
    await ctx.close();
  }

  // 4. Allowed origin completes full workflow with `readBack` verification!
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    let pairedClientId = null;
    page.on('response', async res => {
      if (res.url().endsWith('/api/v1/pair') && res.status() === 200) {
        const body = await res.json().catch(() => null);
        if (body?.clientId) pairedClientId = body.clientId;
      }
    });
    await page.goto(allowedSite.origin, { waitUntil: 'networkidle' });
    await page.locator('#pacsSection > summary').click();
    await page.locator('nd-compute-connection input[type="text"]').fill(gateway.origin);
    await page.locator('nd-compute-connection input[type="password"]').fill('stage3-browser-pair');
    await page.locator('#mp2ragePacs').getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.locator('nd-compute-connection [role="status"]')).toContainText(/Connected to/, { timeout: 15000 });
    assert.ok(pairedClientId, 'browser pairing must mint clientId');
    gateway.pacs.grantOwner({
      owner: pairedClientId,
      principal: 'browser-stage3',
      nodeId: 'hosp',
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      studyScope: { allowAllStudies: true },
      grantedBy: 'ops',
    });
    await page.locator('#mp2ragePacs button:has-text("Refresh permissions")').click();
    await expect(page.locator('#mp2ragePacs button:has-text("Search PACS")')).toBeVisible({ timeout: 10000 });

    await page.locator('#mp2ragePacs input[placeholder="e.g. PAT001"]').fill('STG3-PAT01');
    await page.locator('#mp2ragePacs button:has-text("Search PACS")').click();
    await expect(page.locator('#mp2ragePacs button:has-text("Load from PACS")')).toBeEnabled({ timeout: 10000 });
    await page.locator('#mp2ragePacs button:has-text("Load from PACS")').click();
    await expect(page.locator('#mp2ragePacs')).toContainText('Loaded 3 validated series from hosp', { timeout: 25000 });

    await page.locator('#run').click();
    await expect(page.locator('#sendPacsBtn')).toBeEnabled({ timeout: 30000 });
    await page.locator('#sendPacsBtn').click();
    const dialog = page.locator('dialog.nd-dialog[open]');
    await expect(dialog).toBeVisible({ timeout: 15000 });
    await dialog.locator('[data-pacs-confirm-send]').click();

    await expect(page.locator('#mp2ragePacs')).toContainText(/PACS delivery accepted: 18\/18 accepted/, { timeout: 30000 });
    await expect(page.locator('#mp2ragePacs')).toContainText(/read-back verified 18\/18/, { timeout: 10000 });
    await ctx.close();
  }

  console.log('Stage 3 browser security & destination-policy smoke passed (CORS, Local Network Access, Desktop policy, Read-Back verified)');
} finally {
  await browser.close();
  await gateway.close();
  await allowedSite.close();
  await deniedSite.close();
  rmSync(work, { recursive: true, force: true });
}
