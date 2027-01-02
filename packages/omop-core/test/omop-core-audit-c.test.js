import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { findCanvasHit, getCanvasHitRegions } from '@neurodesk/webapp-components/canvas';
import { drawOmopChart } from '../src/charts.js';
import { loadOmopFiles } from '../src/loader.js';
import { defaultPreview } from '../src/worker.js';
import { loadAresBundle, runAresExplorer } from '../src/ares-explorer.js';
import { loadSyntheticPairBundle } from '../src/synthetic-eval.js';
import { previewStrategusBundle } from '../src/strategus-studio.js';

function makeMockCanvas(cssWidth = 800, cssHeight = 320) {
  const texts = [];
  const rects = [];
  const strokeRects = [];
  const translates = [];
  const charWidth = 6.5;
  const ctx = {
    font: '12px sans-serif',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    textAlign: 'left',
    setTransform() {},
    save() {},
    restore() {},
    setLineDash() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    fill() {},
    stroke() {},
    rotate() {},
    translate(x, y) {
      translates.push({ x, y });
    },
    fillRect(x, y, w, h) {
      rects.push({ x, y, w, h });
    },
    strokeRect(x, y, w, h) {
      strokeRects.push({ x, y, w, h });
    },
    measureText(text) {
      return { width: String(text ?? '').length * charWidth };
    },
    fillText(text, x, y) {
      texts.push({ text: String(text ?? ''), x, y, align: this.textAlign, font: this.font });
    },
  };
  const canvas = {
    width: cssWidth,
    height: cssHeight,
    style: {},
    ownerDocument: null,
    getBoundingClientRect: () => ({ width: cssWidth, height: cssHeight }),
    getContext: () => ctx,
  };
  return { canvas, texts, rects, strokeRects, translates, charWidth };
}

function makeFile(name, text) {
  const bytes = strToU8(text);
  return {
    name,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function makeZipFile(name, entries) {
  const mapped = {};
  for (const [k, v] of Object.entries(entries)) {
    mapped[k] = typeof v === 'string' ? strToU8(v) : v;
  }
  const bytes = zipSync(mapped, { level: 1 });
  return {
    name,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

test('drawOmopChart registers hit regions across all 6 chart kinds so hover and keyboard inspection work', () => {
  const specs = [
    {
      kind: 'hbar',
      title: 'Drug doses',
      items: [
        { label: 'Acetaminophen', value: 75, displayValue: '75 pts (med 1,000 mg)' },
        { label: 'Ibuprofen', value: 40, displayValue: '40 pts (med 400 mg)' },
      ],
    },
    {
      kind: 'love',
      title: 'Covariate balance',
      items: [
        { label: 'Prior gastrointestinal hemorrhage diagnosis (365d)', smd: 0.24, afterSmd: 0.03 },
        { label: 'Prior osteoarthritis diagnosis (365d)', smd: -0.18, afterSmd: -0.02 },
      ],
    },
    {
      kind: 'timeline',
      title: 'Patient timeline',
      tracks: ['Condition', 'Drug'],
      points: [
        { track: 'Condition', day: -30, endDay: -30, label: 'Day -30: Osteoarthritis' },
        { track: 'Drug', day: 0, endDay: 90, label: 'Day 0: celecoxib (90d)' },
      ],
    },
    {
      kind: 'forest',
      title: 'Meta-analysis',
      items: [
        { label: 'Optum Claims Site A', estimate: 0.82, lower: 0.71, upper: 0.95 },
        { label: 'Pooled Random Effects', estimate: 0.86, lower: 0.74, upper: 1.01, summary: true },
      ],
    },
    {
      kind: 'step',
      title: 'Cumulative incidence',
      series: [
        { label: 'Target', points: [{ t: 0, y: 0, atRisk: 100 }, { t: 90, y: 0.05, atRisk: 92 }, { t: 180, y: 0.11, atRisk: 80 }] },
        { label: 'Comparator', points: [{ t: 0, y: 0, atRisk: 100 }, { t: 90, y: 0.08, atRisk: 88 }, { t: 180, y: 0.16, atRisk: 71 }] },
      ],
    },
    {
      kind: 'roc_cal',
      title: 'PLP Discrimination & Calibration',
      rocPoints: [{ fpr: 0, tpr: 0 }, { fpr: 0.2, tpr: 0.72 }, { fpr: 1, tpr: 1 }],
      calibrationPoints: [
        { label: 'Decile 1', predPct: 5, obsPct: 4.5 },
        { label: 'Decile 10', predPct: 42, obsPct: 40.8 },
      ],
    },
  ];

  for (const plot of specs) {
    const { canvas } = makeMockCanvas(820, 340);
    drawOmopChart(canvas, plot);
    const meta = getCanvasHitRegions(canvas);
    assert.ok(meta, `${plot.kind} must register canvas hit regions`);
    assert.ok(Array.isArray(meta.regions) && meta.regions.length >= 2, `${plot.kind} must store a non-empty regions array`);
    assert.ok(meta.width >= 320 && meta.height >= 220, `${plot.kind} must store logical CSS canvas dimensions`);
    const first = meta.regions[0];
    const probeX = first.kind === 'rect' ? first.x + first.w / 2 : first.x;
    const probeY = first.kind === 'rect' ? first.y + first.h / 2 : first.y;
    const hit = findCanvasHit(canvas, probeX, probeY);
    assert.ok(hit && hit.label === first.label, `${plot.kind} hit lookup must resolve registered region "${first.label}"`);
  }
});

test('drawHbar renders displayValue without right clipping, avoids 26-char label collisions, and drawRocCalibration preserves panel gap', () => {
  const { canvas, texts, charWidth } = makeMockCanvas(840, 320);
  const items = [
    { label: 'celecoxib → Acetaminophen → Diclofenac', value: 120, displayValue: '120 pts (med 1,000 mL)' },
    { label: 'celecoxib → Acetaminophen → Ibuprofen', value: 85, displayValue: '3.83 / 1k PY' },
    { label: 'Emergency Room and Inpatient Visit', value: 60, displayValue: '60 (22.6%)' },
  ];
  drawOmopChart(canvas, { kind: 'hbar', title: 'Treatment pathways', items });

  const rightAlignedLabels = texts.filter(t => t.align === 'right').map(t => t.text);
  assert.equal(new Set(rightAlignedLabels).size, 3, 'Distinct pathway labels > 26 chars must not collide after truncation');
  assert.ok(rightAlignedLabels.includes('celecoxib → Acetaminophen → Diclofenac'));
  assert.ok(rightAlignedLabels.includes('celecoxib → Acetaminophen → Ibuprofen'));
  assert.ok(rightAlignedLabels.includes('Emergency Room and Inpatient Visit'));

  const renderedValues = texts.filter(t => t.align === 'left' && t.y > 30);
  assert.ok(renderedValues.some(t => t.text === '120 pts (med 1,000 mL)'), 'drawHbar must render item.displayValue');
  assert.ok(renderedValues.some(t => t.text === '3.83 / 1k PY'), 'drawHbar must render unit-formatted displayValue');
  assert.ok(renderedValues.some(t => t.text === '60 (22.6%)'), 'drawHbar must render percentage displayValue');
  for (const valText of renderedValues) {
    assert.ok(valText.x + valText.text.length * charWidth <= 840, `Value "${valText.text}" must not clip past right edge`);
  }

  const regions = getCanvasHitRegions(canvas).regions;
  assert.equal(regions[0].label, 'celecoxib → Acetaminophen → Diclofenac: 120 pts (med 1,000 mL)');
  assert.equal(regions[1].label, 'celecoxib → Acetaminophen → Ibuprofen: 3.83 / 1k PY');

  // Narrow canvas still keeps full untruncated label in hit region while fitting rendered text inside padLeft
  const narrow = makeMockCanvas(380, 320);
  drawOmopChart(narrow.canvas, { kind: 'hbar', title: 'Pathways', items });
  assert.equal(
    getCanvasHitRegions(narrow.canvas).regions[0].label,
    'celecoxib → Acetaminophen → Diclofenac: 120 pts (med 1,000 mL)',
  );

  // Love plot avoids 32-char label truncation on desktop canvases
  const love = makeMockCanvas(860, 320);
  drawOmopChart(love.canvas, {
    kind: 'love',
    title: 'Balance',
    items: [
      { label: 'MedicationRequest → drug_exposure (prior 365d)', smd: 0.31, afterSmd: 0.04 },
      { label: 'MedicationRequest → drug_exposure (prior 180d)', smd: 0.22, afterSmd: 0.02 },
    ],
  });
  const loveLabels = love.texts.filter(t => t.align === 'right').map(t => t.text);
  assert.equal(new Set(loveLabels).size, 2, 'Distinct Love-plot labels > 32 chars must stay distinct');

  // ROC + Calibration side-by-side panels leave clear breathing room between ROC border and Calibration y-axis label
  const roc = makeMockCanvas(720, 320);
  drawOmopChart(roc.canvas, {
    kind: 'roc_cal',
    rocPoints: [{ fpr: 0, tpr: 0 }, { fpr: 0.3, tpr: 0.8 }, { fpr: 1, tpr: 1 }],
    calibrationPoints: [{ label: 'D1', predPct: 10, obsPct: 12 }, { label: 'D2', predPct: 50, obsPct: 48 }],
  });
  assert.equal(roc.strokeRects.length, 2, 'drawRocCalibration must draw ROC and Calibration panel borders');
  const rocRightEdge = roc.strokeRects[0].x + roc.strokeRects[0].w;
  const calYLabelX = roc.translates[1].x;
  assert.ok(calYLabelX - rocRightEdge >= 16, `Calibration y-axis label (${calYLabelX}) must clear ROC right border (${rocRightEdge}) by >= 16px`);
});

test('defaultPreview summarizes NDJSON, DQD JSON, Concept Set JSON and non-CDM CSVs accurately', async () => {
  // 1. FHIR NDJSON
  const ndjson = [
    JSON.stringify({ resourceType: 'Patient', id: 'p1', gender: 'female' }),
    JSON.stringify({ resourceType: 'Condition', id: 'c1', subject: { reference: 'Patient/p1' } }),
    JSON.stringify({ resourceType: 'Observation', id: 'o1', subject: { reference: 'Patient/p1' } }),
  ].join('\n');
  const fhirBundle = await loadOmopFiles([makeFile('patients.ndjson', ndjson)]);
  const fhirPreview = defaultPreview(fhirBundle);
  assert.equal(fhirPreview.totalRows, 3);
  assert.equal(fhirPreview.showCdmVersion, false);
  assert.equal(fhirPreview.inputFormat, 'FHIR R4 / NDJSON');
  assert.deepEqual(fhirPreview.rows, [['patients.ndjson', 3, 3, 'fhir-ndjson']]);

  // 2. DQD JSON (CheckResults)
  const dqdJson = JSON.stringify({
    CheckResults: [
      { CHECK_ID: 'c1', CATEGORY: 'Conformance', PASSED: 1, FAILED: 0 },
      { CHECK_ID: 'c2', CATEGORY: 'Completeness', PASSED: 0, FAILED: 1 },
    ],
  });
  const dqdBundle = await loadOmopFiles([makeFile('dqd_results.json', dqdJson)]);
  const dqdPreview = defaultPreview(dqdBundle);
  assert.equal(dqdPreview.totalRows, 2);
  assert.equal(dqdPreview.showCdmVersion, false);
  assert.equal(dqdPreview.inputFormat, 'DQD JSON');
  assert.deepEqual(dqdPreview.rows, [['dqd_results.json', 2, 4, 'dqd-json']]);

  // 3. OMOP vocabulary tables + ATLAS Concept Set JSON
  const conceptSet = JSON.stringify({
    items: [
      { concept: { CONCEPT_ID: 1125315 }, isExcluded: false, includeDescendants: true },
      { concept: { CONCEPT_ID: 1118084 }, isExcluded: false, includeDescendants: false },
    ],
  });
  const vocabBundle = await loadOmopFiles([
    makeFile('cdm_source.csv', 'cdm_source_name,cdm_version\nTest,v5.3.1\n'),
    makeFile('concept.csv', 'concept_id,concept_name\n1125315,acetaminophen\n1118084,celecoxib\n'),
    makeFile('sinusitis_drugs.json', conceptSet),
  ]);
  const vocabPreview = defaultPreview(vocabBundle);
  assert.equal(vocabPreview.showCdmVersion, true);
  assert.equal(vocabPreview.cdmVersion, 'v5.3.1');
  const jsonRow = vocabPreview.rows.find(r => r[0] === 'sinusitis_drugs.json');
  assert.deepEqual(jsonRow, ['sinusitis_drugs.json', 2, 3, 'concept-set-json']);
  assert.equal(vocabPreview.totalRows, 5); // 1 cdm_source + 2 concept + 2 concept-set items

  // 4. Raw aggregate estimates CSV (non-CDM)
  const csvBundle = await loadOmopFiles([
    makeFile('site_estimates.csv', 'site,estimate_type,log_rr,se_log_rr\nSiteA,target,-0.2,0.1\nSiteB,target,-0.1,0.12\n'),
  ]);
  const csvPreview = defaultPreview(csvBundle);
  assert.equal(csvPreview.showCdmVersion, false);
  assert.equal(csvPreview.inputFormat, 'CSV / Tabular');
  assert.equal(csvPreview.cdmVersion, 'v5.x (unverified)');
  assert.equal(csvPreview.totalRows, 2);
});

test('loadAresBundle, loadSyntheticPairBundle and previewStrategusBundle emit accurate non-contradictory pre-run previews', async () => {
  // 1. Ares multi-release preview & minCellCount=0 suppression note guard
  const aresZip = makeZipFile('ares_preview.zip', {
    'SiteA/achilles_results.csv': 'analysis_id,stratum_1,stratum_name,count_value\n1,,All,100\n2,8532,Female,52\n2,8507,Male,48\n',
    'SiteA/dqd_results.json': JSON.stringify({
      Metadata: [{ CDM_SOURCE_NAME: 'Site A', CDM_VERSION: 'v5.4' }],
      CheckResults: [
        { CHECK_ID: 'c1', CATEGORY: 'Conformance', PASSED: 1, FAILED: 0 },
        { CHECK_ID: 'c2', CATEGORY: 'Completeness', PASSED: 1, FAILED: 0 },
      ],
    }),
    'SiteB/achilles_results.csv': 'analysis_id,stratum_1,stratum_name,count_value\n1,,All,80\n2,8532,Female,40\n',
    'SiteB/dqd_results.json': JSON.stringify({
      Metadata: [{ CDM_SOURCE_NAME: 'Site B', CDM_VERSION: 'v5.5' }],
      CheckResults: [{ CHECK_ID: 'c1', CATEGORY: 'Conformance', PASSED: 1, FAILED: 0 }],
    }),
  });
  const aresBundle = await loadAresBundle([aresZip]);
  const aresPreview = defaultPreview(aresBundle);
  assert.deepEqual(aresPreview.headers, ['release_id', 'cdm_version', 'files', 'achilles_rows', 'dqd_checks']);
  assert.deepEqual(aresPreview.rows, [
    ['SiteA', 'v5.4', 2, 3, 2],
    ['SiteB', 'v5.5', 2, 2, 1],
  ]);
  assert.equal(aresPreview.totalRows, 8); // 3 + 2 Achilles rows + 2 + 1 DQD checks
  assert.deepEqual(aresPreview.previewCards, [
    { label: 'Releases', value: 2 },
    { label: 'Total Files', value: 4 },
    { label: 'Achilles Rows', value: 5 },
    { label: 'DQD Checks', value: 3 },
  ]);
  const aresNoSup = runAresExplorer(aresBundle, { minCellCount: 0 });
  assert.ok(!aresNoSup.note.includes('(<0)'), 'Ares note must never print (<0) when minCellCount is 0');
  assert.match(aresNoSup.note, /minCellCount = 0/);

  // 2. Synthetic pair preview lists real reference and synthetic tables summing cleanly to totalRows
  const refZip = makeZipFile('ref.zip', {
    'cdm_source.csv': 'cdm_source_name,cdm_version\nRef,v5.3.1\n',
    'person.csv': 'person_id,gender_concept_id,year_of_birth\n1,8532,1970\n2,8507,1975\n3,8532,1980\n',
    'observation_period.csv': 'observation_period_id,person_id,observation_period_start_date,observation_period_end_date\n1,1,2020-01-01,2022-01-01\n2,2,2020-01-01,2022-01-01\n',
  });
  const synZip = makeZipFile('syn.zip', {
    'cdm_source.csv': 'cdm_source_name,cdm_version\nSyn,v5.4\n',
    'person.csv': 'person_id,gender_concept_id,year_of_birth\n1,8532,1971\n2,8507,1976\n',
  });
  const synPair = await loadSyntheticPairBundle([refZip, synZip]);
  const synPreview = defaultPreview(synPair);
  const displayedRowSum = synPreview.rows.reduce((sum, r) => sum + Number(r[1]), 0);
  assert.equal(synPreview.rows.length, 5);
  assert.equal(displayedRowSum, synPreview.totalRows);
  assert.equal(synPreview.totalRows, 9);
  assert.ok(synPreview.rows.some(r => r[0] === 'reference / person' && r[1] === 3 && r[2] === 3));
  assert.ok(synPreview.rows.some(r => r[0] === 'synthetic / person' && r[1] === 2 && r[2] === 3));

  // 3. Strategus spec & Circe cohort previews
  const specFile = makeFile('study_spec.json', JSON.stringify({
    strategusVersion: '1.6.0',
    sharedResources: [
      { cohortDefinitions: [{ cohortId: 1, cohortName: 'T' }, { cohortId: 2, cohortName: 'O' }] },
      { negativeControlOutcomes: [{ cohortId: 101 }, { cohortId: 102 }, { cohortId: 103 }] },
    ],
    moduleSpecifications: [
      { module: 'CohortGeneratorModule', settings: { generateStats: true } },
      { module: 'CohortDiagnosticsModule', settings: { runIncidenceRate: true, minCellCount: 5 } },
    ],
  }));
  const stratPreview = previewStrategusBundle(await loadOmopFiles([specFile]));
  assert.equal(stratPreview.cdmVersion, 'Strategus v1.6.0');
  assert.deepEqual(stratPreview.previewCards, [
    { label: 'Strategus Version', value: 'v1.6.0' },
    { label: 'Modules', value: 2 },
    { label: 'Cohorts', value: 2 },
    { label: 'Negative Controls', value: 3 },
  ]);
  assert.ok(stratPreview.rows.some(r => r[0] === 'CohortGeneratorModule' && r[1] === 'HADES module' && r[2] === 1));
  assert.ok(stratPreview.rows.some(r => r[0] === 'CohortDiagnosticsModule' && r[1] === 'HADES module' && r[2] === 2));

  const circeFile = makeFile('htn_cohort.json', JSON.stringify({
    name: 'Hypertension',
    expression: { ConceptSets: [{ id: 0 }, { id: 1 }], PrimaryCriteria: { CriteriaList: [] } },
  }));
  const circePreview = previewStrategusBundle(await loadOmopFiles([circeFile]));
  assert.equal(circePreview.cdmVersion, 'ATLAS Circe JSON');
  assert.deepEqual(circePreview.rows, [['Hypertension', 'ATLAS Circe cohort', 2, 'htn_cohort.json']]);
});
