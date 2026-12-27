import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8 } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import {
  CLINICAL_OR_ABSTRACT_NOUN_SUFFIX_RE,
  COMMON_GIVEN_NAMES,
  COMMON_SURNAMES,
  GENERIC_DRUG_NAME_RE,
  extractSafeNoteYear,
  runNoteDeidAudit,
  scrubClinicalNoteText,
} from '../src/note-deid.js';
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

test('note-deid extracts only 4-digit year from non-ISO note_date and clears unparseable or 2-digit-year dates', async () => {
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

  // Control: redactDates=false preserves raw/loaded note_date values
  const unredacted = runNoteDeidAudit(bundle, { redactDates: false, minCellCount: 0 });
  assert.match(unredacted.scrubbedCsv, /,(?:3\/3\/2023|2023-03-03),/);
  assert.ok(unredacted.scrubbedCsv.includes(',03-MAR-23,'));
  assert.ok(unredacted.scrubbedCsv.includes(',not-a-date,'));
});

test('source-scan censors *_nbr, bare entity/UUID columns, owner_name and cross-table foreign keys while preserving clinical values', async () => {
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

  // Dictionary/code tables must not seed FK pools or censor clinical code columns,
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

test('note-deid redacts 2-digit-year, dotted, compact, lowercase and yearless dates and avoids "Verified clean" wording', async () => {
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

  // Table-driven regression for dates in sentences with score words vs genuine clinical scores and vitals
  const scoreDateRedact = [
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
  for (const [input, expected] of scoreDateRedact) {
    assert.equal(scrubClinicalNoteText(input).scrubbed, expected, `Expected redaction for "${input}"`);
  }

  const scoreDateKeep = [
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
  for (const input of scoreDateKeep) {
    const res = scrubClinicalNoteText(input);
    assert.equal(res.phiCount, 0, `False positive on "${input}" -> "${res.scrubbed}"`);
    assert.equal(res.scrubbed, input);
  }
});

test('note-deid redacts Unicode/accented names, ALL-CAPS honorifics and Signed: labels without breaking radiology terms', () => {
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

test('note-deid redacts Markdown-bold and varied MRN/patient-ID labels without false positives on clinical prose', () => {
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

test('note-deid redacts age+sex >89, numbered/alphanumeric/PO Box addresses and non-US phones while preserving clinical controls', () => {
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

test('disclosure complementary suppression blocks integer-bounds [suppressed]>=1 recovery across native table and 200 random tables', () => {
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

test('disclosure audit uses per-person reference year for date-shifted (MIMIC) and deceased patients and flags birth years after reference date', () => {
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

  // Open-end sentinel dates (2099-12-31, 9999-12-31, 2999-12-31) must NOT flip living persons to obs_end,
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

test('disclosure audit hides primary/secondary split, aligns k-anonymity with exported birth years, preserves sentinel dates and suppresses small complements', () => {
  const yr = new Date().getUTCFullYear();

  // 1) Published report must NOT expose primary/secondary breakdown (which on [4,4,0,...] with total=8 would prove both cells are 4)
  const pairRows = [];
  for (let i = 1; i <= 4; i += 1) pairRows.push([i, 8532, yr - 25, 8527, 0]); // Female <30: 4
  for (let i = 5; i <= 8; i += 1) pairRows.push([i, 8532, yr - 40, 8527, 0]); // Female 30-49: 4
  const pairRes = runDisclosureAudit({
    tableNames: ['person'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], pairRows),
    },
  }, { minCellCount: 5, randomSeed: 1 });
  assert.equal('Suppressed Cells (1° / 2°)' in pairRes.stats, false);
  assert.equal('primarySuppressedCells' in pairRes.details, false);
  assert.equal('secondarySuppressedCells' in pairRes.details, false);
  assert.ok(!/primary\s*\(\d+\)/i.test(pairRes.note), 'Note must not publish primary vs secondary suppression counts');
  // Compare [4,4] vs [3,5] with threshold 5: identical masked cross-tab must report identical Suppressed Cells count
  const splitRows = [];
  for (let i = 1; i <= 3; i += 1) splitRows.push([i, 8532, yr - 25, 8527, 0]);
  for (let i = 4; i <= 8; i += 1) splitRows.push([i, 8532, yr - 40, 8527, 0]);
  const splitRes = runDisclosureAudit({
    tableNames: ['person'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], splitRows),
    },
  }, { minCellCount: 5, randomSeed: 1 });
  assert.deepEqual(pairRes.details.table.rows, splitRes.details.table.rows);
  assert.equal(pairRes.details.suppressedCells, splitRes.details.suppressedCells, 'Identical masked tables must report identical Suppressed Cells count');
  assert.equal(pairRes.stats['Suppressed Cells'], splitRes.stats['Suppressed Cells']);
  assert.equal(pairRes.details.suppressedCells, 4, 'Must count final masked interior + marginal cells directly');

  // 1b) [2,2,2] vs [1,1,4] with kThreshold=5 or kThreshold=2, and [5,5,5] vs [2,6,7] with kThreshold=5, minCellCount=10:
  //     neither finding severity, PASS vs HIGH, riskyPersons, nor chart buckets may leak minK >= kThreshold when minK < minCellCount
  const makeGenderSplit = (counts, kThreshold = 5, minCellCount = 5) => {
    const rows = [];
    const genders = [8532, 8507, 0];
    let pid = 1;
    counts.forEach((cnt, gi) => {
      for (let i = 0; i < cnt; i += 1) {
        rows.push([pid, genders[gi], yr - 25, 8527, 0]);
        pid += 1;
      }
    });
    return runDisclosureAudit({
      tableNames: ['person'],
      tables: { person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], rows) },
    }, { kThreshold, minCellCount, randomSeed: 1 });
  };
  for (const [a, b, kT, mC] of [
    [[2, 2, 2], [1, 1, 4], 5, 5],
    [[2, 2, 2], [1, 1, 4], 2, 5],
    [[5, 5, 5], [2, 6, 7], 5, 10],
  ]) {
    const resA = makeGenderSplit(a, kT, mC);
    const resB = makeGenderSplit(b, kT, mC);
    assert.deepEqual(resA.details.table.rows, resB.details.table.rows);
    assert.deepEqual(resA.rows, resB.rows, `Findings must not distinguish [${a}] from [${b}] at k=${kT}, minCell=${mC}`);
    assert.deepEqual(resA.stats, resB.stats, `KPIs must not distinguish [${a}] from [${b}] at k=${kT}, minCell=${mC}`);
    assert.deepEqual(resA.plot, resB.plot, `Chart must not distinguish [${a}] from [${b}] at k=${kT}, minCell=${mC}`);
    assert.equal(resA.details.riskyClasses, '[suppressed]');
  }

  // 2) death_datetime fallback when death_date column exists but is null
  const deathDtRes = runDisclosureAudit({
    tableNames: ['person', 'death'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], [
        [1, 8532, 2031, 8527, 0],
      ]),
      death: makeTable(['person_id', 'death_date', 'death_datetime'], [
        [1, null, '2126-05-01T10:00:00'],
      ]),
    },
  }, { minCellCount: 0, generalizeBirthYear: false, maxDateShiftDays: 0, randomSeed: 1 });
  assert.equal(deathDtRes.details.agesOver89, '1');
  assert.ok(deathDtRes.deidPersonCsv.includes(',2036,'), 'Null death_date must fall back to populated death_datetime for age>89 top-coding');

  // 2) Shifted persons top-coded to distinct exported birth years (2031..2035) must report minK=1 and riskyPersons=5
  const topCodePRows = [];
  const topCodeORows = [];
  for (let i = 1; i <= 5; i += 1) {
    topCodePRows.push([i, 8532, 2030, 8527, 0]);
    topCodeORows.push([i, i, `2115-01-01`, `${2120 + i}-06-01`, 32817]);
  }
  const topCodeRes = runDisclosureAudit({
    tableNames: ['person', 'observation_period'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], topCodePRows),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id'], topCodeORows),
    },
  }, { minCellCount: 0, kThreshold: 5, generalizeBirthYear: true, maxDateShiftDays: 0, randomSeed: 1 });
  assert.equal(topCodeRes.details.minK, '1');
  assert.equal(topCodeRes.details.riskyPersons, '5');

  // 3) Open-ended observation period (2110..9999-12-31) must NOT mask a later clinical measurement in 2126,
  //    sentinel dates must be preserved UNCHANGED (keeping CDM NOT NULL end date valid without leaking shift
  //    or overflowing into '+010000'), and later intervals for the same person must merge into the open period
  const openEndBundle = {
    tableNames: ['person', 'observation_period', 'measurement'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], [
        [1, 8532, 2031, 8527, 0],
      ]),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id'], [
        [1, 1, '2110-01-01', '9999-12-31', 32817],
        [2, 1, '2120-01-01', '2125-06-01', 32817],
      ]),
      measurement: makeTable(['measurement_id', 'person_id', 'measurement_concept_id', 'measurement_date'], [
        [1, 1, 3004501, '2126-05-10'],
      ]),
    },
  };
  for (const seed of [1, 2, 3, 4]) {
    const openRes = runDisclosureAudit(openEndBundle, {
      minCellCount: 0,
      generalizeBirthYear: false,
      maxDateShiftDays: 30,
      randomSeed: seed,
    });
    assert.equal(openRes.details.agesOver89, '1', 'Person born 2031 with measurement in 2126 is age 95 (>89)');
    assert.ok(openRes.deidPersonCsv.includes(',2036,'), 'Age 95 at 2126 must top-code birth year to 2036');
    const obsDataRows = openRes.deidObsCsv.trim().split('\n').slice(1);
    assert.equal(obsDataRows.length, 1, `Seed ${seed} must merge later interval inside open-ended observation period`);
    const exportedEnd = obsDataRows[0].split(',')[3];
    assert.equal(exportedEnd, '9999-12-31', `Seed ${seed} must keep open-end sentinel unchanged rather than shifting or clearing it`);
    assert.ok(!openRes.deidObsCsv.includes('+010000'), `Seed ${seed} must never overflow year 9999`);
  }

  // 3b) Start date right before an open-end sentinel (2099-12-30..2099-12-31) must never invert start > end after shifting,
  //     a valid shifted start on 2099-12-31..2100-01-01 must shift normally, a 2099-12-31..9999-12-31 start must still
  //     count as shifted age reference for someone born in 1990, and non-date text starting with 9999 must never echo verbatim
  const boundaryObsRes = runDisclosureAudit({
    tableNames: ['person', 'observation_period'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], [
        [1, 8532, 1980, 8527, 0],
        [2, 8507, 2050, 8527, 0],
        [3, 8532, 1990, 8527, 0],
        [4, 8507, 1985, 8527, 0],
      ]),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id'], [
        [1, 1, '2099-12-30', '2099-12-31', 32817],
        [2, 2, '2099-12-31', '2100-01-01', 32817],
        [3, 3, '2099-12-31', '9999-12-31', 32817],
        [4, 4, '9999 MRN: 123456', '2020-01-01', 32817],
      ]),
    },
  }, { minCellCount: 0, generalizeBirthYear: false, maxDateShiftDays: 30, randomSeed: 1 });
  assert.equal(boundaryObsRes.details.agesOver89, '2', 'Both 1980 (obs 2099-12-30) and 1990 (obs 2099-12-31..9999-12-31) are aged >89');
  assert.ok(boundaryObsRes.deidPersonCsv.includes(',2009,'), 'Age 109 at 2099 start must top-code birth year to 2009');
  assert.ok(!boundaryObsRes.deidObsCsv.includes('9999 MRN: 123456'), 'Unvalidated text starting with 9999 must never echo verbatim');
  for (const line of boundaryObsRes.deidObsCsv.trim().split('\n').slice(1)) {
    const cols = line.split(',');
    if (cols[2] && cols[3]) {
      assert.ok(cols[2] <= cols[3], `Shifted start (${cols[2]}) must never exceed end (${cols[3]})`);
    }
  }

  // 3c) phiPatternHits must suppress when any individual PHI finding is suppressed (by small cell OR grandTotalSuppressed)
  const phiSubRes = runDisclosureAudit({
    tableNames: ['person'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id', 'email_col', 'ssn_col'], [
        ...Array.from({ length: 10 }, (_, i) => [i + 1, 8532, yr - 40, 8527, 0, `u${i}@example.org`, i < 2 ? '123-45-6789' : '']),
      ]),
    },
  }, { minCellCount: 5, randomSeed: 1 });
  assert.equal(phiSubRes.details.phiPatternHits, '[suppressed]', 'phiPatternHits must be suppressed when any PHI finding is suppressed');

  const grandTotalPhiRes = runDisclosureAudit({
    tableNames: ['person'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id', 'email_a', 'email_b'], [
        [1, 8532, yr - 20, 8527, 0, 'a1@example.org', 'b1@example.org'],
        [2, 8532, yr - 40, 8527, 0, 'a2@example.org', 'b2@example.org'],
        [3, 8532, yr - 55, 8527, 0, 'a3@example.org', 'b3@example.org'],
        [4, 8532, yr - 70, 8527, 0, 'a4@example.org', 'b4@example.org'],
        [5, 8532, yr - 85, 8527, 0, 'a5@example.org', 'b5@example.org'],
        [6, 8532, yr - 95, 8527, 0, 'a6@example.org', ''],
      ]),
    },
  }, { minCellCount: 5, randomSeed: 1 });
  assert.equal(grandTotalPhiRes.details.totalPersons, '[suppressed]');
  assert.equal(grandTotalPhiRes.details.phiPatternHits, '[suppressed]', 'phiPatternHits must be suppressed when grandTotalSuppressed masks a PHI finding');

  // 4) Birth-year anomaly count must suppress small complements (5 of 6 -> complement is 1 < 5)
  const compPRows = [];
  for (let i = 1; i <= 5; i += 1) compPRows.push([i, 8532, yr + 20, 8527, 0]);
  compPRows.push([6, 8532, yr - 40, 8527, 0]);
  const compRes = runDisclosureAudit({
    tableNames: ['person'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], compPRows),
    },
  }, { minCellCount: 5, randomSeed: 1 });
  assert.equal(compRes.details.birthYearAfterRef, '[suppressed]');
  const anomalyRow = compRes.rows.find(r => r[1] === 'Data quality: Birth year after reference date');
  assert.ok(anomalyRow);
  assert.equal(anomalyRow[4], '[suppressed]', 'Finding row must suppress birth-year anomaly when complement < minCellCount');
});

test('source-scan censors concatenated/numbered identifier columns, omits individual UUIDs, catches single-value FKs and patient_code, and runs in linear time', async () => {
  const repeatedUuid = '277e995d-a4a3-1d51-9deb-c4f147240479';
  const phiRows = ['address1,homephone,mrn2,patient_name_1,patient_code,mixed_col'];
  for (let i = 0; i < 10; i += 1) {
    phiRows.push(`12 Baker Street,0455123456,ABC1234,Jane Smith,PAT998877,${i < 5 ? repeatedUuid : 'unknown'}`);
  }
  const singleFkRows = ['alias_ref,ehr_ref,other_ref,contact_text,phone_year,spaced_phone,uk_mobile,phone_date,phone_date2,phone_slash,fr_hyphen,fr_dot,uk_mixed,numeric_ref,id_map_ref,status'];
  for (let i = 0; i < 10; i += 1) {
    singleFkRows.push(`PAT998877,PAT998877,${i < 5 ? 'PAT998877' : 'unknown'},${i < 5 ? '+442079460958' : '+44 (0)20 7946 0958'},Call +44 20 7946 0958 2024,+44    20 7946 0958,+44 7911 123456,Call +44 20 7946 0958 03-05-2024,Call +44 20 7946 0958 05-06-24,Call +44 7911 123456/office,+33-6-45-67-89-01,+33.6.12.34.56.78,+44 20.7946.0958,20250327,20260415,active`);
  }
  const patMapRows = ['patient_code,person_code,mixed_col'];
  for (let i = 0; i < 10; i += 1) {
    patMapRows.push(`${i < 5 ? 'MAPID7788' : 'unknown'},20250327,${i < 5 ? repeatedUuid : 'unknown'}`);
  }
  const idMapRows = ['patient_code,source_sys'];
  for (let i = 0; i < 10; i += 1) {
    idMapRows.push('20260415,EHR');
  }
  const mapDestRows = ['alt_ref,external_patient_code,label'];
  for (let i = 0; i < 10; i += 1) {
    mapDestRows.push('PAT998877,PAT998877,primary');
  }
  const patMapRefRows = ['ext_ref,note'];
  for (let i = 0; i < 10; i += 1) {
    patMapRefRows.push('MAPID7788,ok');
  }
  const vocabRows = ['concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,concept_code'];
  for (let i = 0; i < 10; i += 1) {
    vocabRows.push(`${1000 + i},Term ${i},Condition,SNOMED,Clinical Finding,C${i}`);
  }
  const bundle = await loadOmopFiles([
    makeFile('intake.csv', phiRows.join('\n')),
    makeFile('linked.csv', singleFkRows.join('\n')),
    makeFile('patient_mapping.csv', patMapRows.join('\n')),
    makeFile('id_mapping.csv', idMapRows.join('\n')),
    makeFile('mapping.csv', mapDestRows.join('\n')),
    makeFile('patient_links.csv', patMapRefRows.join('\n')),
    makeFile('concept.csv', vocabRows.join('\n')),
  ]);

  const scan = scanSourceSchema(bundle, { minCellCount: 5 });
  const topIdx = scan.headers.indexOf('top_values_censored');
  const getTop = (tbl, col) => scan.rows.find(r => r[0] === tbl && r[1] === col)?.[topIdx];

  for (const col of ['address1', 'homephone', 'mrn2', 'patient_name_1', 'patient_code']) {
    assert.equal(getTop('intake', col), '[identifier values omitted]', `Column ${col} must be censored`);
  }
  assert.equal(getTop('linked', 'alias_ref'), '[identifier values omitted]', 'Single-value FK matching patient_code pool must be censored');
  assert.equal(getTop('linked', 'ehr_ref'), '[identifier values omitted]', 'ehr_ref must not be skipped by measure-name heuristic');
  assert.equal(getTop('patient_mapping', 'patient_code'), '[identifier values omitted]', 'patient_mapping must not be treated as a vocabulary table');
  assert.equal(getTop('patient_links', 'ext_ref'), '[identifier values omitted]', 'patient_mapping.patient_code must propagate to foreign keys');
  assert.ok(!scan.csv.includes('12 Baker Street'));
  assert.ok(!scan.csv.includes('0455123456'));
  assert.ok(!scan.csv.includes('ABC1234'));
  assert.ok(!scan.csv.includes('Jane Smith'));
  assert.ok(!scan.csv.includes('PAT998877'), 'Mixed other_ref must not expose pooled identifier PAT998877');
  assert.ok(!scan.csv.includes('MAPID7788'));
  assert.equal(getTop('linked', 'numeric_ref'), '[identifier values omitted]', '8-digit date-like patient code FK must be censored');
  assert.equal(getTop('linked', 'id_map_ref'), '[identifier values omitted]', 'id_mapping.patient_code must propagate to foreign keys');
  assert.equal(getTop('mapping', 'alt_ref'), '[identifier values omitted]', 'mapping.alt_ref holding pooled patient code must be censored');
  assert.equal(getTop('mapping', 'external_patient_code'), '[identifier values omitted]', 'external_patient_code must be censored as an entity identifier');
  assert.ok(!scan.csv.includes('20250327'), 'Compact 8-digit patient code must not leak via date type inference');
  assert.ok(!scan.csv.includes('20260415'), 'id_mapping patient_code must not leak in linked tables');
  assert.ok(!scan.transferCsv.includes('20250327'));
  assert.ok(!scan.transferCsv.includes('20260415'));
  assert.ok(!scan.csv.includes('79460958'), 'International E.164 phone must be omitted/censored');
  assert.ok(!scan.csv.includes('7946 0958'), 'Grouped international phone including spaced/date/trailing-year variants must be omitted/censored');
  assert.ok(!scan.csv.includes('7946.0958'), 'Mixed-dot international phone (+44 20.7946.0958) must be omitted/censored');
  assert.ok(!scan.csv.includes('67-89-01'), 'French hyphenated international phone (+33-6-45-67-89-01) must be omitted/censored');
  assert.ok(!scan.csv.includes('34.56.78'), 'French dotted international phone (+33.6.12.34.56.78) must be omitted/censored');
  assert.ok(!scan.csv.includes('123456'), 'UK mobile (+44 7911 123456 and /office) must be omitted/censored');
  assert.ok(!scan.transferCsv.includes('7946 0958'));
  assert.ok(!scan.transferCsv.includes('123456'));
  assert.ok(!scan.csv.includes(repeatedUuid), 'Individual UUID in mixed column must be omitted from frequency output');
  assert.ok(!scan.transferCsv.includes(repeatedUuid));
  assert.ok(!scan.transferCsv.includes('PAT998877'));
  assert.ok(getTop('intake', 'mixed_col').includes('unknown (5)'), 'Non-PHI value in mixed column stays visible');
  assert.ok(getTop('linked', 'other_ref').includes('unknown (5)'), 'Non-PHI value in mixed other_ref stays visible');
  assert.ok(getTop('patient_mapping', 'mixed_col').includes('unknown (5)'), 'Non-PHI value in patient_mapping stays visible');
  assert.ok(getTop('concept', 'domain_id').includes('Condition (10)'), 'Vocabulary domain_id retains frequencies');
  assert.ok(getTop('concept', 'vocabulary_id').includes('SNOMED (10)'), 'Vocabulary vocabulary_id retains frequencies');

  // Linear-time adversarial email input guard (no quadratic backtracking)
  const longDotted = `${'a.'.repeat(8000)}b`;
  const perfBundle = {
    tableNames: ['notes'],
    tables: { notes: makeTable(['comment'], [[longDotted], [longDotted]]) },
  };
  const t0 = performance.now();
  scanSourceSchema(perfBundle, { minCellCount: 5 });
  assert.ok(performance.now() - t0 < 500, 'Adversarial dotted string must scan in linear time');
});

test('note-deid covers attached/spaced MRNs, international phones, initials/particles, shifted years, uppercase streets, calendar validation, clinical exclusions and linear age performance', () => {
  const redactCases = [
    ['MRN1234567 seen in clinic.', '[REDACTED_MRN]', '1234567'],
    ['MRNAB12345 seen in clinic.', '[REDACTED_MRN]', 'AB12345'],
    ['MRN No.1234567 seen in clinic.', '[REDACTED_MRN]', '1234567'],
    ['Acct No.1234567 billed.', '[REDACTED_MRN]', '1234567'],
    ['Case No.1234567 reviewed.', '[REDACTED_MRN]', '1234567'],
    ['Claim No.AB12345 denied.', '[REDACTED_MRN]', 'AB12345'],
    ['MRN 1234567 left leg pain.', '[REDACTED_MRN] left leg pain.', '1234567'],
    ['MRN: 00123456 Good recovery.', '[REDACTED_MRN] Good recovery.', '00123456'],
    ['Patient ID: 1234567 lung cancer.', '[REDACTED_MRN] lung cancer.', '1234567'],
    ['MRN: 123456 last seen.', '[REDACTED_MRN] last seen.', '123456'],
    ['Patient ID: 123456 lives here.', '[REDACTED_MRN] lives here.', '123456'],
    ['MRN:\n\n1234567', '[REDACTED_MRN]', '1234567'],
    ['MRN\n\n1234567', '[REDACTED_MRN]', '1234567'],
    ['MR #\n\nAB442765', '[REDACTED_MRN]', 'AB442765'],
    ['Medical Record\n\n1234567', '[REDACTED_MRN]', '1234567'],
    ['Patient ID:\n\n\n1234567', '[REDACTED_MRN]', '1234567'],
    ['Medical Record2884795 reviewed.', '[REDACTED_MRN] reviewed.', '2884795'],
    ['Medical RecordAB772361 reviewed.', '[REDACTED_MRN] reviewed.', 'AB772361'],
    ['Med Rec2884795 reviewed.', '[REDACTED_MRN] reviewed.', '2884795'],
    ['CSN82097470 admitted.', '[REDACTED_MRN] admitted.', '82097470'],
    ['FIN12345678 billed.', '[REDACTED_MRN] billed.', '12345678'],
    ['NHS1234567890 verified.', '[REDACTED_MRN] verified.', '1234567890'],
    ['Surgery on Feb 5 L knee replaced.', 'Surgery on [REDACTED_DATE] L knee replaced.', 'Feb 5'],
    ['On June 4 G tube placed.', 'On [REDACTED_DATE] G tube placed.', 'June 4'],
    ['on May 7 g tube.', 'on [REDACTED_DATE] g tube.', 'May 7'],
    ['Jan 13 days after surgery.', '[REDACTED_DATE] days after surgery.', 'Jan 13'],
    ['Mar 4 min walk.', '[REDACTED_DATE] min walk.', 'Mar 4'],
    ['on Mar 14 weeks pregnant.', 'on [REDACTED_DATE] weeks pregnant.', 'Mar 14'],
    ['Jan 3 units RBC transfused.', '[REDACTED_DATE] units RBC transfused.', 'Jan 3'],
    ['Aug 20 g IV access.', '[REDACTED_DATE] g IV access.', 'Aug 20'],
    ['Sept 9 U/S abdomen.', '[REDACTED_DATE] U/S abdomen.', 'Sept 9'],
    ['admitted Apr 11th g.', 'admitted [REDACTED_DATE] g.', 'Apr 11th'],
    ['PatientIDAB12345 seen in clinic.', '[REDACTED_MRN]', 'AB12345'],
    ['PtIDAB12345 seen in clinic.', '[REDACTED_MRN]', 'AB12345'],
    ['Patient IDAB12345 seen in clinic.', '[REDACTED_MRN]', 'AB12345'],
    ['Patient\nID: 123456 seen in clinic.', '[REDACTED_MRN]', '123456'],
    ['Patient\n    ID: 123456 seen in clinic.', '[REDACTED_MRN]', '123456'],
    ['MRN\n: 1234567 seen in clinic.', '[REDACTED_MRN]', '1234567'],
    ['MRN:         1234567 admitted.', '[REDACTED_MRN]', '1234567'],
    ['MRN:\n1234567 admitted.', '[REDACTED_MRN]', '1234567'],
    ['MRN\n1234567 admitted.', '[REDACTED_MRN]', '1234567'],
    ['Patient ID:\r\nABC12345 admitted.', '[REDACTED_MRN]', 'ABC12345'],
    ['Patient ID\r\nABC12345 admitted.', '[REDACTED_MRN]', 'ABC12345'],
    ['Patient ID1234567 admitted.', '[REDACTED_MRN]', '1234567'],
    ['Unit No.123456 admitted.', '[REDACTED_MRN]', '123456'],
    ['Account123456 billed.', '[REDACTED_MRN]', '123456'],
    ['Age92 with chest pain.', '[REDACTED_AGE_90+]', '92'],
    ['Age:\n92 with chest pain.', '[REDACTED_AGE_90+]', '92'],
    ['Patient is 92    years old.', '[REDACTED_AGE_90+]', '92'],
    ['Patient is 92\nyears old.', '[REDACTED_AGE_90+]', '92'],
    ['Lives at 123 Baker\nStreet.', '[REDACTED_ADDRESS]', 'Baker'],
    ['Lives at 123 Old Baker\nStreet.', '[REDACTED_ADDRESS]', 'Baker'],
    ['123 Oak Dr. Springfield', '[REDACTED_ADDRESS] [REDACTED_NAME]', 'Springfield'],
    ['SpO2 98\nAttending Dr. Smith reviewed', 'SpO2 98\nAttending [REDACTED_NAME] reviewed', 'Smith'],
    ['SpO2 98 Attending Dr. Smith reviewed', '[REDACTED_ADDRESS] [REDACTED_NAME] reviewed', 'Smith'],
    ['SpO2 98 Attending Dr.\nSmith reviewed', '[REDACTED_ADDRESS] [REDACTED_NAME] reviewed', 'Smith'],
    ['ZIPcode: 02139 noted.', '[REDACTED_ZIP]', '02139'],
    ['Call +442079460958 for records.', '[REDACTED_PHONE]', '79460958'],
    ['Call +44 (0)20 7946 0958 today.', '[REDACTED_PHONE]', '7946'],
    ['Call +44    20 7946 0958 today.', '[REDACTED_PHONE]', '7946'],
    ['Call +33-6-45-67-89-01 today.', '[REDACTED_PHONE]', '67-89'],
    ['Call +33.6.12.34.56.78 today.', '[REDACTED_PHONE]', '34.56'],
    ['Call +44 20.7946.0958 today.', '[REDACTED_PHONE]', '7946'],
    ['Call +44.20.7946 0958 today.', '[REDACTED_PHONE]', '0958'],
    ['Call +44 7911 123456 today.', '[REDACTED_PHONE]', '123456'],
    ['Call +44 7911 123456/office.', '[REDACTED_PHONE]/office.', '123456'],
    ['Call +1 212 555 0123 HR 98.', '[REDACTED_PHONE] HR 98.', '0123'],
    ['Call +44 20 7946 0958 2024-05-05.', '[REDACTED_PHONE] [REDACTED_DATE]', '7946'],
    ['Call +44 20 7946 0958 03-05-2024.', '[REDACTED_PHONE] [REDACTED_DATE]', '7946'],
    ['Call +44 20 7946 0958 05-06-24.', '[REDACTED_PHONE] [REDACTED_DATE]', '7946'],
    ['Call +44 20 7946 0958 12/05/2024.', '[REDACTED_PHONE] [REDACTED_DATE]', '/05/2024'],
    ['Call +44 20 7946 0958 2024.', '[REDACTED_PHONE] 2024.', '7946'],
    ['Call +44 20 7946 0958 98 bpm.', '[REDACTED_PHONE] 98 bpm.', '7946'],
    ['Call +44 20 7946 0958 98%.', '[REDACTED_PHONE] 98%.', '7946'],
    ['Call +44 20 7946 0958 98 %.', '[REDACTED_PHONE] 98 %.', '7946'],
    ['Call +44 20 7946 0958 2 L oxygen.', '[REDACTED_PHONE] 2 L oxygen.', '7946'],
    ['Call +44 20 7946 0958 37 C.', '[REDACTED_PHONE] 37 C.', '7946'],
    ['Call +44 20 7946 0958 5 units insulin.', '[REDACTED_PHONE] 5 units insulin.', '7946'],
    ['Call +44 20 7946 0958 5 g IV.', '[REDACTED_PHONE] 5 g IV.', '7946'],
    ['Call +44 20 7946 0958 10 minutes.', '[REDACTED_PHONE] 10 minutes.', '7946'],
    ['Call +44 20 7946 0958 120/80 mmHg.', '[REDACTED_PHONE] 120/80 mmHg.', '7946'],
    ['Call +44 20 7946 0958 37.5 C.', '[REDACTED_PHONE] 37.5 C.', '7946'],
    ['Signed: J. Müller, MD', '[REDACTED_NAME]', 'Müller'],
    ['Signed: María del Río, MD', '[REDACTED_NAME]', 'Río'],
    ['Seen by Dr. van de Berg today.', '[REDACTED_NAME]', 'Berg'],
    ['Visit 2150-03-05 scheduled.', '[REDACTED_DATE]', '2150-03-05'],
    ['Patient is 92f with chest pain.', '[REDACTED_AGE_90+]', '92f'],
    ['Lives at 123 5TH AVENUE.', '[REDACTED_ADDRESS]', '5TH AVENUE'],
    ['Seen on 3/5 and 3/6 in clinic.', '[REDACTED_DATE] and [REDACTED_DATE]', '3/6'],
  ];
  for (const [input, token, leaked] of redactCases) {
    const res = scrubClinicalNoteText(input);
    assert.ok(res.scrubbed.includes(token), `Expected ${token} for "${input}", got "${res.scrubbed}"`);
    assert.ok(!res.scrubbed.includes(leaked), `Leaked "${leaked}" in "${res.scrubbed}"`);
  }

  // Clinical exclusions must not be erased
  const clinicalKeep = [
    'On 1/2 tablet daily.',
    'On 1/2 L oxygen.',
    'On 1/2 normal saline.',
    'BP 120/90 male noted.',
    'MR PELVIS WITHOUT CONTRAST.',
    'Start 500 MG DR daily.',
    'Pain 6\nNo Change\nClose follow up.',
    'Creatinine 1\nAdmit To ICU\nCT Abdomen.',
    'Patient identified12 markers.',
    'Subject IDEAL2 trial.',
    'Person identity1234.',
    'Patient idiopathic2021 disease.',
    'NHS 2023 guideline.',
    'MPI 2022 imaging.',
    'FIN 2024 review.',
    'Patient may 10 mg titrate.',
    'Reflexes +2 2 2 2 2 2 2.',
  ];
  for (const text of clinicalKeep) {
    const res = scrubClinicalNoteText(text);
    assert.equal(res.phiCount, 0, `False positive on "${text}" -> "${res.scrubbed}"`);
    assert.equal(res.scrubbed, text);
  }

  // Named-month calendar validation in extractSafeNoteYear
  assert.deepEqual(extractSafeNoteYear('29 Feb 2023'), { year: '', unparsed: true });
  assert.deepEqual(extractSafeNoteYear('31-APR-2023'), { year: '', unparsed: true });
  assert.deepEqual(extractSafeNoteYear('29 Feb 2024'), { year: '2024', unparsed: false });

  // Linear-time adversarial age, surname-particle, phone-space, SSN and ZIP input guards (no quadratic backtracking)
  const advAge = 'age  '.repeat(16000);
  const advParticle = `Dr. van de${' '.repeat(16000)}x`;
  const advPhone = `+44${' '.repeat(32000)}20 7946 0958 2024`;
  const advZip = `ZIP${' '.repeat(16000)}x`;
  const advSsn = `SSN${' '.repeat(16000)}x`;
  const t0 = performance.now();
  scrubClinicalNoteText(advAge);
  scrubClinicalNoteText(advParticle);
  scrubClinicalNoteText(advPhone);
  scrubClinicalNoteText(advZip);
  scrubClinicalNoteText(advSsn);
  assert.ok(performance.now() - t0 < 500, 'Adversarial age, particle, phone, ZIP and SSN strings must scrub in linear time');
});

test('note-deid redacts single surnames, signed names and complete credentialed names', () => {
  const cases = [
    ['Attending: Tavreni', 'Attending: [REDACTED_NAME]'],
    ['Patient Name: Neravi', 'Patient Name: [REDACTED_NAME]'],
    ['Attending Smith', 'Attending [REDACTED_NAME]'],
    ['Ordered by Patel', 'Ordered by [REDACTED_NAME]'],
    ['Dlamini, MD', '[REDACTED_NAME], MD'],
    ['X Y MD', '[REDACTED_NAME] MD'],
    ['Priya Sharma MD', '[REDACTED_NAME] MD'],
    ['Referral from Priya Natarajan, MD.', 'Referral from [REDACTED_NAME], MD.'],
    ['Signed by Grant May', 'Signed by [REDACTED_NAME]'],
    ['Signed by May Wong', 'Signed by [REDACTED_NAME]'],
    ['May Wong', '[REDACTED_NAME]'],
    ['Dlamini MD', '[REDACTED_NAME] MD'],
    ['Priya Natarajan, MD attending', '[REDACTED_NAME], MD attending'],
    ['Thomas A. St. John, MD', '[REDACTED_NAME], MD'],
    ['Wm. H. Taft Jr., MD', '[REDACTED_NAME], MD'],
  ];
  for (const [input, expected] of cases) {
    const result = scrubClinicalNoteText(input);
    assert.equal(result.scrubbed, expected, input);
    assert.equal(result.hitsByRule.get('honorific_name'), 1);
    assert.equal(scrubClinicalNoteText(input, { redactNames: false }).scrubbed, input);
  }
});

test('note-deid recognizes short pagers, numbered phone fields and abbreviated contact labels', () => {
  for (const [label, digits] of [
    ['Pager: ', '4832'],
    ['Pager #', '315'],
    ['Pager ', '12345'],
    ['Phone 1: ', '07 5550 1234'],
    ['M: ', '0491 570 156'],
    ['T: ', '07 5550 1234'],
    ['Work: ', '5550 1234'],
  ]) {
    const result = scrubClinicalNoteText(label + digits);
    assert.equal(result.scrubbed, label + '[REDACTED_PHONE]', label);
    assert.equal(result.hitsByRule.get('phone_fax'), 1);
  }
});

test('note-deid preserves clinical prose, geographic abbreviations, months, measurements and schedules', () => {
  for (const sentence of [
    'Attending physician reviewed the chart.',
    'Attending: Neurology',
    'Attending: Cardiologist',
    'Attending: Unconfirmed',
    'Attending: Afebrile',
    'Patient Name: Unknown',
    'Drug Name: Aspirin',
    'Ordered by protocol.',
    'Ordered by Nursing Staff',
    'Signed by Patient',
    'Signed by Legal Guardian',
    'Follow up in May.',
    'May return to work if afebrile.',
    'May follow up with Cardiology.',
    'Patient seen in May and June.',
    'The patient lives in Baltimore, MD.',
    'Referral from Silver Spring, MD.',
    'Chest Pain MD notified.',
    'Blood Pressure, MD attending',
    'Morphine Sulfate, MD attending',
    'T: 37.2 C, M: 42 years old.',
    'T: 98.6 F, HR 72.',
    'Work: 0900-1700 weekdays',
    'Pager 0800-1700',
    'Pager: 123 mg',
    'Phone 1: 10 min',
  ]) {
    const result = scrubClinicalNoteText(sentence);
    assert.equal(result.scrubbed, sentence);
    assert.equal(result.phiCount, 0);
  }
});

test('note audit requires manual review before sharing even when the scrubber reports no matches', () => {
  const audit = runNoteDeidAudit({ tables: { note: { columns: ['note_text'], rows: [['Stable.']] } } });
  assert.match(audit.note, /review .*before sharing/i);
  assert.match(audit.scrubbedCsv, /Stable\./);
});

test('note-deid redacts labeled national phones and untitled clinician/signature names while preserving harmless clinical text', () => {
  const labeledPhoneCases = [
    ['Phone: 07 5550 1234', 'Phone: [REDACTED_PHONE]', '5550'],
    ['Tel 030 5550123', 'Tel [REDACTED_PHONE]', '5550123'],
    ['Mobile 0491 570 156', 'Mobile [REDACTED_PHONE]', '570'],
    ['Tel. 08121 5550144 for clinic.', 'Tel. [REDACTED_PHONE] for clinic.', '5550144'],
    ['Fax: 02 5550 9876 sent.', 'Fax: [REDACTED_PHONE] sent.', '9876'],
    ['Cell 07700 900123 (home).', 'Cell [REDACTED_PHONE] (home).', '900123'],
    ['Pager: 07 5550 4321.', 'Pager: [REDACTED_PHONE].', '4321'],
    ['Phone: 01 99 00 12 34.', 'Phone: [REDACTED_PHONE].', '99 00'],
    ['Tel: (030) 5550123.', 'Tel: [REDACTED_PHONE].', '5550123'],
    ['Phone: 030/5550123.', 'Phone: [REDACTED_PHONE].', '5550123'],
    ['Call 020 7946 0192 today.', 'Call [REDACTED_PHONE] today.', '7946'],
    ['cell/0491 570 159/office', 'cell/[REDACTED_PHONE]/office', '570'],
    ['Phone:\n07 5550 1234', 'Phone:\n[REDACTED_PHONE]', '5550'],
    ['Phone: 07 5550 1234 98 bpm.', 'Phone: [REDACTED_PHONE] 98 bpm.', '5550'],
    ['Phone: 07 5550 1234 2024-05-05.', 'Phone: [REDACTED_PHONE] [REDACTED_DATE].', '5550'],
    ['Phone: 07 5550 1234 120/80 mmHg.', 'Phone: [REDACTED_PHONE] 120/80 mmHg.', '5550'],
    ['Mobile 0491 570-1567.', 'Mobile [REDACTED_PHONE].', '0491'],
    ['Phone: 0755501234.', 'Phone: [REDACTED_PHONE].', '0755501234'],
    ['Phone (home): 07 5550 1234', 'Phone (home): [REDACTED_PHONE]', '5550'],
    ['Phone (mobile) 0491 570 156', 'Phone (mobile) [REDACTED_PHONE]', '570'],
    ['Tel: 07 5550 1234 / 0491 570 156', 'Tel: [REDACTED_PHONE] / [REDACTED_PHONE]', '570'],
    ['Tel: 07 5550 1234, 0491 570 156', 'Tel: [REDACTED_PHONE], [REDACTED_PHONE]', '570'],
    ['Phone: 07 5550 1234 or 02 5550 9876', 'Phone: [REDACTED_PHONE] or [REDACTED_PHONE]', '9876'],
    ['Tel: 089 / 4400 0123', 'Tel: [REDACTED_PHONE]', '4400'],
    ['Telefon: 030 5550123', 'Telefon: [REDACTED_PHONE]', '5550123'],
  ];
  const untitledNameCases = [
    ['Attending: Smith', 'Attending: [REDACTED_NAME]', 'Smith'],
    ['Attending: Smith reviewed the chart.', 'Attending: [REDACTED_NAME] reviewed the chart.', 'Smith'],
    ['Attending: Smith/Jones', 'Attending: [REDACTED_NAME]', 'Jones'],
    ["Attending: O'Brien\nPlan: rest", 'Attending: [REDACTED_NAME]\nPlan: rest', "O'Brien"],
    ['Attending: van Dijk', 'Attending: [REDACTED_NAME]', 'Dijk'],
    ['Attending: Kowalski', 'Attending: [REDACTED_NAME]', 'Kowalski'],
    ['Attending: Zqxjkl, MD', 'Attending: [REDACTED_NAME], MD', 'Zqxjkl'],
    ['Attending: Müller, MD', 'Attending: [REDACTED_NAME], MD', 'Müller'],
    ['Surgeon: Garcia-Lopez', 'Surgeon: [REDACTED_NAME]', 'Garcia-Lopez'],
    ['Physician: Nguyen', 'Physician: [REDACTED_NAME]', 'Nguyen'],
    ['PCP: Patel', 'PCP: [REDACTED_NAME]', 'Patel'],
    ['Signed by Olga White', 'Signed by [REDACTED_NAME]', 'Olga'],
    ['Electronically signed by Priya Sharma', 'Electronically signed by [REDACTED_NAME]', 'Sharma'],
    ['Dictated by Wei Chen', 'Dictated by [REDACTED_NAME]', 'Chen'],
    ['Verified by Mateo del Río', 'Verified by [REDACTED_NAME]', 'Río'],
    ['Co-signed by J. Müller', 'Co-signed by [REDACTED_NAME]', 'Müller'],
    ['Reviewed by Anika Park', 'Reviewed by [REDACTED_NAME]', 'Park'],
    ['Signed by Smith', 'Signed by [REDACTED_NAME]', 'Smith'],
    ['Wei Nguyen, MD', '[REDACTED_NAME], MD', 'Nguyen'],
    ['Wei Nguyen, MD reviewed the films.', '[REDACTED_NAME], MD reviewed the films.', 'Nguyen'],
    ['Wei Nguyen, MD - Cardiology', '[REDACTED_NAME], MD - Cardiology', 'Nguyen'],
    ['Priya Sharma, DO', '[REDACTED_NAME], DO', 'Sharma'],
    ['Olga White, RN', '[REDACTED_NAME], RN', 'White'],
    ['J. Müller, PhD', '[REDACTED_NAME], PhD', 'Müller'],
    ['Rhonda Ackerman, Ph.D., a psychologist.', '[REDACTED_NAME], Ph.D., a psychologist.', 'Ackerman'],
    ['Lucía del Río, MBBS', '[REDACTED_NAME], MBBS', 'Río'],
    ['K. Patel, NP', '[REDACTED_NAME], NP', 'Patel'],
    ['A. Chen, PA-C', '[REDACTED_NAME], PA-C', 'Chen'],
    ['Anne-Marie Garcia-Lopez, FRACP', '[REDACTED_NAME], FRACP', 'Garcia-Lopez'],
    ['Attending Wei Nguyen, MD', 'Attending [REDACTED_NAME], MD', 'Nguyen'],
    ['Plan: 5 mg Wei Nguyen, MD.', 'Plan: 5 mg [REDACTED_NAME], MD.', 'Nguyen'],
  ];

  for (const [input, expected, leaked] of [...labeledPhoneCases, ...untitledNameCases]) {
    const res = scrubClinicalNoteText(input);
    assert.equal(res.scrubbed, expected, `Expected "${expected}" for "${input}", got "${res.scrubbed}"`);
    assert.ok(!res.scrubbed.includes(leaked), `Leaked "${leaked}" in "${res.scrubbed}"`);
  }

  // Harmless clinical sentences that must remain completely untouched
  const harmlessClinical = [
    'Attending: no acute distress',
    'Signed by both parties',
    'Tel: see above',
    'Phone consult 15 min',
    'Mobile C-arm',
    'Attending physician notified',
    'Attending: Aware',
    'Attending: Notified',
    'Attending: Present',
    'Attending: Agreed',
    'Attending: Cardiology',
    'Attending: Will follow',
    'Attending: Hospitalist',
    'Attending: Zqxjkl',
    'Attending:\nHospitalist',
    'Attending: Dr',
    'Provider: Emergency Department',
    'Provider: Medicaid',
    'Physician: Pending',
    'Surgeon: Consulted',
    'Surgeon: Appendectomy',
    'Nurse: Assessed',
    'Nurse: Heparin stopped',
    'Nurse:\nMorphine 2 mg',
    'Resident: PGY-2',
    'Resident: Fell',
    'Verified: Identity',
    'Signed: Draft',
    'PCP: Detected',
    'BLOOD - PCP-ETS - INC',
    'Dear Doctor:\nThank you for referring',
    'Dear Doctor:\nWe had the pleasure',
    'dictated by Dr. X.',
    'signed by Dr. M, authorizing',
    'Patient: Stable',
    'Signed by patient',
    'Signed by Patient',
    'Signed by family',
    'Signed by Legal Guardian',
    'Signed by Attending Physician',
    'Signed by Nursing Staff',
    'Signed by Power of Attorney',
    'Signed by Next of Kin',
    'Signed by Two physicians',
    'Verified by Biopsy',
    'Verified by Western Blot',
    'Verified by Gram Stain',
    'Verified by Flow Cytometry',
    'Verified by Frozen Section',
    'Verified by Transesophageal Echo',
    'Reviewed by Tumor Board',
    'Reviewed by Infection Control',
    'Reviewed by Ultrasound',
    'Prepared by Sterile Technique',
    'Ordered by Protocol',
    'Tel: N/A',
    'Phone: on file',
    'Phone call 10 min',
    'Mobile chest x-ray',
    'Mobile unit 2',
    'Fax 2 pages',
    'Call 911 if chest pain',
    'Cell count 12000',
    'Direct bilirubin 1.2 mg/dL',
    'Lab 0491 570 006',
    'Accession 0755501234',
    'Dose 500 mg daily',
    'Contact 0900-1700',
    'Phone: 0900-1700',
    'Pager 0800-1700',
    'Call 0800 1700',
    'Phone: 0900 1000 1100 hours',
    'Contact 10 12 2023',
    'Contact: 12 05 2023',
    'Phone 2023 05 06',
    'Fax 2024 2025',
    'CD4 Cell 350 400 250',
    'Cell 12 34 56 78',
    'Tel 10 11 12 13',
    'Call 10 14 21 28',
    'Mobile 10 20 30 40 m',
    'Cardiac Arrest, DO not resuscitate',
    'Chest Pain, PA view',
    'Blood Pressure, MD notified',
    'Acute MI, NP aware',
    'Normal Exam, MD aware',
    'Right Arm, RN notified',
    'Left Knee, PT ordered',
    'Full Code, MD aware',
    'Room Air, RN noted',
    'Atrial Fibrillation, MD aware',
    'Diabetes Mellitus, MD aware',
    'Myocardial Infarction, MD notified',
    'Return Precautions, MD notified',
    'As Needed, MD informed',
    'Three Times, RN updated',
    'Metoprolol Tartrate, RN gave',
    'Lactated Ringers, RN started',
    'Foley Catheter, RN placed',
    'Tricuspid Valve, PA 25 mmHg',
    'Aspirin Clopidogrel, DO give with food',
    'Mild Cognitive Impairment, MD to review',
    'Hodgkin Lymphoma, MD to discuss',
    'Cystic Fibrosis, NP',
    'Bipolar Disorder, MD',
    'Morphine Sulfate, MD reviewed',
    'Cesarean Section, MD.',
    'Tobacco Cessation, RN.',
    'Truncus Arteriosus, PA.',
    'Advanced Directive, MD.',
    'Heparin Drip, RN.',
    'Dictated by Dragon Software',
    'Electronically signed by Automated Process',
    'Electronically signed by Interface Engine',
    'Signed by Adult Child',
    'Signed by Substitute Decision Maker',
    'Mobile: 100 200 300 steps',
    'Mobile: 100 200 300 metres',
    'Mobile: 100 200 300 feet',
    'Mobile: 100 200 300 yards',
    'Mobile: 100 200 300 laps',
    'Ordered by Standing Order',
    'Baltimore, MD',
    'pH 7.35 on ABG',
  ];
  for (const sentence of harmlessClinical) {
    const res = scrubClinicalNoteText(sentence);
    assert.equal(res.phiCount, 0, `False positive on harmless sentence "${sentence}" -> "${res.scrubbed}"`);
    assert.equal(res.scrubbed, sentence);
  }

  // ISO date followed by a 2-group clock time after a phone label stays a calendar date, never a phone
  assert.equal(scrubClinicalNoteText('Fax: 2023-05-06 09 30').scrubbed, 'Fax: [REDACTED_DATE] 09 30');

  // Real surnames whose endings overlap with CLINICAL_OR_ABSTRACT_NOUN_SUFFIX_RE stay redacted in both forms
  for (const surname of ['Ingram', 'Harkness', 'Garrity', 'Moriarity', 'Holness', 'Furness', 'Dority']) {
    assert.equal(scrubClinicalNoteText(`Tamsin ${surname}, MD`).scrubbed, '[REDACTED_NAME], MD');
    assert.equal(scrubClinicalNoteText(`Signed by Tamsin ${surname}`).scrubbed, 'Signed by [REDACTED_NAME]');
  }

  // Clinical/abstract noun suffix guard must never block any bundled given name or surname
  const givenCollisions = [...COMMON_GIVEN_NAMES].filter(n => CLINICAL_OR_ABSTRACT_NOUN_SUFFIX_RE.test(n));
  assert.deepEqual(givenCollisions, [], `Clinical suffix regex must not block listed given names: ${givenCollisions.join(', ')}`);
  for (const surname of COMMON_SURNAMES) {
    if (!CLINICAL_OR_ABSTRACT_NOUN_SUFFIX_RE.test(surname)) continue;
    const cap = surname[0].toUpperCase() + surname.slice(1);
    assert.equal(scrubClinicalNoteText(`Tamsin ${cap}, MD`).scrubbed, '[REDACTED_NAME], MD', `Listed surname "${cap}" must not be blocked before ", MD"`);
    assert.equal(scrubClinicalNoteText(`Signed by Tamsin ${cap}`).scrubbed, 'Signed by [REDACTED_NAME]', `Listed surname "${cap}" must not be blocked after "Signed by"`);
  }

  // Adjacent phones, phone+date/time/extension boundaries, 4-token names, comma-honorific, disease-stem vs -oma surnames, Next Of Kin, clinic hours, Dragon
  const round2RedactCases = [
    ['Phone: 212 555 0100 646 555 0199', 'Phone: [REDACTED_PHONE] [REDACTED_PHONE]'],
    ['Phone: 212 555 0100 646 555 0199 312 555 0144', 'Phone: [REDACTED_PHONE] [REDACTED_PHONE] [REDACTED_PHONE]'],
    ['Phone: 07 5550 1234 0491 570 156', 'Phone: [REDACTED_PHONE] [REDACTED_PHONE]'],
    ['Phone: 07 5550 1234 0491 570 156 02 5550 9876', 'Phone: [REDACTED_PHONE] [REDACTED_PHONE] [REDACTED_PHONE]'],
    ['Tel: 07 5550 1234, 0491 570 156, 02 5550 9876', 'Tel: [REDACTED_PHONE], [REDACTED_PHONE], [REDACTED_PHONE]'],
    ['Tel: 07 5550 1234 / 0491 570 156 / 02 5550 9876', 'Tel: [REDACTED_PHONE] / [REDACTED_PHONE] / [REDACTED_PHONE]'],
    ['Phone: 212-555-0100 12-5-23 follow-up', 'Phone: [REDACTED_PHONE] [REDACTED_DATE] follow-up'],
    ['Phone: 07 5550 1234 12-5-23 follow-up', 'Phone: [REDACTED_PHONE] [REDACTED_DATE] follow-up'],
    ['Phone: 07 5550 1234 5/12/23 follow-up', 'Phone: [REDACTED_PHONE] [REDACTED_DATE] follow-up'],
    ['Phone: 07 5550 1234 12.05.23 follow-up', 'Phone: [REDACTED_PHONE] [REDACTED_DATE] follow-up'],
    ['Phone: 07 5550 1234 2023-05-12 follow-up', 'Phone: [REDACTED_PHONE] [REDACTED_DATE] follow-up'],
    ['Phone: 212-555-0100 09:30 - spoke with patient', 'Phone: [REDACTED_PHONE] 09:30 - spoke with patient'],
    ['Phone: 07 5550 1234 09:30 - spoke with patient', 'Phone: [REDACTED_PHONE] 09:30 - spoke with patient'],
    ['Phone: 07 5550 1234 9:30 am callback', 'Phone: [REDACTED_PHONE] 9:30 am callback'],
    ['Phone: 07 5550 1234 x204', 'Phone: [REDACTED_PHONE] x204'],
    ['Phone: 07 5550 1234 ext 12', 'Phone: [REDACTED_PHONE] ext 12'],
    ['Phone: 0810-1640', 'Phone: [REDACTED_PHONE]'],
    ['Signed by Mary Ann Garcia Lopez, RN', 'Signed by [REDACTED_NAME], RN'],
    ['Signed by Mary Ann Garcia Lopez reviewed plan', 'Signed by [REDACTED_NAME] reviewed plan'],
    ['Signed by Mary Ann Garcia Discharge Summary', 'Signed by [REDACTED_NAME] Discharge Summary'],
    ['John A. Smith Jones, MD', '[REDACTED_NAME], MD'],
    ['Sarah J. van der Berg, RN', '[REDACTED_NAME], RN'],
    ['Maria L. del Rio, RN', '[REDACTED_NAME], RN'],
    ['Jan P. de Vries, MD', '[REDACTED_NAME], MD'],
    ['Ludwig M. von Stein, MD', '[REDACTED_NAME], MD'],
    ['Ana M. de la Cruz, NP', '[REDACTED_NAME], NP'],
    ['Ana Maria de la Cruz, NP', '[REDACTED_NAME], NP'],
    ['J. P. van Dyk, MD', '[REDACTED_NAME], MD'],
    ['Sarah J. van der Berg Jones, RN', '[REDACTED_NAME], RN'],
    ['Peter van der Berg, RN', '[REDACTED_NAME], RN'],
    ['Signed by Sarah J. van der Berg, RN', 'Signed by [REDACTED_NAME], RN'],
    ['Patient: Jones, Mr J', 'Patient: [REDACTED_NAME]'],
    ['Dr. Koroma reviewed imaging.', '[REDACTED_NAME] reviewed imaging.'],
    ['Signed by Aminata Koroma, RN', 'Signed by [REDACTED_NAME], RN'],
    ['Name: Thoma, Hans', 'Name: [REDACTED_NAME]'],
    ['Dictated by Carlos DeSouza', 'Dictated by [REDACTED_NAME]'],
  ];
  for (const [input, expected] of round2RedactCases) {
    assert.equal(scrubClinicalNoteText(input).scrubbed, expected, `Failed on "${input}"`);
  }

  const round2KeepCases = [
    'Positive Rapid Strep, MD reviewed results.',
    'Diagnosis: Hodgkin Lymphoma, MD reviewed.',
    'Basal Carcinoma, MD.',
    'Consent signed by Next Of Kin (NOK).',
    'Phone: 0810-1640 Mon-Fri',
    'Dictated by Dragon NaturallySpeaking.',
    'Dictated by Dragon Medical One.',
  ];
  for (const sentence of round2KeepCases) {
    const res = scrubClinicalNoteText(sentence);
    assert.equal(res.phiCount, 0, `False positive on "${sentence}" -> "${res.scrubbed}"`);
    assert.equal(res.scrubbed, sentence);
  }

  // Linear-time adversarial input guards for labeled phones, bracketed tags, colon-less signatures and credentials
  const t0 = performance.now();
  scrubClinicalNoteText(`Phone${' '.repeat(32000)}x`);
  scrubClinicalNoteText(`Phone (home)${' '.repeat(32000)}x`);
  scrubClinicalNoteText(`Tel: 07 5550 1234 /${' '.repeat(32000)}0491 570 156`);
  scrubClinicalNoteText(`Signed by${' '.repeat(32000)}x`);
  scrubClinicalNoteText(`Attending:${' '.repeat(32000)}x`);
  scrubClinicalNoteText(`${', '.repeat(16000)}MD`);
  assert.ok(performance.now() - t0 < 500, 'Adversarial labeled-phone, signature and credential inputs must scrub in linear time');
});

test('note-deid distinguishes patient names from medication, allergy, test and device fields', () => {
  for (const field of [
    'Name: Metformin\nDose: 500 mg',
    'Medication\nName: Aspirin\nRoute: oral',
    'Name: Tylenol', 'Name: Lipitor', 'Name: Warfarin', 'Name: Ventolin',
    'Name: Aspirin', 'Name: Medtronic',
    'Name: Penicillin\nReaction: rash',
    'Name: Troponin\nResult: 0.04',
    'Medication:\nName: Levetiracetam',
    'Allergies\nName: Cefalexin',
    'Name: Cefalexin\r\n  Frequency: twice daily',
    'Name: Cefalexin\nStrength: 250 mg',
    'Route: oral\nName: Cefalexin',
    'Name: Analyte\nResult: 3',
    'Name: Acmedevice\nModel: 2',
  ]) {
    assert.equal(scrubClinicalNoteText(field).scrubbed, field);
  }
  for (const suffix of ['', '\nDOB:', '\nMRN:', '\nAge: 45', '\nSex: F', '\nAddress:']) {
    const result = scrubClinicalNoteText('Name: Vandersloot' + suffix);
    assert.equal(result.scrubbed, 'Name: [REDACTED_NAME]' + suffix);
  }
});

test('note-deid recognizes unlisted names before MD and surnames before clinician credentials', () => {
  for (const [text, name] of [
    ['Priya Natarajan MD', 'Priya Natarajan'],
    ['Seen by Priya Natarajan MD today', 'Priya Natarajan'],
    ['Tendai Moyo MD', 'Tendai Moyo'],
    ['Reviewed. Aroha Ngata MD', 'Aroha Ngata'],
    ['P N MD', 'P N'],
    ['Smith, RN', 'Smith'],
    ['Smith, DO', 'Smith'],
    ['Smith, PhD', 'Smith'],
    ['Kowalczyk, MD', 'Kowalczyk'],
    ['Kowalczyk, RN', 'Kowalczyk'],
  ]) {
    assert.equal(scrubClinicalNoteText(text).scrubbed, text.replace(name, '[REDACTED_NAME]'));
  }
  for (const text of [
    'Chest Pain MD notified', 'Heart Failure MD clinic', 'Silver Spring MD',
    'Reviewed. Silver Spring MD', 'Reviewed. Heart Failure MD',
    'Lasix MD notified', 'Blood Pressure MD', 'Morphine Sulfate MD',
    'Transferred from Silver Spring MD', 'Fever, RN', 'Aspirin, DO not give',
  ]) {
    assert.equal(scrubClinicalNoteText(text).scrubbed, text);
  }
});

test('note-deid keeps clinical context around surnames after orders and staff labels', () => {
  for (const [label, name, rest] of [
    ['Ordered by ', 'Patel', ' on ward 3'],
    ['Ordered by ', 'Patel', ' today'],
    ['Ordered by ', 'Patel', ' for sepsis'],
    ['Attending ', 'Smith', ' at bedside'],
    ['Attending ', 'Smith', ' in clinic'],
    ['Attending ', 'Smith', ' will review'],
    ['Attending ', 'Smith', ' on call'],
    ['attending ', 'nguyen', ''],
    ['Resident: ', 'Smith', ''],
    ['Registrar: ', 'Patel', ''],
    ['Consultant: ', 'Kowalczyk', ''],
    ['Fellow: ', 'Okonkwo', ''],
    ['Nurse: ', 'Smith', ''],
  ]) {
    assert.equal(scrubClinicalNoteText(label + name + rest).scrubbed, label + '[REDACTED_NAME]' + rest);
  }
  for (const text of [
    'Attending: Weekend', 'Attending: Overnight', 'Provider: Locum',
    'Provider: Bethesda', 'Authored by Epic', 'Attending: Neurosurgery',
    'Surgeon: Orthopedics', 'Nurse: Notified', 'Ordered by phone today',
    'Attending therapy in clinic', 'Resident: Fell', 'Fellow: On call',
    'attending church', 'attending clinic today',
  ]) {
    assert.equal(scrubClinicalNoteText(text).scrubbed, text);
  }
});

test('note-deid recognizes home and office phones and extensions while preserving measurements', () => {
  for (const label of ['Home:', 'Office:', 'W:', 'H:']) {
    assert.equal(scrubClinicalNoteText(label + ' 07 5550 1234').scrubbed, label + ' [REDACTED_PHONE]');
  }
  for (const label of ['Beeper', 'ext.', 'Extension:']) {
    assert.equal(scrubClinicalNoteText(label + ' 4471').scrubbed, label + ' [REDACTED_PHONE]');
  }
  for (const text of [
    'H: 175 cm', 'W: 70 kg', 'Home: 2 hours', 'Office: 0900-1700 weekdays',
    'Knee extension: 120 degrees', 'Extension: 0-120', 'Beeper 0800-1700',
    'Knee extension 1300 Nm', 'Elbow extension 1234 N·m',
  ]) {
    assert.equal(scrubClinicalNoteText(text).scrubbed, text);
  }
});

test('note-deid drug stems do not match any bundled given name or surname', () => {
  const names = [...COMMON_GIVEN_NAMES, ...COMMON_SURNAMES];
  assert.deepEqual(names.filter(name => GENERIC_DRUG_NAME_RE.test(name)), []);
});

test('note-deid preserves generic drug names in standalone Name fields without exempting short name lookalikes', () => {
  for (const drug of [
    'Lisinopril', 'Omeprazole', 'Amoxicillin', 'Apixaban', 'Cisplatin', 'Pembrolizumab',
    'Ramipril', 'Valsartan', 'Metoprolol', 'Atorvastatin', 'Fluconazole', 'Doxycycline',
    'Azithromycin', 'Ciprofloxacin', 'Rivaroxaban', 'Carboplatin', 'Adalimumab', 'Imatinib',
    'Sitagliptin', 'Semaglutide', 'Metformin', 'Furosemide', 'Hydrochlorothiazide',
    'Enoxaparin', 'Sumatriptan', 'Ritonavir', 'Aciclovir', 'Dolutegravir', 'Sofosbuvir',
  ]) {
    const field = 'Name: ' + drug;
    assert.equal(scrubClinicalNoteText(field).scrubbed, field);
  }
  for (const name of [
    'Zopril', 'Tavir', 'Naban', 'Vandreni', 'Velkaro',
    'Karanvir', 'Paramvir', 'Dharamvir', 'Harshvir', 'Amritvir', 'Jagatvir', 'Tejasvir',
  ]) {
    assert.equal(scrubClinicalNoteText('Name: ' + name).scrubbed, 'Name: [REDACTED_NAME]', name);
  }
  assert.equal(scrubClinicalNoteText('Patient Name: Vandrapril').scrubbed, 'Patient Name: [REDACTED_NAME]');
});

test('note-deid distinguishes Maryland places from clinicians in referral and transfer text', () => {
  for (const [text, name] of [
    ['Care moved to Aroha Ngata, MD.', 'Aroha Ngata'],
    ['Case moved to Priya Natarajan, MD, on Monday', 'Priya Natarajan'],
    ['Appointment moved to Haruki Nakahara, MD.', 'Haruki Nakahara'],
    ['Clinic located in Tendai Moyo, MD, office', 'Tendai Moyo'],
    ['Referral from Wendy Falls, MD', 'Wendy Falls'],
    ['In-basket sent to Aroha Beach, MD', 'Aroha Beach'],
    ['Care moved to Dlamini, MD', 'Dlamini'],
    ['Aroha Beach MD', 'Aroha Beach'],
  ]) {
    assert.equal(scrubClinicalNoteText(text).scrubbed, text.replace(name, '[REDACTED_NAME]'), text);
  }
  for (const text of [
    'Moved to Baltimore, MD last year', 'Clinic located in Silver Spring, MD.',
    'Lives in Ocean City MD.', 'Transferred from Ellicott City, MD.',
  ]) {
    assert.equal(scrubClinicalNoteText(text).scrubbed, text);
  }
});

test('note-deid keeps house numbers available for street redaction after phone labels', () => {
  for (const [input, expected] of [
    ['Ext 1200 Oak Street', 'Ext [REDACTED_ADDRESS]'],
    ['Office: 4000 1234 Elm Road', 'Office: [REDACTED_PHONE] [REDACTED_ADDRESS]'],
    ['Pager 4471 Pine Ave.', 'Pager [REDACTED_ADDRESS]'],
    ['Office: 4000 1234', 'Office: [REDACTED_PHONE]'],
    ['Ext 1200', 'Ext [REDACTED_PHONE]'],
  ]) {
    assert.equal(scrubClinicalNoteText(input).scrubbed, expected, input);
  }
});

test('note-deid preserves explicit units, staff status and clinical services', () => {
  for (const text of [
    'Knee extension 1200 degrees', 'Elbow extension 1200°',
    'Nurse: Asleep', 'Resident: Confused', 'PCP: Retired', 'PCP: Deceased',
    'Consultant: Heart Failure', 'Consultant: Infectious Diseases', 'Consultant: Wound Care',
    'Lactated Ringers MD.', 'Call Placed MD.',
  ]) {
    assert.equal(scrubClinicalNoteText(text).scrubbed, text);
  }
});
