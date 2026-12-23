import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// Browser smoke tests for CBCT Panorama against the production build (`vite preview`):
// workspace boot, shared app bar & About/Privacy/Cite/theme, console tabs, COOP/COEP,
// corrupt upload recovery + nd-files hygiene, example failure/retry, cancel during
// download/read/worker execution, stale output clearing on edit, and non-phantom arch default.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import { encodeNiftiVolume } from "@neurodesk/dental-core/volume3d";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = regressionFixtures('cbct-panorama');

let cachedPhantomBuffer = null;
async function getPhantomBuffer() {
  if (!cachedPhantomBuffer) {
    const generated = await generateMandibleCbctPhantom();
    cachedPhantomBuffer = Buffer.from(generated.niiGz);
  }
  return cachedPhantomBuffer;
}

test("app boots on workspace with reconstruct disabled and console collapsed with Analysis and Technical tabs", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#slabThicknessMm")).toHaveValue("8");
  await expect(page.locator("#slabMode")).toHaveValue("raysum");
  await expect(page.locator("#crossSectionSpacingMm")).toHaveValue("4");
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
  await expect(page.locator("#technicalLog").getByRole("tab", { name: "Analysis", exact: true })).toBeAttached();
  await expect(page.locator("#technicalLog").getByRole("tab", { name: "Technical", exact: true })).toBeAttached();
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
  await expect(dialog).toContainText(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  await expect(dialog).toContainText("geometric distortion");
  await expect(dialog).toContainText("calibrated Hounsfield Units");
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
  await expect(citeDialog).toContainText("Angelopoulos");
  await citeDialog.getByRole("button", { name: "Close" }).click();

  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("corrupt upload resets progress, preserves prior volume, and emits nd-files cancelPending", async ({ page }) => {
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

  await page.locator("#imageInput").setInputFiles({
    name: "patient-cbct.nii.gz",
    mimeType: "application/gzip",
    buffer: validBuffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("patient-cbct.nii.gz");
  await expect(page.locator("#fileInfo")).toContainText("auto-fitted arch");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not a valid nifti file"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("348-byte NIfTI-1");
  const progressState = await page.locator("#progress").evaluate((el) => ({
    hasValue: el.hasAttribute("value"),
    value: el.value,
  }));
  expect(progressState).toEqual({ hasValue: true, value: 0 });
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

test("cancelling an active worker reconstruction leaves no output and permits retry", async ({ page }) => {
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
      if (message?.action === "reconstruct" && !window.heldReconOnce) {
        window.heldReconOnce = true;
        const origOnMessage = this.onmessage;
        this.onmessage = (event) => {
          if (event.data?.type === "progress") origOnMessage?.(event);
        };
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#runButton").click();
  await page.waitForFunction(() => window.heldReconOnce === true);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Panorama ready · arch /);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(5);
});

test("superseding an in-flight load immediately aborts it and loads the new file; failed supersede preserves committed volume", async ({ page }) => {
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

  await page.locator("#imageInput").setInputFiles({
    name: "committed-cbct.nii.gz",
    mimeType: "application/gzip",
    buffer: validBuffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("committed-cbct.nii.gz");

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

  // Simulate Undo replay (or immediate replacement) while slow-replacement.nii.gz is still in flight
  await page.evaluate((bytesArr) => {
    const input = document.getElementById("imageInput");
    const dt = new DataTransfer();
    dt.items.add(
      new File([new Uint8Array(bytesArr)], "undo-replayed.nii.gz", { type: "application/gzip" }),
    );
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, Array.from(validBuffer));

  await expect(page.locator("#fileInfo")).toContainText("undo-replayed.nii.gz");
  await expect(page.locator("#statusText")).not.toContainText("Wait for the current operation");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Completing the superseded slow read afterwards must NOT clobber undo-replayed.nii.gz
  await page.evaluate(() => window.finishHeldRead());
  await expect(page.locator("#fileInfo")).toContainText("undo-replayed.nii.gz");

  // Now verify that a failing superseding load still emits nd-files cancelPending with the committed file
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    window.holdSecondRead = true;
    File.prototype.arrayBuffer = function () {
      const file = this;
      if (!window.holdSecondRead) return read.call(file);
      window.holdSecondRead = false;
      return new Promise((resolve, reject) => {
        window.finishSecondHeldRead = () => {
          File.prototype.arrayBuffer = read;
          read.call(file).then(resolve, reject);
        };
      });
    };
  });

  await page.locator("#imageInput").setInputFiles({
    name: "slow-second.nii.gz",
    mimeType: "application/gzip",
    buffer: validBuffer,
  });
  await page.waitForFunction(() => typeof window.finishSecondHeldRead === "function");

  await page.evaluate(() => {
    const input = document.getElementById("imageInput");
    const dt = new DataTransfer();
    dt.items.add(new File(["corrupt-nifti"], "corrupt-supersede.nii", { type: "application/octet-stream" }));
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("348-byte NIfTI-1");
  await expect
    .poll(() => page.evaluate(() => window.recordedNdFiles.at(-1)))
    .toEqual({
      files: ["undo-replayed.nii.gz"],
      cancelPending: true,
    });
  await page.evaluate(() => window.finishSecondHeldRead());
  await expect(page.locator("#fileInfo")).toContainText("undo-replayed.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("selecting multiple NIfTI volumes rejects cleanly with single-series error", async ({ page }) => {
  const validBuffer = await getPhantomBuffer();
  await page.goto("./");

  await page.locator("#imageInput").setInputFiles([
    { name: "series-a.nii.gz", mimeType: "application/gzip", buffer: validBuffer },
    { name: "series-b.nii.gz", mimeType: "application/gzip", buffer: validBuffer },
  ]);

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("one series at a time");
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("editing reconstruction parameters or nudging arch points clears stale output", async ({ page }) => {
  const validBuffer = await getPhantomBuffer();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: "patient-cbct.nii.gz",
    mimeType: "application/gzip",
    buffer: validBuffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(5);

  await page.locator("#slabMode").selectOption("mip");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);

  await page.locator("#runButton").click();
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  await page.locator("#canvas").focus();
  await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("bone-free volume upload falls back cleanly to centered arch", async ({ page }) => {
  const dims = [32, 32, 16];
  const data = new Int16Array(dims[0] * dims[1] * dims[2]).fill(-1000);
  const affine = [
    1, 0, 0, -16,
    0, 1, 0, -16,
    0, 0, 1, -8,
    0, 0, 0, 1,
  ];
  const emptyNii = Buffer.from(encodeNiftiVolume({ dims, affine, data }));
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: "air-only.nii",
    mimeType: "application/octet-stream",
    buffer: emptyNii,
  });
  await expect(page.locator("#fileInfo")).toContainText("air-only.nii");
  await expect(page.locator("#fileInfo")).toContainText("centered arch");
  await expect(page.locator("#runButton")).toBeEnabled();
});
