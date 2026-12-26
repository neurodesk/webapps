// DOM-independent unit tests (Node, no browser). Browser behaviour is covered by the
// Playwright test in e2e/ — Node tests must not import modules that touch `document`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { METHODS } from "@neurodesk/deface";
import { REASON_CODES, buildReport, defaultPolicy, selectExportVolumes } from "@neurodesk/study-deidentify";
import { collectConvertedVolumes } from "../src/converter-outputs.js";
import {
  ACTION_CONTROLS,
  APP,
  CONTROL_DEFAULTS,
  DESTINATION_HINTS,
  METHOD_DESCRIPTIONS,
  METHOD_LABELS,
  PRESET_ACTIONS,
  PRESET_HINTS,
  REASON_LABELS,
  SKIP_LABELS,
  blockingErrors,
  controlsToPolicy,
  failureReason,
  keepsInputGrid,
  parseFieldList,
  planRows,
  policyToControls,
  resolveMethods,
  rowMatchesFilter,
  runBlockers,
  seriesDefaults,
  showsHead,
  skipLabel,
  studyForPlan,
  summaryLine,
  supportsDefacing,
  undefacedCount,
  unusedRows,
} from "../src/config.js";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));
const HINT_MAX = 90;

function options(id) {
  const select = new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`).exec(html);
  assert.ok(select, `index.html has select#${id}`);
  return [...select[1].matchAll(/<option value="([^"]*)"( selected)?>([^<]*)<\/option>/g)].map(([, value, selected, label]) => ({
    value,
    selected: Boolean(selected),
    label: label.replaceAll("&amp;", "&"),
  }));
}

test("the method menu lists the Deface methods in order, then no defacing", () => {
  assert.deepEqual(Object.keys(METHOD_LABELS), [...Object.keys(METHODS), "none"]);
  assert.deepEqual(options("method").map(({ value, label }) => [value, label]), Object.entries(METHOD_LABELS));
  assert.deepEqual(Object.keys(METHOD_DESCRIPTIONS), Object.keys(METHOD_LABELS));
  assert.deepEqual(automation.operations[APP.operation].parameters.method.enum, Object.keys(METHOD_LABELS));
});

test("every hint the sidebar can show fits the interface standard", () => {
  for (const hint of [...Object.values(METHOD_DESCRIPTIONS), ...Object.values(PRESET_HINTS), ...Object.values(DESTINATION_HINTS)]) {
    assert.ok(hint.length <= HINT_MAX, `${hint.length} characters: ${hint}`);
  }
  const selected = options("method").find(option => option.selected).value;
  assert.ok(html.includes(`<p id="methodDescription" class="nd-hint">${METHOD_DESCRIPTIONS[selected]}</p>`));
  assert.ok(html.includes(`<p id="presetHint" class="nd-hint">${PRESET_HINTS.strict}</p>`));
  assert.ok(html.includes(`<p id="destinationHint" class="nd-hint">${DESTINATION_HINTS.zip}</p>`));
});

test("the page opens on the documented defaults, which every automation run restores", () => {
  const parameters = automation.operations[APP.operation].parameters;
  for (const [id, value] of Object.entries(CONTROL_DEFAULTS)) {
    if (typeof value === "boolean") {
      const input = new RegExp(`<input id="${id}" type="checkbox"( checked)? />`).exec(html);
      assert.ok(input, `index.html has checkbox #${id}`);
      assert.equal(Boolean(input[1]), value, `${id} starts ${value ? "checked" : "unchecked"}`);
    } else if (new RegExp(`<select id="${id}"`).test(html)) {
      assert.equal(options(id).find(option => option.selected).value, value, `${id} starts on ${value}`);
    } else if (id === "datasetName") {
      assert.ok(html.includes(`<input id="datasetName" type="text" value="${value}"`));
    } else {
      assert.match(html, new RegExp(`<textarea id="${id}"[^>]*></textarea>`), `${id} starts empty`);
    }
    if (parameters[id]?.default !== undefined) assert.equal(parameters[id].default, value, `${id} default in automation.json`);
  }
  // Leaving a face in an image is never a default and never implied by another parameter.
  assert.deepEqual(parameters.allowUndefaced, { type: "boolean", default: false, description: "Explicitly allow exporting series without defacing." });
  assert.equal(CONTROL_DEFAULTS.allowUndefaced, false);
  // Every control the page replans on has a default to return to.
  for (const id of ["preset", "method", "layout", "unmatched", "groupBy", "defaceAnatOnly", "skipDerived", "includeNonAnat", "descriptionNames", "allowPatientIdAsCode", "allowUndefaced", "datasetName", "scrubExtra", "keepExtra"]) {
    assert.ok(Object.hasOwn(CONTROL_DEFAULTS, id), `${id} has a default`);
  }
});

test("what the page says about the report is what the report holds", () => {
  const policy = defaultPolicy({ preset: "selective", actions: { freeText: "clean" }, keepExtra: ["CoilString"] });
  const report = buildReport([{
    id: "s1", participant: "R001", status: "completed", method: "mindgrab8", defaced: true, outputs: [],
    removedFields: ["PatientName", "SeriesDescription"], keptExemptFields: ["CoilString", "SeriesDescription"],
    keptFreeTextTokens: ["T1", "MPRAGE", "Smith"],
  }], policy, { appVersion: APP.version, allowPatientIdAsCode: true, allowUndefaced: false });
  // "Kept fields are named in the report" and "the choice is recorded in the report".
  assert.deepEqual(report.series[0].keptExemptFields, ["CoilString", "SeriesDescription"]);
  assert.equal(report.allowPatientIdAsCode, true);
  assert.equal(report.allowUndefaced, false);
  // "The kept words are listed in the report": allowlisted sequence words only.
  assert.deepEqual(report.series[0].keptFreeTextTokens, ["T1", "MPRAGE"]);
  assert.equal(report.series[0].reviewRequired, true);
  // About: method, removed field names, policy and app version.
  assert.equal(report.series[0].method, "mindgrab8");
  assert.deepEqual(report.series[0].removedFields, ["PatientName", "SeriesDescription"]);
  assert.equal(report.policyActions.freeText, "clean");
  assert.equal(report.appVersion, APP.version);
  const freeText = options("actionFreeText").find(option => option.value === "clean");
  assert.equal(freeText.label, "Keep safe sequence words");
  assert.ok(!/Redact (&amp;|&) inspect/.test(html), "the page no longer promises to keep redacted comments");
  assert.match(html, /<button id="studyCsvButton"[^>]*>Study CSV \(private\)<\/button>/);
  assert.match(html, /<button id="keyButton"[^>]*>Save naming key \(private\)<\/button>/);
});

test("the method guidance names the scans allineate can clip, within the hint length", () => {
  assert.match(METHOD_DESCRIPTIONS.allineate, /brainstem/);
  const tooltip = /aria-label="About defacing">i<span class="nd-info-tooltip">([^<]*)</.exec(html)[1];
  const about = /<p><strong>Defacing\.<\/strong>([^<]*)</.exec(html)[1];
  for (const text of [tooltip, about]) {
    assert.match(text, /inferior cerebellum and brainstem/);
    assert.match(text, /mindgrab \(8 mm border\) or a robustfov method/);
    assert.match(text, /posterior-fossa, brainstem or upper-cord/);
  }
  assert.equal(DESTINATION_HINTS.zip, "One ZIP download (recommended under 1 GB). Use a folder for larger studies.");
});

test("the presets are the pipeline package's, and the page opens on strict", () => {
  assert.deepEqual(options("preset").map(option => option.value), Object.keys(PRESET_HINTS));
  assert.deepEqual(automation.operations[APP.operation].parameters.preset.enum, Object.keys(PRESET_HINTS));
  for (const [preset, actions] of Object.entries(PRESET_ACTIONS)) {
    assert.deepEqual(defaultPolicy(preset).actions, { ...actions });
  }
  const strict = policyToControls(PRESET_ACTIONS.strict);
  for (const [id, value] of Object.entries(strict)) {
    if (typeof value === "boolean") {
      const pattern = id === "scrubNiftiHeader"
        ? new RegExp(`<input id="${id}" type="checkbox" checked disabled />`)
        : new RegExp(`<input id="${id}" type="checkbox" checked />`);
      assert.match(html, pattern, `${id} starts checked`);
    } else {
      assert.equal(options(id).find(option => option.selected).value, value, `${id} starts on the strict action`);
    }
  }
});

test("each action menu offers exactly the actions the package and the automation contract accept", () => {
  const parameters = automation.operations[APP.operation].parameters;
  for (const [action, id] of Object.entries(ACTION_CONTROLS)) {
    if (typeof PRESET_ACTIONS.strict[action] === "boolean") continue;
    const values = options(id).map(option => option.value);
    assert.deepEqual(parameters[id].enum, values, `${id} in automation.json`);
    for (const value of values) {
      assert.equal(defaultPolicy({ preset: "selective", actions: { [action]: value } }).actions[action], value);
    }
  }
});

test("control values and a policy convert both ways", () => {
  for (const actions of Object.values(PRESET_ACTIONS)) {
    const policy = controlsToPolicy("selective", policyToControls(actions), { scrubExtra: "SAR, PixelBandwidth\nSAR", keepExtra: "" });
    assert.deepEqual(policy.actions, { ...actions });
    assert.deepEqual(policy.scrubExtra, ["SAR", "PixelBandwidth"]);
    assert.deepEqual(defaultPolicy(policy).actions, { ...actions });
  }
  assert.deepEqual(parseFieldList(" A;B ,\n\nC "), ["A", "B", "C"]);
  assert.throws(() => defaultPolicy(controlsToPolicy("selective", policyToControls(PRESET_ACTIONS.strict), { keepExtra: "PatientName" })));
});

const anatomical = { id: "s1", suffix: "T1w", datatype: "anat", isAnatomical3D: true, defaultInclude: true, volumes: 1, sliceCount: 160 };
const diffusion = { id: "s2", suffix: "dwi", datatype: "dwi", defaultInclude: false, holdReason: "Diffusion or time series", volumes: 30, sliceCount: 60 };
const scout = { id: "s3", suffix: "T1w", isDerivedOrScout: true, defaultInclude: false, holdReason: "Derived, scout or non-MR" };
const burned = { id: "s4", suffix: "T1w", isBurnedIn: true, isDerivedOrScout: true, defaultInclude: false };
const phase = { id: "s5", suffix: "T2w", defaultInclude: false, holdReason: "Non-magnitude image" };

test("series defaults follow the classification until an advanced setting widens them", () => {
  assert.deepEqual(seriesDefaults(anatomical, { method: "allineate" }), { defaultInclude: true, defaultDeface: "default" });
  assert.deepEqual(seriesDefaults(anatomical, { method: "none" }), { defaultInclude: true, defaultDeface: "none" });
  assert.deepEqual(seriesDefaults(diffusion, { method: "allineate" }), { defaultInclude: false, defaultDeface: "none" });
  assert.deepEqual(seriesDefaults(diffusion, { method: "allineate", includeNonAnat: true }), { defaultInclude: true, defaultDeface: "none" });
  assert.deepEqual(seriesDefaults(diffusion, { method: "allineate", includeNonAnat: true, defaceAnatOnly: false }), { defaultInclude: true, defaultDeface: "default" });
  assert.equal(seriesDefaults(scout, { method: "allineate", includeNonAnat: true }).defaultInclude, false);
  assert.equal(seriesDefaults(scout, { method: "allineate", skipDerived: false }).defaultInclude, true);
  assert.equal(seriesDefaults(phase, { method: "allineate", includeNonAnat: true }).defaultInclude, false);
});

test("every single volume with head coverage is defaced by default, whatever the classifier called it", () => {
  const unknown = { id: "u1", suffix: "", datatype: "anat", defaultInclude: false, holdReason: "Unknown contrast", volumes: 1, sliceCount: 20 };
  const stack = { id: "u2", suffix: "T2w", datatype: "anat", defaultInclude: false, holdReason: "Short stack or 2D acquisition", volumes: 1, sliceCount: 24 };
  const thin = { ...unknown, id: "u3", sliceCount: 19 };
  const epi = { id: "u4", suffix: "bold", datatype: "func", volumes: 200, sliceCount: 40 };
  assert.deepEqual([unknown, stack, thin, epi, diffusion, anatomical].map(showsHead), [true, true, false, false, false, true]);
  assert.equal(seriesDefaults(unknown, { method: "allineate" }).defaultDeface, "default");
  assert.equal(seriesDefaults(stack, { method: "mindgrab" }).defaultDeface, "default");
  assert.equal(seriesDefaults(thin, { method: "allineate" }).defaultDeface, "none");
  assert.equal(seriesDefaults(epi, { method: "allineate", includeNonAnat: true }).defaultDeface, "none");
  assert.equal(seriesDefaults(unknown, { method: "none" }).defaultDeface, "none");
});

test("an undefaced export stops the run until it is allowed explicitly", () => {
  const item = (id, include, deface) => ({ id, include, deface, errors: [] });
  const planned = { errors: [], items: [item("a", true, "default"), item("b", true, "none"), item("c", false, "none"), item("d", true, "mindgrab")] };
  assert.equal(undefacedCount(planned, "allineate"), 1);
  assert.equal(undefacedCount(planned, "none"), 2);
  const [reason] = runBlockers(planned, { method: "allineate" });
  assert.match(reason, /^1 included series would be saved without defacing\./);
  assert.match(reason, /Allow exporting without defacing/);
  assert.deepEqual(runBlockers(planned, { method: "none", allowUndefaced: true }), []);
  assert.deepEqual(runBlockers({ errors: [], items: [item("a", true, "default")] }, { method: "allineate" }), []);
  // An invalid "Always keep" list is a reason beside the table, not only under a collapsed field.
  assert.deepEqual(runBlockers(planned, { allowUndefaced: true, policyError: "Cannot keep a protected field or raw identifier." }),
    ["Fields to scrub, Always keep: Cannot keep a protected field or raw identifier."]);
  assert.deepEqual(runBlockers(null, { policyError: "x" }), ["Fields to scrub, Always keep: x"]);
  // The package's row-numbered errors reach the message unchanged.
  const csv = { errors: [], items: [{ ...item("a", true, "none"), errors: ["CSV row 3: Identity mismatch: UR number conflicts with patient name or DOB."] }] };
  assert.equal(runBlockers(csv, { allowUndefaced: true })[0], "CSV row 3: Identity mismatch: UR number conflicts with patient name or DOB.");
});

test("every reason code the pipeline can report has a plain label, and no other code exists", () => {
  const policy = defaultPolicy("strict");
  for (const [code, label] of Object.entries(REASON_LABELS)) {
    const [row] = buildReport([{ id: "s1", status: code === "residual-identifier" ? "blocked" : "failed", reasonCode: code }], policy).series;
    assert.equal(row.reasonCode, code, `${code} is one of the pipeline's reason codes`);
    assert.equal(failureReason(row), label);
    assert.ok(label.length <= 60 && !/[.:]$/.test(label), `${code} reads as a clause`);
  }
  assert.deepEqual(Object.keys(REASON_LABELS).sort(), [...REASON_CODES].sort());
  // Anything else thrown inside the pipeline is reported as a failed conversion, never by its message.
  const [unknown] = buildReport([{ id: "s1", status: "failed", reasonCode: "Patient Jane Doe" }], policy).series;
  assert.equal(unknown.reasonCode, "conversion-failed");
  assert.equal(failureReason({ status: "blocked" }), REASON_LABELS["residual-identifier"]);
  assert.equal(failureReason({ status: "failed" }), "processing failed");
  assert.deepEqual(Object.keys(SKIP_LABELS).sort(), ["duplicate-path", "duplicate-sop", "system-file", "unreadable", "unsupported", "zip-archive"]);
  assert.equal(skipLabel("zip-archive"), "ZIP archives (unzip them and drop the folder)");
  assert.equal(skipLabel("something-new"), "not used");
});

test("no setting includes a series with burned-in text, an incomplete header or an identity conflict", () => {
  const wide = { method: "allineate", skipDerived: false, includeNonAnat: true, defaceAnatOnly: false };
  assert.equal(seriesDefaults(burned, wide).defaultInclude, false);
  assert.equal(seriesDefaults({ ...anatomical, incompleteHeader: true }, wide).defaultInclude, false);
  assert.equal(seriesDefaults({ ...anatomical, errors: ["Conflicting series identity."] }, wide).defaultInclude, false);
});

test("a row choice overrides the default without changing the study", () => {
  const study = { series: [anatomical, diffusion], participants: [] };
  const planned = studyForPlan(study, { method: "allineate" }, new Map([["s2", { include: true }], ["s1", { deface: "mindgrab" }]]));
  assert.deepEqual(planned.series.map(s => [s.defaultInclude, s.defaultDeface]), [[true, "mindgrab"], [true, "none"]]);
  assert.equal(study.series[1].defaultInclude, false);
  assert.equal(planned.participants, study.participants);
});

const rule = { rowNumber: 2, include: true };
const unused = { rowNumber: 3 };
const plan = {
  errors: ["Output path collision. Assign distinct sessions, runs or filenames."],
  items: [
    { id: "s1", series: { ...anatomical, patientName: "Example^Alice", patientId: "UR0001", studyDate: "2020-01-02", seriesNumber: "3", description: "t1 mprage" },
      source: "p1", include: true, deface: "default", datatype: "anat", suffix: "T1w", path: "sub-01/anat/sub-01_T1w.nii.gz", errors: [], rules: [rule] },
    { id: "s2", series: diffusion, source: "p1", include: false, deface: "none", datatype: "dwi", suffix: "dwi", errors: [], rules: [] },
    { id: "s3", series: scout, source: "p2", include: false, deface: "none", datatype: "anat", suffix: "T1w", errors: ["Unmapped participant.", "Unmapped participant."], rules: [] },
  ],
};

test("blocking errors and unused naming rows are reported once each", () => {
  assert.deepEqual(blockingErrors(plan), [plan.errors[0], "Unmapped participant."]);
  assert.deepEqual(unusedRows(plan, { rows: [rule, unused] }), [3]);
  assert.deepEqual(unusedRows(plan, null), []);
});

test("the plan runs with concrete methods", () => {
  const resolved = resolveMethods(plan, "mindgrab8");
  assert.deepEqual(resolved.items.map(item => item.deface), ["mindgrab8", "none", "none"]);
  assert.equal(plan.items[0].deface, "default");
  assert.equal(resolved.errors, plan.errors);
});

test("table rows state each series' fate before and after the run", () => {
  const before = planRows(plan, { method: "allineate" });
  assert.deepEqual(before.map(row => [row.status, row.flag]), [
    ["Ready", ""],
    ["Left out: Diffusion or time series", "excluded"],
    ["Unmapped participant.", "attention"],
  ]);
  assert.equal(before[0].path, "sub-01/anat/sub-01_T1w.nii.gz");
  assert.equal(before[1].path, "");
  assert.equal(before[0].includeLocked, true, "the naming CSV set inclusion");
  assert.equal(before[0].defaceLocked, false);
  assert.equal(before[0].original.participant, "Example^Alice · UR0001");
  assert.equal(before[0].viewable, false);
  assert.equal(before[0].comparable, true);
  assert.equal(planRows(plan, { method: "allineate_robustfov" })[0].comparable, false);
  assert.equal(planRows(plan, { method: "none" })[0].undefaced, true);
  assert.deepEqual(before.filter(row => rowMatchesFilter(row, "attention")).map(row => row.id), ["s3"]);
  assert.deepEqual(before.filter(row => rowMatchesFilter(row, "excluded")).map(row => row.id), ["s2", "s3"]);

  const results = new Map([["s1", { id: "s1", status: "blocked", reasonCode: "residual-identifier", outputs: [] }]]);
  const blocked = planRows(plan, { results })[0];
  assert.deepEqual([blocked.status, blocked.flag, blocked.viewable], ["Not saved: an original identifier remained in the output", "failed", false]);
  results.set("s1", { id: "s1", status: "failed", reasonCode: "defacing-unchanged", outputs: [] });
  assert.equal(planRows(plan, { results })[0].status, "Not saved: defacing removed too little of the image");
  const outputs = ["sub-01/anat/sub-01_T1w.nii.gz", "sub-01/anat/sub-01_T1w.json"];
  results.set("s1", { id: "s1", status: "completed", outputs, removedCount: 41, defaced: true, reviewRequired: false, keptFreeTextTokens: [] });
  const saved = planRows(plan, { results })[0];
  assert.deepEqual([saved.status, saved.flag, saved.scrubbed, saved.viewable], ["Saved", "", "41 fields removed", true]);
  // Kept sequence words and an undefaced image are shown in the row, and the row asks for review.
  results.set("s1", { id: "s1", status: "completed", outputs, removedCount: 34, defaced: true, reviewRequired: true, keptFreeTextTokens: ["T1", "MPRAGE"] });
  const kept = planRows(plan, { results })[0];
  assert.deepEqual([kept.status, kept.flag, kept.scrubbed], ["Saved · review before sharing", "review", "34 fields removed · kept: T1, MPRAGE"]);
  assert.ok(rowMatchesFilter(kept, "attention"));
  assert.ok(!rowMatchesFilter(kept, "failed"));
  results.set("s1", { id: "s1", status: "completed", outputs, removedCount: 1, defaced: false, reviewRequired: true, keptFreeTextTokens: [] });
  assert.equal(planRows(plan, { results })[0].scrubbed, "1 field removed · undefaced");
  assert.equal(planRows(plan, { live: new Map([["s1", "Defacing…"]]) })[0].status, "Defacing…");
});

test("the summary counts the plan, then the saved study", () => {
  const study = { participants: [{}, {}] };
  assert.equal(summaryLine(study, planRows(plan, { method: "allineate" })), "2 participants · 3 series · 1 named · 2 left out");
  assert.equal(summaryLine({ participants: [{}] }, planRows(plan, { method: "none" })), "1 participant · 3 series · 1 named · 2 left out · 1 without defacing");
  const report = { completed: 1, failed: 2, series: [{ removedCount: 41 }, {}, {}] };
  assert.equal(summaryLine(study, [], report), "1 series saved · 41 sidecar fields removed · 2 not saved · 0 known identifiers found in saved files");
  const reviewed = { completed: 2, failed: 1, blocked: 1, series: [{ status: "completed", removedCount: 3, reviewRequired: true }, { status: "completed", removedCount: 4 }, { status: "failed" }, { status: "blocked" }] };
  assert.equal(summaryLine(study, [], reviewed), "2 series saved · 7 sidecar fields removed · 2 not saved · 1 to review · 0 known identifiers found in saved files");
});

test("only the robustfov methods change the image grid", () => {
  assert.deepEqual(Object.keys(METHOD_LABELS).filter(method => !keepsInputGrid(method)), ["allineate_robustfov", "allineate_hel_robustfov", "mindgrab_robust", "mindgrab_robust8"]);
});

test("non-magnitude flag, normalized match warnings and multi-output comparison eligibility behave accurately", () => {
  const phase = { suffix: "T1w", datatype: "anat", isAnatomical3D: false, isDerivedOrScout: false, isNonMagnitude: true, defaultInclude: false, sliceCount: 60, volumes: 1, holdReason: "custom reason without word" };
  assert.equal(seriesDefaults(phase, { method: "allineate", includeNonAnat: true }).defaultInclude, false);

  const normalizedPlan = {
    items: [{ ...plan.items[0], normalizedMatch: true }],
  };
  const normRow = planRows(normalizedPlan, { method: "allineate" })[0];
  assert.equal(normRow.status, "Ready · verify normalized match");
  assert.equal(normRow.flag, "attention");

  const multiOut = new Map([["s1", {
    id: "s1",
    status: "completed",
    outputs: ["sub-01/anat/sub-01_echo-1_T1w.nii.gz", "sub-01/anat/sub-01_echo-2_T1w.nii.gz", "sub-01/anat/sub-01_echo-1_T1w.json"],
    removedCount: 10,
    defaced: true,
    reviewRequired: false,
    keptFreeTextTokens: [],
  }]]);
  const multiRow = planRows(plan, { results: multiOut, method: "allineate" })[0];
  assert.deepEqual(multiRow.images, ["sub-01/anat/sub-01_echo-1_T1w.nii.gz", "sub-01/anat/sub-01_echo-2_T1w.nii.gz"]);
  assert.equal(multiRow.viewable, true);
  assert.equal(multiRow.comparable, false);
});

test("browser converter passes raw sidecar text so malformed echo-1 JSON still harvests echo-2 identifiers", async () => {
  const { collectConvertedVolumes } = await import("../src/converter-outputs.js");
  const { buildPlan, runStudy } = await import("@neurodesk/study-deidentify");
  const nifti = new Uint8Array(400);
  const view = new DataView(nifti.buffer);
  view.setInt32(0, 348, true);
  for (const [i, n] of [3, 2, 2, 2].entries()) view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, 2, true);
  view.setInt16(72, 8, true);
  view.setFloat32(108, 368, true);
  nifti.set([110, 43, 49, 0], 344);
  nifti.fill(25, 368, 376);
  const deface = ({ input }) => {
    const out = input.slice();
    out[368] = 0;
    return out;
  };
  const multiPlan = buildPlan({
    series: [
      { id: "s0", patientId: "P0001", studyUid: "1.2.840.2000", seriesUid: "1.2.840.3000", defaultInclude: true, defaultDeface: "default", suffix: "T1w", datatype: "anat", isAnatomical3D: true },
      { id: "s1", patientId: "P0002", studyUid: "1.2.840.2001", seriesUid: "1.2.840.3001", defaultInclude: true, defaultDeface: "default", suffix: "T1w", datatype: "anat", isAnatomical3D: true },
    ],
  }, {
    rows: [
      { source_id: "P0001", participant: "JaneDoe", include: "yes", deface: "default" },
      { source_id: "P0002", participant: "R02", include: "yes", deface: "default" },
    ],
  });
  await assert.rejects(
    runStudy({
      plan: multiPlan,
      convert: async item => item.id === "s0"
        ? { nifti, json: { Modality: "MR" } }
        : collectConvertedVolumes([
          new File([nifti], "series_e1.nii"),
          new File(["{malformed"], "series_e1.json"),
          new File([nifti], "series_e2.nii"),
          new File([JSON.stringify({ Modality: "MR", PatientName: "JaneDoe" })], "series_e2.json"),
        ]),
      deface,
    }),
    /residual identifier/i,
  );
});

test("CT, PET and NM default to included without defacing while XA is locked out with clear blockers", () => {
  assert.equal(supportsDefacing({ modality: "MR" }), true);
  assert.equal(supportsDefacing({ modality: "CT" }), false);
  assert.equal(supportsDefacing({ modality: "PT" }), false);
  assert.equal(supportsDefacing({ modality: "NM" }), false);

  const ct = { id: "s1", modality: "CT", suffix: "CT", datatype: "anat", isAnatomical3D: true, defaultInclude: true, volumes: 1, sliceCount: 30 };
  const pt = { id: "s2", modality: "PT", suffix: "pet", datatype: "pet", isAnatomical3D: true, defaultInclude: true, volumes: 1, sliceCount: 47 };
  const nm = { id: "s3", modality: "NM", suffix: "nm", datatype: "other", isAnatomical3D: true, defaultInclude: true, volumes: 1, sliceCount: 64 };
  const xa = { id: "s4", modality: "XA", suffix: "", datatype: "other", isUnsupportedModality: true, displayModality: "XA", isDerivedOrScout: true, defaultInclude: false, volumes: 1, sliceCount: 10, holdReason: "Unsupported modality (XA; NIfTI supports MR, CT, PET, NM)" };

  for (const s of [ct, pt, nm]) {
    assert.deepEqual(seriesDefaults(s, { method: "allineate" }), { defaultInclude: true, defaultDeface: "none" });
    assert.deepEqual(seriesDefaults(s, { method: "allineate", defaceAnatOnly: false }), { defaultInclude: true, defaultDeface: "none" });
  }
  assert.deepEqual(seriesDefaults(xa, { method: "allineate", skipDerived: false, includeNonAnat: true }), { defaultInclude: false, defaultDeface: "none" });

  const mixedPlan = {
    errors: [],
    items: [
      { id: "s1", series: ct, source: "p1", include: true, deface: "none", datatype: "anat", suffix: "CT", path: "sub-01/anat/sub-01_CT.nii.gz", errors: [], rules: [] },
      { id: "s4", series: xa, source: "p1", include: false, deface: "none", datatype: "other", suffix: "", errors: [], rules: [] },
    ],
  };
  const rows = planRows(mixedPlan, { method: "allineate" });
  assert.equal(rows[0].defaceLocked, true);
  assert.equal(rows[0].includeLocked, false);
  assert.equal(rows[0].type, "anat · CT");
  assert.equal(rows[1].includeLocked, true);
  assert.equal(rows[1].defaceLocked, true);
  assert.equal(rows[1].type, "XA");
  assert.equal(rows[1].status, "Left out: Unsupported modality (XA; NIfTI supports MR, CT, PET, NM)");

  const ctBlockers = runBlockers(mixedPlan, { method: "allineate" });
  assert.match(ctBlockers[0], /defacing supports MRI only/);
  assert.deepEqual(runBlockers(mixedPlan, { method: "allineate", allowUndefaced: true }), []);

  const xaOnlyPlan = { errors: [], items: [mixedPlan.items[1]] };
  assert.match(runBlockers(xaOnlyPlan, { method: "allineate" })[0], /No supported NIfTI imaging series found/);
});

test("failureReason names colliding standard residual fields without exposing source values", () => {
  assert.equal(
    failureReason({ status: "blocked", reasonCode: "residual-identifier", residualFields: ["Manufacturer"] }),
    "an original identifier remained in the output (Manufacturer)",
  );
  assert.equal(
    failureReason({ status: "failed", reasonCode: "defacing-datatype" }),
    "defacing changed the image data type unexpectedly",
  );
  assert.equal(
    failureReason({ status: "failed", reasonCode: "unequal-slice-spacing" }),
    "missing or unequal slices in source series",
  );
  const notedRows = planRows(plan, {
    results: new Map([
      ["s1", { id: "s1", status: "completed", defaced: true, removedCount: 4, outputs: ["sub-01/anat/sub-01_T1w.nii.gz"], notes: ["dropped-roi-overlay", "used-tilt-corrected-image"] }],
    ]),
  });
  assert.match(notedRows[0].scrubbed, /ROI overlay omitted/);
  assert.match(notedRows[0].scrubbed, /tilt-corrected image used/);
});

test("collectConvertedVolumes preserves base CT sidecar metadata when dcm2niix omits a _Tilt JSON", async () => {
  const baseSidecar = JSON.stringify({ Modality: "CT", Manufacturer: "GE", SliceThickness: 2.5 });
  const outputs = [
    new File([new Uint8Array(352)], "series.nii"),
    new File([baseSidecar], "series.json"),
    new File([new Uint8Array(352)], "series_Tilt_1.nii"),
  ];
  const collected = await collectConvertedVolumes(outputs);
  assert.equal(collected.find((v) => v.suffix === "_Tilt_1").json, null);

  const selected = selectExportVolumes(collected, "CT");
  assert.deepEqual(selected.notes, ["used-tilt-corrected-image"]);
  assert.equal(selected.volumes.length, 1);
  assert.equal(selected.volumes[0].suffix, "");
  assert.deepEqual(JSON.parse(selected.volumes[0].json), { Modality: "CT", Manufacturer: "GE", SliceThickness: 2.5 });

  // Direct package callers passing an empty {} object on _Tilt also inherit the base sidecar.
  const fromEmptyObject = selectExportVolumes([
    { suffix: "", nifti: new Uint8Array(352), json: baseSidecar },
    { suffix: "_Tilt_1", nifti: new Uint8Array(352), json: {} },
  ], "CT");
  assert.deepEqual(JSON.parse(fromEmptyObject.volumes[0].json), { Modality: "CT", Manufacturer: "GE", SliceThickness: 2.5 });
});
