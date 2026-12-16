import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// End-to-end browser verification for CVM Staging against the production build (`vite preview`):
//   - Workspace boot, 13 landmarks, collapsed technical console, shared app bar (About/Privacy/theme)
//   - Cross-origin isolation (COOP/COEP)
//   - Strict phantom guard (different filename does NOT auto-apply phantom scale)
//   - Corrupt upload recovery & nd-files restoration
//   - Example failure/retry & footer × cancellation (download, read, and Web Worker)
//   - Real pinned synthetic example loading → Baccetti CS3 + Mito (2002) CVBA + sex warning
//   - Clinician confirmed stage override, interactive landmark nudging, uncalibrated px mode
//   - All 3 frozen output downloads (tracing PNG, report JSON, metrics CSV)
//   - WebMCP neurodeskAutomation contract (preserving phantom calibration when overrides omitted)
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "fast-png";
import { syntheticCvmPng } from "../test/offline.mjs";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = [...regressionFixtures('cvm-staging'), ...JSON.parse(
  readFileSync(new URL("../examples.json", import.meta.url), "utf8"),
)];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function downloadRow(page, label) {
  const pending = page.waitForEvent("download");
  await page
    .locator("#resultList .nd-volume-toggle")
    .filter({ hasText: label })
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

test("app boots on workspace with 13 C2–C4 landmarks, disabled Run, and collapsed technical log", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#activeLandmark option")).toHaveCount(13);
  await expect(page.locator("#patientSex")).toHaveValue("unspecified");
  await expect(page.locator("#clinicianStage")).toHaveValue("auto");
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("shared app bar owns About, Privacy, and theme toggle", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();

  await bar.getByRole("button", { name: "About", exact: true }).click();
  const dialog = page.locator("#infoDialog");
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("heading", { name: `About ${automation.title}`, exact: true }),
  ).toBeVisible();
  await expect(dialog).toContainText("Baccetti");
  await expect(dialog).toContainText("Mito");
  await expect(dialog).toContainText("Japanese girls");
  await expect(dialog).toContainText(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  await dialog.getByRole("button", { name: "Close" }).click();

  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("never uploaded");
  await dialog.getByRole("button", { name: "Close" }).click();

  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("strict phantom guard does NOT auto-apply phantom calibration when filename differs", async ({ page }) => {
  const sample = syntheticCvmPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: "renamed-ceph.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("renamed-ceph.png");
  await expect(page.locator("#fileInfo")).toContainText("uncalibrated (px)");
  await expect(page.locator("#pixelsPerMm")).toHaveValue("0");
});

test("corrupt local upload resets progress, reports error, preserves prior input, and restores nd-files", async ({ page }) => {
  const valid = syntheticCvmPng();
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
    name: valid.name,
    mimeType: valid.mimeType,
    buffer: valid.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cvm-ceph.png");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.dcm",
    mimeType: "application/dicom",
    buffer: Buffer.from("not a valid radiograph"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("Unsupported dental radiograph format");
  const progressState = await page.locator("#progress").evaluate((el) => ({
    hasValue: el.hasAttribute("value"),
    value: el.value,
  }));
  expect(progressState).toEqual({ hasValue: true, value: 0 });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cvm-ceph.png");
  await expect(page.locator("#runButton")).toBeEnabled();

  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    files: ["synthetic-cvm-ceph.png"],
    cancelPending: true,
  });
});

for (const failure of ["download", "corrupt image"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const sample = syntheticCvmPng();
    let attempts = 0;
    await page.context().route(example.files[0].url, (route) => {
      attempts++;
      if (attempts === 1) {
        return route.fulfill(
          failure === "download"
            ? { status: 503, body: "" }
            : { status: 200, contentType: "image/png", body: "corrupt bytes" },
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
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
      "data-example-state",
      "error",
    );
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();

    await addRegressionFixture(page, example);
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
      "data-example-state",
      "ready",
    );
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(attempts).toBe(2);
  });
}

test("cancelling an active worker run leaves no output and permits retry", async ({ page }) => {
  const sample = syntheticCvmPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (!window.heldWorkerOnce) {
        window.heldWorkerOnce = true;
        const origOnMessage = this.onmessage;
        this.onmessage = (event) => {
          if (event.data?.type === "progress") origOnMessage?.(event);
        };
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#runButton").click();
  await page.waitForFunction(() => window.heldWorkerOnce === true);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^CVM staging complete · CS3 /);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);
});

test("real pinned synthetic example stages CS3, shows Mito disclaimer, supports override, landmark edit, uncalibrated mode, and verified downloads", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#fileInfo")).toContainText("5.0 px/mm");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^CVM staging complete · CS3 /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Switch through Original, Overlay, and Report views
  for (const label of ["Original", "Overlay", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }

  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Stage: CS3");
  expect(reportText).toContain("Mito et al. (2002) female regression formula");
  expect(reportText).toContain("not calibrated for males");
  expect(reportText).toContain("Baccetti, Franchi & McNamara (2005) decision rule trace");

  // Download and verify all 3 frozen artifacts
  const tracing = await downloadRow(page, "Annotated CVM tracing");
  expect(tracing.name).toBe("cvm-staging-tracing.png");
  const decodedPng = decode(new Uint8Array(tracing.bytes));
  expect(decodedPng.width).toBe(512);
  expect(decodedPng.height).toBe(512);
  expect(decodedPng.channels).toBe(4);

  const reportFile = await downloadRow(page, "CVM staging report");
  expect(reportFile.name).toBe("cvm-staging-report.json");
  const rec = JSON.parse(reportFile.text);
  expect(rec.app).toBe("cvm-staging");
  expect(rec.results.calibrated).toBe(true);
  expect(rec.results.staging.ruleStage).toBe("CS3");
  expect(rec.results.staging.ambiguous).toBe(false);
  expect(rec.results.mitoCvba.applicableToSex).toBe(false);
  expect(Object.keys(rec.landmarks)).toHaveLength(13);

  const csvFile = await downloadRow(page, "CVM morphometrics");
  expect(csvFile.name).toBe("cvm-staging-metrics.csv");
  expect(csvFile.text).toContain("c2_concavity_depth,");
  expect(csvFile.text).toContain("mito_cvba,");
  expect(csvFile.text).toContain(",mm,");

  // Select patientSex = female & clinician confirmed stage = CS4
  await page.locator("#patientSex").selectOption("female");
  await page.locator("#clinicianStage").selectOption("CS4");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("CS4 (confirmed · rule CS3)");

  const overrideReport = await downloadRow(page, "CVM staging report");
  const overrideRec = JSON.parse(overrideReport.text);
  expect(overrideRec.results.staging.ruleStage).toBe("CS3");
  expect(overrideRec.results.staging.clinicianConfirmedStage).toBe("CS4");
  expect(overrideRec.results.staging.finalStage).toBe("CS4");
  expect(overrideRec.results.mitoCvba.applicableToSex).toBe(true);
  expect(overrideRec.results.mitoCvba.sexWarning).toBeNull();

  // Switch back to Auto, move C4m upward to induce C4 concavity -> CS4 rule-based!
  await page.locator("#clinicianStage").selectOption("auto");
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Overlay", exact: true }).click();
  await page.locator("#activeLandmark").selectOption("C4m");
  await page.locator("#canvas").focus();
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("Shift+ArrowUp"); // 15 px = 3 mm upward concavity on C4
  }
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^CVM staging complete · CS4 /);

  // Set pixelsPerMm = 0 -> uncalibrated px mode (no mm fabricated)
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#pixelsPerMm").fill("0");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("uncalibrated px");

  const uncalCsv = await downloadRow(page, "CVM morphometrics");
  expect(uncalCsv.text).toContain(",px,");
  expect(uncalCsv.text).not.toContain(",mm,");
});

test("neurodeskAutomation preserves phantom 5 px/mm calibration when optional overrides are omitted and downloads verified artifacts", async ({ page }) => {
  const sample = syntheticCvmPng();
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
        patientSex: "female",
      },
    });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toMatch(/succeeded|failed/);

  const snapshot = await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("snapshot"),
  );
  expect(snapshot.error?.message ?? null).toBeNull();
  const { report } = snapshot;
  expect(Object.keys(report.artifacts).sort()).toEqual([
    "metrics",
    "provenance",
    "tracing",
  ]);
  expect(report.provenance.calibration.pixelsPerMm).toBeCloseTo(5.0, 2);
  expect(report.provenance.results.staging.ruleStage).toBe("CS3");
  expect(report.provenance.results.staging.ambiguous).toBe(false);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "provenance" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.provenance.sha256);
});

test("newer file selection supersedes an in-flight load without committing stale file", async ({ page }) => {
  const sample = syntheticCvmPng();
  await page.goto("./");

  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    let firstHeld = false;
    File.prototype.arrayBuffer = function () {
      const file = this;
      if (!firstHeld && file.name === "slow-first.png") {
        firstHeld = true;
        return new Promise((resolve, reject) => {
          window.releaseSlowFirst = () => read.call(file).then(resolve, reject);
        });
      }
      return read.call(file);
    };
  });

  // Start slow first load
  await page.locator("#imageInput").setInputFiles({
    name: "slow-first.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await page.waitForFunction(() => typeof window.releaseSlowFirst === "function");

  // Supersede with the real synthetic phantom while first load is in flight
  await page.evaluate((bytes) => {
    const inputEl = document.getElementById("imageInput");
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(bytes)], "synthetic-cvm-ceph.png", { type: "image/png" }));
    inputEl.files = dt.files;
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
  }, Array.from(sample.buffer));

  await expect(page.locator("#fileInfo")).toContainText("synthetic-cvm-ceph.png");
  await expect(page.locator("#fileInfo")).toContainText("5.0 px/mm");

  // Resolve the superseded first read and ensure it does not clobber the newer committed input
  await page.evaluate(() => window.releaseSlowFirst());
  await page.waitForTimeout(200);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cvm-ceph.png");
  await expect(page.locator("#fileInfo")).not.toContainText("slow-first.png");
});

test("Aariz clinical example auto-applies 10 px/mm calibration with unspecified sex and preserves calibration across Reset landmarks", async ({ page }) => {
  const clinical = examples.find((e) => e.id.startsWith("aariz-clinical-"));
  const file = clinical.files[0];
  const cacheDir = join(process.env.TMPDIR || tmpdir(), "ceph-ai-e2e-cache");
  mkdirSync(cacheDir, { recursive: true });
  const cachePath = join(cacheDir, file.sha256);
  if (!existsSync(cachePath)) {
    const resp = await fetch(file.url);
    expect(resp.ok).toBe(true);
    writeFileSync(cachePath, Buffer.from(await resp.arrayBuffer()));
  }
  const bytes = readFileSync(cachePath);
  expect(sha256(bytes)).toBe(file.sha256);

  await page.context().route(file.url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      headers: { "access-control-allow-origin": "*" },
      body: bytes,
    }),
  );

  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(clinical.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 30000 });
  await expect(page.locator("#fileInfo")).toContainText("10.0 px/mm (Aariz clinical)");
  await expect(page.locator("#pixelsPerMm")).toHaveValue("10");
  await expect(page.locator("#patientSex")).toHaveValue("unspecified");

  await page.locator("#resetLandmarksBtn").click();
  await expect(page.locator("#pixelsPerMm")).toHaveValue("10");
  await expect(page.locator("#fileInfo")).toContainText("10.0 px/mm (Aariz clinical)");
});
