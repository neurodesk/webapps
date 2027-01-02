import { deflateRawSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';
import { dicomFile, dicomSeries, explicit, item, uint16, undefinedSequence } from '../../../test-utils/dicom-fixture.mjs';

test.describe('DICOM Validator workflow', () => {
  test('opens straight into workspace, validates real XA60 example with exact parity, filters findings, keeps keyboard focus, and exports reports', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto('/');
    await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
    await expect(page.locator('#runButton')).toBeDisabled();
    await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);

    // Select pinned real-data Siemens XA60 Enhanced MR example
    await selectExample(page, 'xa60-enhanced-mr-study');
    await expect(page.locator('#fileInfo')).toContainText('6 files', { timeout: 60000 });
    await expect(page.locator('#runButton')).toBeEnabled();

    // Must not auto-run on example selection
    await expect(page.locator('#complianceReport')).toBeHidden();
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Validated 6 files: 56 errors', { timeout: 60000 });
    await expect(page.locator('#complianceReport')).toBeVisible();
    await expect(page.locator('#reportSummaryNote')).toContainText('Enhanced MR Image IOD');
    await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);

    // Pressing Enter on a series item keeps keyboard focus on that button (M7)
    const secondSeriesBtn = page.locator('.dv-series-item').nth(1);
    await secondSeriesBtn.focus();
    await page.keyboard.press('Enter');
    await expect(secondSeriesBtn).toBeFocused();
    await expect(secondSeriesBtn).toHaveAttribute('aria-pressed', 'true');

    // Filter findings by search query
    await page.locator('#findingSearch').fill('MR Modifier');
    await expect(page.locator('#findingsBody')).toContainText('(5200,9229) / (0018,9115) / (0018,9168)');
    await page.locator('#findingSearch').fill('');
    await page.locator('#fileFilter').selectOption('');

    // Switch to Modules & IOD view
    await page.locator('.nd-view-tab[data-view="modules"]').click();
    await expect(page.locator('#modulesReport')).toBeVisible();
    await expect(page.locator('#iodSummaryCards')).toContainText('1.2.840.10008.5.1.4.1.1.4.1');
    await expect(page.locator('#modulesBody')).toContainText('Enhanced MR Image');

    // Switch to Image preview view (XA60 uses JPEG Lossless 1.2.840.10008.1.2.4.70 — notice explains clearly)
    await page.locator('.nd-view-tab[data-view="preview"]').click();
    await expect(page.locator('#viewerNotice')).toBeVisible();
    await expect(page.locator('#viewerNotice')).toContainText('1.2.840.10008.1.2.4.70');

    // Download JSON and CSV reports from Output section
    await page.locator('.nd-view-tab[data-view="report"]').click();
    const [jsonDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#resultList .nd-volume-toggle[data-stage="report"] .nd-download-btn').click(),
    ]);
    expect(jsonDownload.suggestedFilename()).toBe('dicom-validation-report.json');

    const [csvDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#resultList .nd-volume-toggle[data-stage="findings"] .nd-download-btn').click(),
    ]);
    expect(csvDownload.suggestedFilename()).toBe('dicom-validation-findings.csv');

    expect(errors).toEqual([]);
  });

  test('renders uncompressed DICOM preview, handles failure/retry, distinguishes duplicate filenames across folders, and never claims invalid files conform', async ({ page }) => {
    await page.goto('/');

    // Simulate transient network failure on first example fetch, then allow retry to succeed
    let failedOnce = false;
    await page.route('**/s02_scout_0001.dcm', async (route) => {
      if (!failedOnce) {
        failedOnce = true;
        await route.fulfill({ status: 503, body: 'Service Unavailable' });
        return;
      }
      await route.continue();
    });

    await page.locator('select[data-neurodesk-example]').selectOption('xa60-enhanced-mr-study');
    await expect(page.locator('#statusText')).toContainText(/failed|error|503|unavailable/i, { timeout: 30000 });

    // Retry should succeed
    await selectExample(page, 'xa60-enhanced-mr-study');
    await expect(page.locator('#fileInfo')).toContainText('6 files', { timeout: 60000 });
    await expect(page.locator('#runButton')).toBeEnabled();

    // Upload uncompressed MR DICOM slices and verify canvas pixel preview renders
    const slices = dicomSeries({ series: 1, slices: 2 });
    await page.locator('#dicomInput').setInputFiles(slices);
    await expect(page.locator('#fileInfo')).toContainText('2 files');
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Validated 2 files');
    await page.locator('.nd-view-tab[data-view="preview"]').click();
    await expect(page.locator('#gl1')).toBeVisible();
    await expect(page.locator('#location')).toContainText('16×16');
    const dims = await page.locator('#gl1').evaluate((canvas) => ({ w: canvas.width, h: canvas.height }));
    expect(dims.w).toBe(16);
    expect(dims.h).toBe(16);

    // Dropped folder with identical basenames in different subdirectories stays distinct (H3)
    const sliceA = slices[0].buffer.toString('base64');
    const sliceB = slices[1].buffer.toString('base64');
    await page.evaluate(([a, b]) => {
      const toBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      const fe = (name, data) => ({
        isFile: true,
        isDirectory: false,
        name,
        file: (cb) => cb(new File([toBytes(data)], name)),
      });
      const dir = (name, kids) => ({
        isFile: false,
        isDirectory: true,
        name,
        createReader() {
          let done = false;
          return { readEntries: (cb) => cb(done ? [] : ((done = true), kids)) };
        },
      });
      const root = dir('study', [dir('series_a', [fe('IM0001', a)]), dir('series_b', [fe('IM0001', b)])]);
      const evt = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(evt, 'dataTransfer', {
        value: {
          types: ['Files'],
          files: [],
          items: [{ kind: 'file', webkitGetAsEntry: () => root, getAsFile: () => null }],
        },
      });
      document.querySelector('#dropZone').dispatchEvent(evt);
    }, [sliceA, sliceB]);
    await expect(page.locator('#fileInfo')).toContainText('2 files');
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Validated 2 files');
    await page.locator('.nd-view-tab[data-view="modules"]').click();
    const optTexts = await page.locator('#moduleFileSelect option').allTextContents();
    expect(optTexts.some((t) => t.includes('series_a/IM0001'))).toBe(true);
    expect(optTexts.some((t) => t.includes('series_b/IM0001'))).toBe(true);

    // Invalid non-DICOM upload must report "(1 invalid)" and NEVER say "conform" under Warnings filter (H2)
    await page.locator('#dicomInput').setInputFiles({
      name: 'not-dicom.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('NOT_A_DICOM_FILE'),
    });
    await expect(page.locator('#fileInfo')).toContainText('1 file');
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('1 invalid');
    await expect(page.locator('#complianceReport')).toBeVisible();
    await expect(page.locator('#findingsBody')).toContainText('DICOM File Meta Information');
    await page.locator('#severityFilter').selectOption('warning');
    await expect(page.locator('#findingsBody')).not.toContainText('conform');
    await expect(page.locator('#findingsBody')).toContainText('No findings match the current filters.');
  });

  test('validates and previews deflated DICOM with trailing padding, prevents async preview races, packs 1-bit multi-frame pixels contiguously, and notes skipped zero-byte files', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto('/');

    // 1. Deflated Explicit VR LE with 2 trailing 0x00 padding bytes validates and renders preview in Chromium
    const slices = dicomSeries({ series: 1, slices: 1 });
    const rawSlice = slices[0].buffer;
    const scBody = Buffer.concat([
      explicit(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.7'),
      explicit(0x0008, 0x0018, 'UI', '1.2.826.0.1.3680043.10.543.99.1'),
      explicit(0x0008, 0x0060, 'CS', 'OT'),
      explicit(0x0028, 0x0002, 'US', uint16(1)),
      explicit(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
      explicit(0x0028, 0x0010, 'US', uint16(16)),
      explicit(0x0028, 0x0011, 'US', uint16(16)),
      explicit(0x0028, 0x0100, 'US', uint16(8)),
      explicit(0x0028, 0x0101, 'US', uint16(8)),
      explicit(0x0028, 0x0102, 'US', uint16(7)),
      explicit(0x0028, 0x0103, 'US', uint16(0)),
      explicit(0x7fe0, 0x0010, 'OB', Buffer.alloc(16 * 16, 128)),
    ]);
    const deflatedBody = deflateRawSync(scBody);
    const meta = Buffer.concat([
      Buffer.alloc(128),
      Buffer.from('DICM'),
      explicit(0x0002, 0x0010, 'UI', '1.2.840.10008.1.2.1.99'),
    ]);
    const paddedDeflated = Buffer.concat([meta, deflatedBody, Buffer.from([0x00, 0x00])]);
    const truncatedDeflated = Buffer.concat([meta, deflatedBody.subarray(0, deflatedBody.length - 12)]);

    await page.locator('#dicomInput').setInputFiles({
      name: 'deflated_pad2.dcm',
      mimeType: 'application/dicom',
      buffer: paddedDeflated,
    });
    await expect(page.locator('#runButton')).toBeEnabled();
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Validated 1 file:');
    await expect(page.locator('#statusText')).not.toContainText('invalid');
    await page.locator('.nd-view-tab[data-view="preview"]').click();
    await expect(page.locator('#gl1')).toBeVisible();
    await expect(page.locator('#location')).toContainText('16×16');
    expect(await page.locator('#gl1').evaluate((c) => [c.width, c.height])).toEqual([16, 16]);

    // Truncated deflated stream is rejected as invalid
    await page.locator('#dicomInput').setInputFiles({
      name: 'deflated_trunc.dcm',
      mimeType: 'application/dicom',
      buffer: truncatedDeflated,
    });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('1 invalid');

    // 2. Async preview race: slow createImageBitmap for JPEG must NOT overwrite canvas after switching to 16x16 MR
    const jpegBytes = Buffer.from(
      await page.evaluate(async () => {
        const c = new OffscreenCanvas(64, 64);
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#ff0000';
        ctx.fillRect(0, 0, 64, 64);
        const u = new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality: 0.8 })).arrayBuffer());
        let s = '';
        for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
        return btoa(s);
      }),
      'base64',
    );
    const encapPx = Buffer.concat([
      Buffer.from([0xe0, 0x7f, 0x10, 0x00, 0x4f, 0x42, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff]),
      undefinedSequence([
        item(Buffer.alloc(0), false),
        item(jpegBytes.length % 2 ? Buffer.concat([jpegBytes, Buffer.alloc(1)]) : jpegBytes, false),
      ]),
    ]);
    const jpegDcm = dicomFile('1.2.840.10008.1.2.4.50', [
      explicit(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.7'),
      explicit(0x0028, 0x0002, 'US', uint16(3)),
      explicit(0x0028, 0x0004, 'CS', 'YBR_FULL_422'),
      explicit(0x0028, 0x0010, 'US', uint16(64)),
      explicit(0x0028, 0x0011, 'US', uint16(64)),
      explicit(0x0028, 0x0100, 'US', uint16(8)),
      explicit(0x0028, 0x0101, 'US', uint16(8)),
      explicit(0x0028, 0x0102, 'US', uint16(7)),
      explicit(0x0028, 0x0103, 'US', uint16(0)),
      encapPx,
    ]);

    await page.evaluate(() => {
      const orig = window.createImageBitmap.bind(window);
      window.createImageBitmap = async (...args) => {
        await new Promise((r) => setTimeout(r, 250));
        return orig(...args);
      };
    });

    await page.locator('#dicomInput').setInputFiles([
      { name: 'slow_jpeg.dcm', mimeType: 'application/dicom', buffer: jpegDcm },
      { name: 'fast_mr.dcm', mimeType: 'application/dicom', buffer: rawSlice },
    ]);
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Validated 2 files');
    await page.locator('.nd-view-tab[data-view="preview"]').click();
    // Immediately switch to fast_mr.dcm while slow_jpeg.dcm createImageBitmap is still pending
    await page.waitForTimeout(30);
    await page.locator('#moduleFileSelect').evaluate((sel) => {
      sel.selectedIndex = 1;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForTimeout(400);
    await expect(page.locator('#location')).toContainText('16×16');
    expect(await page.locator('#gl1').evaluate((c) => [c.width, c.height])).toEqual([16, 16]);

    // 3. 1-bit 3x3 2-frame contiguous bit-packing: frame 1 all 0, frame 2 all 255
    const segDcm = dicomFile('1.2.840.10008.1.2.1', [
      explicit(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.7'),
      explicit(0x0028, 0x0002, 'US', uint16(1)),
      explicit(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
      explicit(0x0028, 0x0008, 'IS', '2'),
      explicit(0x0028, 0x0010, 'US', uint16(3)),
      explicit(0x0028, 0x0011, 'US', uint16(3)),
      explicit(0x0028, 0x0100, 'US', uint16(1)),
      explicit(0x0028, 0x0101, 'US', uint16(1)),
      explicit(0x0028, 0x0102, 'US', uint16(0)),
      explicit(0x0028, 0x0103, 'US', uint16(0)),
      explicit(0x7fe0, 0x0010, 'OB', Buffer.from([0x00, 0xfe, 0x03, 0x00])),
    ]);
    await page.locator('#dicomInput').setInputFiles({
      name: 'seg_1bit.dcm',
      mimeType: 'application/dicom',
      buffer: segDcm,
    });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Validated 1 file');
    await page.locator('.nd-view-tab[data-view="preview"]').click();
    await expect(page.locator('#gl1')).toBeVisible();
    await expect(page.locator('#location')).toContainText('3×3 · frame 1/2');
    const getRedChannel = () =>
      page.locator('#gl1').evaluate((c) => [...c.getContext('2d').getImageData(0, 0, 3, 3).data].filter((_, i) => i % 4 === 0));
    expect(await getRedChannel()).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    await page.locator('#frameSlider').evaluate((el) => {
      el.value = '1';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect(page.locator('#location')).toContainText('3×3 · frame 2/2');
    expect(await getRedChannel()).toEqual([255, 255, 255, 255, 255, 255, 255, 255, 255]);

    // 4. Zero-byte file alongside valid DICOM reports skipped empty file notice
    await page.locator('#dicomInput').setInputFiles([
      { name: 'valid.dcm', mimeType: 'application/dicom', buffer: rawSlice },
      { name: 'empty.dcm', mimeType: 'application/dicom', buffer: Buffer.alloc(0) },
    ]);
    await expect(page.locator('#fileInfo')).toContainText('1 empty file skipped');
    await expect(page.locator('#statusText')).toContainText('1 empty file skipped');

    expect(errors).toEqual([]);
  });
});
