import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// Browser smoke tests for Ceph Tracer against the production build (`vite preview`):
// workspace boot, shared app bar & About/Privacy/theme, COOP/COEP isolation,
// corrupt local upload recovery & nd-files restoration, example failure/retry,
// and cancellation via footer × during download, read, and Web Worker execution.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { syntheticCephPng } from "../test/offline.mjs";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = [...regressionFixtures('ceph-tracer'), ...JSON.parse(
  readFileSync(new URL("../examples.json", import.meta.url), "utf8"),
)];

test("app boots on its workspace with analysis disabled and technical log collapsed", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#preset")).toHaveValue("all");
  await expect(page.locator("#activeLandmark option")).toHaveCount(21);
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
  await expect(dialog).toContainText("Steiner");
  await expect(dialog).toContainText("McNamara");
  await expect(dialog).toContainText("Co–A");
  await expect(dialog).toContainText("N–S–Ar");
  await expect(dialog).toContainText("Jacobson");
  await expect(dialog).toContainText("pooled approximations");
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

test("corrupt local upload resets progress, reports error, preserves prior input, and restores nd-files", async ({ page }) => {
  const valid = syntheticCephPng();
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
  await expect(page.locator("#fileInfo")).toContainText("synthetic-lateral-ceph-t1.png");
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
  await expect(page.locator("#fileInfo")).toContainText("synthetic-lateral-ceph-t1.png");
  await expect(page.locator("#runButton")).toBeEnabled();

  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    files: ["synthetic-lateral-ceph-t1.png"],
    cancelPending: true,
  });
});

for (const failure of ["download", "corrupt image"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const sample = syntheticCephPng();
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

test("example download disables Run and can be cancelled via footer cancel button", async ({ page }) => {
  const example = examples[0];
  const sample = syntheticCephPng();
  let releaseDownload;
  const downloadHeld = new Promise((resolve) => {
    releaseDownload = resolve;
  });
  let routeStarted;
  const startedPromise = new Promise((resolve) => {
    routeStarted = resolve;
  });

  await page.context().route(example.files[0].url, async (route) => {
    routeStarted();
    await downloadHeld;
    await route.abort("aborted").catch(() => {});
  });

  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await startedPromise;

  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  releaseDownload();

  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
    "data-example-state",
    "cancelled",
  );
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(await page.locator("#progress").evaluate((el) => el.hasAttribute("value"))).toBe(true);
});

test("cancelling during radiograph reading prevents a late commit and permits retry", async ({ page }) => {
  const example = examples[0];
  const sample = syntheticCephPng();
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
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
    "data-example-state",
    "cancelled",
  );
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();

  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
    "data-example-state",
    "ready",
  );
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("cancelling an active worker analysis leaves no output and permits a complete retry", async ({ page }) => {
  const sample = syntheticCephPng();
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
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · SNA /);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);
});

test("rejected replacement load while loading is busy emits nd-files cancelPending and preserves committed file", async ({ page }) => {
  const valid = syntheticCephPng();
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
  await expect(page.locator("#fileInfo")).toContainText("synthetic-lateral-ceph-t1.png");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Hold the next local file read so `loading` stays busy.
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

  // Start a held replacement load (this sets `loading`).
  await page.locator("#imageInput").setInputFiles({
    name: "slow-replacement.png",
    mimeType: valid.mimeType,
    buffer: valid.buffer,
  });
  await page.waitForFunction(() => typeof window.finishHeldRead === "function");

  // Trigger a second replacement load while `loading` is busy.
  await page.evaluate(() => {
    const input = document.getElementById("imageInput");
    const dt = new DataTransfer();
    dt.items.add(new File(["busy-drop"], "busy-drop.png", { type: "image/png" }));
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

  await expect(page.locator("#statusText")).toContainText("Wait for the current operation");
  await expect
    .poll(() => page.evaluate(() => window.recordedNdFiles.at(-1)))
    .toEqual({
      files: ["synthetic-lateral-ceph-t1.png"],
      cancelPending: true,
    });

  // Cancel the held load and confirm prior committed file stays intact.
  await page.locator("#cancelButton").click();
  await page.evaluate(() => window.finishHeldRead());
  await expect(page.locator("#fileInfo")).toContainText("synthetic-lateral-ceph-t1.png");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("changing preset, calibration, or landmarks clears stale output and locks landmark edits while running", async ({ page }) => {
  const sample = syntheticCephPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);

  // Changing preset clears stale results and collapses outputSection.
  await page.locator("#preset").selectOption("jarabak");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);

  // Re-run, then edit calibration scale and verify stale output clears.
  await page.locator("#runButton").click();
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#pixelsPerMm").fill("2.5");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);

  // Hold the worker mid-run and confirm landmark nudges are ignored while running.
  await page.locator("#pixelsPerMm").fill("2");
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (!window.heldWorkerForLock) {
        window.heldWorkerForLock = true;
        const origOnMessage = this.onmessage;
        this.onmessage = (event) => {
          if (event.data?.type === "result") {
            window.releaseLockedWorker = () => origOnMessage?.(event);
            return;
          }
          origOnMessage?.(event);
        };
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#activeLandmark").selectOption("B");
  await page.locator("#runButton").click();
  await page.waitForFunction(() => typeof window.releaseLockedWorker === "function");

  await page.locator("#canvas").focus();
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Shift+ArrowLeft");

  await page.evaluate(() => window.releaseLockedWorker());
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);

  // Once idle, nudging a landmark clears stale results and collapses outputSection.
  await page.locator("#canvas").focus();
  await page.keyboard.press("Shift+ArrowLeft");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});
