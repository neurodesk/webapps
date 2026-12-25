import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8 } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { runNoteDeidAudit, scrubClinicalNoteText } from '../src/note-deid.js';
import { scanSourceSchema } from '../src/source-scan.js';
import {
  applyComplementarySuppression,
  findUniquelySolvableVars,
  runDisclosureAudit,
} from '../src/disclosure.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return { name, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

function makeTable(columns, rows) {
  return { columns, rows, rowCount: rows.length };
}

test('omop-3-01: note-deid extracts only 4-digit year from non-ISO note_date and clears unparseable or 2-digit-year dates', async () => {
  const bundle = await loadOmopFiles([
    makeFile('note.csv', [
      'note_id,person_id,note_date,note_title,note_text',
      '1,1,3/3/2023,Progress note,"Stable exam."',
      '2,2,12/15/2023,Progress note,"Stable exam."',
      '3,3,03-MAR-23,Progress note,"Stable exam."',
      '4,4,2023-03-03,Progress note,"Stable exam."',
      '5,5,not-a-date,Progress note,"Stable exam."',
      '6,6,15.03.2023,Progress note,"Stable exam."',
      '7,7,03-MAR-2023,Progress note,"Stable exam."',
    ].join('\n')),
  ]);

  const redacted = runNoteDeidAudit(bundle, { redactDates: true, minCellCount: 0 });
  const dateColByNoteId = new Map(
    redacted.scrubbedCsv.trim().split('\n').slice(1).map(line => {
      const cols = line.split(',');
      return [cols[0], cols[2]];
    }),
  );
  assert.equal(dateColByNoteId.get('1'), '2023');
  assert.equal(dateColByNoteId.get('2'), '2023');
  assert.equal(dateColByNoteId.get('3'), '', '2-digit-year Oracle date must clear cell rather than leaking "03-M"');
  assert.equal(dateColByNoteId.get('4'), '2023', 'ISO control date must still export 4-digit year');
  assert.equal(dateColByNoteId.get('5'), '', 'unparseable date must clear cell rather than leaking raw prefix');
  assert.equal(dateColByNoteId.get('6'), '2023');
  assert.equal(dateColByNoteId.get('7'), '2023');
  assert.ok(!redacted.scrubbedCsv.includes('3/3/'));
  assert.ok(!redacted.scrubbedCsv.includes('12/1'));
  assert.ok(!redacted.scrubbedCsv.includes('03-M'));
  assert.match(redacted.note, /lacked a 4-digit year/i);

  // Control: redactDates=false preserves raw note_date values
  const unredacted = runNoteDeidAudit(bundle, { redactDates: false, minCellCount: 0 });
  assert.ok(unredacted.scrubbedCsv.includes(',3/3/2023,'));
  assert.ok(unredacted.scrubbedCsv.includes(',03-MAR-23,'));
});

test('omop-1-01: source-scan censors *_nbr, bare entity/UUID columns, owner_name and cross-table foreign keys while preserving clinical values', async () => {
  const uuids = Array.from({ length: 8 }, (_, i) => `277e995d-a4a3-1d51-9deb-c4f14724047${i}`);
  const diabeticRows = ['encounter_id,patient_nbr,race,gender,number_diagnoses'];
  for (let i = 0; i < 30; i += 1) {
    const patNbr = 1660290 + (i % 5);
    diabeticRows.push(`${100000 + i},${patNbr},${i % 2 === 0 ? 'Caucasian' : 'AfricanAmerican'},${i % 3 === 0 ? 'Male' : 'Female'},${5 + (i % 3)}`);
  }
  const payerRows = ['PATIENT,MEMBERID,OWNERSHIP,OWNER_NAME'];
  const condRows = ['PATIENT,ENCOUNTER,CODE,DESCRIPTION'];
  const refRows = ['ref_key,category'];
  for (let i = 0; i < 16; i += 1) {
    const u = uuids[i % 2];
    const enc = `999e995d-a4a3-1d51-9deb-c4f1472404${String(i).padStart(2, '0')}`;
    payerRows.push(`${u},${uuids[(i % 2) + 2]},Self,${i % 2 === 0 ? 'Avelina400 McLaughlin530' : 'Hilton264 Lynch190'}`);
    condRows.push(`${u},${enc},44054006,Diabetes mellitus`);
    refRows.push(`${u},Routine`);
  }

  const bundle = await loadOmopFiles([
    makeFile('diabetic_data.csv', diabeticRows.join('\n')),
    makeFile('payer_transitions.csv', payerRows.join('\n')),
    makeFile('conditions.csv', condRows.join('\n')),
    makeFile('referrals.csv', refRows.join('\n')),
  ]);

  const scan = scanSourceSchema(bundle, { minCellCount: 5 });
  const topValIdx = scan.headers.indexOf('top_values_censored');
  const getTop = (tbl, col) => scan.rows.find(r => r[0] === tbl && r[1] === col)?.[topValIdx];

  assert.equal(getTop('diabetic_data', 'patient_nbr'), '[identifier values omitted]');
  assert.equal(getTop('diabetic_data', 'encounter_id'), '[identifier values omitted]');
  assert.equal(getTop('payer_transitions', 'patient'), '[identifier values omitted]');
  assert.equal(getTop('payer_transitions', 'memberid'), '[identifier values omitted]');
  assert.equal(getTop('payer_transitions', 'owner_name'), '[identifier values omitted]');
  assert.equal(getTop('conditions', 'patient'), '[identifier values omitted]');
  assert.equal(getTop('conditions', 'encounter'), '[identifier values omitted]');
  assert.equal(getTop('referrals', 'ref_key'), '[identifier values omitted]', 'UUID/foreign-key column referencing censored IDs must be censored');

  // Zero leakage of raw patient IDs, UUIDs, or owner names in CSV
  assert.ok(!scan.csv.includes('1660290'));
  assert.ok(!scan.csv.includes('Avelina400'));
  assert.ok(!scan.csv.includes('277e995d-a4a3-1d51'));

  // Explicit list of censored columns in details, mapping JSON, and user-facing note
  const censoredNames = new Set(scan.details.censoredColumns.map(c => `${c.table}.${c.column}`));
  assert.ok(censoredNames.has('diabetic_data.patient_nbr'));
  assert.ok(censoredNames.has('payer_transitions.owner_name'));
  assert.ok(censoredNames.has('referrals.ref_key'));
  assert.ok(scan.note.includes('diabetic_data.patient_nbr'));
  assert.ok(scan.mappingSpecJson.censoredColumns.length === scan.details.censoredColumns.length);

  // Control: ordinary clinical columns retain exact top-value frequencies
  assert.ok(getTop('diabetic_data', 'race').includes('Caucasian (15)'));
  assert.ok(getTop('payer_transitions', 'ownership').includes('Self (16)'));
  assert.ok(getTop('conditions', 'description').includes('Diabetes mellitus (16)'));
  assert.ok(getTop('referrals', 'category').includes('Routine (16)'));

  // Review 1 #2: dictionary/code tables must not seed FK pools or censor clinical code columns,
  // while a renamed patient-ID column in another table is still caught via FK propagation.
  const codes = Array.from({ length: 30 }, (_, i) => String(44054000 + i));
  const codeBundle = await loadOmopFiles([
    makeFile('code_dictionary.csv', ['code,description', ...codes.map((c, i) => `${c},Disease ${i}`)].join('\n')),
    makeFile('diagnoses.csv', [
      'patient_id,code,ward,postcode',
      ...Array.from({ length: 120 }, (_, i) => `${100000 + (i % 30)},${codes[i % 6]},W${i % 3},${4000 + (i % 5)}`),
    ].join('\n')),
    makeFile('followups.csv', [
      'link_ref,status',
      ...Array.from({ length: 120 }, (_, i) => `${100000 + (i % 30)},done`),
    ].join('\n')),
    makeFile('concept.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code',
      ...codes.map((c, i) => `${201000 + i},Name ${i},Condition,SNOMED,Finding,S,${c}`),
    ].join('\n')),
    makeFile('condition_occurrence.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_source_value',
      ...Array.from({ length: 120 }, (_, i) => `${i + 1},${i % 20},${201000 + (i % 5)},2020-01-01,${codes[i % 5]}`),
    ].join('\n')),
  ]);
  const codeScan = scanSourceSchema(codeBundle, { minCellCount: 5 });
  const codeTopIdx = codeScan.headers.indexOf('top_values_censored');
  const getCodeTop = (tbl, col) => codeScan.rows.find(r => r[0] === tbl && r[1] === col)?.[codeTopIdx];
  assert.equal(getCodeTop('diagnoses', 'patient_id'), '[identifier values omitted]');
  assert.equal(getCodeTop('followups', 'link_ref'), '[identifier values omitted]', 'renamed patient FK must still be censored');
  assert.ok(getCodeTop('diagnoses', 'code').includes('44054000 (20)'), 'diagnoses.code must keep value frequencies');
  assert.ok(getCodeTop('condition_occurrence', 'condition_source_value').includes('44054000 (24)'), 'condition_source_value must keep frequencies');
  assert.ok(!codeScan.details.censoredColumns.some(c => c.table === 'code_dictionary' && c.column === 'code'));
  assert.ok(!codeScan.details.censoredColumns.some(c => c.table === 'concept' && c.column === 'concept_code'));
});

test('omop-3-02: note-deid redacts 2-digit-year, dotted, compact, lowercase and yearless dates and avoids "Verified clean" wording', async () => {
  const dateNotes = [
    ['Admitted 15-Mar-23 with chest pain.', '15-Mar-23'],
    ['Seen in clinic 15.03.2023 for follow-up.', '15.03.2023'],
    ['Discharged on 20230315 in stable condition.', '20230315'],
    ['Next visit march 15, 2023 at 10 am.', 'march 15, 2023'],
    ['Surgery performed 15 March without complication.', '15 March'],
    ['Seen again 3/5 with cough.', '3/5'],
    ['Admitted 2023/3/5, discharged 5.3.23.', '5.3.23'],
  ];
  for (const [text, leaked] of dateNotes) {
    const res = scrubClinicalNoteText(text);
    assert.ok(res.scrubbed.includes('[REDACTED_DATE]'), `Expected [REDACTED_DATE] for "${text}", got "${res.scrubbed}"`);
    assert.ok(!res.scrubbed.includes(leaked), `Leaked "${leaked}" in "${res.scrubbed}"`);
    assert.ok(res.phiCount >= 1);
  }

  // Control: clinical fractions, modal "may", version numbers, acuity/pain scores, day counts and invalid compact dates stay untouched
  const controls = [
    'Patient may 2 days later titrate dose.',
    'Motor strength 4/5 in left arm.',
    'Grade 2/6 systolic murmur heard.',
    'Take 1/2 tablet daily.',
    'Firmware v1.2.3 installed.',
    'Protein 1.05.23 lot; version 2.10.12',
    'Invalid code 20200230 logged.',
    'Pain 7/10 after surgery, 3/10 next morning.',
    'Visual acuity 6/12 and 6/9 after correction.',
    'Discharge on day 2 mar gravis.',
  ];
  for (const text of controls) {
    const res = scrubClinicalNoteText(text);
    assert.equal(res.phiCount, 0, `False positive on control "${text}" -> "${res.scrubbed}"`);
    assert.equal(res.scrubbed, text);
  }

  // Clean-note audit PASS wording must advise manual review rather than claiming "Verified clean"
  const cleanBundle = await loadOmopFiles([
    makeFile('note.csv', 'note_id,person_id,note_date,note_title,note_text\n1,1,2024-01-02,Lab,"Normal electrolytes."\n'),
  ]);
  const cleanAudit = runNoteDeidAudit(cleanBundle, { minCellCount: 0 });
  assert.equal(cleanAudit.rows[0][2], 'PASS');
  assert.ok(!/verified clean/i.test(cleanAudit.rows[0][6]));
  assert.match(cleanAudit.rows[0][6], /review.*manually/i);

  // Review 2: table-driven regression for dates in sentences with score words vs genuine clinical scores and vitals
  const review2Redact = [
    ['Pain since 3/15', 'Pain since [REDACTED_DATE]'],
    ['Pain started 3/15, seen 3/22', 'Pain started [REDACTED_DATE], seen [REDACTED_DATE]'],
    ['Grade 2 sprain on 03/12, review 04/02', 'Grade 2 sprain on [REDACTED_DATE], review [REDACTED_DATE]'],
    ['BP checked 3/15', 'BP checked [REDACTED_DATE]'],
    ['BP high on 12/28 and 12/30', 'BP high on [REDACTED_DATE] and [REDACTED_DATE]'],
    ['Pain score recorded on 11/14', 'Pain score recorded on [REDACTED_DATE]'],
    ['Seen 3/15 for pain', 'Seen [REDACTED_DATE] for pain'],
    ['Chest pain onset 11/25', 'Chest pain onset [REDACTED_DATE]'],
    ['Reflex exam done 02/14', 'Reflex exam done [REDACTED_DATE]'],
    ['Vision clinic 10/16', 'Vision clinic [REDACTED_DATE]'],
    ['Large scale study visit 12/20', 'Large scale study visit [REDACTED_DATE]'],
    ['Motor vehicle accident 3/15', 'Motor vehicle accident [REDACTED_DATE]'],
    ['Seen 10/10', 'Seen [REDACTED_DATE]'],
    ['Motor vehicle accident on 3/15/2024', 'Motor vehicle accident on [REDACTED_DATE]'],
    ['Pain since 3/15/24', 'Pain since [REDACTED_DATE]'],
    ['Pulse steady; 95 M admitted', 'Pulse steady; [REDACTED_AGE_90+] admitted'],
    ['BP stable, 92F seen', 'BP stable, [REDACTED_AGE_90+] seen'],
    ['Follow-up day 3 Mar 2023', 'Follow-up day [REDACTED_DATE]'],
    ['Patient admitted day of 3 Mar', 'Patient admitted day of [REDACTED_DATE]'],
    ['ward 5 Mar', 'ward [REDACTED_DATE]'],
    ['GCS 12/15, transferred 12/15', 'GCS 12/15, transferred [REDACTED_DATE]'],
    ['Temp was 99 F, 93 F patient', 'Temp was 99 F, [REDACTED_AGE_90+] patient'],
  ];
  for (const [input, expected] of review2Redact) {
    assert.equal(scrubClinicalNoteText(input).scrubbed, expected, `Expected redaction for "${input}"`);
  }

  const review2Keep = [
    'Pain 7/10 today, was 9/10',
    'BP 12/8 at rest',
    'Visual acuity OD 6/12, OS 6/18',
    'Motor power 4/5 in both arms',
    'GCS 12/15 on arrival',
    'Titer 1/20',
    'Pain score rest 3/10 movement 8/10',
    'T 98 F',
    'Vitals: 98 F',
    'Temp was 99 F',
  ];
  for (const input of review2Keep) {
    const res = scrubClinicalNoteText(input);
    assert.equal(res.phiCount, 0, `False positive on "${input}" -> "${res.scrubbed}"`);
    assert.equal(res.scrubbed, input);
  }
});

test('omop-3-03: note-deid redacts Unicode/accented names, ALL-CAPS honorifics and Signed: labels without breaking radiology terms', () => {
  const cases = [
    ['Reviewed by Dr. José Exámple today.', 'José'],
    ['Mr. Müllertest was admitted.', 'Müllertest'],
    ['Patient: JOSÉ TESTGARCÍA', 'TESTGARCÍA'],
    ['MRS TESTPATIENT was discharged home.', 'TESTPATIENT'],
    ['Signed: Exampla Testperson, MD', 'Testperson'],
    ['Referred by Dr. Øtestgaard.', 'Øtestgaard'],
    ['DR SMITH reviewed the chart.', 'SMITH'],
    ['**Signed:** Priya Sharma, MD', 'Sharma'],
    ['JOSE\u0301 GARCI\u0301A seen in clinic.', 'GARCI'],
  ];
  for (const [text, leaked] of cases) {
    const res = scrubClinicalNoteText(text);
    assert.ok(res.scrubbed.includes('[REDACTED_NAME]'), `Expected [REDACTED_NAME] for "${text}", got "${res.scrubbed}"`);
    assert.ok(!res.scrubbed.includes(leaked), `Leaked "${leaked}" in "${res.scrubbed}"`);
  }

  // Control: radiology/neurology abbreviations stay intact
  const controls = [
    'MR Brain without contrast.',
    'MR Angiography of the circle of Willis.',
    'History of MS Relapse last winter.',
    'DR Screening normal.',
  ];
  for (const text of controls) {
    const res = scrubClinicalNoteText(text);
    assert.equal(res.phiCount, 0, `False positive on "${text}" -> "${res.scrubbed}"`);
    assert.equal(res.scrubbed, text);
  }
});

test('omop-3-04: note-deid redacts Markdown-bold and varied MRN/patient-ID labels without false positives on clinical prose', () => {
  const cases = [
    ['**Medical Record Number:** G5361616', 'G5361616'],
    ['**MRN:** 7654321', '7654321'],
    ['MRN is 7654321', '7654321'],
    ['PatientID: 7654321', '7654321'],
    ['Hospital No. 7654321', '7654321'],
    ['Pt ID 7654321', '7654321'],
  ];
  for (const [text, leaked] of cases) {
    const res = scrubClinicalNoteText(text);
    assert.ok(res.scrubbed.includes('[REDACTED_MRN]'), `Expected [REDACTED_MRN] for "${text}", got "${res.scrubbed}"`);
    assert.ok(!res.scrubbed.includes(leaked), `Leaked "${leaked}" in "${res.scrubbed}"`);
  }

  const controls = [
    'Patient identified with asthma.',
    'Patient Identification OK.',
    'Hospital course stable.',
    'Unit 5 mg given.',
  ];
  for (const text of controls) {
    const res = scrubClinicalNoteText(text);
    assert.equal(res.phiCount, 0, `False positive on "${text}" -> "${res.scrubbed}"`);
    assert.equal(res.scrubbed, text);
  }
});

test('omop-3-05: note-deid redacts age+sex >89, numbered/alphanumeric/PO Box addresses and non-US phones while preserving clinical controls', () => {
  const cases = [
    ['Patient is a 92F with hip fracture.', '[REDACTED_AGE_90+]', '92F'],
    ['97 y.o F admitted from nursing home.', '[REDACTED_AGE_90+]', '97'],
    ['Lives at 123 5th Avenue.', '[REDACTED_ADDRESS]', '5th Avenue'],
    ['Lives at 12B Baker Street.', '[REDACTED_ADDRESS]', 'Baker Street'],
    ['Mail to PO Box 123.', '[REDACTED_ADDRESS]', 'PO Box 123'],
    ['Call (07) 3365 1111 to confirm.', '[REDACTED_PHONE]', '3365'],
    ['Contact +44 20 7946 0958.', '[REDACTED_PHONE]', '7946'],
  ];
  for (const [text, token, leaked] of cases) {
    const res = scrubClinicalNoteText(text);
    assert.ok(res.scrubbed.includes(token), `Expected ${token} for "${text}", got "${res.scrubbed}"`);
    assert.ok(!res.scrubbed.includes(leaked), `Leaked "${leaked}" in "${res.scrubbed}"`);
  }

  const controls = [
    'Temp 99F on arrival, afebrile now.',
    'Temperature 101F last night.',
    'T 98.6F, HR 72.',
    'Vitals: 98 F, 72 bpm',
    'BP 130/95 M',
    'Patient walked 100m without dyspnea.',
    '52F with mild asthma.',
    'Start amoxicillin 500 mg PO daily.',
    'Fluids 250-1000 mL infused.',
  ];
  for (const text of controls) {
    const res = scrubClinicalNoteText(text);
    assert.equal(res.phiCount, 0, `False positive on "${text}" -> "${res.scrubbed}"`);
    assert.equal(res.scrubbed, text);
  }
});

function recoverFromPublishedMatrix(matrix, comp) {
  const nRows = matrix.length;
  const nCols = matrix[0].length;
  const R = nRows + 1;
  const C = nCols + 1;
  const rowTotals = matrix.map(row => row.reduce((a, b) => a + b, 0));
  const colTotals = Array.from({ length: nCols }, (_, c) => matrix.reduce((a, row) => a + row[c], 0));
  const grandTotal = rowTotals.reduce((a, b) => a + b, 0);

  const isSup = Array.from({ length: R }, (_, r) => Array.from({ length: C }, (_, c) => {
    if (r < nRows && c < nCols) return comp.suppressed[r][c];
    if (r < nRows && c === nCols) return comp.rowTotalSuppressed[r];
    if (r === nRows && c < nCols) return comp.colTotalSuppressed[c];
    return comp.grandTotalSuppressed;
  }));
  const lo = Array.from({ length: R }, (_, r) => Array.from({ length: C }, (_, c) => {
    if (isSup[r][c]) return 1;
    if (r < nRows && c < nCols) return matrix[r][c];
    if (r < nRows && c === nCols) return rowTotals[r];
    if (r === nRows && c < nCols) return colTotals[c];
    return grandTotal;
  }));
  const hi = lo.map((row, r) => row.map((v, c) => (isSup[r][c] ? 1e6 : v)));

  const eqs = [];
  for (let r = 0; r < R; r += 1) {
    eqs.push([Array.from({ length: C - 1 }, (_, c) => [r, c]), [r, C - 1]]);
  }
  for (let c = 0; c < C; c += 1) {
    eqs.push([Array.from({ length: R - 1 }, (_, r) => [r, c]), [R - 1, c]]);
  }
  for (let it = 0; it < 200; it += 1) {
    for (const [terms, sumCell] of eqs) {
      const sl = terms.reduce((a, [r, c]) => a + lo[r][c], 0);
      const sh = terms.reduce((a, [r, c]) => a + hi[r][c], 0);
      lo[sumCell[0]][sumCell[1]] = Math.max(lo[sumCell[0]][sumCell[1]], sl);
      hi[sumCell[0]][sumCell[1]] = Math.min(hi[sumCell[0]][sumCell[1]], sh);
      for (const [r, c] of terms) {
        hi[r][c] = Math.min(hi[r][c], hi[sumCell[0]][sumCell[1]] - (sl - lo[r][c]));
        lo[r][c] = Math.max(lo[r][c], lo[sumCell[0]][sumCell[1]] - (sh - hi[r][c]));
      }
    }
  }
  const recovered = [];
  for (let r = 0; r < R; r += 1) {
    for (let c = 0; c < C; c += 1) {
      if (isSup[r][c] && lo[r][c] === hi[r][c]) {
        recovered.push(`${r},${c}=${lo[r][c]}`);
      }
    }
  }
  return recovered;
}

test('omop-3-17: disclosure complementary suppression blocks integer-bounds [suppressed]>=1 recovery across native table and 200 random tables', () => {
  // Exact 14-person GiBleed native-subset cross-tab shape where Male row 1+1+1=3 previously pinned all 5 suppressed cells
  const nativeMat = [
    [0, 0, 4, 2, 0, 0, 0],
    [0, 0, 1, 1, 1, 5, 0],
    [0, 0, 0, 0, 0, 0, 0],
  ];
  const comp = applyComplementarySuppression(nativeMat, 5);
  assert.equal(
    findUniquelySolvableVars(nativeMat, comp.suppressed, comp.rowTotalSuppressed, comp.colTotalSuppressed, comp.grandTotalSuppressed).length,
    0,
  );
  assert.deepEqual(
    recoverFromPublishedMatrix(nativeMat, comp),
    [],
    'No suppressed cell or marginal may be uniquely recovered via [suppressed] >= 1 integer bounds',
  );
  assert.ok(comp.secondaryCount >= 2, 'Additional secondary suppression must break the 1+1+1=3 integer bound');

  // Control: table with all positive cells >= 5 requires zero suppression and keeps exact counts
  const safeMat = [
    [10, 12, 0],
    [8, 15, 6],
  ];
  const safeComp = applyComplementarySuppression(safeMat, 5);
  assert.equal(safeComp.primaryCount, 0);
  assert.equal(safeComp.secondaryCount, 0);
  assert.equal(safeComp.grandTotalSuppressed, false);

  // Deterministic 200-table fuzz check verifying 0 RREF leaks and 0 integer-bounds recoveries
  let seed = 0x13579bdf;
  const rng = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let t = 0; t < 200; t += 1) {
    const nR = 2 + Math.floor(rng() * 3);
    const nC = 2 + Math.floor(rng() * 6);
    const m = Array.from({ length: nR }, () => Array.from({ length: nC }, () => {
      const p = rng();
      if (p < 0.4) return 0;
      if (p < 0.75) return 1 + Math.floor(rng() * 4);
      return 5 + Math.floor(rng() * 25);
    }));
    const out = applyComplementarySuppression(m, 5);
    assert.equal(
      findUniquelySolvableVars(m, out.suppressed, out.rowTotalSuppressed, out.colTotalSuppressed, out.grandTotalSuppressed).length,
      0,
    );
    assert.deepEqual(recoverFromPublishedMatrix(m, out), []);
  }
});

test('omop-3-18: disclosure audit uses per-person reference year for date-shifted (MIMIC) and deceased patients and flags birth years after reference date', () => {
  // Date-shifted MIMIC-style cohort: per-person shifted epochs (2110..2205), ages 25..93 with 3 persons > 89
  const personRows = [];
  const obsRows = [];
  const specs = [
    [1, 8532, 2030, '2120-01-01', '2123-06-01'], // age 93 (>89)
    [2, 8507, 2060, '2149-01-01', '2151-04-15'], // age 91 (>89)
    [3, 8532, 2105, '2194-01-01', '2195-09-10'], // age 90 (>89)
    [4, 8507, 2120, '2144-01-01', '2145-02-01'], // age 25 (<30)
    [5, 8532, 2110, '2148-01-01', '2150-05-01'], // age 40 (30-49)
    [6, 8507, 2100, '2155-01-01', '2158-03-01'], // age 58 (50-64)
    [7, 8532, 2090, '2160-01-01', '2162-07-01'], // age 72 (65-79)
    [8, 8507, 2080, '2163-01-01', '2165-11-01'], // age 85 (80-89)
    [9, 8532, 2180, '2160-01-01', '2165-01-01'], // invalid: birth year 2180 > obs_end 2165!
  ];
  for (const [pid, gender, yob, s, e] of specs) {
    personRows.push([pid, gender, yob, 8527, 38003564]);
    obsRows.push([pid, pid, s, e, 32817]);
  }
  const shiftedBundle = {
    tableNames: ['person', 'observation_period'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], personRows),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id'], obsRows),
    },
  };

  const shiftedRes = runDisclosureAudit(shiftedBundle, { minCellCount: 0, generalizeBirthYear: true, maxDateShiftDays: 0, randomSeed: 7 });
  assert.equal(shiftedRes.details.dateShiftedEpoch, true);
  assert.equal(shiftedRes.stats['Ages > 89'], '3');
  assert.ok(shiftedRes.rows.some(r => r[1] === 'HIPAA Safe Harbor: Age > 89' && r[4] === '3'));
  assert.ok(shiftedRes.rows.some(r => r[1] === 'Data quality: Birth year after reference date' && r[4] === '1'));

  // Cross-tab Column Total: [<30=1, 30-49=1, 50-64=1, 65-79=1, 80-89=1, 90+=3, Unknown=1, Total=9]
  const colTotal = shiftedRes.details.table.rows[shiftedRes.details.table.rows.length - 1];
  assert.deepEqual(colTotal, ['Column Total', '1', '1', '1', '1', '1', '3', '1', '9']);

  // Exported de-identified person CSV must top-code the 3 over-89 persons to obsEndYear - 90 (2033, 2061, 2105)
  const deidYobs = new Set(shiftedRes.deidPersonCsv.trim().split('\n').slice(1).map(l => Number(l.split(',')[2])));
  assert.ok(!deidYobs.has(2030), '93-year-old birth year 2030 must be top-coded');
  assert.ok(deidYobs.has(2033), '93-year-old at obs_end 2123 must top-code to 2033');
  assert.ok(deidYobs.has(2061), '91-year-old at obs_end 2151 must top-code to 2061');
  assert.ok(deidYobs.has(2105), '90-year-old at obs_end 2195 must top-code to 2105');

  // Deceased historical patient (born 1920, died 1995 -> age 75) must not be overstated as > 89
  const deceasedBundle = {
    tableNames: ['person', 'death'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], [
        [1, 8532, 1920, 8527, 38003564],
        [2, 8507, 1975, 8527, 38003564],
      ]),
      death: makeTable(['person_id', 'death_date'], [
        [1, '1995-06-15'],
      ]),
    },
  };
  const decRes = runDisclosureAudit(deceasedBundle, { minCellCount: 0, maxDateShiftDays: 0, randomSeed: 1 });
  assert.equal(decRes.stats['Ages > 89'], '0', 'Deceased patient aged 75 at death must not be flagged as > 89');
  const decColTotal = decRes.details.table.rows[decRes.details.table.rows.length - 1];
  assert.equal(decColTotal[4], '1', 'Deceased 75-year-old must fall in 65–79 band');

  // Review 1 #1: open-end sentinel dates (2099-12-31, 9999-12-31, 2999-12-31) must NOT flip living persons to obs_end,
  // and a single future-shifted person only shifts that person while keeping ordinary persons at todayYear.
  const yr = new Date().getUTCFullYear();
  const buildSentinelBundle = sentinelEnd => {
    const pRows = [];
    const oRows = [];
    for (let i = 1; i <= 100; i += 1) {
      const yob = i <= 40 ? yr - 95 : yr - 35 - (i % 30);
      pRows.push([i, i % 2 ? 8507 : 8532, yob, 8527, 0]);
      oRows.push([i, i, '2000-01-01', sentinelEnd && i === 100 ? sentinelEnd : '2012-12-31', 32817]);
    }
    return {
      tableNames: ['person', 'observation_period'],
      tables: {
        person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], pRows),
        observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id'], oRows),
      },
    };
  };
  for (const sent of [null, '2099-12-31', '9999-12-31', '2999-12-31']) {
    const res = runDisclosureAudit(buildSentinelBundle(sent), { minCellCount: 5, randomSeed: 3 });
    assert.equal(res.details.agesOver89, '40', `Sentinel ${sent} must keep 40 living 95-year-olds reported`);
    assert.equal(res.details.dateShiftedEpoch, false, `Sentinel ${sent} must not trigger date-shifted epoch`);
    assert.equal(res.details.dateShiftedPersons, '0');
  }
  const oneShifted = runDisclosureAudit(buildSentinelBundle('2205-01-01'), { minCellCount: 5, randomSeed: 3 });
  assert.equal(oneShifted.details.agesOver89, '41', '40 ordinary 95-year-olds must still be counted alongside 1 shifted person');
  assert.equal(oneShifted.details.dateShiftedEpoch, true);
  assert.equal(oneShifted.details.dateShiftedPersons, '[suppressed]', 'single shifted person count must respect small-cell suppression');

  // Mixed dataset: 10 ordinary living persons (6 aged 95) + 10 shifted persons (6 aged 92 at obs_end)
  const mixedPRows = [];
  const mixedORows = [];
  for (let i = 1; i <= 10; i += 1) {
    mixedPRows.push([i, i % 2 ? 8507 : 8532, i <= 6 ? yr - 95 : yr - 50, 8527, 0]);
    mixedORows.push([i, i, '2000-01-01', '2012-12-31', 32817]);
  }
  for (let i = 11; i <= 20; i += 1) {
    const obsEnd = 2140 + (i - 11);
    mixedPRows.push([i, i % 2 ? 8507 : 8532, i <= 16 ? obsEnd - 92 : obsEnd - 45, 8527, 0]);
    mixedORows.push([i, i, `${obsEnd - 2}-01-01`, `${obsEnd}-06-01`, 32817]);
  }
  const mixedRes = runDisclosureAudit({
    tableNames: ['person', 'observation_period'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], mixedPRows),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id'], mixedORows),
    },
  }, { minCellCount: 5, randomSeed: 5 });
  assert.equal(mixedRes.details.dateShiftedEpoch, true);
  assert.equal(mixedRes.details.dateShiftedPersons, '10');
  assert.equal(mixedRes.details.agesOver89, '12');
});
