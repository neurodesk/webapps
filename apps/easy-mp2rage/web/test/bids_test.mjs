// Unit test for web/js/bids.js — the BIDS indexer used by the browser app.
// Feeds it a synthetic entry list mirroring the real dataset's naming and
// asserts role selection, b1kind, compliance states, runnable flags, and that a
// TB1TFL anatomical reference is never chosen as the B1 source.
//
// run:  node web/test/bids_test.mjs
import assert from 'assert';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname, resolve } from 'path';

const here = dirname(fileURLToPath(import.meta.url));
const { bidsPath, parseEntities, indexBids } = await import(pathToFileURL(resolve(here, '../js/bids.js')).href);

// Opaque "file" objects — must be passed through unchanged.
const F = (tag) => ({ tag });
const entry = (path) => ({ path, file: F(path) });

const entries = [
  // sub-001 / ses-01 : UNI is a nonstandard _T1w; famp + anat TB1TFL both present
  entry('sub-001/ses-01/anat/sub-001_ses-01_acq-MP2RAGEuq0p75mm_inv-1_MP2RAGE.nii.gz'),
  entry('sub-001/ses-01/anat/sub-001_ses-01_acq-MP2RAGEuq0p75mm_inv-2_MP2RAGE.nii.gz'),
  entry('sub-001/ses-01/anat/sub-001_ses-01_acq-MP2RAGEuq0p75mmUNIDEN_T1w.nii.gz'),
  entry('sub-001/ses-01/anat/sub-001_ses-01_acq-MP2RAGEuq0p75mmUNIDEN_T1w.json'),
  entry('sub-001/ses-01/fmap/sub-001_ses-01_acq-famp_TB1TFL.nii.gz'),
  entry('sub-001/ses-01/fmap/sub-001_ses-01_acq-anat_TB1TFL.nii.gz'),

  // sub-001 / ses-02 : clean UNIT1 + SA2RAGE
  entry('sub-001/ses-02/anat/sub-001_ses-02_inv-1_MP2RAGE.nii.gz'),
  entry('sub-001/ses-02/anat/sub-001_ses-02_inv-2_MP2RAGE.nii.gz'),
  entry('sub-001/ses-02/anat/sub-001_ses-02_UNIT1.nii.gz'),
  entry('sub-001/ses-02/fmap/sub-001_ses-02_acq-sa2rage_TB1SRGE.nii.gz'),

  // sub-002 : no session, missing B1 source
  entry('sub-002/anat/sub-002_inv-1_MP2RAGE.nii.gz'),
  entry('sub-002/anat/sub-002_inv-2_MP2RAGE.nii.gz'),
  entry('sub-002/anat/sub-002_UNIT1.nii.gz'),

  // sub-003 / ses-01 : two INV2 → ambiguous; UNI + B1 present, INV1 absent
  entry('sub-003/ses-01/anat/sub-003_ses-01_acq-aaa_inv-2_MP2RAGE.nii.gz'),
  entry('sub-003/ses-01/anat/sub-003_ses-01_acq-bbb_inv-2_MP2RAGE.nii.gz'),
  entry('sub-003/ses-01/anat/sub-003_ses-01_UNIT1.nii.gz'),
  entry('sub-003/ses-01/fmap/sub-003_ses-01_TB1map.nii.gz'),
];

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks++;
};
const eq = (a, b, msg) => {
  assert.strictEqual(a, b, `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
  checks++;
};

// ---------------------------------------------------------------------------
// parseEntities
// ---------------------------------------------------------------------------
const pe = parseEntities('sub-001/ses-01/anat/sub-001_ses-01_acq-MP2RAGEuq0p75mm_inv-1_MP2RAGE.nii.gz');
eq(pe.sub, 'sub-001', 'parse.sub');
eq(pe.ses, 'ses-01', 'parse.ses');
eq(pe.datatype, 'anat', 'parse.datatype');
eq(pe.suffix, 'MP2RAGE', 'parse.suffix');
eq(pe.ext, '.nii.gz', 'parse.ext');
eq(pe.entities.acq, 'MP2RAGEuq0p75mm', 'parse.entities.acq');
eq(pe.entities.inv, 1, 'parse.entities.inv is Number');
ok(typeof pe.entities.inv === 'number', 'parse.entities.inv typeof number');
eq(pe.base, 'sub-001_ses-01_acq-MP2RAGEuq0p75mm_inv-1_MP2RAGE', 'parse.base');

// no-session file: ses null, datatype from folder
const pe2 = parseEntities('sub-002/anat/sub-002_UNIT1.nii.gz');
eq(pe2.ses, null, 'parse.ses null when absent');
eq(pe2.suffix, 'UNIT1', 'parse.suffix UNIT1');
eq(pe2.datatype, 'anat', 'parse.datatype no-ses');

// json sidecar ext detection
eq(parseEntities('sub-002/anat/sub-002_UNIT1.json').ext, '.json', 'parse.ext json');

// ---------------------------------------------------------------------------
// indexBids
// ---------------------------------------------------------------------------
const idx = indexBids(entries);
eq(idx.nSubjects, 3, 'nSubjects');
eq(idx.nSessions, 4, 'nSessions');
eq(idx.subjects.map((s) => s.id).join(','), 'sub-001,sub-002,sub-003', 'subject order');

const subj = (id) => idx.subjects.find((s) => s.id === id);
const sess = (id, ses) => subj(id).sessions.find((s) => s.id === ses);

// ---- sub-001 / ses-01 : nonstandard UNI + famp B1 + anat ref -----------------
{
  const s = sess('sub-001', 'ses-01');
  ok(s.roles.INV1 && /inv-1_MP2RAGE/.test(s.roles.INV1.path), 'ses01 INV1 chosen');
  ok(s.roles.INV2 && /inv-2_MP2RAGE/.test(s.roles.INV2.path), 'ses01 INV2 chosen');

  // UNI is the _T1w file, flagged nonstandard.
  ok(s.roles.UNI && /_T1w\.nii\.gz$/.test(s.roles.UNI.path), 'ses01 UNI is the _T1w');
  eq(s.status.UNI.state, 'nonstandard', 'ses01 UNI state nonstandard');
  ok(/UNIT1/.test(s.status.UNI.reason), 'ses01 UNI reason mentions UNIT1');

  // B1: famp is chosen, kind b1map; anat ref present but never chosen.
  ok(s.roles.B1SOURCE && /acq-famp/.test(s.roles.B1SOURCE.path), 'ses01 B1 is the famp TB1TFL');
  ok(!/acq-anat/.test(s.roles.B1SOURCE.path), 'ses01 anat TB1TFL NOT chosen as B1');
  eq(s.b1kind, 'b1map', 'ses01 b1kind b1map');
  eq(s.status.B1SOURCE.state, 'ok', 'ses01 B1 state ok');

  // anat ref is a candidate but has no assigned role.
  eq(s.candidates.B1SOURCE.length, 2, 'ses01 two B1 candidates (famp + anat)');
  const anatRef = s.candidates.B1SOURCE.find((f) => /acq-anat/.test(f.path));
  ok(anatRef && anatRef.role === null, 'ses01 anat ref role is null');
  ok(
    s.warnings.some((w) => /anatomical reference/i.test(w) && /acq-anat/.test(w)),
    'ses01 warns about anat TB1TFL reference'
  );

  eq(s.runnable.t1, true, 'ses01 runnable.t1');
  eq(s.runnable.denoise, true, 'ses01 runnable.denoise');

  // sidecar collected and pairs to the image base
  ok(s.sidecars.some((j) => j.base === 'sub-001_ses-01_acq-MP2RAGEuq0p75mmUNIDEN_T1w'), 'ses01 sidecar base');

  // opaque file passthrough
  ok(s.roles.UNI.file && s.roles.UNI.file.tag === s.roles.UNI.path, 'ses01 file passthrough intact');
}

// ---- sub-001 / ses-02 : clean UNIT1 + SA2RAGE -------------------------------
{
  const s = sess('sub-001', 'ses-02');
  ok(s.roles.UNI && /_UNIT1\.nii\.gz$/.test(s.roles.UNI.path), 'ses02 UNI is UNIT1');
  eq(s.status.UNI.state, 'ok', 'ses02 UNI state ok');
  ok(s.roles.B1SOURCE && /TB1SRGE/.test(s.roles.B1SOURCE.path), 'ses02 B1 is TB1SRGE');
  eq(s.b1kind, 'sa2rage', 'ses02 b1kind sa2rage');
  eq(s.status.B1SOURCE.state, 'ok', 'ses02 B1 state ok');
  eq(s.runnable.t1, true, 'ses02 runnable.t1');
  eq(s.runnable.denoise, true, 'ses02 runnable.denoise');
}

// ---- sub-002 : no session, missing B1 --------------------------------------
{
  const s = sess('sub-002', null);
  eq(s.id, null, 'sub-002 session id null');
  eq(s.roles.B1SOURCE, null, 'sub-002 no B1 chosen');
  eq(s.status.B1SOURCE.state, 'missing', 'sub-002 B1 missing');
  eq(s.status.UNI.state, 'ok', 'sub-002 UNI ok');
  eq(s.runnable.t1, false, 'sub-002 not runnable.t1 (no B1)');
  eq(s.runnable.denoise, true, 'sub-002 runnable.denoise');
  ok(s.warnings.some((w) => /no B1 source found/.test(w) && /assign it manually/.test(w)), 'sub-002 warns missing B1');
}

// ---- sub-003 / ses-01 : ambiguous INV2, missing INV1 ------------------------
{
  const s = sess('sub-003', 'ses-01');
  eq(s.status.INV2.state, 'ambiguous', 'sub-003 INV2 ambiguous');
  eq(s.candidates.INV2.length, 2, 'sub-003 two INV2 candidates');
  ok(/acq-aaa/.test(s.roles.INV2.path), 'sub-003 INV2 chooses first by path (aaa)');
  eq(s.status.INV1.state, 'missing', 'sub-003 INV1 missing');
  eq(s.b1kind, 'b1map', 'sub-003 b1kind b1map (TB1map)');
  eq(s.status.B1SOURCE.state, 'ok', 'sub-003 B1 ok');
  eq(s.runnable.t1, true, 'sub-003 runnable.t1 (UNI+INV2+B1)');
  eq(s.runnable.denoise, false, 'sub-003 not runnable.denoise (no INV1)');
  ok(s.warnings.some((w) => /INV2 candidates/.test(w)), 'sub-003 warns ambiguous INV2');
}

// ---- Multi-acquisition / multi-run sessions split into isolated groups -----
{
  const multiAcq = indexBids([
    entry('sub-01/ses-01/anat/sub-01_ses-01_acq-A_UNIT1.nii.gz'),
    entry('sub-01/ses-01/anat/sub-01_ses-01_acq-A_inv-1_MP2RAGE.nii.gz'),
    entry('sub-01/ses-01/anat/sub-01_ses-01_acq-A_inv-2_MP2RAGE.nii.gz'),
    entry('sub-01/ses-01/anat/sub-01_ses-01_acq-A_inv-1_MP2RAGE.json'),
    entry('sub-01/ses-01/anat/sub-01_ses-01_acq-A_inv-2_MP2RAGE.json'),
    entry('sub-01/ses-01/fmap/sub-01_ses-01_acq-A_TB1map.nii.gz'),
    entry('sub-01/ses-01/anat/sub-01_ses-01_acq-B_UNIT1.nii.gz'),
    entry('sub-01/ses-01/anat/sub-01_ses-01_acq-B_inv-2_MP2RAGE.nii.gz'),
    entry('sub-01/ses-01/anat/sub-01_ses-01_acq-B_inv-2_MP2RAGE.json'),
  ]);
  eq(multiAcq.nSessions, 2, 'multi-acq session splits into 2 entries');
  const [gA, gB] = multiAcq.subjects[0].sessions;
  eq(gA.group, 'acq-A', 'first group label acq-A');
  eq(gB.group, 'acq-B', 'second group label acq-B');
  ok(gA.roles.UNI && /acq-A_UNIT1/.test(gA.roles.UNI.path), 'acq-A UNI isolated');
  ok(gA.roles.B1SOURCE && /acq-A_TB1map/.test(gA.roles.B1SOURCE.path), 'acq-A B1 isolated');
  ok(gA.sidecars.every((j) => !/acq-B/.test(j.path)), 'acq-A sidecars exclude acq-B');
  eq(gA.sidecars.length, 2, 'acq-A has only its 2 sidecars');

  ok(gB.roles.UNI && /acq-B_UNIT1/.test(gB.roles.UNI.path), 'acq-B UNI isolated');
  eq(gB.roles.INV1, null, 'acq-B missing INV1 not borrowed from acq-A');
  eq(gB.status.INV1.state, 'missing', 'acq-B INV1 state missing');
  eq(gB.roles.B1SOURCE, null, 'acq-B missing B1 not borrowed from acq-A');
  eq(gB.status.B1SOURCE.state, 'missing', 'acq-B B1 state missing');
  ok(gB.sidecars.every((j) => !/acq-A/.test(j.path)), 'acq-B sidecars exclude acq-A');
  eq(gB.sidecars.length, 1, 'acq-B has only its 1 sidecar');

  // Two runs sharing one ungrouped session B1 vs run-scoped B1.
  const multiRun = indexBids([
    entry('sub-02/ses-01/anat/sub-02_ses-01_run-01_UNIT1.nii.gz'),
    entry('sub-02/ses-01/anat/sub-02_ses-01_run-01_inv-2_MP2RAGE.nii.gz'),
    entry('sub-02/ses-01/anat/sub-02_ses-01_run-01_inv-2_MP2RAGE.json'),
    entry('sub-02/ses-01/fmap/sub-02_ses-01_acq-famp_run-01_TB1TFL.nii.gz'),
    entry('sub-02/ses-01/anat/sub-02_ses-01_run-02_UNIT1.nii.gz'),
    entry('sub-02/ses-01/anat/sub-02_ses-01_run-02_inv-2_MP2RAGE.nii.gz'),
    entry('sub-02/ses-01/anat/sub-02_ses-01_run-02_inv-2_MP2RAGE.json'),
  ]);
  eq(multiRun.nSessions, 2, 'multi-run session splits into 2 entries');
  const [r1, r2] = multiRun.subjects[0].sessions;
  eq(r1.group, 'run-01', 'run-01 label');
  eq(r2.group, 'run-02', 'run-02 label');
  ok(r1.roles.B1SOURCE && /run-01_TB1TFL/.test(r1.roles.B1SOURCE.path), 'run-01 gets run-01 B1');
  eq(r2.roles.B1SOURCE, null, 'run-02 does not borrow run-01 B1');
  ok(r1.sidecars.every((j) => !/run-02/.test(j.path)), 'run-01 sidecars exclude run-02');
  ok(r2.sidecars.every((j) => !/run-01/.test(j.path)), 'run-02 sidecars exclude run-01');

  // Denoised UNI copies (acq-UNIDEN_T1w, acq-mp2rageUNIDEN_T1w, acq-denoised_UNIT1) must not split
  // into a second dataset and must not override the non-denoised UNIT1.
  for (const [label, extra] of [
    ['acq-UNIDEN_T1w', 'sub-03/ses-01/anat/sub-03_ses-01_acq-UNIDEN_T1w.nii.gz'],
    ['acq-mp2rageUNIDEN_T1w', 'sub-03/ses-01/anat/sub-03_ses-01_acq-mp2rageUNIDEN_T1w.nii.gz'],
    ['acq-denoised_UNIT1', 'sub-03/ses-01/anat/sub-03_ses-01_acq-denoised_UNIT1.nii.gz'],
  ]) {
    const idxDen = indexBids([
      entry('sub-03/ses-01/anat/sub-03_ses-01_UNIT1.nii.gz'),
      entry('sub-03/ses-01/anat/sub-03_ses-01_inv-1_MP2RAGE.nii.gz'),
      entry('sub-03/ses-01/anat/sub-03_ses-01_inv-2_MP2RAGE.nii.gz'),
      entry(extra),
    ]);
    eq(idxDen.nSessions, 1, `${label}: denoised copy stays 1 session`);
    const ses = idxDen.subjects[0].sessions[0];
    ok(ses.roles.UNI && /sub-03_ses-01_UNIT1\.nii\.gz$/.test(ses.roles.UNI.path), `${label}: chooses non-denoised UNIT1`);
    eq(ses.status.UNI.state, 'ok', `${label}: UNIT1 state ok`);
  }

  // Two run-tagged UNIT1 images sharing one ungrouped INV pair must not split and strand the INVs.
  const sharedInv = indexBids([
    entry('sub-04/ses-01/anat/sub-04_ses-01_run-01_UNIT1.nii.gz'),
    entry('sub-04/ses-01/anat/sub-04_ses-01_run-02_UNIT1.nii.gz'),
    entry('sub-04/ses-01/anat/sub-04_ses-01_inv-1_MP2RAGE.nii.gz'),
    entry('sub-04/ses-01/anat/sub-04_ses-01_inv-2_MP2RAGE.nii.gz'),
  ]);
  eq(sharedInv.nSessions, 1, 'shared ungrouped INVs do not split into orphaned entries');
  ok(sharedInv.subjects[0].sessions[0].roles.INV1, 'shared INV1 retained');
  ok(sharedInv.subjects[0].sessions[0].roles.INV2, 'shared INV2 retained');

  // Free-text B1 acq (e.g. acq-siemens_TB1map) not matching any MP2RAGE group is shared by all groups.
  const freeTextB1 = indexBids([
    entry('sub-05/ses-01/anat/sub-05_ses-01_acq-a_UNIT1.nii.gz'),
    entry('sub-05/ses-01/anat/sub-05_ses-01_acq-a_inv-2_MP2RAGE.nii.gz'),
    entry('sub-05/ses-01/anat/sub-05_ses-01_acq-b_UNIT1.nii.gz'),
    entry('sub-05/ses-01/anat/sub-05_ses-01_acq-b_inv-2_MP2RAGE.nii.gz'),
    entry('sub-05/ses-01/fmap/sub-05_ses-01_acq-siemens_TB1map.nii.gz'),
  ]);
  eq(freeTextB1.nSessions, 2, 'free-text B1: 2 acquisition groups');
  for (const g of freeTextB1.subjects[0].sessions) {
    ok(g.roles.B1SOURCE && /acq-siemens_TB1map/.test(g.roles.B1SOURCE.path), `${g.group} shares acq-siemens_TB1map`);
  }

  // INV1 and INV2 are those of the UNI's own acquisition.
  const oneUni = indexBids([
    entry('sub-06/anat/sub-06_UNIT1.nii.gz'),
    entry('sub-06/anat/sub-06_acq-bbb_inv-2_MP2RAGE.nii.gz'),
    entry('sub-06/anat/sub-06_inv-1_MP2RAGE.nii.gz'),
    entry('sub-06/anat/sub-06_inv-2_MP2RAGE.nii.gz'),
  ]);
  eq(oneUni.nSessions, 1, 'a lone INV2 of another acquisition makes no entry');
  ok(/sub-06_inv-2/.test(oneUni.subjects[0].sessions[0].roles.INV2.path), "INV2 is of the UNI's acquisition");
}

// Files under derivatives/ and sourcedata/ are not inputs; the picked folder may have any name.
eq(bidsPath('ds/sub-01/anat/sub-01_UNIT1.nii.gz'), 'sub-01/anat/sub-01_UNIT1.nii.gz', 'path starts at the subject');
eq(bidsPath('ds/derivatives/x/sub-01/anat/sub-01_UNIT1.nii.gz'), null, 'derivatives left out');
eq(bidsPath('ds/sourcedata/sub-01/anat/sub-01_UNIT1.nii.gz'), null, 'sourcedata left out');
eq(bidsPath('derivatives/sub-01/anat/sub-01_UNIT1.nii.gz'), 'sub-01/anat/sub-01_UNIT1.nii.gz', 'a picked folder of that name is read');
eq(bidsPath('ds/UNIT1.json'), 'ds/UNIT1.json', 'top-level sidecar kept');

// Sidecars at the top level and beside the ses-XX folders belong to every session, the nearest last.
{
  const inherited = indexBids([
    entry('ds/inv-1_MP2RAGE.json'),
    entry('ds/task-rest_bold.json'),
    entry('sub-01/sub-01_inv-1_MP2RAGE.json'),
    entry('sub-01/ses-1/anat/sub-01_ses-1_UNIT1.nii.gz'),
    entry('sub-01/ses-1/anat/sub-01_ses-1_inv-1_MP2RAGE.json'),
    entry('sub-01/ses-2/anat/sub-01_ses-2_UNIT1.nii.gz'),
  ]);
  eq(inherited.nSessions, 2, 'subject-level sidecars make no session of their own');
  const [one, two] = inherited.subjects[0].sessions.map((s) => s.sidecars.map((j) => j.path).join(' '));
  eq(one, 'ds/inv-1_MP2RAGE.json sub-01/sub-01_inv-1_MP2RAGE.json sub-01/ses-1/anat/sub-01_ses-1_inv-1_MP2RAGE.json', 'nearest sidecar last');
  eq(two, 'ds/inv-1_MP2RAGE.json sub-01/sub-01_inv-1_MP2RAGE.json', 'ses-2 inherits both');
}

// A SA2RAGE in two files is one B1 source; one file of the two is none. RB1COR is a receive map.
{
  const withB1 = (...names) =>
    indexBids(
      ['anat/sub-01_UNIT1', 'anat/sub-01_inv-2_MP2RAGE', ...names.map((n) => `fmap/sub-01_${n}`)].map((n) =>
        entry(`sub-01/${n}.nii.gz`)
      )
    ).subjects[0].sessions[0];
  const pair = withB1('inv-1_TB1SRGE', 'inv-2_TB1SRGE');
  eq(pair.b1kind, 'sa2rage', 'two-file SA2RAGE kind');
  ok(/inv-1_TB1SRGE/.test(pair.roles.B1SOURCE.path), 'first image is the source');
  ok(/inv-2_TB1SRGE/.test(pair.roles.B1SOURCE.second.path), 'second image goes with it');
  eq(pair.runnable.t1, true, 'two-file SA2RAGE runs');
  const half = withB1('inv-2_TB1SRGE');
  eq(half.runnable.t1, false, 'half a SA2RAGE does not run');
  ok(half.warnings.some((w) => /one of two SA2RAGE images/.test(w)), 'half a SA2RAGE is named');
  const receive = withB1('RB1COR');
  eq(receive.roles.B1SOURCE, null, 'RB1COR is no B1 source');
  ok(receive.warnings.some((w) => /receive field map/.test(w)), 'RB1COR is named');

  // Magnitude and phase TB1SRGE files must never be paired together.
  const magPhase = withB1('inv-1_part-mag_TB1SRGE', 'inv-2_part-phase_TB1SRGE');
  eq(magPhase.runnable.t1, false, 'mag + phase TB1SRGE does not pair');
  eq(magPhase.roles.B1SOURCE, null, 'unpaired mag TB1SRGE is not selected');
  const magPair = withB1('inv-1_part-mag_TB1SRGE', 'inv-2_part-mag_TB1SRGE', 'inv-1_part-phase_TB1SRGE', 'inv-2_part-phase_TB1SRGE');
  eq(magPair.runnable.t1, true, 'matching part-mag TB1SRGE pair runs');
  ok(/inv-1_part-mag_TB1SRGE/.test(magPair.roles.B1SOURCE.path), 'mag inv-1 selected');
  ok(/inv-2_part-mag_TB1SRGE/.test(magPair.roles.B1SOURCE.second.path), 'mag inv-2 paired');
  const echoMismatch = withB1('inv-1_echo-1_TB1SRGE', 'inv-2_echo-2_TB1SRGE');
  eq(echoMismatch.runnable.t1, false, 'mismatched echo TB1SRGE does not pair');
}

console.log(`bids.js: ${checks} assertions`);
console.log('PASS ✅');
process.exit(0);
