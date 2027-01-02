// Browser E2E test for Easy-MP2RAGE Stage 2 PACS workflow (#988):
// Connects built `apps/easy-mp2rage/dist` in Chromium to a live pairing-mode
// PACS gateway, searches & loads UNI + INV2 + SA2RAGE, runs WASM T1 mapping,
// inspects the explicit pre-send review dialog (patient, study, series, destination),
// confirms delivery, and verifies the derived MR series lands in the PACS.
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
          { group: 0x0008, elem: 0x0050, vr: 'SH', value: 'ACC-BROWSER' },
          { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
          { group: 0x0008, elem: 0x0070, vr: 'LO', value: 'SIEMENS' },
          { group: 0x0008, elem: 0x1030, vr: 'LO', value: 'MP2RAGE Browser Study' },
          { group: 0x0008, elem: 0x103E, vr: 'LO', value: meta.seriesDescription },
          { group: 0x0010, elem: 0x0010, vr: 'PN', value: 'BROWSER^PATIENT' },
          { group: 0x0010, elem: 0x0020, vr: 'LO', value: 'BRW-PAT01' },
          { group: 0x0010, elem: 0x0021, vr: 'LO', value: 'HOSP-BRW' },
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

const ab = p => {
  const b = readFileSync(p);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};
const uniNii = await readNifti(ab(join(phantomDir, 'phantom_UNI.nii.gz')));
const inv2Nii = await readNifti(ab(join(phantomDir, 'phantom_INV2.nii.gz')));
const saNii = await readNifti(ab(join(phantomDir, 'phantom_SA2RAGE.nii.gz')));

const studyUid = '1.2.826.0.1.3680043.10.980.1';
const frameOfRef = '1.2.826.0.1.3680043.10.980.99';
const uniSlices = niftiToClassicSlices(uniNii, {
  studyUid, frameOfRef, seriesUid: '1.2.826.0.1.3680043.10.980.10', sopPrefix: '1.2.826.0.1.3680043.10.980.100',
  seriesDescription: 'MP2RAGE_UNI', seriesNumber: 1, imageType: 'ORIGINAL\\PRIMARY\\M\\UNI',
});
const inv2Slices = niftiToClassicSlices(inv2Nii, {
  studyUid, frameOfRef, seriesUid: '1.2.826.0.1.3680043.10.980.11', sopPrefix: '1.2.826.0.1.3680043.10.980.200',
  seriesDescription: 'MP2RAGE_INV2', seriesNumber: 2, imageType: 'ORIGINAL\\PRIMARY\\M\\ND',
});
const saSlices = niftiToClassicSlices(saNii, {
  studyUid, frameOfRef, seriesUid: '1.2.826.0.1.3680043.10.980.12', sopPrefix: '1.2.826.0.1.3680043.10.980.300',
  seriesDescription: 'SA2RAGE_B1', seriesNumber: 3, imageType: 'ORIGINAL\\PRIMARY\\M',
});

const site = await serveSite(join(repoRoot, 'apps/easy-mp2rage/dist'));
const dataDir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'pacs-stage2-browser-'));
const gw = await startReferenceServer({
  token: 'browser-secret',
  allowOrigins: [site.origin],
  dataDir,
  pacs: {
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
    nodes: [{
      id: 'lab',
      profileRevision: 'r1',
      destinationIdentity: 'pacs-browser-1',
      operations: ['search', 'retrieve', 'store'],
      outputFamilies: ['derivedMR'],
      verification: ['query'],
      adapter: { type: 'memory', name: 'lab' },
    }],
  },
});

const mem = gw.pacs.memoryBackend('lab');
for (const b of [...uniSlices, ...inv2Slices, ...saSlices]) {
  mem.insertRemote(Buffer.from(b));
}

const browser = await launchChromium();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.context().route(/googletagmanager\.com|google-analytics\.com/, route => route.fulfill({ body: '' }));

  await page.goto(`${site.origin}/`);
  // Entry invariant: only ONE primary button in sidebar, PACS archive collapsed, Send hidden.
  await expect(page.locator('#controls .nd-btn-primary')).toHaveCount(1);
  await expect(page.locator('#pacsSection')).not.toHaveAttribute('open', '');
  await expect(page.locator('#sendPacsBtn')).toBeHidden();

  // Open PACS archive disclosure and connect to gateway.
  await page.locator('#pacsSection > summary').click();
  await page.locator('#mp2ragePacs input[type="text"]').first().fill(gw.origin);
  await page.locator('#mp2ragePacs input[type="password"]').fill('browser-secret');

  // Capture the paired clientId when POST /api/v1/pair completes, verify archive stays
  // disabled before operator grant, then grant and click "Refresh permissions"!
  let pairedClientId = null;
  page.on('response', async res => {
    if (res.url().endsWith('/api/v1/pair') && res.status() === 200) {
      const body = await res.json().catch(() => null);
      if (body?.clientId) pairedClientId = body.clientId;
    }
  });

  await page.locator('#mp2ragePacs').getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.locator('#mp2ragePacs button', { hasText: 'Refresh permissions' })).toBeVisible({ timeout: 10000 });
  await expect(page.locator('#mp2ragePacs button', { hasText: 'Search PACS' })).toBeHidden();
  await expect.poll(() => pairedClientId).toBeTruthy();

  gw.pacs.grantOwner({
    owner: pairedClientId,
    principal: 'dr-browser',
    nodeId: 'lab',
    operations: ['search', 'retrieve', 'store'],
    outputFamilies: ['derivedMR'],
    studyScope: { allowAllStudies: true },
  });
  await page.locator('#mp2ragePacs button', { hasText: 'Refresh permissions' }).click();
  await expect(page.locator('#mp2ragePacs button', { hasText: 'Search PACS' })).toBeVisible({ timeout: 10000 });
  // Refresh permissions stays available while connected (e.g. after profile-changed or grant update).
  await expect(page.locator('#mp2ragePacs button', { hasText: 'Refresh permissions' })).toBeVisible();

  // Search -> auto-assigned roles (UNI, INV2, SA2RAGE) -> Load from PACS!
  await page.locator('#mp2ragePacs input[placeholder="e.g. PAT001"]').fill('BRW-PAT01');
  await page.locator('#mp2ragePacs button', { hasText: 'Search PACS' }).click();
  await expect(page.locator('#mp2ragePacs table tbody tr')).toHaveCount(3, { timeout: 10000 });

  await page.locator('#mp2ragePacs button', { hasText: 'Load from PACS' }).click();
  await expect(page.locator('#run')).toBeEnabled({ timeout: 30000 });
  await expect(page.locator('#filetable tbody tr')).toHaveCount(3);

  // Compute T1 map locally in WASM! Also verify Stop button is enabled during a local run after PACS ops.
  await page.locator('#run').click();
  await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(4, { timeout: 60000 });
  await expect(page.locator('#sendPacsBtn')).toBeVisible();
  await expect(page.locator('#sendPacsBtn')).toBeEnabled();

  // Editing TR MUST immediately invalidate send eligibility for the stale result!
  await page.locator('#parameterPanel > summary').click();
  const origTr = await page.locator('#mp_tr').inputValue();
  await page.locator('#mp_tr').fill('5.0');
  await expect(page.locator('#sendPacsBtn')).toBeHidden();
  await page.locator('#mp_tr').fill(origTr);
  await page.locator('#run').click();
  await expect(page.locator('#sendPacsBtn')).toBeVisible({ timeout: 60000 });

  // Open Review & send dialog -> verify patient, study, result series & destination shown BEFORE send!
  const beforeCount = mem.remote.size;
  const beforeKeys = new Set(mem.remote.keys());
  await page.locator('#sendPacsBtn').click();
  const dialog = page.locator('dialog.nd-dialog[open]');
  await expect(dialog).toBeVisible({ timeout: 30000 });
  await expect(dialog).toContainText('BROWSER^PATIENT');
  await expect(dialog).toContainText('BRW-PAT01');
  await expect(dialog).toContainText('T1 map (ms) - Easy-MP2RAGE');
  await expect(dialog).toContainText('r1');
  assert.equal(mem.remote.size, beforeCount, 'no instances may be sent before user clicks Confirm');

  // Closing the review dialog and clicking Send again MUST succeed (no 409 on sealed export)!
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.locator('#sendPacsBtn').click();
  await expect(dialog).toBeVisible({ timeout: 30000 });

  // Confirm & send -> delivery settles accepted and derived slices appear on PACS!
  await dialog.locator('[data-pacs-confirm-send]').click();
  await expect(page.locator('#statusText')).toContainText('PACS delivery accepted', { timeout: 30000 });
  assert.equal(mem.remote.size, beforeCount + uniSlices.length, 'derived T1 slices must land in PACS');

  // Verify the exported DICOM records the full package.json app version (not truncated "0.8").
  const appPkg = JSON.parse(readFileSync(join(repoRoot, 'apps/easy-mp2rage/package.json'), 'utf8'));
  const derivedBytes = [...mem.remote.entries()]
    .filter(([sop]) => !beforeKeys.has(sop))
    .map(([, buf]) => buf);
  assert.equal(derivedBytes.length, uniSlices.length);
  const { parseDicomInstance } = await import('../packages/components/src/pacs/index.js');
  const firstDerived = parseDicomInstance(derivedBytes[0]);
  assert.ok(
    firstDerived.softwareVersions.includes(appPkg.version),
    `Expected SoftwareVersions '${firstDerived.softwareVersions}' to include '${appPkg.version}'`,
  );

  // Changing an input role invalidates send eligibility too!
  await page.locator('#filetable tbody select').nth(1).selectOption('(ignore)');
  await expect(page.locator('#sendPacsBtn')).toBeHidden();

  assert.deepEqual(errors, []);
  console.log(`Easy-MP2RAGE browser PACS Stage 2 E2E passed (${uniSlices.length} derived slices delivered)`);
} finally {
  await browser.close();
  await gw.close();
  await site.close();
  rmSync(dataDir, { recursive: true, force: true });
}
