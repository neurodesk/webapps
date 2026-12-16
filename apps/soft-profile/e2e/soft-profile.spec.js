import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// End-to-end Playwright suite for Soft Profile against the production build:
// workspace boot, shared app bar & theme, COOP/COEP, pinned synthetic example,
// all 3 frozen artifacts (PNG/JSON/CSV), interactive landmark nudging & Merrifield
// tangent lip switching, skeletal-omitted profile photo mode, uncalibrated px mode,
// strict phantom guard, corrupt upload recovery, example failure/retry & cancel,
// monotonic loadSeq superseding, and WebMCP automation.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "fast-png";
import { syntheticSoftProfilePng } from "../test/offline.mjs";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = [...regressionFixtures('soft-profile'), ...JSON.parse(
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

test("app boots on its workspace with 16 landmarks, analysis disabled, and log collapsed", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#activeLandmark option")).toHaveCount(16);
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
  await expect(dialog).toContainText("Ricketts");
  await expect(dialog).toContainText("Steiner");
  await expect(dialog).toContainText("Holdaway");
  await expect(dialog).toContainText("Merrifield");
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

test("real pinned example computes all analyses, handles landmark nudge, photo mode, and uncalibrated px", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#fileInfo")).toContainText("3.0 px/mm");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · H-angle /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Switch across Original, Overlay, and Report views
  for (const label of ["Original", "Overlay", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }

  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Upper lip to Ricketts E-line");
  expect(reportText).toContain("Upper lip to Steiner S-line");
  expect(reportText).toContain("Holdaway H-angle");
  expect(reportText).toContain("Superior sulcus depth");
  expect(reportText).toContain("Merrifield Z-angle");
  expect(reportText).toContain("Nasolabial angle");
  expect(reportText).toContain("Soft-tissue facial convexity");
  expect(reportText).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );

  // Download and verify all 3 frozen artifacts
  const tracing = await downloadRow(page, "Annotated soft-profile tracing");
  expect(tracing.name).toBe("soft-profile-tracing.png");
  const decodedPng = decode(new Uint8Array(tracing.bytes));
  expect(decodedPng.width).toBe(640);
  expect(decodedPng.height).toBe(640);
  expect(decodedPng.channels).toBe(4);

  const reportBefore = await downloadRow(page, "Soft-profile report");
  expect(reportBefore.name).toBe("soft-profile-report.json");
  const recBefore = JSON.parse(reportBefore.text);
  expect(recBefore.app).toBe("soft-profile");
  expect(recBefore.results.calibrated).toBe(true);
  expect(recBefore.results.facing).toBe("right");
  expect(recBefore.results.merrifieldTangentLip).toBe("Li");
  expect(Object.keys(recBefore.landmarks)).toHaveLength(16);

  const csvBefore = await downloadRow(page, "Soft-profile measurements");
  expect(csvBefore.name).toBe("soft-profile-measurements.csv");
  expect(csvBefore.text).toContain("e_line_ls,");
  expect(csvBefore.text).toContain("s_line_ls,");
  expect(csvBefore.text).toContain("h_angle,");
  expect(csvBefore.text).toContain("z_angle,");
  expect(csvBefore.text).toContain(",mm,");

  // Nudge Ls anteriorly so Merrifield tangent lip switches from Li -> Ls and H-angle increases
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Overlay", exact: true }).click();
  await page.locator("#activeLandmark").selectOption("Ls");
  await page.locator("#canvas").focus();
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Shift+ArrowRight");
  }
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("(Ls)");
  const reportAfterNudge = await downloadRow(page, "Soft-profile report");
  const recNudge = JSON.parse(reportAfterNudge.text);
  expect(recNudge.results.merrifieldTangentLip).toBe("Ls");
  expect(recNudge.results.summary.hAngle).toBeGreaterThan(recBefore.results.summary.hAngle + 2);

  // Toggle profile photo mode (omit skeletal landmarks) -> FH angles skipped cleanly
  await page.locator("#omitSkeletal").check();
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("FH omitted");
  const reportPhoto = await downloadRow(page, "Soft-profile report");
  const recPhoto = JSON.parse(reportPhoto.text);
  expect(recPhoto.results.hasFrankfort).toBe(false);
  expect(recPhoto.results.skeletalCount).toBe(0);
  const zMeasure = recPhoto.results.measures.find((m) => m.id === "z_angle");
  expect(zMeasure.status).toBe("missing-landmarks");
  expect(zMeasure.value).toBeNull();

  // Set pixelsPerMm = 0 -> uncalibrated px with suppressed mm norms
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#pixelsPerMm").fill("0");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("uncalibrated px");

  const uncalCsv = await downloadRow(page, "Soft-profile measurements");
  expect(uncalCsv.text).toContain(",px,");
  expect(uncalCsv.text).toContain("uncalibrated-px");
  expect(uncalCsv.text).not.toContain(",mm,");
});

test("strict phantom guard rejects auto-calibration when filename does not match", async ({ page }) => {
  const sample = syntheticSoftProfilePng();
  await page.goto("./");

  await page.locator("#imageInput").setInputFiles({
    name: "renamed-profile.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("renamed-profile.png");
  await expect(page.locator("#fileInfo")).toContainText("uncalibrated (px)");
  await expect(page.locator("#pixelsPerMm")).toHaveValue("0");
});

test("corrupt local upload resets progress, reports error, preserves prior input, and restores nd-files", async ({ page }) => {
  const valid = syntheticSoftProfilePng();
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
  await expect(page.locator("#fileInfo")).toContainText("synthetic-soft-profile.png");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.dcm",
    mimeType: "application/dicom",
    buffer: Buffer.from("not a valid profile image"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("Unsupported dental radiograph format");
  const progressState = await page.locator("#progress").evaluate((el) => ({
    hasValue: el.hasAttribute("value"),
    value: el.value,
  }));
  expect(progressState).toEqual({ hasValue: true, value: 0 });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-soft-profile.png");
  await expect(page.locator("#runButton")).toBeEnabled();

  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    files: ["synthetic-soft-profile.png"],
    cancelPending: true,
  });
});

for (const failure of ["download", "corrupt image"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const sample = syntheticSoftProfilePng();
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
    expect(await page.locator("#progress").evaluate((el) => el.hasAttribute("value"))).toBe(true);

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

test("monotonic loadSeq supersedes an in-flight read when a newer file is selected", async ({ page }) => {
  const sample = syntheticSoftProfilePng();
  await page.goto("./");

  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    window.heldResolvers = [];
    let count = 0;
    File.prototype.arrayBuffer = function () {
      const file = this;
      count++;
      if (count === 1) {
        return new Promise((resolve, reject) => {
          window.releaseFirstRead = () => {
            read.call(file).then(resolve, reject);
          };
        });
      }
      File.prototype.arrayBuffer = read;
      return read.call(file);
    };
  });

  // Start slow first load
  await page.locator("#imageInput").setInputFiles({
    name: "first-slow.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await page.waitForFunction(() => typeof window.releaseFirstRead === "function");

  // Supersede with second load via #imageInput change
  await page.evaluate(async (bytesArr) => {
    const input = document.getElementById("imageInput");
    input.disabled = false;
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(bytesArr)], "synthetic-soft-profile.png", { type: "image/png" }));
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, Array.from(sample.buffer));

  await expect(page.locator("#fileInfo")).toContainText("synthetic-soft-profile.png");
  // Now resolve the stale first read and confirm it does NOT clobber the second load
  await page.evaluate(() => window.releaseFirstRead());
  await page.waitForTimeout(100);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-soft-profile.png");
  await expect(page.locator("#fileInfo")).not.toContainText("first-slow.png");
});

test("cancelling an active worker analysis leaves no output and permits retry", async ({ page }) => {
  const sample = syntheticSoftProfilePng();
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
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · H-angle /);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);
});

test("neurodeskAutomation runs analyze with custom ruler calibration and downloads verified artifacts", async ({ page }) => {
  const sample = syntheticSoftProfilePng();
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
        knownMm: 50,
        rulerP1: [456, 606],
        rulerP2: [606, 606],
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
    "measurements",
    "provenance",
    "tracing",
  ]);
  expect(report.provenance.calibration.kind).toBe("ruler");
  expect(report.provenance.calibration.pixelsPerMm).toBeCloseTo(3.0, 2);
  expect(report.provenance.results.facing).toBe("right");
  expect(report.provenance.results.merrifieldTangentLip).toBe("Li");

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "measurements" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.measurements.sha256);
});

test("Aariz clinical example auto-applies 10 px/mm calibration and preserves it across Reset landmarks", async ({ page }) => {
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

  await page.locator("#resetLandmarksBtn").click();
  await expect(page.locator("#pixelsPerMm")).toHaveValue("10");
  await expect(page.locator("#fileInfo")).toContainText("10.0 px/mm (Aariz clinical)");
});
