import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// Comprehensive browser E2E tests for Dental Age against the production build (`vite preview`):
// - Workspace boot, shared app bar, About/Privacy/theme, COOP/COEP isolation, touch-action
// - Corrupt upload recovery & nd-files Undo hygiene
// - Strict phantom guard (requires BOTH filename AND SHA-256)
// - Example failure/retry & cancellation during image read
// - Pinned synthetic pediatric OPG workflow, Willems/Cameriere/Mincer report, & 3 frozen downloads
// - Interactive stage/caliper/sex edits & maturity ceiling / Mincer Stage H caveats
// - WebMCP / neurodeskAutomation execution & artifact verification
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { syntheticPediatricOpgPng } from "../test/offline.mjs";

const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));
const examples = [...regressionFixtures('dental-age'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function downloadStage(page, stage) {
  const pending = page.waitForEvent("download");
  await page
    .locator(`#resultList .nd-volume-toggle[data-stage="${stage}"]`)
    .getByRole("button", { name: "Download", exact: true })
    .click();
  const dl = await pending;
  const path = await dl.path();
  return {
    name: dl.suggestedFilename(),
    bytes: readFileSync(path),
    text: readFileSync(path, "utf8"),
  };
}

test("app boots on workspace with collapsed technical log and estimate disabled", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
  await expect(page.locator("#teethTableBody tr")).toHaveCount(7);
});

test("shared app bar owns About/Privacy/theme, touch-action is none, and COOP/COEP active", async ({ page }) => {
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();

  await bar.getByRole("button", { name: "About", exact: true }).click();
  const dialog = page.locator("#infoDialog");
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("heading", { name: `About ${automation.title}`, exact: true }),
  ).toBeVisible();
  await expect(dialog).toContainText("Demirjian");
  await expect(dialog).toContainText("Willems");
  await expect(dialog).toContainText("Cameriere");
  await expect(dialog).toContainText("Mincer");
  await expect(dialog).toContainText(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  await dialog.getByRole("button", { name: "Close" }).click();

  expect(
    await page.locator("#canvas").evaluate((el) => getComputedStyle(el).touchAction),
  ).toBe("none");

  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("strict phantom guard auto-applies reference stages ONLY when both filename and SHA-256 match", async ({ page }) => {
  const sample = syntheticPediatricOpgPng();
  await page.goto("./");

  // Same bytes under a different filename -> MUST NOT auto-apply phantom truth
  await page.locator("#imageInput").setInputFiles({
    name: "renamed-opg.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("renamed-opg.png");
  await expect(page.locator("#chronologicalAge")).toHaveValue("");
  await page.locator("#thirdMolarSection > summary").click();
  await expect(page.locator("#thirdMolarStage")).toHaveValue("none");

  // Exact filename AND exact SHA-256 -> auto-applies verified reference truth
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pediatric-opg.png");
  await expect(page.locator("#chronologicalAge")).toHaveValue("9.5");
  await expect(page.locator("#thirdMolarStage")).toHaveValue("D");
  await expect(page.locator("#stage-31")).toHaveValue("H");
  await expect(page.locator("#stage-33")).toHaveValue("F");
  await expect(page.locator("#stage-37")).toHaveValue("D");
});

test("corrupt local upload resets progress, preserves prior input, and restores nd-files", async ({ page }) => {
  const sample = syntheticPediatricOpgPng();
  await page.goto("./");

  await page.evaluate(() => {
    window.recordedNdFiles = [];
    document.addEventListener("nd-files", (event) => {
      window.recordedNdFiles.push({
        files: [...(event.detail?.files ?? [])].map((f) => f.name),
        cancelPending: Boolean(event.detail?.cancelPending),
      });
    });
  });

  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pediatric-opg.png");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.bin",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not a valid radiograph"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pediatric-opg.png");
  await expect(page.locator("#runButton")).toBeEnabled();
  const progressState = await page.locator("#progress").evaluate((el) => ({
    hasValue: el.hasAttribute("value"),
    value: el.value,
  }));
  expect(progressState).toEqual({ hasValue: true, value: 0 });
  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({ files: ["synthetic-pediatric-opg.png"], cancelPending: true });
});

for (const failure of ["download", "corrupt image"]) {
  test(`a failed ${failure} example load can retry and resets progress`, async ({ page }) => {
    const example = examples[0];
    const sample = syntheticPediatricOpgPng();
    let attempts = 0;
    await page.context().route(example.files[0].url, (route) => {
      attempts++;
      if (attempts === 1) {
        return route.fulfill(
          failure === "download"
            ? { status: 404, body: "" }
            : { status: 200, contentType: "image/png", body: "not a valid png" },
        );
      }
      return route.fulfill({
        status: 200,
        contentType: "image/png",
        headers: { "access-control-allow-origin": "*" },
        body: sample.buffer,
      });
    });

    await page.goto("./");
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await addRegressionFixture(page, example);
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();

    await addRegressionFixture(page, example);
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(attempts).toBe(2);
  });
}

test("cancelling during image reading prevents a late commit and permits retry", async ({ page }) => {
  const example = examples[0];
  const sample = syntheticPediatricOpgPng();
  await page.context().route(example.files[0].url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      headers: { "access-control-allow-origin": "*" },
      body: sample.buffer,
    }),
  );
  await page.goto("./");
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      const file = this;
      return new Promise((resolve, reject) => {
        window.finishExampleRead = () => {
          File.prototype.arrayBuffer = read;
          read.call(file).then(resolve, reject);
        };
      });
    };
  });

  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await page.waitForFunction(() => typeof window.finishExampleRead === "function");
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishExampleRead());
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();

  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("pinned synthetic pediatric OPG runs end-to-end, renders report, and downloads all 3 frozen artifacts", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  const sample = syntheticPediatricOpgPng();

  // Route example URL with verified exact bytes to stay deterministic even without external network
  await page.context().route(example.files[0].url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      headers: { "access-control-allow-origin": "*" },
      body: sample.buffer,
    }),
  );

  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pediatric-opg.png", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(
    /^Dental age ready · Willems 9\.06 y · Cameriere 10\.40 y/,
    { timeout: 60000 },
  );
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Switch to Report view and verify tables, residuals, and caveats
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Report", exact: true }).click();
  await expect(page.locator("#report")).toBeVisible();
  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Willems (2001)");
  expect(reportText).toContain("9.06 y");
  expect(reportText).toContain("-0.44 y");
  expect(reportText).toContain("Cameriere (2006)");
  expect(reportText).toContain("10.40 y");
  expect(reportText).toContain("Mincer (1993)");
  expect(reportText).toContain("Gaussian approximation from Mincer 1993 Table 2 mean/SD");
  expect(reportText).toContain("Demirjian (1973)");

  // Download and validate all 3 declared artifacts
  const annotated = await downloadStage(page, "annotated");
  expect(annotated.name).toBe("dental-age-annotated.png");
  const png = decode(new Uint8Array(annotated.bytes));
  expect(png.width).toBe(840);
  expect(png.height).toBe(420);

  const reportDl = await downloadStage(page, "summary");
  expect(reportDl.name).toBe("dental-age-report.json");
  const reportJson = JSON.parse(reportDl.text);
  expect(reportJson.app).toBe("dental-age");
  expect(reportJson.results.willems.ageYears).toBe(9.06);
  expect(reportJson.results.cameriere.ageYears).toBeCloseTo(10.4045, 3);
  expect(reportJson.results.cameriere.variables.N0).toBe(3);
  expect(reportJson.results.mincer.meanYears).toBe(15.5);
  expect(reportJson.results.residuals.willemsMinusChronologicalYears).toBe(-0.44);

  const teethDl = await downloadStage(page, "teeth");
  expect(teethDl.name).toBe("dental-age-teeth.csv");
  expect(teethDl.text).toContain("31,24,LL1,Central incisor,1,H,2.19,false,84,0,0,true");
  expect(teethDl.text).toContain("35,20,LL5,Second premolar,1,E,0.33,false,72,18,0.25,false");
});

test("editing stages to all H and Mincer Stage H clears stale run and flags maturity ceilings", async ({ page }) => {
  const sample = syntheticPediatricOpgPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  // Switch sex to female -> clears stale run
  await page.locator("#sex").selectOption("female");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);

  // Set all 7 teeth to Stage H with closed apices + third molar Stage H
  for (const fdi of ["31", "32", "33", "34", "35", "36", "37"]) {
    await page.locator(`#stage-${fdi}`).selectOption("H");
    const cb = page.locator(`#closed-${fdi}`);
    if (!(await cb.isChecked())) await cb.check();
  }
  await page.locator("#thirdMolarSection > summary").click();
  await page.locator("#thirdMolarStage").selectOption("H");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(
    /^Dental age ready · Willems 15\.79 y \(saturated\) · Cameriere 13\.69 y/,
  );

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Report", exact: true }).click();
  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("15.79 y");
  expect(reportText).toContain("N0 = 7");
  expect(reportText).toContain("open-ended terminal maturation stage");
});

test("neurodeskAutomation runs estimate and downloads verified artifacts", async ({ page }) => {
  const sample = syntheticPediatricOpgPng();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        sex: "male",
        chronologicalAgeYears: 9.5,
        thirdMolarStage: "D",
        thirdMolarJaw: "mandible",
      },
    });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toMatch(/succeeded|failed/);

  const snapshot = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(snapshot.error?.message ?? null).toBeNull();
  const { report } = snapshot;
  expect(Object.keys(report.artifacts).sort()).toEqual(["annotated", "summary", "teeth"]);
  expect(report.provenance.results.willems.ageYears).toBe(9.06);
  expect(report.provenance.results.cameriere.ageYears).toBeCloseTo(10.4045, 3);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "summary" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.summary.sha256);
});
