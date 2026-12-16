import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

export const publicDentalApps = [
  'canal-tracer', 'dental-airway', 'third-molar', 'cbct-ios-fuse', 'cbct-ceph', 'ceph-3d', 'pa-ceph',
  'smile-design', 'cbct-qa', 'arch-analysis', 'occlusion-map', 'ios-superimpose', 'dental-film-ruler',
  'bitewing-overlap', 'bone-level', 'mandible-indices', 'canal-curvature',
];

export async function verifyPublicDental(page, example) {
  const picker = page.locator('select[data-neurodesk-example]');
  await expect(picker.locator('option').nth(1)).toHaveAttribute('value', example.id);
  await picker.selectOption(example.id);
  const publisher = example.files[0].publisher;
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', {
    timeout: publisher ? 240000 : 90000,
  });
  if (publisher === 'pa-ceph') {
    expect(Number(await page.locator('#pixelsPerMm').inputValue())).toBeCloseTo(8.000169, 5);
    // A valid report and a few coloured landmarks can still conceal a blank radiograph.
    const grayCoverage = await page.locator('#canvas').evaluate(canvas => {
      const { width, height } = canvas;
      const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
      let illuminated = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i];
        if (r > 40 && r === pixels[i + 1] && r === pixels[i + 2]) illuminated++;
      }
      return illuminated / (width * height);
    });
    expect(grayCoverage).toBeGreaterThan(0.04);
  } else if (await page.locator('#pixelsPerMm').count()) {
    expect(Number(await page.locator('#pixelsPerMm').inputValue())).toBe(0);
  }
  if (await page.locator('#manualPixelsPerMm').count()) {
    await expect(page.locator('#calibrationMode')).toHaveValue('none');
  }
  await page.locator('#runButton, #runBtn').click();
  const report = publisher
    ? page.locator('#resultList .nd-volume-toggle:has-text("(JSON)") .nd-download-btn')
    : page.locator('#resultList [data-stage="provenance"] .nd-download-btn');
  await expect(report).toBeVisible({ timeout: 120000 });
  const waiting = page.waitForEvent('download');
  await report.click();
  const download = await waiting;
  expect(download.suggestedFilename()).toMatch(/\.json$/);
  const text = await readFile(await download.path(), 'utf8');
  const record = JSON.parse(text);
  if (publisher === 'pa-ceph') {
    expect(record.parameters.sha256).toBe(example.files[0].sha256);
    expect(record.results.landmarkCount).toBe(6);
    expect(record.results.viewerLeftIsPatientRight).toBe(true);
    const width = record.results.measures.find(m => m.id === 'facial_width');
    expect(width.value).toBeCloseTo(Math.hypot(961, 7) / 8.00016884, 2);
    expect(record.results.measures.find(m => m.id === 'mandibular_width').status).toBe('missing-landmarks');
    expect(record.warnings.join(' ')).toContain('scanner isocenter');
    return;
  }
  if (publisher === 'ceph-3d') {
    expect(record.inputs.cbct.sha256).toBe(example.files[0].sha256);
    expect(record.results.provenanceStatus).toEqual({
      landmarkSource: 'example-estimated', placedCount: 6, frameEstablished: true,
    });
    expect(record.results.sagittal).toEqual({
      snaDeg: null, snbDeg: null, anbDeg: null, snFhDeg: 14.74, fmaDeg: null,
    });
    expect(record.results.bilateral.ramalHeight.rightMm).toBeNull();
    return;
  }
  if (publisher === 'cbct-ios-fuse') {
    expect(record.app.id).toBe(publisher);
    for (const file of example.files) expect(record.provenance[file.role].sha256).toBe(file.sha256);
    expect(record.options.effectiveMode).toBe('fiducial-plus-icp');
    expect(record.icp.converged).toBe(true);
    expect(record.surfaceDiscrepancy.sampleCount).toBeGreaterThan(4000);
    expect(record.surfaceDiscrepancy.rmsMm).toBeCloseTo(0.844, 2);
    return;
  }
  if (publisher) {
    expect(record.app).toBe(publisher);
    expect(record.input.name).toBe(example.files[0].name);
    if (publisher === 'cbct-ceph') {
      expect(record.input.sha256).toBe(example.files[0].sha256);
      expect(record.input.dims).toEqual([115, 170, 140]);
      expect(record.input.quantity).toBe('bone fraction per mille');
      expect(record.results.geometry).toBe('orthogonal');
      expect(record.results.magnificationFactor).toBe(1);
    } else if (publisher === 'canal-tracer') {
      expect(record.summary.side).toBe('left');
      expect(record.summary.sampleCount).toBe(69);
      expect(record.summary.lengthMm).toBeCloseTo(67.68, 1);
      await page.locator('#side').selectOption('right');
      await expect(page.locator('#runButton')).toBeDisabled();
    } else if (publisher === 'dental-airway') {
      expect(record.results.mode).toBe('sinus');
      expect(record.results.metrics.voxelCount).toBe(217491);
      expect(record.results.leakGuard.passed).toBe(true);
    } else {
      expect(record.results.toothFdi).toBe('38');
      expect(record.results.winter.angleDeg).toBeCloseTo(94.78, 1);
      await page.locator('#toothFdi').selectOption('48');
      await expect(page.locator('#landmarkStatus')).toHaveText('0 / 9 landmarks · 0 canal pts');
    }
    return;
  }
  if (example.id === 'adult-teeth') {
    expect(record.provenance.photo.sha256).toBe(example.files[0].sha256);
    expect(record.placedCount).toBe(13);
    expect(record.calibrated).toBe(false);
    expect(record.mmPerPx).toBeNull();
    expect(record.cant.commissureCantDeg).toBeNull();
    expect(record.midline.shiftMm).toBeNull();
    expect(record.proportions.centralWhRatioPct).toBe(97.05);
    await page.locator('#clearLandmarksBtn').click();
    await expect(page.locator('#resultList .nd-download-btn')).toHaveCount(0);
    return;
  }
  if (example.id === 'radrepro-catphan') {
    checkCatphanReport(record);
    expect(record.provenance.phantom.sha256).toBe(example.files[0].sha256);
    await expect(page.locator('#reportView')).not.toContainText('null');
    const csv = page.waitForEvent('download');
    await page.locator('#resultList [data-stage="metrics"] .nd-download-btn').click();
    const metrics = await readFile(await (await csv).path(), 'utf8');
    expect(metrics).toContain('uniformity,noise_sd,17.3,stored units');
    expect(metrics).toContain('cnr,teflon_cnr,19.51,ratio');
    expect(metrics).not.toMatch(/_hu|,HU|linearity|geometry|spatial_resolution/);
    return;
  }
  for (const { role, name, sha256 } of example.files) {
    if (example.files.length > 1) expect(record.inputs[role]).toEqual({ name, sha256 });
    else expect(record.input.name).toBe(name);
  }
  expect(text).not.toMatch(/synthetic-.*\.(png|stl)/i);
}

// Exercise the same selection and exports as an uploaded case. Initial guides
// are for UI testing and cannot serve as reference anatomical measurements.
export function publicDentalTest(examples) {
  const example = examples.find(item => !item.id.startsWith('synthetic-'));
  test('public dental example loads first and exports a report without phantom calibration', async ({ page }) => {
    test.setTimeout(example.files[0].publisher ? 390000 : 240000);
    await page.goto('./');
    await verifyPublicDental(page, example);
  });
}

// Independent NumPy reference, based on the published Linac B masks.
export function checkCatphanReport(record) {
  expect(record.intensityUnit).toBe('stored units');
  expect(record.geometry).toBeNull();
  expect(record.mtf).toBeNull();
  expect(record.contrast.linearity).toBeNull();
  expect(record.uniformity).toMatchObject({ centerMean: -100.5, cupping: -35.5, noiseSd: 17.3 });
  expect(record.contrast.inserts.map(i => [i.name, i.voxelCount, i.mean, i.sd, i.cnr])).toEqual([
    ['Air', 84, -630.2, 13.7, 29.78],
    ['Air2', 96, -656.5, 15, 30.24],
    ['Delrin', 96, -63.9, 16.9, 6.66],
    ['LDPE', 96, -252.2, 14.8, 4.8],
    ['PMP', 84, -251.2, 16.9, 4.45],
    ['Polystyrene', 96, -233, 12.3, 3.89],
    ['Teflon', 81, 177.4, 19.4, 19.51],
  ]);
}
