import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

export const publicDentalApps = [
  'ceph-superimpose', 'root-resorption', 'prep-checker', 'tmj-space', 'periapical-cbct',
  'canal-tracer', 'dental-airway', 'third-molar', 'cbct-ios-fuse', 'cbct-ceph', 'ceph-3d', 'pa-ceph',
  'smile-design', 'cbct-qa', 'arch-analysis', 'occlusion-map', 'ios-superimpose', 'dental-film-ruler',
  'bitewing-overlap', 'bone-level', 'mandible-indices', 'canal-curvature',
];

export async function verifyPublicDental(page, example) {
  const picker = page.locator('select[data-neurodesk-example]');
  await expect(picker.locator('option').nth(1)).toHaveAttribute('value', example.id);
  await picker.selectOption(example.id);
  const publisher = example.files[0].publisher;
  const id = example.id;
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', {
    timeout: publisher ? 240000 : 90000,
  });
  if (id === 'totalseg-head-pa-drr') {
    expect(Number(await page.locator('#pixelsPerMm').inputValue())).toBeCloseTo(2, 5);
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
    await expect(page.locator('#calibrationMode')).toHaveValue(id === 'aariz-calibrated-ceph-rod' ? 'ruler' : 'none');
  }
  await page.locator('#runButton, #runBtn').click();
  const report = page
    .locator('#resultList [data-stage="provenance"] .nd-download-btn, #resultList .nd-volume-toggle:has-text("(JSON)") .nd-download-btn')
    .first();
  await expect(report).toBeVisible({ timeout: 120000 });
  const waiting = page.waitForEvent('download');
  await report.click();
  const download = await waiting;
  expect(download.suggestedFilename()).toMatch(/\.json$/);
  const text = await readFile(await download.path(), 'utf8');
  const record = JSON.parse(text);
  if (id === 'vishnani-laterals') {
    for (const file of example.files) expect(record.results[file.role].sha256).toBe(file.sha256);
    expect(record.calibration).toMatchObject({ calibrated: false, unit: 'px' });
    expect(record.results.registration.landmarksUsed).toEqual(['S', 'N', 'Se', 'AW']);
    expect(record.results.registration.rmsPx).toBeCloseTo(10.4116, 2);
    expect(record.warnings.join(' ')).toContain('estimates');
    return;
  }
  if (id === 'incisor-followup') {
    expect(record.provenance.baselineT1.sha256).toBe(example.files[0].sha256);
    expect(record.provenance.followupT2.sha256).toBe(example.files[1].sha256);
    expect(record.calibrated).toBe(false);
    expect(record.measuredCount).toBe(1);
    expect(record.teeth[0]).toMatchObject({ toothId: '21', shorteningMm: null });
    expect(record.teeth[0].shorteningPct).toBeCloseTo(20.91, 1);
    expect(record.summary.worstMalmgrenGrade).toBeNull();
    expect(record.warnings.join(' ')).toContain('Projection');
    return;
  }
  if (id === 'molar-preparation') {
    expect(record.inputs.preparation.sha256).toBe(example.files[0].sha256);
    expect(record.inputs.opposing).toBeNull();
    expect(record.parameters).toMatchObject(example.automation.parameters);
    expect(record.results.metrics.undercutAreaMm2).toBeCloseTo(0.67, 2);
    expect(record.results.clearance.evaluated).toBe(false);
    expect(record.results.warnings.join(' ')).toContain('bench specimen');
    return;
  }
  if (id === 'dentvoxel-joints') {
    expect(record.parameters.sha256).toBe(example.files[0].sha256);
    expect(record.calibration.dims).toEqual([220, 127, 50]);
    const spaces = [record.results.right, record.results.left].flatMap(side => Object.values(side.spaces));
    expect(spaces.filter(space => Number.isFinite(space.distanceMm))).toHaveLength(12);
    expect(spaces.every(space => space.zScore === null)).toBe(true);
    expect(record.results.left.pullinger.category).toBe('unavailable');
    return;
  }
  if (id === 'invaginatus-longitudinal') {
    expect(record.provenance.baselineT1.sha256).toBe(example.files[0].sha256);
    expect(record.provenance.followupT2.sha256).toBe(example.files[1].sha256);
    expect(record.baselineT1).toMatchObject({ voxelCount: 4039, volumeMm3: 109.05, seedOutsideRange: false });
    expect(record.followupT2).toMatchObject({ voxelCount: 453, volumeMm3: 12.23, seedOutsideRange: false });
    expect(record.longitudinalComparison.healingReductionPct).toBeCloseTo(88.8, 1);
    const pending = page.waitForEvent('download');
    await page.locator('#resultList [data-stage="mesh"] .nd-download-btn').click();
    const stl = await readFile(await (await pending).path());
    const triangles = stl.readUInt32LE(80);
    expect(triangles).toBeGreaterThan(0);
    expect(stl.length).toBe(84 + 50 * triangles);
    return;
  }
  if (id === 'totalseg-head-pa-drr') {
    expect(record.parameters.sha256).toBe(example.files[0].sha256);
    expect(record.parameters.scalePlane).toBeUndefined();
    expect(record.results.landmarkCount).toBe(19);
    expect(record.results.viewerLeftIsPatientRight).toBe(true);
    expect(record.results.measures.find(m => m.id === 'facial_width').value).toBeCloseTo(122, 1);
    expect(record.results.measures.find(m => m.id === 'mandibular_width').value).toBeCloseTo(80, 1);
    expect(record.warnings.join(' ')).toContain('estimates');
    return;
  }
  if (id === 'totalseg-head-ct' && record.inputs?.cbct) {
    expect(record.inputs.cbct.sha256).toBe(example.files[0].sha256);
    expect(record.results.provenanceStatus).toEqual({
      landmarkSource: 'example-estimated', placedCount: 20, frameEstablished: true,
    });
    expect(record.results.sagittal).toEqual({
      snaDeg: 77.61, snbDeg: 74.06, anbDeg: 3.55, snFhDeg: 5.63, fmaDeg: 36.87,
    });
    expect(record.results.bilateral.ramalHeight.rightMm).toBeCloseTo(67.68, 1);
    return;
  }
  if (id === 'paired-lower-arch') {
    expect(record.app.id).toBe('cbct-ios-fuse');
    for (const file of example.files) expect(record.provenance[file.role].sha256).toBe(file.sha256);
    expect(record.options.effectiveMode).toBe('fiducial-plus-icp');
    expect(record.icp.converged).toBe(true);
    expect(record.surfaceDiscrepancy.sampleCount).toBeGreaterThan(4000);
    expect(record.surfaceDiscrepancy.rmsMm).toBeCloseTo(0.862, 2);
    return;
  }
  if (id === 'totalseg-head-ct' && record.app === 'cbct-ceph') {
    expect(record.input.name).toBe(example.files[0].name);
    expect(record.input.sha256).toBe(example.files[0].sha256);
    expect(record.input.dims).toEqual([116, 156, 177]);
    expect(record.results.geometry).toBe('perspective');
    expect(record.results.magnificationFactor).toBeCloseTo(1.0997, 3);
    return;
  }
  if (id === 'dentvoxel-canal') {
    expect(record.app).toBe('canal-tracer');
    expect(record.summary.side).toBe('left');
    expect(record.summary.sampleCount).toBe(69);
    expect(record.summary.lengthMm).toBeCloseTo(67.77, 1);
    expect(record.summary.rootApex.wallClearanceMm).toBeCloseTo(7.61, 1);
    await page.locator('#side').selectOption('right');
    await expect(page.locator('#runButton')).toBeDisabled();
    return;
  }
  if (id === 'dentvoxel-sinus') {
    expect(record.app).toBe('dental-airway');
    expect(record.results.mode).toBe('sinus');
    expect(record.results.metrics.voxelCount).toBe(217491);
    expect(record.results.leakGuard.passed).toBe(true);
    return;
  }
  if (id === 'dentvoxel-molars') {
    expect(record.app).toBe('third-molar');
    expect(record.results.toothFdi).toBe('38');
    expect(record.results.winter.angleDeg).toBeCloseTo(94.78, 1);
    await page.locator('#toothFdi').selectOption('48');
    await expect(page.locator('#landmarkStatus')).toHaveText('0 / 9 landmarks · 0 canal pts');
    return;
  }
  if (id === 'frontal-smile-portrait') {
    expect(record.provenance.photo.sha256).toBe(example.files[0].sha256);
    expect(record.placedCount).toBe(20);
    expect(record.calibrated).toBe(false);
    expect(record.mmPerPx).toBeNull();
    expect(record.cant.commissureCantDeg).toBeCloseTo(2.54, 1);
    expect(record.midline.shiftMm).toBeNull();
    expect(record.proportions.centralWhRatioPct).toBeCloseTo(74.5, 1);
    await page.locator('#clearLandmarksBtn').click();
    await expect(page.locator('#resultList .nd-download-btn')).toHaveCount(0);
    return;
  }
  if (id === 'pylinac-catphan604') {
    checkCatphanReport(record);
    expect(record.provenance.phantom.sha256).toBe(example.files[0].sha256);
    await expect(page.locator('#reportView')).not.toContainText('null');
    const csv = page.waitForEvent('download');
    await page.locator('#resultList [data-stage="metrics"] .nd-download-btn').click();
    const metrics = await readFile(await (await csv).path(), 'utf8');
    expect(metrics).toContain('uniformity,noise_sd_hu,17.7,HU');
    expect(metrics).toContain('hu_linearity,r_squared,0.99798,R^2');
    expect(metrics).toContain('spatial_resolution,mtf50,0.441,lp/mm');
    expect(metrics).toContain('cnr,teflon_cnr,44.93,ratio');
    return;
  }
  if (id === 'aariz-calibrated-ceph-rod') {
    expect(record.input.name).toBe(example.files[0].name);
    expect(record.calibration.kind).toBe('ruler');
    expect(record.calibration.pixelsPerMm).toBeCloseTo(5.531, 2);
    expect(record.results.segments.p1p2.mm).toBeCloseTo(68.15, 1);
    expect(record.results.segments.p2p3.mm).toBeCloseTo(53.97, 1);
    expect(record.results.anglesDeg.p1p2p3).toBeCloseTo(83.28, 1);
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

// Reference values from the HU-calibrated Varian OBI CatPhan 604 acquisition (pylinac MIT demo).
export function checkCatphanReport(record) {
  expect(record.intensityUnit).toBe('HU');
  expect(record.geometry).toBeNull();
  expect(record.mtf.mtf50LpMm).toBeCloseTo(0.441, 2);
  expect(record.mtf.mtf10LpMm).toBeCloseTo(0.772, 2);
  expect(record.contrast.linearity.rSquared).toBeCloseTo(0.99798, 4);
  expect(record.uniformity).toMatchObject({ centerMeanHu: -0.7, cuppingHu: -0.4, noiseSdHu: 17.7 });
  expect(record.contrast.inserts.map(i => [i.name, i.voxelCount, i.meanHu, i.sdHu, i.cnr])).toEqual([
    ['Air', 447, -985.2, 13.7, 62.24],
    ['PMP', 447, -195.4, 16.4, 13.4],
    ['LDPE', 432, -104.3, 19.6, 7.62],
    ['Polystyrene', 435, -48.2, 16.8, 5.11],
    ['Acrylic', 438, 104.1, 17.1, 3.27],
    ['Bone20', 447, 264.2, 19.5, 11.31],
    ['Delrin', 435, 344.1, 20.1, 15.16],
    ['Bone50', 453, 778.2, 21, 36.39],
    ['Teflon', 444, 955.4, 21.2, 44.93],
  ]);
}
