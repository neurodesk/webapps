import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { vitePreviewPlaywrightConfig } from './playwright-vite-preview.mjs';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeStoreZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.from(text, 'utf8');
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);
    offset += local.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(entries).length;
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function omopBrowserConfig(id, port) {
  return vitePreviewPlaywrightConfig({
    host: '127.0.0.1',
    port,
    basePath: `/${id}/`,
    use: { serviceWorkers: 'block' },
    timeout: 90_000,
  });
}

const tableDownload = '#resultList [data-stage="table"] .nd-download-btn';

export function buildMiniOmopZip() {
  const files = {
    'mini_omop/CDM_SOURCE.csv':
      'CDM_SOURCE_NAME,CDM_SOURCE_ABBREVIATION,CDM_HOLDER,CDM_RELEASE_DATE,CDM_VERSION,VOCABULARY_VERSION\n'
      + 'Mini OMOP Fixture,MINI,SciGet,2026-01-01,v5.3.1,v5.0\n',
    'mini_omop/PERSON.csv':
      'PERSON_ID,GENDER_CONCEPT_ID,YEAR_OF_BIRTH,RACE_CONCEPT_ID,ETHNICITY_CONCEPT_ID\n'
      + '1,8532,1960,8527,38003564\n'
      + '2,8507,1955,8527,38003564\n'
      + '3,8532,1975,8516,38003564\n'
      + '4,8507,1980,8527,38003564\n',
    'mini_omop/OBSERVATION_PERIOD.csv':
      'OBSERVATION_PERIOD_ID,PERSON_ID,OBSERVATION_PERIOD_START_DATE,OBSERVATION_PERIOD_END_DATE,PERIOD_TYPE_CONCEPT_ID\n'
      + '1,1,2018-01-01,2023-12-31,44814724\n'
      + '2,2,2018-01-01,2023-12-31,44814724\n'
      + '3,3,2019-06-01,2023-12-31,44814724\n'
      + '4,4,2018-01-01,2023-12-31,44814724\n',
    'mini_omop/DRUG_ERA.csv':
      'DRUG_ERA_ID,PERSON_ID,DRUG_CONCEPT_ID,DRUG_ERA_START_DATE,DRUG_ERA_END_DATE,DRUG_EXPOSURE_COUNT\n'
      + '1,1,1118084,2020-01-15,2020-04-15,1\n'
      + '2,2,1118084,2020-03-01,2020-06-01,1\n'
      + '3,3,1124300,2020-02-01,2020-05-01,1\n'
      + '4,4,1124300,2020-05-10,2020-08-10,1\n',
    'mini_omop/DRUG_EXPOSURE.csv':
      'DRUG_EXPOSURE_ID,PERSON_ID,DRUG_CONCEPT_ID,DRUG_EXPOSURE_START_DATE,DRUG_EXPOSURE_END_DATE,DRUG_TYPE_CONCEPT_ID,DAYS_SUPPLY,DRUG_SOURCE_VALUE\n'
      + '1,1,1118084,2020-01-15,2020-04-15,38000177,90,140587\n'
      + '2,2,1118084,2020-03-01,2020-06-01,38000177,90,140587\n'
      + '3,3,1124300,2020-02-01,2020-05-01,38000177,90,3355\n'
      + '4,4,1124300,2020-05-10,2020-08-10,38000177,90,3355\n',
    'mini_omop/CONDITION_OCCURRENCE.csv':
      'CONDITION_OCCURRENCE_ID,PERSON_ID,CONDITION_CONCEPT_ID,CONDITION_START_DATE,CONDITION_END_DATE,CONDITION_TYPE_CONCEPT_ID,CONDITION_SOURCE_VALUE\n'
      + '100,1,80180,2019-06-01,2019-06-01,32020,396275006\n'
      + '101,1,192671,2020-03-01,2020-03-05,32020,K92.2\n'
      + '102,2,80180,2019-11-01,2019-11-01,32020,396275006\n'
      + '103,3,80180,2019-12-01,2019-12-01,32020,396275006\n'
      + '104,4,192671,2020-07-01,2020-07-04,32020,K92.2\n',
    'mini_omop/MEASUREMENT.csv':
      'MEASUREMENT_ID,PERSON_ID,MEASUREMENT_CONCEPT_ID,MEASUREMENT_DATE,VALUE_AS_NUMBER,UNIT_CONCEPT_ID,UNIT_SOURCE_VALUE,RANGE_LOW,RANGE_HIGH\n'
      + '1,1,3004501,2020-01-15,98,8840,mg/dL,70,110\n'
      + '2,2,3004501,2020-02-15,104,8840,mg/dL,70,110\n'
      + '3,3,3004501,2020-03-15,5.55,8753,mmol/L,3.9,6.1\n'
      + '4,4,3004501,2020-04-15,6.10,8753,mmol/L,3.9,6.1\n',
    'mini_omop/VISIT_OCCURRENCE.csv':
      'VISIT_OCCURRENCE_ID,PERSON_ID,VISIT_CONCEPT_ID,VISIT_START_DATE,VISIT_END_DATE,VISIT_TYPE_CONCEPT_ID,ADMITTING_SOURCE_CONCEPT_ID,ADMITTING_SOURCE_VALUE,DISCHARGE_TO_CONCEPT_ID,DISCHARGE_TO_SOURCE_VALUE\n'
      + '1,1,9201,2020-03-01,2020-03-05,44818518,8870,ER,8536,HOME\n'
      + '2,2,9201,2020-04-01,2020-04-05,44818518,8870,ER,8536,HOME\n'
      + '3,3,9202,2020-05-01,2020-05-01,44818518,0,,0,\n'
      + '4,4,9201,2020-07-01,2020-07-05,44818518,8870,ER,8536,HOME\n',
    'mini_omop/NOTE.csv':
      'NOTE_ID,PERSON_ID,NOTE_DATE,NOTE_TYPE_CONCEPT_ID,NOTE_CLASS_CONCEPT_ID,NOTE_TITLE,NOTE_TEXT,ENCODING_CONCEPT_ID,LANGUAGE_CONCEPT_ID\n'
      + '1,1,2020-03-02,44814645,44814645,Lab comment,Specimen hemolyzed; repeat serum chemistry panel.,32678,4180186\n'
      + '2,2,2020-04-02,44814645,44814645,Lab comment,Result verified by ___ on routine check.,32678,4180186\n'
      + '3,3,2020-05-02,44814645,44814645,Clinic note,Osteoarthritis symptoms stable on current regimen.,32678,4180186\n'
      + '4,4,2020-07-02,44814645,44814645,Discharge summary,Gastrointestinal hemorrhage resolved prior to discharge.,32678,4180186\n',
    'mini_omop/CONCEPT.csv':
      'CONCEPT_ID,CONCEPT_NAME,DOMAIN_ID,VOCABULARY_ID,CONCEPT_CLASS_ID,STANDARD_CONCEPT,CONCEPT_CODE,VALID_START_DATE,VALID_END_DATE\n'
      + '1118084,celecoxib,Drug,RxNorm,Ingredient,S,140587,1970-01-01,2099-12-31\n'
      + '1124300,Diclofenac,Drug,RxNorm,Ingredient,S,3355,1970-01-01,2099-12-31\n'
      + '1125315,Acetaminophen,Drug,RxNorm,Ingredient,S,161,1970-01-01,2099-12-31\n'
      + '1127433,Acetaminophen 325 MG Oral Tablet,Drug,RxNorm,Clinical Drug,S,313782,1970-01-01,2099-12-31\n'
      + '80180,Osteoarthritis,Condition,SNOMED,Clinical Finding,S,396275006,1970-01-01,2099-12-31\n'
      + '192671,Gastrointestinal hemorrhage,Condition,SNOMED,Clinical Finding,S,74474003,1970-01-01,2099-12-31\n'
      + '35208414,Gastrointestinal hemorrhage unspecified,Condition,ICD10CM,4-char billing code,,K92.2,1970-01-01,2099-12-31\n'
      + '3004501,Glucose [Mass/volume] in Serum or Plasma,Measurement,LOINC,Lab Test,S,2345-7,1970-01-01,2099-12-31\n',
    'mini_omop/CONCEPT_ANCESTOR.csv':
      'ANCESTOR_CONCEPT_ID,DESCENDANT_CONCEPT_ID,MIN_LEVELS_OF_SEPARATION,MAX_LEVELS_OF_SEPARATION\n'
      + '1125315,1125315,0,0\n'
      + '1125315,1127433,1,1\n',
    'mini_omop/CONCEPT_RELATIONSHIP.csv':
      'CONCEPT_ID_1,CONCEPT_ID_2,RELATIONSHIP_ID,VALID_START_DATE,VALID_END_DATE\n'
      + '35208414,192671,Maps to,1970-01-01,2099-12-31\n',
  };
  return {
    name: 'mini_omop.zip',
    mimeType: 'application/zip',
    buffer: makeStoreZip(files),
  };
}

export function buildCohortMiniOmopZip() {
  const personRows = ['PERSON_ID,GENDER_CONCEPT_ID,YEAR_OF_BIRTH,RACE_CONCEPT_ID,ETHNICITY_CONCEPT_ID'];
  const obsRows = ['OBSERVATION_PERIOD_ID,PERSON_ID,OBSERVATION_PERIOD_START_DATE,OBSERVATION_PERIOD_END_DATE,PERIOD_TYPE_CONCEPT_ID'];
  const condRows = ['CONDITION_OCCURRENCE_ID,PERSON_ID,CONDITION_CONCEPT_ID,CONDITION_START_DATE,CONDITION_END_DATE,CONDITION_TYPE_CONCEPT_ID'];
  const eraRows = ['DRUG_ERA_ID,PERSON_ID,DRUG_CONCEPT_ID,DRUG_ERA_START_DATE,DRUG_ERA_END_DATE,DRUG_EXPOSURE_COUNT'];
  let cid = 1;
  for (let i = 1; i <= 25; i += 1) {
    const isTarget = i <= 15;
    const hasEvent = i <= 10 || (i >= 16 && i <= 20);
    personRows.push(`${i},${i % 2 === 0 ? 8532 : 8507},${hasEvent ? 1945 : 1982},8527,38003564`);
    obsRows.push(`${i},${i},2018-01-01,2023-12-31,44814724`);
    condRows.push(`${cid++},${i},80180,2020-01-01,2020-01-01,32020`);
    eraRows.push(`${i},${i},${isTarget ? 1118084 : 1124300},2020-01-15,2020-04-15,1`);
    // 10 target outcomes (5 exposed on 2020-03-01, 5 unexposed on 2020-09-01), 5 comparator outcomes, 10 non-events
    if (hasEvent) {
      const evDate = i <= 5 || (i >= 16 && i <= 18) ? '2020-03-01' : '2020-09-01';
      condRows.push(`${cid++},${i},192671,${evDate},${evDate},32020`);
    }
  }
  return {
    name: 'mini_cohort_omop.zip',
    mimeType: 'application/zip',
    buffer: makeStoreZip({
      'mini_omop/CDM_SOURCE.csv': 'CDM_SOURCE_NAME,CDM_VERSION,VOCABULARY_VERSION\nMini Cohort Fixture,v5.3.1,v5.0\n',
      'mini_omop/PERSON.csv': `${personRows.join('\n')}\n`,
      'mini_omop/OBSERVATION_PERIOD.csv': `${obsRows.join('\n')}\n`,
      'mini_omop/CONDITION_OCCURRENCE.csv': `${condRows.join('\n')}\n`,
      'mini_omop/DRUG_ERA.csv': `${eraRows.join('\n')}\n`,
      'mini_omop/CONCEPT.csv':
        'CONCEPT_ID,CONCEPT_NAME,DOMAIN_ID,VOCABULARY_ID,CONCEPT_CLASS_ID,STANDARD_CONCEPT,CONCEPT_CODE,VALID_START_DATE,VALID_END_DATE\n'
        + '1118084,celecoxib,Drug,RxNorm,Ingredient,S,140587,1970-01-01,2099-12-31\n'
        + '1124300,Diclofenac,Drug,RxNorm,Ingredient,S,3355,1970-01-01,2099-12-31\n'
        + '80180,Osteoarthritis,Condition,SNOMED,Clinical Finding,S,396275006,1970-01-01,2099-12-31\n'
        + '192671,Gastrointestinal hemorrhage,Condition,SNOMED,Clinical Finding,S,74474003,1970-01-01,2099-12-31\n',
    }),
  };
}

export function buildMiniFhirNdjson() {
  const lines = [
    ...Array.from({ length: 6 }, (_, i) => JSON.stringify({
      resourceType: 'Patient',
      id: `pat-${i + 1}`,
      gender: i % 2 === 0 ? 'female' : 'male',
      birthDate: `197${i}-04-10`,
    })),
    ...Array.from({ length: 6 }, (_, i) => JSON.stringify({
      resourceType: 'Encounter',
      id: `enc-${i + 1}`,
      class: { code: 'IMP', display: 'inpatient' },
      subject: { reference: `Patient/pat-${i + 1}` },
      period: { start: '2021-01-10T08:00:00Z', end: '2021-01-12T12:00:00Z' },
    })),
    ...Array.from({ length: 6 }, (_, i) => JSON.stringify({
      resourceType: 'Condition',
      id: `cond-${i + 1}`,
      subject: { reference: `Patient/pat-${i + 1}` },
      encounter: { reference: `Encounter/enc-${i + 1}` },
      onsetDateTime: '2021-01-10T09:00:00Z',
      code: { coding: [{ system: 'http://snomed.info/sct', code: '396275006', display: 'Osteoarthritis' }] },
    })),
    ...Array.from({ length: 6 }, (_, i) => JSON.stringify({
      resourceType: 'Observation',
      id: `obs-${i + 1}`,
      subject: { reference: `Patient/pat-${i + 1}` },
      encounter: { reference: `Encounter/enc-${i + 1}` },
      effectiveDateTime: '2021-01-10T10:00:00Z',
      code: { coding: [{ system: 'http://loinc.org', code: '8867-4', display: 'Heart rate' }] },
      valueQuantity: { value: 72 + i, code: '/min' },
    })),
  ];
  return {
    name: 'mini_fhir_r4.ndjson',
    mimeType: 'application/x-ndjson',
    buffer: Buffer.from(`${lines.join('\n')}\n`, 'utf8'),
  };
}

export function buildMiniAresZip() {
  const dqdA = JSON.stringify({
    Metadata: [{ CDM_SOURCE_NAME: 'Site A', CDM_VERSION: 'v5.4', CDM_RELEASE_DATE: '2025-01-01' }],
    CheckResults: [
      { CHECK_ID: 'c1', CATEGORY: 'Conformance', PASSED: 1, FAILED: 0 },
      { CHECK_ID: 'c2', CATEGORY: 'Completeness', PASSED: 1, FAILED: 0 },
    ],
  });
  const dqdB = JSON.stringify({
    Metadata: [{ CDM_SOURCE_NAME: 'Site B', CDM_VERSION: 'v5.5', CDM_RELEASE_DATE: '2025-06-01' }],
    CheckResults: [
      { CHECK_ID: 'c1', CATEGORY: 'Conformance', PASSED: 1, FAILED: 0 },
      { CHECK_ID: 'c2', CATEGORY: 'Completeness', PASSED: 0, FAILED: 1 },
    ],
  });
  const bytes = makeStoreZip({
    'SiteA-v1/achilles_results.csv': 'analysis_id,stratum_1,stratum_name,count_value\n1,,All,100\n2,8532,Female,52\n2,8507,Male,48\n400,320128,Hypertension,35\n401,,,1200\n',
    'SiteA-v1/dqd_results.json': dqdA,
    'SiteB-v2/achilles_results.csv': 'analysis_id,stratum_1,stratum_name,count_value\n1,,All,120\n2,8532,Female,60\n2,8507,Male,60\n400,320128,Hypertension,54\n401,,,1800\n',
    'SiteB-v2/dqd_results.json': dqdB,
  });
  return {
    name: 'mini_ares_network.zip',
    mimeType: 'application/zip',
    buffer: bytes,
  };
}

export function buildMiniSyntheticPairZip() {
  const makeSide = (prefix, offset) => {
    const persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
    const ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
    const conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_type_concept_id'];
    for (let i = 1; i <= 20; i += 1) {
      persons.push(`${i},${i % 2 ? 8532 : 8507},${1960 + (i % 25) + offset},8527,38003564`);
      ops.push(`${i},${i},2020-01-01,2022-01-01,32817`);
      conds.push(`${i},${i},${i % 3 === 0 ? 201826 : 320128},2021-01-01,32817`);
    }
    return {
      [`${prefix}/person.csv`]: `${persons.join('\n')}\n`,
      [`${prefix}/observation_period.csv`]: `${ops.join('\n')}\n`,
      [`${prefix}/condition_occurrence.csv`]: `${conds.join('\n')}\n`,
    };
  };
  const bytes = makeStoreZip({ ...makeSide('reference', 0), ...makeSide('synthetic', 2) });
  return {
    name: 'mini_synthetic_pair.zip',
    mimeType: 'application/zip',
    buffer: bytes,
  };
}

export function buildMiniStrategusJson() {
  const spec = {
    strategusVersion: '1.6.0',
    sharedResources: [
      {
        cohortDefinitions: [
          { cohortId: 1, cohortName: 'Target Cohort', cohortDefinition: '{"ConceptSets":[{"id":0}]}' },
          { cohortId: 2, cohortName: 'Outcome Cohort', cohortDefinition: '{"ConceptSets":[{"id":0}]}' },
        ],
      },
      {
        negativeControlOutcomes: [
          { cohortId: 10001, cohortName: 'Control 1', outcomeConceptId: 439777 },
        ],
      },
    ],
    moduleSpecifications: [
      { module: 'CohortGeneratorModule', settings: { generateStats: true } },
      { module: 'CohortDiagnosticsModule', settings: { runIncidenceRate: true, minCellCount: 5 } },
      { module: 'CharacterizationModule', settings: { targetIds: [1], outcomeIds: [2], minCovariateCount: 5 } },
    ],
  };
  return {
    name: 'mini_strategus_spec.json',
    mimeType: 'application/json',
    buffer: Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, 'utf8'),
  };
}

export function offlineOmopWorkflow(expectedPattern, parameters = {}, { fixture } = {}) {
  return async function verifyOffline(page, { download }) {
    const zip = fixture ? fixture() : buildMiniOmopZip();
    await page.locator('#datasetInput').setInputFiles(zip);
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 30_000 });
    for (const [id, value] of Object.entries(parameters)) {
      const el = page.locator(`#${id}`);
      if (typeof value === 'boolean') {
        if (value) await el.check();
        else await el.uncheck();
      } else if ((await el.evaluate(node => node.tagName)) === 'SELECT') {
        await el.selectOption(String(value));
      } else {
        await el.fill(String(value));
      }
    }
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toHaveText('Analysis complete', { timeout: 30_000 });
    const csv = await download(tableDownload);
    const text = csv.bytes.toString('utf8');
    assert.match(text, expectedPattern, 'Unexpected CSV output for offline OMOP fixture');
    return { filename: csv.filename };
  };
}

export function omopWorkflowTests(example, { expected, minRows = 1, automationParameters = {}, verifyOffline, fixture }) {
  const miniZip = fixture ? fixture() : buildMiniOmopZip();

  test('automation analyzes a local OMOP bundle and publishes outputs', async ({ page }) => {
    await page.goto('./');
    await page.locator('#neurodesk-input-transfer').setInputFiles(miniZip);
    const run = await page.evaluate(async params => {
      const { dispatch } = globalThis.neurodeskAutomation;
      await dispatch('adopt', { role: 'dataset' });
      return dispatch('start', { parameters: params });
    }, automationParameters);
    await expect.poll(() => page.evaluate(
      runId => globalThis.neurodeskAutomation.dispatch('snapshot', { runId }), run.runId,
    )).toMatchObject({
      state: 'succeeded',
      report: {
        artifacts: { table: { mediaType: 'text/csv' }, summary: { mediaType: 'application/json' } },
        provenance: { inputName: miniZip.name },
      },
    });
  });

  test('loads the pinned Eunomia example, runs analysis and downloads results', async ({ page }) => {
    await page.goto('./');
    await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
    await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
    await expect(page.locator('#runButton')).toBeDisabled();

    await page.locator('select[data-neurodesk-example]').selectOption(example.id);
    const expectedLabel = example.files.length === 1
      ? example.files[0].name
      : new RegExp(`^${example.files.length} files`);
    await expect(page.locator('#fileInfo')).toHaveText(expectedLabel, { timeout: 60_000 });
    await expect(page.locator('#runButton')).toBeEnabled();

    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toHaveText('Analysis complete', { timeout: 60_000 });
    await expect(page.locator('#report table').last()).toBeVisible();

    const pending = page.waitForEvent('download');
    await page.locator(tableDownload).click();
    const csv = await readFile(await (await pending).path(), 'utf8');
    expect(csv).toMatch(expected);
    expect(csv.trimEnd().split('\n').length).toBeGreaterThanOrEqual(minRows + 1);

    await page.locator('[data-view="summary"]').click();
    await expect(page.locator('#report')).toContainText('"cdmVersion"');
    await expect(page.locator('#report')).toContainText('For research use only; not validated for clinical diagnosis.');

    await page.locator('#datasetInput').setInputFiles(miniZip);
    await expect(page.locator('#fileInfo')).toHaveText(miniZip.name, { timeout: 30_000 });
    await expect(page.locator(tableDownload)).toHaveCount(0);
  });

  test('example download can be cancelled, fail and retry', async ({ page }) => {
    const url = example.files[0].url;
    await page.goto('./');
    const picker = page.locator('select[data-neurodesk-example]');
    const control = page.locator('nd-example-selector');

    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route(url, async route => {
      await held;
      await route.abort();
    });
    const request = page.waitForRequest(url);
    await picker.selectOption(example.id);
    await request;
    await page.locator('#cancelButton').click();
    release();
    await expect(control).toHaveAttribute('data-example-state', 'cancelled');
    await expect(page.locator('#runButton')).toBeDisabled();
    await page.unroute(url);

    await page.route(url, route => route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } }));
    await picker.selectOption(example.id);
    await expect(control).toHaveAttribute('data-example-state', 'error');
    await page.unroute(url);

    await picker.selectOption(example.id);
    await expect(control).toHaveAttribute('data-example-state', 'ready', { timeout: 60_000 });
    await expect(page.locator('#runButton')).toBeEnabled();
  });

  test('offline workflow verifies output without network access', async ({ page }) => {
    await page.goto('./');
    await page.route(/^https:\/\//, route => route.abort());
    await verifyOffline(page, {
      download: async selector => {
        const pending = page.waitForEvent('download');
        await page.locator(selector).click();
        const file = await pending;
        return { filename: file.suggestedFilename(), bytes: await readFile(await file.path()) };
      },
    });
  });
}
