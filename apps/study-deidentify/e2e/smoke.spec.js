// Real browser tests against `vite preview` (see playwright.config.js): the built,
// header-served output with its workers, WebAssembly and pinned assets.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, unzipSync } from "fflate";
import { exampleCachePath, fillExampleCache } from "../../../scripts/lib/example-asset-cache.mjs";
import { dicomSeries } from "../../../test-utils/dicom-fixture.mjs";
import { PATIENTS, canaries, clinicalCsv, ctPhantomSeries, installFakeDirectoryPicker, phantomSeries, xaPhantomSeries } from "./phantom.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));
const example = examples[0];
const RUN_TIMEOUT = 600000;

// Two series of one synthetic patient, in a folder that names them.
const CANARY = "Phantom";
const canaryStudy = () => [1, 2].flatMap(series => dicomSeries({ series, slices: 40, patient: { studyDate: "20200102", birthDate: "19800605" } }));
const namingCsv = (rows) => ({
  name: "names.csv",
  mimeType: "text/csv",
  buffer: Buffer.from(["source_name,series_number,participant,suffix,run,include", ...rows].join("\n") + "\n"),
});

// Fetch the 120 pinned slices in bounded batches and verify each before serving it
// at its original URL. Page routes can still hold or fail a request to test recovery.
async function routeStudyExample(page) {
  const directory = join(process.env.RUNNER_TEMP || tmpdir(), "neurodesk-study-deidentify-examples");
  const assets = Object.fromEntries(example.files.map(file => [file.url, file]));
  await fillExampleCache(example.files, { directory, assets });
  await page.context().route(url => Object.hasOwn(assets, url.href), route => route.fulfill({
    path: exampleCachePath(directory, route.request().url()),
    contentType: "application/dicom",
    headers: { "access-control-allow-origin": "*" },
  }));
}

async function loadExample(page) {
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toHaveText("1 participant · 1 series · 120 files");
}

const logText = (page) => page.locator("#technicalLog").evaluate(node => node.textContent);

const STALE_NOTE = "Settings changed — previous output stays downloadable until you run again";
// Everything the page shows outside the Study table's cells, which alone may name a patient.
const CHROME = ["#planMessage", "#fileInfo", "#mappingInfo", "#resultList", "#technicalLog", "#statusText", "#studySummary", "#location", "#folderInfo", "#controls .nd-field-error"];

async function chromeText(page) {
  return page.evaluate((selectors) => {
    const attributes = [...document.querySelectorAll("[title], [aria-label]")]
      .flatMap(node => [node.getAttribute("title"), node.getAttribute("aria-label")]);
    const regions = selectors.flatMap(selector => [...document.querySelectorAll(selector)].map(node => node.textContent));
    const storage = JSON.stringify({ ...localStorage, ...sessionStorage });
    return [...attributes, ...regions, storage, document.title].filter(Boolean).join("\n");
  }, CHROME);
}

// A generated UID is 39 random digits, which can hold a short number by chance.
const withoutNewUids = text => text.replace(/2\.25\.\d+/g, "2.25.x");

function expectNoIdentifier(text, words, where) {
  const haystack = withoutNewUids(text).toLowerCase();
  for (const word of words) expect(haystack.includes(word.toLowerCase()), `${where} holds a source identifier (canary ${words.indexOf(word)})`).toBe(false);
}

/** No source identifier in a title, a label, a message, the log, the status bar or browser storage. */
async function expectCleanChrome(page, words, where) {
  // The log stamps each line with the time of day, so a clock time is checked in the files instead.
  expectNoIdentifier(await chromeText(page), words.filter(word => !/^\d\d:\d\d:\d\d$/.test(word)), `the page (${where})`);
}

async function downloadArchive(page) {
  const downloadPromise = page.waitForEvent("download");
  await page.locator("#resultList").getByRole("button", { name: "Download", exact: true }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("study-deidentify.zip");
  return new Uint8Array(readFileSync(await download.path()));
}

const isoDate = date => `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;

test("app boots into the workspace with the run disabled", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#studyReport")).toBeHidden();
  await expect(page.locator("#gl1")).toBeHidden();
  await expect(page.locator("#emptyState")).toBeVisible();
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("/");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true })).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("/");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("a preset fills the field groups and any field group change makes the policy custom", async ({ page }) => {
  await page.goto("/");
  await page.locator("#scrubSettings > summary").click();
  await page.locator("#preset").selectOption("clinical_research");
  await expect(page.locator("#actionPatientId")).toHaveValue("replace_research_id");
  await expect(page.locator("#actionDates")).toHaveValue("keep");
  await expect(page.locator("#actionTimes")).toHaveValue("date_only");
  await expect(page.locator("#actionUids")).toHaveValue("replace_consistent");
  await expect(page.locator("#actionAccession")).toHaveValue("remove");
  await page.locator("#actionDates").selectOption("year_only");
  await expect(page.locator("#preset")).toHaveValue("selective");
  await page.locator("#preset").selectOption("strict");
  await expect(page.locator("#actionDates")).toHaveValue("remove");
  await expect(page.locator("#actionPatientId")).toHaveValue("remove");
  await page.locator("#keepExtra").fill("PatientName");
  await page.locator("#keepExtra").blur();
  await expect(page.locator("#preset")).toHaveValue("selective");
  await expect(page.locator("#keepExtra")).toHaveAttribute("aria-invalid", "true");
});

test("a study and its naming CSV give a plan, and no original identifier reaches the status bar or the log", async ({ page }) => {
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles(canaryStudy());
  await expect(page.locator("#fileInfo")).toHaveText("1 participant · 2 series · 80 files");
  await expect(page.locator("#studyReport")).toBeVisible();
  const rows = page.locator("#studyRows tr");
  await expect(rows).toHaveCount(2);
  // The table is the one place that shows the source identity, until the user hides it.
  await expect(rows.first()).toContainText(CANARY);
  await page.locator("#hideOriginals").check();
  await expect(page.locator("#studyRows")).not.toContainText(CANARY);
  await page.locator("#hideOriginals").uncheck();

  // Without a recognised header the CSV is refused and the plan stays as it was.
  await page.locator("#mappingInput").setInputFiles({ name: "names.csv", mimeType: "text/csv", buffer: Buffer.from("Synthetic^Phantom,R001\n") });
  await expect(page.locator("#statusText")).toContainText("Naming CSV:");
  await expect(page.locator("#mappingInfo")).toBeHidden();

  await page.locator("#mappingInput").setInputFiles(namingCsv([
    "Synthetic^Phantom,1,R001,T1w,1,yes",
    "Synthetic^Phantom,2,R001,T1w,2,yes",
    "Nobody^Else,,R009,,,",
  ]));
  await expect(page.locator("#mappingInfo")).toHaveText("3 naming rows · 1 without a match");
  await expect(page.locator("#unmatched")).toHaveValue("stop");
  await expect(rows.nth(0)).toContainText("sub-R001/anat/sub-R001_run-1_T1w.nii.gz");
  await expect(rows.nth(1)).toContainText("sub-R001/anat/sub-R001_run-2_T1w.nii.gz");
  await expect(page.locator("#planMessage")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
  // The CSV decided inclusion, so the row's own control is locked.
  await expect(rows.nth(0).getByRole("checkbox")).toBeDisabled();

  // Two series with the same explicit run collide: the plan says so and the run stays disabled.
  await page.locator("#mappingInput").setInputFiles(namingCsv([
    "Synthetic^Phantom,1,R001,T1w,1,yes",
    "Synthetic^Phantom,2,R001,T1w,1,yes",
  ]));
  await expect(page.locator("#planMessage")).toContainText("Output path collision");
  await expect(page.locator("#runButton")).toBeDisabled();

  await page.locator("#clearMappingButton").click();
  await expect(page.locator("#unmatched")).toHaveValue("auto");
  await expect(page.locator("#unmatched")).toBeDisabled();

  expect(await logText(page)).not.toContain(CANARY);
  expect(await page.locator("#statusText").textContent()).not.toContain(CANARY);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(CANARY);

  await page.locator("#clearButton").click();
  await expect(page.locator("#studyReport")).toBeHidden();
  await expect(page.locator("#studyRows tr")).toHaveCount(0);
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
});

test("a dropped ZIP archive is refused with the way forward", async ({ page }) => {
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles({ name: "study.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
  await expect(page.locator("#statusText")).toHaveText("Unzip the archive and drop the folder.");
  await expect(page.locator("#runButton")).toBeDisabled();
});

test(`example ${example.id} is converted, defaced, scrubbed and downloaded as one archive`, async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT + 180000);
  await routeStudyExample(page);
  await page.goto("/");
  await loadExample(page);
  const row = page.locator("#studyRows tr");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("sub-01/anat/sub-01_T1w.nii.gz");
  await expect(row.getByRole("button", { name: "View series 1" })).toBeDisabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#keyButton")).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.locator("#statusText")).toHaveText("Study saved · 1 series");
  await expect(row).toContainText("Saved");
  await expect(page.locator("#studySummary")).toContainText("1 series saved");

  const downloadPromise = page.waitForEvent("download");
  await page.locator("#resultList").getByRole("button", { name: "Download", exact: true }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("study-deidentify.zip");
  const entries = unzipSync(new Uint8Array(readFileSync(await download.path())));
  expect(Object.keys(entries).sort()).toEqual([
    "dataset_description.json",
    "deidentification_report.json",
    "deidentification_report.tsv",
    "participants.tsv",
    "sub-01/anat/sub-01_T1w.json",
    "sub-01/anat/sub-01_T1w.nii.gz",
  ]);
  const text = (name) => Buffer.from(entries[name]).toString("utf8");
  const sidecar = JSON.parse(text("sub-01/anat/sub-01_T1w.json"));
  for (const key of ["PatientName", "PatientID", "PatientBirthDate", "StudyDate", "AcquisitionTime", "SeriesInstanceUID", "InstitutionName"]) {
    expect(sidecar).not.toHaveProperty(key);
  }
  expect(sidecar.Modality).toBe("MR");
  const report = JSON.parse(text("deidentification_report.json"));
  expect(report).toMatchObject({ preset: "strict", completed: 1, failed: 0 });
  expect(text("participants.tsv")).toBe("participant_id\nsub-01\n");

  // The naming key is a private download of its own, never a result row.
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(1);
  const keyPromise = page.waitForEvent("download");
  await page.locator("#keyButton").click();
  const key = await keyPromise;
  expect(key.suggestedFilename()).toBe("naming-key-private.csv");
  expect(readFileSync(await key.path(), "utf8")).toContain("sub-01/anat/sub-01_T1w.nii.gz");

  // Quality control: the saved image opens in the viewer, and Study returns to the table.
  await expect(page.locator("#gl1")).toBeHidden();
  await row.getByRole("button", { name: "View series 1" }).click();
  await expect(page.locator("#location")).toHaveText("sub-01/anat/sub-01_T1w.nii.gz");
  await expect(page.locator("#studyReport")).toBeHidden();
  await expect(page.locator("#gl1")).toBeVisible();
  await page.getByRole("button", { name: "Study", exact: true }).click();
  await expect(page.locator("#studyReport")).toBeVisible();
  await expect(page.locator("#gl1")).toBeHidden();

  // A setting changed after the run plans again, and the saved result stays until the next run or Clear study.
  await page.locator("#layout").selectOption("flat");
  await expect(page.locator("#statusText")).toHaveText(STALE_NOTE);
  await expect(row).toContainText("sub-01_T1w.nii.gz");
  await expect(row).toContainText("Ready");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(1);
  await expect(page.locator("#keyButton")).toBeVisible();
  await page.locator("#clearButton").click();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#keyButton")).toBeHidden();
});

test("Hellinger explains the wait and shows activity during registration", async ({ page }) => {
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles(phantomSeries(PATIENTS.first));
  await expect(page.locator("#fileInfo")).toContainText("64 files");
  await page.locator("#method").selectOption("allineate_hel");
  await expect(page.locator("#methodDescription")).toContainText(/20 min.*allineate \(fast\)/);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText(/Hellinger.*20 min/, { timeout: 20000 });
  await expect(page.locator("#progress:indeterminate")).toBeVisible();
  await expect(page.locator("#elapsed")).toHaveText(/\d+:\d\d/);
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
});

test("cancelling a run saves nothing and the run can start again", async ({ page }) => {
  test.setTimeout(300000);
  await routeStudyExample(page);
  await page.goto("/");
  await loadExample(page);
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  const row = page.locator("#studyRows tr");
  await expect(row).toContainText(/Converting|Defacing/, { timeout: 120000 });
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#keyButton")).toBeHidden();
  await expect(row).toContainText("Ready");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("a failed example download can retry the same example", async ({ page }) => {
  test.setTimeout(260000);
  await routeStudyExample(page);
  let attempts = 0;
  await page.route(example.files[0].url, route => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 503, body: "" }) : route.fallback();
  });
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 120000 });
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(picker).toBeEnabled();
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(attempts).toBe(2);
});

test("cancelling an example download leaves no study and permits a retry", async ({ page }) => {
  test.setTimeout(150000);
  await routeStudyExample(page);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route(example.files[0].url, async route => {
    await held;
    await route.fallback().catch(() => {});
  });
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  release();
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();
  await page.unroute(example.files[0].url);
  await selectExample(page, example.id);
});

test("the automation operation returns the archive and records no identifier", { tag: "@slow" }, async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT + 180000);
  await routeStudyExample(page);
  await page.goto("/");
  await page.evaluate(async (files) => {
    const transfer = new DataTransfer();
    for (const { url, name } of files) transfer.items.add(new File([await (await fetch(url)).blob()], name));
    document.getElementById("neurodesk-input-transfer").files = transfer.files;
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "study" });
    await globalThis.neurodeskAutomation.dispatch("start", { parameters: { preset: "clinical_research", method: "allineate" } });
  }, example.files.filter(f => f.role === "study"));
  await expect.poll(
    () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
    { timeout: RUN_TIMEOUT },
  ).not.toBe("running");
  expect(await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state)).toBe("succeeded");
  const report = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).report);
  expect(report.provenance).toMatchObject({ method: "allineate", preset: "clinical_research", layout: "bids", seriesSaved: 1, seriesNotSaved: 0 });
  // The inputs are recorded as a count and a size: no file name, path or hash of a source file.
  expect(Object.keys(report.inputs.study).sort()).toEqual(["bytes", "count"]);
  expect(report.inputs.study.count).toBe(120);
  expect(report.artifacts.archive.sha256).toMatch(/^[0-9a-f]{64}$/);
  const download = page.waitForEvent("download");
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("download", { artifactId: "archive" }));
  const entries = unzipSync(new Uint8Array(readFileSync(await (await download).path())));
  const sidecar = JSON.parse(Buffer.from(entries["sub-01/anat/sub-01_T1w.json"]).toString("utf8"));
  // Clinical research: the research ID replaces the patient ID and the study date is kept.
  expect(sidecar.PatientID).toBe("01");
  expect(sidecar.StudyDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(sidecar).not.toHaveProperty("PatientName");
});

test("a left-out or locked row's controls are dimmed by the shared stylesheet", async ({ page }) => {
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles(canaryStudy());
  const rows = page.locator("#studyRows tr");
  await expect(rows).toHaveCount(2);
  await rows.nth(1).getByRole("checkbox").check();
  const opacity = locator => locator.evaluate(node => Number(getComputedStyle(node).opacity));
  // The built page carries the hosted theme, which once reset these to full opacity.
  expect(await opacity(rows.nth(0).locator("select"))).toBe(0.5);
  expect(await opacity(rows.nth(0).getByRole("button", { name: "View series 1" }))).toBe(0.5);
  expect(await opacity(rows.nth(1).locator("select"))).toBe(1);
  await page.locator("#mappingInput").setInputFiles(namingCsv(["Synthetic^Phantom,1,R001,T1w,1,yes", "Synthetic^Phantom,2,R001,T1w,2,yes"]));
  await expect(rows.nth(0).getByRole("checkbox")).toBeDisabled();
  expect(await opacity(rows.nth(0).getByRole("checkbox"))).toBe(0.5);
  await page.locator("[data-neurodesk-theme-toggle]").first().click();
  expect(await opacity(rows.nth(0).getByRole("checkbox"))).toBe(0.5);
});

test("an undefaced export and an invalid field list each explain the disabled run", async ({ page }) => {
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles(canaryStudy());
  const rows = page.locator("#studyRows tr");
  await rows.nth(1).getByRole("checkbox").check();
  // 40 slices of an unrecognised contrast can still show a face: defaced by default.
  await expect(rows.nth(1).locator("select")).toHaveValue("default");
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#allowUndefaced")).not.toBeChecked();

  await page.locator("#method").selectOption("none");
  await expect(page.locator("#planMessage")).toContainText("1 included series would be saved without defacing");
  await expect(page.locator("#runButton")).toBeDisabled();
  // The checkbox that allows it is brought into view, and nothing else implies it.
  await expect(page.locator("#allowUndefaced")).toBeVisible();
  await page.locator("#allowUndefaced").check();
  await expect(page.locator("#planMessage")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#studySummary")).toContainText("1 without defacing");
  await page.locator("#allowUndefaced").uncheck();
  await page.locator("#method").selectOption("allineate");
  await expect(page.locator("#runButton")).toBeEnabled();

  // A naming CSV cannot switch defacing off on its own: the row is named and the run waits.
  await page.locator("#mappingInput").setInputFiles({
    name: "names.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("source_name,series_number,participant,suffix,include,deface\nSynthetic^Phantom,2,R001,T1w,yes,none\n"),
  });
  await expect(page.locator("#planMessage")).toContainText("CSV row 2 sets deface=none");
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#clearMappingButton").click();
  await expect(page.locator("#planMessage")).toBeHidden();

  // "Always keep" sits in a collapsed section: its error opens the section and joins the plan message.
  await expect(page.locator("#keepExtra")).toBeHidden();
  await page.locator("#keepExtra").evaluate((node) => {
    node.value = "PatientName";
    node.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(page.locator("#keepExtra")).toBeVisible();
  await expect(page.locator("#keepExtra")).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#planMessage")).toContainText("Always keep: Cannot keep a protected field or raw identifier.");
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#keepExtra").fill("");
  await page.locator("#keepExtra").blur();
  await expect(page.locator("#planMessage")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("a clinical study with a four-column naming CSV is saved without any original identifier", async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT);
  const { first, second } = PATIENTS;
  const words = [...canaries(first, [1, 2]), ...canaries(second, [1])];
  await page.goto("/");
  await page.locator("#preset").selectOption("clinical_research");
  await page.locator("#imageInput").setInputFiles([
    ...phantomSeries(first, { series: 1 }),
    ...phantomSeries(first, { series: 2, contrast: "T2" }),
    ...phantomSeries(second, { series: 1 }),
  ]);
  await expect(page.locator("#fileInfo")).toHaveText("2 participants · 3 series · 192 files");
  const rows = page.locator("#studyRows tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Quillfeather");
  await expectCleanChrome(page, words, "study read");

  // A UR number whose date of birth disagrees with the files stops that participant, by CSV row.
  await page.locator("#mappingInput").setInputFiles(clinicalCsv([first, second], { 2: { dob: "1971-03-01" } }));
  await expect(page.locator("#planMessage")).toContainText("CSV row 3: Identity mismatch: UR number conflicts with patient name or DOB.");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(rows.nth(2)).toContainText("CSV row 3");
  await expectCleanChrome(page, words, "identity mismatch");

  await page.locator("#mappingInput").setInputFiles(clinicalCsv([first, second]));
  await expect(page.locator("#mappingInfo")).toHaveText("2 naming rows");
  await expect(page.locator("#planMessage")).toBeHidden();
  await expect(rows.nth(0)).toContainText("sub-RES101/anat/sub-RES101_T1w.nii.gz");
  await expect(rows.nth(1)).toContainText("sub-RES101/anat/sub-RES101_T2w.nii.gz");
  await expect(rows.nth(2)).toContainText("sub-RES102/anat/sub-RES102_T1w.nii.gz");
  await expectCleanChrome(page, words, "plan");

  await page.locator("#runButton").click();
  await expect(page.locator("#keyButton")).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.locator("#statusText")).toHaveText("Study saved · 3 series");
  await expect(rows.nth(0)).toContainText("Saved");
  await expectCleanChrome(page, words, "after the run");

  const archive = await downloadArchive(page);
  const entries = unzipSync(archive);
  const stems = ["sub-RES101/anat/sub-RES101_T1w", "sub-RES101/anat/sub-RES101_T2w", "sub-RES102/anat/sub-RES102_T1w"];
  expect(Object.keys(entries).sort()).toEqual([
    "dataset_description.json",
    "deidentification_report.json",
    "deidentification_report.tsv",
    "participants.tsv",
    ...stems.flatMap(stem => [`${stem}.json`, `${stem}.nii.gz`]),
  ].sort());

  // No source string in the archive as stored, in any decompressed entry or in any image.
  expectNoIdentifier(Buffer.from(archive).toString("latin1"), words, "the ZIP bytes");
  for (const [name, bytes] of Object.entries(entries)) {
    const image = name.endsWith(".nii.gz") ? gunzipSync(bytes) : null;
    expectNoIdentifier(Buffer.from(image ?? bytes).toString("latin1"), words, name);
    if (!image) continue;
    // The header's free-text regions are empty: db_name to regular, descrip and aux_file, intent_name.
    for (const [start, end] of [[4, 39], [148, 252], [328, 344]]) expect(image.subarray(start, end).some(Boolean), `${name} header ${start}-${end}`).toBe(false);
    expect(Buffer.from(bytes.subarray(4, 8)).readUInt32LE(), `${name} gzip time`).toBe(0);
  }

  const json = name => JSON.parse(Buffer.from(entries[name]).toString("utf8"));
  const sidecars = stems.map(stem => json(`${stem}.json`));
  const sources = [first, first, second];
  sidecars.forEach((sidecar, index) => {
    // The research ID replaces the UR number; dates are kept as dates; no time of day survives.
    expect(sidecar.PatientID).toBe(index < 2 ? "RES101" : "RES102");
    for (const key of ["StudyDate", "SeriesDate", "AcquisitionDate"]) expect(sidecar[key], key).toBe(isoDate(sources[index].studyDate));
    for (const key of ["StudyTime", "SeriesTime", "AcquisitionTime", "ContentTime"]) expect(sidecar).not.toHaveProperty(key);
    if (sidecar.AcquisitionDateTime !== undefined) expect(sidecar.AcquisitionDateTime).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const key of ["PatientName", "PatientBirthDate", "AccessionNumber", "InstitutionName", "StationName", "DeviceSerialNumber",
      "ReferringPhysicianName", "OperatorsName", "PatientSex", "PatientAge", "SeriesDescription", "ProtocolName", "ImageComments"]) {
      expect(sidecar, key).not.toHaveProperty(key);
    }
    for (const key of ["StudyInstanceUID", "SeriesInstanceUID", "FrameOfReferenceUID"]) expect(sidecar[key], key).toMatch(/^2\.25\.[1-9]\d{0,38}$/);
    expect(sidecar.Modality).toBe("MR");
    expect(sidecar.RepetitionTime).toBeGreaterThan(0);
  });
  // One study keeps one new UID across its series; another study gets another.
  expect(sidecars[0].StudyInstanceUID).toBe(sidecars[1].StudyInstanceUID);
  expect(sidecars[0].FrameOfReferenceUID).toBe(sidecars[1].FrameOfReferenceUID);
  expect(sidecars[0].SeriesInstanceUID).not.toBe(sidecars[1].SeriesInstanceUID);
  expect(sidecars[2].StudyInstanceUID).not.toBe(sidecars[0].StudyInstanceUID);

  const report = json("deidentification_report.json");
  expect(report).toMatchObject({
    schemaVersion: 1,
    status: "complete",
    preset: "clinical_research",
    allowUndefaced: false,
    allowPatientIdAsCode: false,
    completed: 3,
    failed: 0,
    blocked: 0,
  });
  expect(report.policyActions).toMatchObject({ patientId: "replace_research_id", dates: "keep", times: "date_only", uids: "replace_consistent" });
  expect(report.appVersion).toMatch(/^\d+\.\d+\.\d{8}$/);
  for (const series of report.series) {
    expect(series).toMatchObject({ status: "completed", reasonCode: null, method: "allineate", defaced: true, reviewRequired: false });
    expect(series.removedFields).toContain("PatientName");
  }
  expect(Buffer.from(entries["participants.tsv"]).toString("utf8")).toBe("participant_id\nsub-RES101\nsub-RES102\n");

  // The private key, and only it, links the source identity to the new names.
  const keyPromise = page.waitForEvent("download");
  await page.locator("#keyButton").click();
  const key = readFileSync(await (await keyPromise).path(), "utf8");
  expect(key).toContain("Quillfeather^Zenobia,1963-09-17,UR7731904,RES101,,sub-RES101/anat/sub-RES101_T1w.nii.gz");
  expect(key).toContain("Marrowgate^Ignatius,1971-02-28,UR8842015,RES102,,sub-RES102/anat/sub-RES102_T1w.nii.gz");

  // A setting tweak plans again without discarding the archive or the key: a rerun makes new UIDs.
  await page.locator("#layout").selectOption("flat");
  await expect(page.locator("#statusText")).toHaveText(STALE_NOTE);
  await expect(page.locator("#studySummary")).toContainText(STALE_NOTE);
  await expect(rows.nth(0)).toContainText("sub-RES101_T1w.nii.gz");
  await expect(rows.nth(0)).not.toContainText("sub-RES101/anat");
  await expect(rows.nth(0)).toContainText("Ready");
  await expect(rows.nth(0).getByRole("button", { name: "View series 1" })).toBeDisabled();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(1);
  await expect(page.locator("#keyButton")).toBeVisible();
  await rows.nth(1).getByRole("checkbox").uncheck();
  await expect(page.locator("#keyButton")).toBeVisible();
  expect(Buffer.from(await downloadArchive(page)).equals(Buffer.from(archive))).toBe(true);
  await expectCleanChrome(page, words, "settings changed");

  // The next run replaces it.
  await page.locator("#runButton").click();
  await expect(page.locator("#keyButton")).toBeHidden();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#keyButton")).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.locator("#statusText")).toHaveText("Study saved · 2 series");
  expect(Object.keys(unzipSync(await downloadArchive(page))).sort()).toEqual([
    "deidentification_report.json",
    "deidentification_report.tsv",
    "sub-RES101_T1w.json",
    "sub-RES101_T1w.nii.gz",
    "sub-RES102_T1w.json",
    "sub-RES102_T1w.nii.gz",
  ]);

  // Clear study drops the output with the study.
  await page.locator("#clearButton").click();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#keyButton")).toBeHidden();
  await expectCleanChrome(page, words, "cleared");
});

test("a series that cannot be defaced is not saved, and the page says why without naming anyone", async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT);
  const { second } = PATIENTS;
  const words = canaries(second, [1]);
  await page.goto("/");
  // An image with no signal: no method can remove a face from it.
  await page.locator("#imageInput").setInputFiles(phantomSeries(second, { blank: true }));
  await expect(page.locator("#fileInfo")).toHaveText("1 participant · 1 series · 64 files");
  const row = page.locator("#studyRows tr");
  await expect(row).toContainText("sub-01/anat/sub-01_T1w.nii.gz");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("No series was saved · 0 series · 1 not saved", { timeout: RUN_TIMEOUT });
  await expect(row).toContainText(/Not saved: defacing (failed|removed too little of the image)/);
  await expect(row.getByRole("button", { name: "View series 1" })).toBeDisabled();
  await expect(page.locator("#studySummary")).toContainText("1 not saved");
  expect(await logText(page)).toMatch(/Series 1 was not saved: defacing (failed|removed too little of the image)\./);
  await page.locator("#rowFilter").selectOption("failed");
  await expect(row).toHaveCount(1);
  await expectCleanChrome(page, words, "failed run");

  // The archive holds the report alone, with the closed reason code.
  const entries = unzipSync(await downloadArchive(page));
  expect(Object.keys(entries).sort()).toEqual(["dataset_description.json", "deidentification_report.json", "deidentification_report.tsv", "participants.tsv"]);
  const report = JSON.parse(Buffer.from(entries["deidentification_report.json"]).toString("utf8"));
  expect(report).toMatchObject({ completed: 0, failed: 1, blocked: 0 });
  expect(report.series[0].reasonCode).toMatch(/^defacing-(failed|unchanged)$/);
  for (const bytes of Object.values(entries)) expectNoIdentifier(Buffer.from(bytes).toString("latin1"), words, "the report archive");
});

test("the folder destination writes nested files, and a stopped run says what became of its folder", async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT);
  const { first } = PATIENTS;
  const words = canaries(first, [1]);
  await page.addInitScript(installFakeDirectoryPicker);
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles(phantomSeries(first));
  await expect(page.locator("#fileInfo")).toHaveText("1 participant · 1 series · 64 files");
  const folderState = () => page.evaluate(() => ({ files: Object.keys(window.__folder.files).sort(), removed: window.__folder.removed, writes: window.__folder.writes }));

  // A dismissed picker leaves "Folder" selected and the run waiting: it never falls back to a ZIP.
  await page.locator("#destination").selectOption("folder");
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#folderButton").click();
  await expect(page.locator("#statusText")).toHaveText("No folder chosen. Choose an output folder, or set Save to ZIP archive.");
  await expect(page.locator("#destination")).toHaveValue("folder");
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.evaluate(() => { window.__folder.picker = "grant"; });
  await page.locator("#folderButton").click();
  await expect(page.locator("#folderInfo")).toHaveText("Output folder: Shared exports");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Keep the safe sequence words, so the saved series is one to review.
  await page.locator("#scrubSettings > summary").click();
  await page.locator("#actionFreeText").selectOption("clean");
  await page.locator("#runButton").click();
  await expect(page.locator("#keyButton")).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.locator("#statusText")).toHaveText(/^Study saved · 1 series in study-deidentify-\d{8}-\d{6}-[0-9a-f]{8}$/);
  const saved = await folderState();
  const [root] = saved.files[0].split("/");
  expect(root).toMatch(/^study-deidentify-\d{8}-\d{6}-[0-9a-f]{8}$/);
  expect(saved.files).toEqual([
    "dataset_description.json",
    "deidentification_report.json",
    "deidentification_report.tsv",
    "participants.tsv",
    "sub-01/anat/sub-01_T1w.json",
    "sub-01/anat/sub-01_T1w.nii.gz",
  ].map(path => `${root}/${path}`).sort());
  const row = page.locator("#studyRows tr");
  await expect(row).toContainText("Saved · review before sharing");
  await expect(row).toContainText("kept: t1, mprage, sag, iso");
  await expect(page.locator("#studySummary")).toContainText("1 to review");
  // The reports are the folder run's result rows; the images stay in the folder.
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(2);
  const written = await page.evaluate(async (path) => {
    const text = name => new TextDecoder().decode(window.__folder.files[`${path}/${name}`]);
    return { report: JSON.parse(text("deidentification_report.json")), sidecar: JSON.parse(text("sub-01/anat/sub-01_T1w.json")) };
  }, root);
  expect(written.report).toMatchObject({ status: "complete", completed: 1 });
  expect(written.report.series[0]).toMatchObject({ reviewRequired: true, keptFreeTextTokens: ["t1", "mprage", "sag", "iso"] });
  expect(written.sidecar.SeriesDescription).toBe("t1 mprage sag iso");
  expect(written.sidecar).not.toHaveProperty("PatientName");
  expect(await logText(page)).toContain("needs review before sharing. Kept sequence words: t1, mprage, sag, iso.");

  // Cancelled after two files were written: the new folder is removed and the page says so.
  const hold = async () => page.evaluate(() => {
    window.__folder.held = null;
    window.__folder.holdWrite = window.__folder.writes + 3;
  });
  const cancelHeldRun = async () => {
    await page.locator("#runButton").click();
    await expect.poll(() => page.evaluate(() => Boolean(window.__folder.held)), { timeout: RUN_TIMEOUT }).toBe(true);
    await page.locator("#cancelButton").click();
    await page.evaluate(() => window.__folder.held());
  };
  await hold();
  await cancelHeldRun();
  await expect(page.locator("#statusText")).toHaveText("Cancelled — partial output folder removed.");
  const removed = await folderState();
  expect(removed.removed).toHaveLength(1);
  expect(removed.files).toEqual(saved.files);
  await expect(page.locator("#keyButton")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();

  // When the folder cannot be removed, the page names the new folder and counts every created file in it.
  await page.evaluate(() => { window.__folder.failRemove = true; });
  await hold();
  await cancelHeldRun();
  await expect(page.locator("#statusText")).toHaveText(/^Cancelled — 3 files remain in study-deidentify-\d{8}-\d{6}-[0-9a-f]{8}\.$/);
  expect(await logText(page)).toMatch(/Cancelled — 3 files remain in study-deidentify-/);
  const left = await folderState();
  expect(left.files.length).toBe(saved.files.length + 2);
  await expectCleanChrome(page, words, "folder runs");
});

test("an automation run starts from the documented defaults and never leaves a face in by implication", async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT);
  const { second } = PATIENTS;
  await page.goto("/");
  // State an earlier interactive session could leave behind.
  await page.locator("#preset").selectOption("clinical_research");
  await page.locator("#layout").selectOption("flat");
  await page.locator("#method").selectOption("mindgrab8");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#allowUndefaced").check();
  await page.locator("#descriptionNames").check();
  await page.locator("#datasetName").fill("Left over");
  await page.locator("#scrubSettings > summary").click();
  await page.locator("#scrubExtra").fill("EchoTime");
  await page.locator("#scrubExtra").blur();

  const start = async (parameters) => {
    await page.locator("#neurodesk-input-transfer").setInputFiles(phantomSeries(second));
    await page.evaluate(async (values) => {
      await globalThis.neurodeskAutomation.dispatch("adopt", { role: "study" });
      await globalThis.neurodeskAutomation.dispatch("start", { parameters: values });
    }, parameters);
    await expect.poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: RUN_TIMEOUT },
    ).not.toBe("running");
    return page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  };

  // "No defacing" alone is refused: the earlier tick of "Allow exporting without defacing" is gone.
  const refused = await start({ method: "none" });
  expect(refused.state).toBe("failed");
  expect(refused.error.message).toContain("would be saved without defacing");
  await expect(page.locator("#allowUndefaced")).not.toBeChecked();

  const allowed = await start({ method: "none", allowUndefaced: true });
  expect(allowed.state, allowed.error?.message).toBe("succeeded");
  expect(allowed.report.provenance).toMatchObject({ method: "none", preset: "strict", layout: "bids", seriesSaved: 1, seriesNotSaved: 0 });
  await expect(page.locator("#preset")).toHaveValue("strict");
  await expect(page.locator("#descriptionNames")).not.toBeChecked();
  await expect(page.locator("#datasetName")).toHaveValue("De-identified imaging study");
  await expect(page.locator("#scrubExtra")).toHaveValue("");
  const download = page.waitForEvent("download");
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("download", { artifactId: "archive" }));
  const entries = unzipSync(new Uint8Array(readFileSync(await (await download).path())));
  const report = JSON.parse(Buffer.from(entries["deidentification_report.json"]).toString("utf8"));
  expect(report).toMatchObject({ preset: "strict", allowUndefaced: true, completed: 1 });
  expect(report.series[0]).toMatchObject({ method: "none", defaced: false, reviewRequired: true });
  const sidecar = JSON.parse(Buffer.from(entries["sub-01/anat/sub-01_T1w.json"]).toString("utf8"));
  expect(sidecar.EchoTime).toBeGreaterThan(0);
  expect(sidecar).not.toHaveProperty("PatientID");
  for (const bytes of Object.values(entries)) expectNoIdentifier(Buffer.from(bytes).toString("latin1"), canaries(second, [1]), "the automation archive");
});

test("dropping a study and naming CSV together loads both, and replacing a wrong CSV clears stale ledger entries", async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT);
  const { first } = PATIENTS;
  await page.goto("/");
  const dicoms = phantomSeries(first, { series: 1 });
  const csv = clinicalCsv([first]);
  // Simulate pageDrop delivering files to #imageInput and #mappingInput in the same turn.
  await page.evaluate(({ dicoms, csv }) => {
    const toFile = ({ name, mimeType, bytes }) => new File([new Uint8Array(bytes)], name, { type: mimeType });
    const imgTransfer = new DataTransfer();
    for (const d of dicoms) imgTransfer.items.add(toFile(d));
    const mapTransfer = new DataTransfer();
    mapTransfer.items.add(toFile(csv));
    const imageInput = document.getElementById("imageInput");
    const mappingInput = document.getElementById("mappingInput");
    imageInput.dispatchEvent(new CustomEvent("nd-replace", { bubbles: true }));
    imageInput.files = imgTransfer.files;
    imageInput.dispatchEvent(new Event("change", { bubbles: true }));
    mappingInput.dispatchEvent(new CustomEvent("nd-replace", { bubbles: true }));
    mappingInput.files = mapTransfer.files;
    mappingInput.dispatchEvent(new Event("change", { bubbles: true }));
  }, {
    dicoms: dicoms.map(f => ({ name: f.name, mimeType: f.mimeType, bytes: [...f.buffer] })),
    csv: { name: csv.name, mimeType: csv.mimeType, bytes: [...csv.buffer] },
  });
  await expect(page.locator("#fileInfo")).toHaveText("1 participant · 1 series · 64 files");
  await expect(page.locator("#mappingInfo")).toHaveText("1 naming row");
  await expect(page.locator("#studyRows tr")).toContainText("sub-RES101/anat/sub-RES101_T1w.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Upload a mistaken CSV that puts RES101 in the UR number column, then replace with the valid CSV.
  await page.locator("#mappingInput").setInputFiles({
    name: "wrong.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("patient name,DOB,UR number,research ID\nQuillfeather^Zenobia,1963-09-17,RES101,WRONG9\n"),
  });
  await expect(page.locator("#mappingInfo")).toContainText("1 without a match");
  await page.locator("#mappingInput").setInputFiles(csv);
  await expect(page.locator("#mappingInfo")).toHaveText("1 naming row");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#method").selectOption("none");
  await expect(page.locator("#allowUndefaced")).toBeVisible();
  await page.locator("#allowUndefaced").check();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Study saved · 1 series", { timeout: RUN_TIMEOUT });
  // Clear study drops stale unmatched counts from mappingInfo.
  await page.locator("#mappingInput").setInputFiles({
    name: "extra.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("patient name,DOB,UR number,research ID\nQuillfeather^Zenobia,1963-09-17,UR7731904,RES101\nNobody^Else,1970-01-01,UR0000000,RES999\n"),
  });
  await expect(page.locator("#mappingInfo")).toHaveText("2 naming rows · 1 without a match");
  await page.locator("#clearButton").click();
  await expect(page.locator("#mappingInfo")).toHaveText("2 naming rows");

  // Reversed-order combined drop (CSV first, study second) and normalization warnings surface to the user.
  await page.locator("#clearMappingButton").click();
  const normalizedCsv = {
    name: "normalized.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("patient name,DOB,UR number,research ID\nZenobia Quillfeather,1963-09-17,UR7731904,RES101\n"),
  };
  await page.evaluate(({ dicoms, csv }) => {
    const toFile = ({ name, mimeType, bytes }) => new File([new Uint8Array(bytes)], name, { type: mimeType });
    const imgTransfer = new DataTransfer();
    for (const d of dicoms) imgTransfer.items.add(toFile(d));
    const mapTransfer = new DataTransfer();
    mapTransfer.items.add(toFile(csv));
    const imageInput = document.getElementById("imageInput");
    const mappingInput = document.getElementById("mappingInput");
    mappingInput.dispatchEvent(new CustomEvent("nd-replace", { bubbles: true }));
    mappingInput.files = mapTransfer.files;
    mappingInput.dispatchEvent(new Event("change", { bubbles: true }));
    imageInput.dispatchEvent(new CustomEvent("nd-replace", { bubbles: true }));
    imageInput.files = imgTransfer.files;
    imageInput.dispatchEvent(new Event("change", { bubbles: true }));
  }, {
    dicoms: dicoms.map(f => ({ name: f.name, mimeType: f.mimeType, bytes: [...f.buffer] })),
    csv: { name: normalizedCsv.name, mimeType: normalizedCsv.mimeType, bytes: [...normalizedCsv.buffer] },
  });
  await expect(page.locator("#fileInfo")).toHaveText("1 participant · 1 series · 64 files");
  await expect(page.locator("#mappingInfo")).toHaveText("1 naming row");
  await expect(page.locator("#planWarnings")).toBeVisible();
  await expect(page.locator("#planWarnings")).toContainText(/normalization/i);
  await expect(page.locator("#studyRows tr")).toContainText("Ready · verify normalized match");
  await page.locator("#scrubSettings > summary").click();
  await expect(page.locator("#scrubNiftiHeader")).toBeChecked();
  await expect(page.locator("#scrubNiftiHeader")).toBeDisabled();
});

test("brain CT exports cleanly with FN SN + DOB CSV matching while XA is clearly excluded", async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT);
  const patient = { ...PATIENTS.first, name: "Quillfeather^Zenobia^Marie" };
  const words = [...canaries(patient, [1, 2]), "17-Sep-1963"];
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles([
    ...ctPhantomSeries(patient, { series: 1 }),
    ...xaPhantomSeries(patient, { series: 2 }),
  ]);
  await expect(page.locator("#fileInfo")).toHaveText("1 participant · 2 series · 28 files");

  // Collaborator CSV: FN SN (no middle name) + DOB without UR number matches SN^FN^Middle cleanly.
  await page.locator("#mappingInput").setInputFiles({
    name: "names.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("patient name,DOB,UR number,research ID\nZenobia Quillfeather,17-Sep-1963,,RES-101\n"),
  });
  await expect(page.locator("#planWarnings")).toContainText(/normalization/i);
  const rows = page.locator("#studyRows tr");
  await expect(rows).toHaveCount(2);

  // CT series is planned as anat · CT with Defacing locked to None and triggers the MRI-only defacing blocker.
  const ctRow = rows.nth(0);
  await expect(ctRow).toContainText("anat · CT");
  await expect(ctRow).toContainText("sub-RES101/anat/sub-RES101_CT.nii.gz");
  await expect(ctRow).toContainText("Ready · verify normalized match");
  await expect(ctRow.locator('select[data-control="deface"]')).toHaveValue("none");
  await expect(ctRow.locator('select[data-control="deface"]')).toBeDisabled();

  // XA series is clearly left out and locked against accidental inclusion.
  const xaRow = rows.nth(1);
  await expect(xaRow).toContainText("XA");
  await expect(xaRow).toContainText("Left out: Unsupported modality (XA; NIfTI supports MR, CT, PET, NM)");
  await expect(xaRow.locator('input[data-control="include"]')).not.toBeChecked();
  await expect(xaRow.locator('input[data-control="include"]')).toBeDisabled();

  await expect(page.locator("#planMessage")).toContainText("defacing supports MRI only");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expectCleanChrome(page, words, "CT + XA plan");

  await page.locator("#allowUndefaced").check();
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Study saved · 1 series", { timeout: RUN_TIMEOUT });
  await expect(ctRow).toContainText("Saved · review before sharing");
  await expectCleanChrome(page, words, "CT saved");

  const archive = await downloadArchive(page);
  const entries = unzipSync(archive);
  expect(Object.keys(entries)).toContain("sub-RES101/anat/sub-RES101_CT.nii.gz");
  expect(Object.keys(entries)).toContain("sub-RES101/anat/sub-RES101_CT.json");
  expectNoIdentifier(Buffer.from(archive).toString("latin1"), words, "CT archive");
  for (const [name, bytes] of Object.entries(entries)) {
    const content = name.endsWith(".nii.gz") ? gunzipSync(bytes) : bytes;
    expectNoIdentifier(Buffer.from(content).toString("latin1"), words, name);
  }
  const sidecar = JSON.parse(Buffer.from(entries["sub-RES101/anat/sub-RES101_CT.json"]).toString("utf8"));
  expect(sidecar.Modality).toBe("CT");
  expect(sidecar.PatientName).toBeUndefined();
  const report = JSON.parse(Buffer.from(entries["deidentification_report.json"]).toString("utf8"));
  expect(report.completed).toBe(1);
  expect(report.series[0].defaced).toBe(false);
  expect(report.series[0].reviewRequired).toBe(true);
});

test("failed, cancelled, or busy example loads preserve an existing naming CSV", async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT);
  await routeStudyExample(page);
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles(canaryStudy());
  await expect(page.locator("#studyRows tr")).toHaveCount(2);
  await page.locator("#mappingInput").setInputFiles(namingCsv(["Synthetic^Phantom,2,R001,T1w,,yes"]));
  await expect(page.locator("#mappingInfo")).toContainText("1 naming row");
  await expect(page.locator("#studyRows tr").nth(1)).toContainText("sub-R001/anat/sub-R001_T1w.nii.gz");

  const picker = page.getByRole("combobox", { name: "Input", exact: true });

  // 1) Failed example download preserves existing study and naming CSV.
  await page.route(example.files[0].url, (route) => route.fulfill({ status: 503, body: "" }));
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await expect(page.locator("#mappingInfo")).toContainText("1 naming row");
  await expect(page.locator("#studyRows tr").nth(1)).toContainText("sub-R001/anat/sub-R001_T1w.nii.gz");
  await page.unroute(example.files[0].url);

  // 2) Cancelled example download preserves existing study and naming CSV.
  let release;
  await page.route(example.files[0].url, async (route) => {
    await new Promise((resolve) => { release = resolve; });
    await route.abort("failed");
  });
  await picker.selectOption(example.id);
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  release?.();
  await expect(page.locator("#mappingInfo")).toContainText("1 naming row");
  await expect(page.locator("#studyRows tr").nth(1)).toContainText("sub-R001/anat/sub-R001_T1w.nii.gz");
  await page.unroute(example.files[0].url);

  // 3) Starting a run while an example download is in flight cancels the pending example load, so even if
  //    the run finishes before the held response resolves, the archive, naming key and naming CSV survive.
  await page.locator("#method").selectOption("none");
  await expect(page.locator("#allowUndefaced")).toBeVisible();
  await page.locator("#allowUndefaced").check();
  let releaseBusy;
  let busyStarted;
  const busyReady = new Promise((resolve) => { busyStarted = resolve; });
  const busyPaused = new Promise((resolve) => { releaseBusy = resolve; });
  await page.route(example.files[0].url, async (route) => {
    busyStarted();
    await busyPaused;
    await route.abort("failed").catch(() => {});
  });
  await picker.selectOption(example.id);
  await busyReady;
  await page.locator("#runButton").click();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled", { timeout: 30000 });
  await expect(page.locator("#keyButton")).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.locator("#statusText")).toHaveText("Study saved · 1 series");
  await page.unroute(example.files[0].url);
  releaseBusy();
  await expect(page.locator("#keyButton")).toBeVisible();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(1);
  await expect(page.locator("#mappingInfo")).toContainText("1 naming row");
  await expect(page.locator("#studyRows tr").nth(1)).toContainText("sub-R001/anat/sub-R001_T1w.nii.gz");
  await page.locator("#allowUndefaced").uncheck();
  await page.locator("#method").selectOption("allineate");

  // 4) Uploading a newer naming CSV while an example download is in flight cancels the example load and keeps the newer CSV.
  await page.evaluate(async () => {
    for (const name of await caches.keys()) await caches.delete(name);
  });
  let releaseConcurrent;
  let concurrentStarted;
  const concurrentReady = new Promise((resolve) => { concurrentStarted = resolve; });
  const concurrentPaused = new Promise((resolve) => { releaseConcurrent = resolve; });
  await page.route(example.files[0].url, async (route) => {
    concurrentStarted();
    await concurrentPaused;
    await route.abort("failed").catch(() => {});
  });
  await picker.selectOption(example.id);
  await concurrentReady;
  await page.locator("#mappingInput").setInputFiles(namingCsv(["Synthetic^Phantom,2,USER99,T1w,,yes"]));
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled", { timeout: 30000 });
  await page.unroute(example.files[0].url);
  releaseConcurrent();
  await expect(page.locator("#mappingInfo")).toContainText("1 naming row");
  await expect(page.locator("#studyRows tr").nth(1)).toContainText("sub-USER99/anat/sub-USER99_T1w.nii.gz");

  // 5) Loading the example cleanly clears the previous study's stale naming CSV after indexing succeeds.
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toHaveText("1 participant · 1 series · 120 files");
  await expect(page.locator("#mappingInfo")).toBeHidden();
  await expect(page.locator("#studyRows tr")).toContainText("sub-01/anat/sub-01_T1w.nii.gz");
});
