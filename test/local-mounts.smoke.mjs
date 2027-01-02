#!/usr/bin/env node
// Browser smoke test for Local Folder Mounts (Phase 1, 2 & 3) on the built site.
// Uses real browser-cloneable OPFS FileSystemDirectoryHandle instances so
// IndexedDB structured cloning, two-tab BroadcastChannel sync, reload restore,
// unmount, reconnect, forget, Phase 2 resultLocalSave, Study De-identify
// exclusion, ZARRo local OME-Zarr loading, OME-Zarr Converter mounted-folder
// targets, and DICOM View export wiring are verified end-to-end in Chromium.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium, expect as baseExpect } from '@playwright/test';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';

const siteDir = process.env.LOCAL_MOUNTS_SITE_DIR ?? join(repoRoot, 'dist');
const expect = baseExpect.configure({ timeout: 30000 });

// Minimal valid 3D NIfTI-1 (.nii) buffer (352-byte header + 8 float32 voxels).
function minimalNiftiBytes() {
  const buf = new ArrayBuffer(352 + 32);
  const view = new DataView(buf);
  view.setInt32(0, 348, true); // sizeof_hdr
  view.setInt16(40, 3, true); // dim[0] = 3
  view.setInt16(42, 2, true); // dim[1] = 2
  view.setInt16(44, 2, true); // dim[2] = 2
  view.setInt16(46, 2, true); // dim[3] = 2
  view.setInt16(70, 16, true); // datatype = FLOAT32
  view.setInt16(72, 32, true); // bitpix = 32
  view.setFloat32(76, 1, true); // pixdim[0]
  view.setFloat32(80, 1, true); // pixdim[1]
  view.setFloat32(84, 1, true); // pixdim[2]
  view.setFloat32(88, 1, true); // pixdim[3]
  view.setFloat32(108, 352, true); // vox_offset
  view.setFloat32(112, 1, true); // scl_slope
  view.setInt16(252, 1, true); // qform_code
  view.setInt16(254, 1, true); // sform_code
  view.setFloat32(280, 1, true); // srow_x[0]
  view.setFloat32(300, 1, true); // srow_y[1]
  view.setFloat32(320, 1, true); // srow_z[2]
  // magic "n+1\0"
  view.setUint8(344, 0x6e);
  view.setUint8(345, 0x2b);
  view.setUint8(346, 0x31);
  view.setUint8(347, 0x00);
  for (let i = 0; i < 8; i++) view.setFloat32(352 + i * 4, (i + 1) * 10, true);
  return [...new Uint8Array(buf)];
}

const site = await serveSite(siteDir);
const browser = await chromium.launch({
  headless: true,
  args: ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'],
});

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await context.route(/googletagmanager\.com|google-analytics\.com|analytics\.google\.com/,
    (route) => route.fulfill({ status: 200, body: '' }));

  // 1. Open niimath, seed a real cloneable OPFS directory, mount with Remember, browse, and open file.
  await page.goto(`${site.origin}/niimath/`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.nd-app-bar:visible')).toHaveCount(1);
  await expect(page.locator('.nd-app-bar').getByRole('button', { name: 'Folders', exact: true })).toBeVisible();

  // Verify 1241 px desktop bar never collapses into icon-only compact mode.
  await page.setViewportSize({ width: 1241, height: 800 });
  await page.waitForTimeout(150);
  const compactAt1241 = await page.locator('.nd-app-bar').evaluate((el) => el.classList.contains('nd-app-bar--compact'));
  assert.equal(compactAt1241, false, 'app bar must not collapse to icon-only compact mode at 1241 px');
  await page.setViewportSize({ width: 1280, height: 800 });

  const niftiBytes = minimalNiftiBytes();
  await page.evaluate(async (bytes) => {
    const opfs = await navigator.storage.getDirectory();
    const study = await opfs.getDirectoryHandle('study_bids', { create: true });
    const sub = await study.getDirectoryHandle('sub-01', { create: true });
    const anat = await sub.getDirectoryHandle('anat', { create: true });
    const fh = await anat.getFileHandle('scan.nii', { create: true });
    const w = await fh.createWritable();
    await w.write(new Uint8Array(bytes));
    await w.close();
    window.showDirectoryPicker = async () => study;
  }, niftiBytes);

  // Open Privacy and confirm Local folders statement appears.
  await page.locator('.nd-app-bar').getByRole('button', { name: 'Privacy', exact: true }).click();
  const privacyDialog = page.locator('dialog[open], .modal-overlay.active .modal, .nd-modal-overlay.active .nd-modal').last();
  await expect(privacyDialog).toContainText('Local folders');
  await page.keyboard.press('Escape');

  // Open Folders dialog via app bar; verify it is a body-level dialog.nd-dialog (NOT .nd-app-dialog).
  await page.locator('.nd-app-bar').getByRole('button', { name: 'Folders', exact: true }).click();
  const foldersDialog = page.locator('dialog#ndLocalFoldersDialog[open]');
  await expect(foldersDialog).toBeVisible();
  const dialogClasses = await foldersDialog.evaluate((el) => ({
    isBodyChild: el.parentElement === document.body,
    isNdDialog: el.classList.contains('nd-dialog'),
    isAppDialog: el.classList.contains('nd-app-dialog'),
  }));
  assert.deepEqual(dialogClasses, { isBodyChild: true, isNdDialog: true, isAppDialog: false });

  // Opt in to Remember, mount folder, navigate sub-01/anat, and open scan.nii.
  await foldersDialog.getByLabel('Remember on this site').check();
  await foldersDialog.getByRole('button', { name: 'Mount folder…' }).click();
  await expect(foldersDialog.locator('.nd-lm-mount-name')).toHaveText(['study_bids']);
  await foldersDialog.getByRole('button', { name: 'Browse folder sub-01' }).click();
  await foldersDialog.getByRole('button', { name: 'Browse folder anat' }).click();
  await expect(foldersDialog.locator('.nd-lm-file-name')).toHaveText(['scan.nii']);
  await foldersDialog.getByRole('button', { name: 'Open scan.nii' }).click();
  await expect(foldersDialog).toBeHidden();
  await expect(page.locator('#fileInfo')).toContainText('scan.nii');
  console.log('PASS niimath mount, browse & open');

  // 2. Two-tab BroadcastChannel sync + Phase 2 Save-to-local-folder on /n4/.
  const tabB = await context.newPage();
  tabB.on('pageerror', (error) => pageErrors.push(error.message));
  await tabB.goto(`${site.origin}/n4/`, { waitUntil: 'domcontentloaded' });
  await tabB.locator('.nd-app-bar').getByRole('button', { name: 'Folders', exact: true }).click();
  const n4Dialog = tabB.locator('dialog#ndLocalFoldersDialog[open]');
  await expect(n4Dialog).toBeVisible();
  await expect(n4Dialog.locator('.nd-lm-mount-name')).toHaveText(['study_bids']);
  await expect(n4Dialog.locator('.nd-lm-badge')).toHaveText(['Read-Only']);
  await tabB.keyboard.press('Escape');
  await expect(n4Dialog).toBeHidden();
  console.log('PASS cross-app IDB persistence (niimath -> n4)');

  // Exercise Phase 2 nd-result-list Save to local folder writing into OPFS via the mounted folder.
  const savedName = await tabB.evaluate(async () => {
    const list = document.querySelector('nd-result-list');
    if (!list) return null;
    list.render({
      corrected: {
        description: 'Bias-corrected scan',
        filename: 'corrected_output.nii.gz',
        file: new File(['n4-result-bytes'], 'corrected_output.nii.gz'),
      },
    });
    await list.actionsReady;
    const section = list.querySelector('.nd-result-local-save');
    if (!section) return null;
    section.open = true;
    section.querySelector('input[type="text"]').value = 'derivatives';
    section.querySelector('button').click();
    const opfs = await navigator.storage.getDirectory();
    const study = await opfs.getDirectoryHandle('study_bids');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const deriv = await study.getDirectoryHandle('derivatives');
        const fh = await deriv.getFileHandle('corrected_output.nii.gz');
        const text = await (await fh.getFile()).text();
        if (text === 'n4-result-bytes') return fh.name;
      } catch {
        // Wait for async save to finish.
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  });
  assert.equal(savedName, 'corrected_output.nii.gz', 'Phase 2 Save to local folder wrote real bytes to mounted OPFS subfolder');
  console.log('PASS Phase 2 resultLocalSave into mounted folder');

  // Unmount in Tab B -> reload Tab B -> verify it remains Unmounted (no silent auto-remount).
  await tabB.locator('.nd-app-bar').getByRole('button', { name: 'Folders', exact: true }).click();
  await expect(n4Dialog).toBeVisible();
  await n4Dialog.getByRole('button', { name: 'Unmount study_bids' }).click();
  await expect(n4Dialog.locator('.nd-lm-badge')).toHaveText(['Unmounted']);
  await tabB.reload({ waitUntil: 'domcontentloaded' });
  await tabB.locator('.nd-app-bar').getByRole('button', { name: 'Folders', exact: true }).click();
  const reloadedDialog = tabB.locator('dialog#ndLocalFoldersDialog[open]');
  await expect(reloadedDialog.locator('.nd-lm-badge')).toHaveText(['Unmounted']);

  // Reconnect in Tab B -> verify Tab A (already open on /niimath/) syncs Forget over BroadcastChannel.
  await reloadedDialog.getByRole('button', { name: 'Reconnect study_bids' }).click();
  await expect(reloadedDialog.locator('.nd-lm-badge')).toHaveText(['Read-Only']);
  await page.locator('.nd-app-bar').getByRole('button', { name: 'Folders', exact: true }).click();
  await expect(page.locator('dialog#ndLocalFoldersDialog[open] .nd-lm-mount-name')).toHaveText(['study_bids']);
  await reloadedDialog.getByRole('button', { name: 'Forget study_bids' }).click();
  await expect(reloadedDialog).toContainText('No folders mounted yet.');
  await expect(page.locator('dialog#ndLocalFoldersDialog[open]')).toContainText('No folders mounted yet.');
  await tabB.reload({ waitUntil: 'domcontentloaded' });
  await tabB.locator('.nd-app-bar').getByRole('button', { name: 'Folders', exact: true }).click();
  await expect(tabB.locator('dialog#ndLocalFoldersDialog[open]')).toContainText('No folders mounted yet.');
  await tabB.close();
  console.log('PASS unmount persistence, reconnect, forget & two-tab BroadcastChannel sync');

  // 3. Study De-identify strict exclusion: no Folders bar button, no Local folders… selector option, no Local folders privacy block.
  await page.goto(`${site.origin}/study-deidentify/`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.nd-app-bar:visible')).toHaveCount(1);
  await expect(page.locator('.nd-app-bar').getByRole('button', { name: 'Folders', exact: true })).toHaveCount(0);
  await expect(page.locator('select[data-neurodesk-example] option[data-action="local-folders"]')).toHaveCount(0);
  await page.locator('.nd-app-bar').getByRole('button', { name: 'Privacy', exact: true }).click();
  const sdPrivacy = page.locator('dialog[open]').last();
  await expect(sdPrivacy).not.toContainText('Local folders');
  await page.keyboard.press('Escape');
  console.log('PASS study-deidentify mount policy exclusion');

  // 4. ZARRo local OME-Zarr discovery, real volume load, URL isolation, and unmount invalidation.
  await page.goto(`${site.origin}/zarro/`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    const opfs = await navigator.storage.getDirectory();
    const root = await opfs.getDirectoryHandle('zarr_root', { create: true });
    const store = await root.getDirectoryHandle('sample.ome.zarr', { create: true });
    const writeFile = async (dir, name, data) => {
      const fh = await dir.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      await w.write(data);
      await w.close();
    };
    await writeFile(store, 'zarr.json', JSON.stringify({
      zarr_format: 3,
      node_type: 'group',
      attributes: {
        ome: {
          version: '0.5',
          multiscales: [{
            axes: [
              { name: 'z', type: 'space', unit: 'micrometer' },
              { name: 'y', type: 'space', unit: 'micrometer' },
              { name: 'x', type: 'space', unit: 'micrometer' },
            ],
            datasets: [{ path: '0', coordinateTransformations: [{ type: 'scale', scale: [1, 1, 1] }] }],
          }],
        },
      },
    }));
    const lvl0 = await store.getDirectoryHandle('0', { create: true });
    await writeFile(lvl0, 'zarr.json', JSON.stringify({
      zarr_format: 3,
      node_type: 'array',
      shape: [4, 4, 4],
      data_type: 'uint8',
      chunk_grid: { name: 'regular', configuration: { chunk_shape: [4, 4, 4] } },
      chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
      codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
      fill_value: 0,
    }));
    const cDir = await lvl0.getDirectoryHandle('c', { create: true });
    const c0 = await cDir.getDirectoryHandle('0', { create: true });
    const c00 = await c0.getDirectoryHandle('0', { create: true });
    const voxels = new Uint8Array(64);
    for (let i = 0; i < 64; i++) voxels[i] = (i * 4) & 0xff;
    await writeFile(c00, '0', voxels);
    window.showDirectoryPicker = async () => root;
  });
  await page.locator('#source').selectOption('local');
  await page.locator('#pickLocalZarr').click();
  await expect(page.locator('#localStoreSelect option')).toHaveText(['sample.ome.zarr']);
  await page.locator('#reload').click();
  await expect(page.locator('#status')).toContainText('sample.ome.zarr loaded · 4 × 4 × 4 uint8');
  const zarroUrl = page.url();
  assert.equal(zarroUrl.includes('local://'), false, 'local:// store id must never appear in URL');
  assert.equal(zarroUrl.includes('sample.ome.zarr'), false, 'local folder name must never appear in URL');

  // Unmounting the folder in the shared dialog clears ZARRo's stale volume list and disposes the loaded volume.
  await page.locator('.nd-app-bar').getByRole('button', { name: 'Folders', exact: true }).click();
  const zDialog = page.locator('dialog#ndLocalFoldersDialog[open]');
  await zDialog.getByRole('button', { name: 'Unmount zarr_root' }).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#localStoreSelect')).toBeDisabled();
  await expect(page.locator('#emptyState')).toBeVisible();
  await expect(page.locator('#status')).toContainText('Mount or scan a local OME-Zarr folder');
  console.log('PASS zarro local OME-Zarr discovery, real volume load, URL isolation & unmount cleanup');

  // 5. OME-Zarr Converter mounted-folder select & DICOM View local export wiring.
  await page.goto(`${site.origin}/omezarr-convert/`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    const opfs = await navigator.storage.getDirectory();
    const out = await opfs.getDirectoryHandle('zarr_exports', { create: true });
    window.__omezarrPickerCalls = 0;
    window.showDirectoryPicker = async () => {
      window.__omezarrPickerCalls += 1;
      return out;
    };
  });
  await page.locator('#advancedSettings > summary').click();
  await page.locator('#destination').selectOption('folder');
  await expect(page.locator('#mountedFolderField')).toBeVisible();
  await expect(page.locator('#mountedFolderSelect')).toHaveValue('');
  await expect(page.locator('#mountedFolderSelect option')).toHaveText(['Select a folder…', 'Choose folder…']);
  await page.locator('#mountedFolderSelect').selectOption('__pick__');
  await expect(page.locator('#mountedFolderSelect option:checked')).toHaveText('zarr_exports');
  assert.equal(await page.evaluate(() => window.__omezarrPickerCalls), 1);
  console.log('PASS omezarr-convert mounted-folder selector');

  await page.goto(`${site.origin}/dicomview/`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#saveFolderButton')).toHaveCount(1);
  await expect(page.locator('#seriesList .nd-result-local-save')).toHaveCount(0);
  console.log('PASS dicomview local export button & seriesList opt-out');

  assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);
  console.log('ALL local-mounts smoke checks passed.');
} finally {
  await browser.close();
  await site.close();
}
