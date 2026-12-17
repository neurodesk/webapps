import { installTestExample } from "../../../test-utils/upload-only.mjs";
// End-to-end browser tests for CBCT-to-Ceph against the production build (`vite preview`):
// - Workspace boot, COOP/COEP, shared app bar (About, Privacy, Cite, theme toggle)
// - Real pinned synthetic-cbct-skull.nii.gz example load & strict demo Frankfort landmark guard
// - View switching (lateral-right, pa, half-right) and perspective vs orthogonal magnification
// - Downloading and verifying all 4 frozen-snapshot artifacts (annotated PNG, raw PNG, JSON, CSV)
// - Example download/corrupt failure & retry, worker cancellation, loadSeq superseding, stale output clearing
// - WebMCP / neurodeskAutomation `run` operation with custom parameters
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode as decodePng } from "fast-png";
import { generateSkullCbctPhantom } from "@neurodesk/dental-core";
import { verifyOffline, uploadFixture } from "../test/offline.mjs";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = JSON.parse(
  readFileSync(new URL("../../../test/example-fixtures/cbct-ceph.json", import.meta.url), "utf8"),
);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

let cachedPhantomBuffer = null;
async function getPhantomBuffer() {
  if (!cachedPhantomBuffer) {
    const generated = await generateSkullCbctPhantom();
    cachedPhantomBuffer = Buffer.from(generated.bytes);
  }
  return cachedPhantomBuffer;
}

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

test("app boots on workspace with synthesize disabled, collapsed console, and COOP/COEP active", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#viewSelect")).toHaveValue("lateral-right");
  await expect(page.locator("#geometrySelect")).toHaveValue("perspective");
  await expect(page.locator("#modeSelect")).toHaveValue("ray-sum");
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
  await expect(page.locator("#technicalLog").getByRole("tab", { name: "Analysis", exact: true })).toBeAttached();
  await expect(page.locator("#technicalLog").getByRole("tab", { name: "Technical", exact: true })).toBeAttached();
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("shared app bar owns About, Privacy, Cite, and theme toggle", async ({ page }) => {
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
  await expect(dialog).toContainText("midsagittal plane");
  await expect(dialog).toContainText(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  await dialog.getByRole("button", { name: "Close" }).click();

  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("never uploaded");
  await dialog.getByRole("button", { name: "Close" }).click();

  const citeBtn = bar.getByRole("button", { name: "Cite", exact: true });
  await expect(citeBtn).toBeVisible();
  await citeBtn.click();
  const citeDialog = page.getByRole("dialog");
  await expect(citeDialog).toBeVisible();
  await expect(citeDialog).toContainText("Kumar");
  await expect(citeDialog).toContainText("Siddon");
  await citeDialog.getByRole("button", { name: "Close" }).click();

  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("uploaded skull CBCT fixture synthesizes perspective and orthogonal views, switches tabs, and downloads all 4 verified artifacts", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await uploadFixture(page);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#fileInfo")).toContainText("demo FH landmarks available");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Verify Frankfort demo button is enabled ONLY for verified phantom
  await page.locator("#reorientationSettings > summary").click();
  await expect(page.locator("#levelFrankfortBtn")).toBeEnabled();
  await page.locator("#levelFrankfortBtn").click();
  await expect(page.locator("#yawDeg")).toHaveValue("0");
  await expect(page.locator("#pitchDeg")).toHaveValue("0");
  await expect(page.locator("#rollDeg")).toHaveValue("0");

  // Run default perspective Right Lateral synthesis
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Cephalogram ready · /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);

  // Switch toolbar views: Raw DRR and Report
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Raw DRR", exact: true }).click();
  await expect(page.locator("#canvas")).toBeVisible();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Report", exact: true }).click();
  await expect(page.locator("#report")).toBeVisible();
  const perspReportText = await page.locator("#report").innerText();
  expect(perspReportText).toContain("1.0997×");
  expect(perspReportText).toContain("patient midsagittal plane");
  expect(perspReportText).toContain("Kumar");
  expect(perspReportText).toContain("Siddon");

  // Download and validate all 4 frozen-snapshot artifacts
  const annotatedPng = await downloadRow(page, "Annotated cephalogram PNG");
  expect(annotatedPng.name).toBe("cbct-ceph-annotated.png");
  const decAnnotated = decodePng(new Uint8Array(annotatedPng.bytes));
  expect(decAnnotated.width).toBeGreaterThanOrEqual(420);
  expect(decAnnotated.height).toBeGreaterThanOrEqual(360);
  expect(decAnnotated.channels).toBe(4);

  const rawPng = await downloadRow(page, "Raw DRR PNG");
  expect(rawPng.name).toBe("cbct-ceph-raw.png");
  const decRaw = decodePng(new Uint8Array(rawPng.bytes));
  expect(decRaw.width).toBeGreaterThan(100);
  expect(decRaw.height).toBeGreaterThan(100);

  const jsonFile = await downloadRow(page, "Geometry & provenance (JSON)");
  expect(jsonFile.name).toBe("cbct-ceph-report.json");
  const perspJson = JSON.parse(jsonFile.text);
  expect(perspJson.app).toBe("cbct-ceph");
  expect(perspJson.results.geometry).toBe("perspective");
  expect(perspJson.results.magnificationFactor).toBeCloseTo(1.099738, 4);
  expect(perspJson.results.isVerifiedPhantom).toBe(true);
  expect(perspJson.calibration.plane).toBe("patient midsagittal plane");

  const csvFile = await downloadRow(page, "Geometry summary (CSV)");
  expect(csvFile.name).toBe("cbct-ceph-metrics.csv");
  expect(csvFile.text).toContain("magnification_factor,1.099738");
  expect(csvFile.text).toContain("midplane_mm_per_px");

  // Switch to PA view + orthogonal geometry -> stale outputs must clear immediately
  await page.locator("#viewSelect").selectOption("pa");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);

  await page.locator("#geometrySelect").selectOption("orthogonal");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Cephalogram ready · PA Frontal/, {
    timeout: 60000,
  });

  const orthoJsonFile = await downloadRow(page, "Geometry & provenance (JSON)");
  const orthoJson = JSON.parse(orthoJsonFile.text);
  expect(orthoJson.results.view).toBe("pa");
  expect(orthoJson.results.geometry).toBe("orthogonal");
  expect(orthoJson.results.magnificationFactor).toBe(1);
  expect(orthoJson.results.orientationLabels.left).toBe("R (Patient Right)");
  expect(orthoJson.results.orientationLabels.right).toBe("L (Patient Left)");
});

test("non-phantom filename disables demo Frankfort button and corrupt upload preserves prior volume", async ({ page }) => {
  const validBuffer = await getPhantomBuffer();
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

  // Same bytes but renamed -> strict phantom guard MUST NOT enable demo Frankfort landmarks
  await page.locator("#imageInput").setInputFiles({
    name: "patient-cbct.nii.gz",
    mimeType: "application/gzip",
    buffer: validBuffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("patient-cbct.nii.gz");
  await expect(page.locator("#fileInfo")).toContainText("manual Euler reorientation");
  await page.locator("#reorientationSettings > summary").click();
  await expect(page.locator("#levelFrankfortBtn")).toBeDisabled();

  // Corrupt upload preserves prior volume and emits nd-files cancelPending
  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not a valid nifti"),
  });
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#fileInfo")).toContainText("patient-cbct.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();
  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    files: ["patient-cbct.nii.gz"],
    cancelPending: true,
  });
});

for (const failure of ["download", "corrupt volume"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const validBuffer = await getPhantomBuffer();
    let attempts = 0;
    await page.context().route(example.files[0].url, (route) => {
      attempts++;
      if (attempts === 1) {
        return route.fulfill(
          failure === "download"
            ? { status: 503, body: "" }
            : { status: 200, contentType: "application/octet-stream", body: "corrupt bytes" },
        );
      }
      return route.fulfill({
        status: 200,
        contentType: "application/gzip",
        headers: { "access-control-allow-origin": "*" },
        body: validBuffer,
      });
    });

    await page.goto("./");
    await installTestExample(page, example);
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
      "data-example-state",
      "error",
    );
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();

    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
      "data-example-state",
      "ready",
    );
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(attempts).toBe(2);
  });
}

test("cancelling an active worker synthesis leaves no output and permits retry", async ({ page }) => {
  const validBuffer = await getPhantomBuffer();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: "patient-cbct.nii.gz",
    mimeType: "application/gzip",
    buffer: validBuffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (message?.action === "synthesize" && !window.heldSynthOnce) {
        window.heldSynthOnce = true;
        const origOnMessage = this.onmessage;
        this.onmessage = (event) => {
          if (event.data?.type === "progress") origOnMessage?.(event);
        };
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#runButton").click();
  await page.waitForFunction(() => window.heldSynthOnce === true);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Cephalogram ready · /);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);
});

test("WebMCP / neurodeskAutomation runs cbct-ceph.run with half-right slab and verifies downloaded artifacts", async ({ page }) => {
  const validBuffer = await getPhantomBuffer();
  await page.goto("./");

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "custom-skull.nii.gz",
    mimeType: "application/gzip",
    buffer: validBuffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      operation: "run",
      parameters: {
        view: "half-right",
        geometry: "orthogonal",
        mode: "mip",
        detectorMmPerPx: 1.0,
        slabOverlapMm: 6,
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
  expect(snapshot.state).toBe("succeeded");

  const { report } = snapshot;
  expect(Object.keys(report.artifacts).sort()).toEqual([
    "annotated_png",
    "metrics_csv",
    "raw_png",
    "report_json",
  ]);
  expect(report.provenance.results.view).toBe("half-right");
  expect(report.provenance.results.geometry).toBe("orthogonal");
  expect(report.provenance.results.mode).toBe("mip");
  expect(report.provenance.results.magnificationFactor).toBe(1);
  expect(report.provenance.results.isVerifiedPhantom).toBe(false);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "raw_png" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.raw_png.sha256);
});

test("superseding an in-flight load immediately aborts it and commits only the newest file", async ({ page }) => {
  const validBuffer = await getPhantomBuffer();
  await page.goto("./");

  await page.locator("#imageInput").setInputFiles({
    name: "committed-skull.nii.gz",
    mimeType: "application/gzip",
    buffer: validBuffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("committed-skull.nii.gz");

  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    window.holdNextRead = true;
    File.prototype.arrayBuffer = function () {
      const file = this;
      if (!window.holdNextRead) return read.call(file);
      window.holdNextRead = false;
      return new Promise((resolve, reject) => {
        window.finishHeldRead = () => {
          File.prototype.arrayBuffer = read;
          read.call(file).then(resolve, reject);
        };
      });
    };
  });

  await page.locator("#imageInput").setInputFiles({
    name: "slow-replacement.nii.gz",
    mimeType: "application/gzip",
    buffer: validBuffer,
  });
  await page.waitForFunction(() => typeof window.finishHeldRead === "function");

  await page.evaluate((bytesArr) => {
    const input = document.getElementById("imageInput");
    const dt = new DataTransfer();
    dt.items.add(
      new File([new Uint8Array(bytesArr)], "superseding-skull.nii.gz", { type: "application/gzip" }),
    );
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, Array.from(validBuffer));

  await expect(page.locator("#fileInfo")).toContainText("superseding-skull.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.evaluate(() => window.finishHeldRead());
  await expect(page.locator("#fileInfo")).toContainText("superseding-skull.nii.gz");
});

test("offline desktop verifier succeeds end-to-end", async ({ page }) => {
  await page.goto("./");
  await verifyOffline(page, {
    download: async (selector) => {
      const pending = page.waitForEvent("download");
      await page.locator(selector).click();
      const dl = await pending;
      return {
        filename: dl.suggestedFilename(),
        bytes: readFileSync(await dl.path()),
      };
    },
  });
});
