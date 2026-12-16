import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// Browser smoke tests against the production build (`vite preview`):
// workspace boot, shared app bar & About/Privacy/theme, COOP/COEP isolation,
// corrupt local upload recovery & Undo hygiene, example failure/retry,
// and cancellation via footer × during download, decode, and worker runs.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { syntheticPeriapicalPng } from "../test/offline.mjs";

const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));
const examples = [...regressionFixtures('bone-level'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];

test("app boots on its workspace with measurement disabled and default tooth FDI 46", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#notation")).toHaveValue("fdi");
  await expect(page.locator("#toothFdi")).toHaveValue("46");
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("shared app bar owns information actions, scientific references, disclaimer, and theme", async ({ page }) => {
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
  await expect(dialog).toContainText("Schei");
  await expect(dialog).toContainText("Tonetti et al. 2018");
  await expect(dialog).toContainText("CEJ-to-crest numerator only");
  await expect(dialog).toContainText("Research and educational tool only; not a medical device or clinical diagnosis.");
  await dialog.getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("corrupt local upload resets progress, reports error, preserves prior input, and restores nd-files", async ({ page }) => {
  const valid = syntheticPeriapicalPng();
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
  await expect(page.locator("#fileInfo")).toContainText("synthetic-periapical-molar.png");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.dcm",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not a valid radiograph"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("Unsupported dental radiograph format");
  const progressState = await page.locator("#progress").evaluate((el) => ({
    hasValue: el.hasAttribute("value"),
    value: el.value,
  }));
  expect(progressState).toEqual({ hasValue: true, value: 0 });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-periapical-molar.png");
  await expect(page.locator("#runButton")).toBeEnabled();
  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({ files: ["synthetic-periapical-molar.png"], cancelPending: true });
});

for (const failure of ["download", "corrupt image"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const sample = syntheticPeriapicalPng();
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
    expect(await page.locator("#progress").evaluate((el) => el.hasAttribute("value"))).toBe(true);

    await addRegressionFixture(page, example);
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(attempts).toBe(2);
  });
}

test("example download disables Run from the start and can be cancelled via footer cancel button", async ({ page }) => {
  const example = examples[0];
  const sample = syntheticPeriapicalPng();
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

  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(await page.locator("#progress").evaluate((el) => el.hasAttribute("value"))).toBe(true);
});

test("cancelling during image reading prevents a late commit and permits retry", async ({ page }) => {
  const example = examples[0];
  const sample = syntheticPeriapicalPng();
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

test("cancelling an active worker measurement leaves no output and permits a complete retry", async ({ page }) => {
  const sample = syntheticPeriapicalPng();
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
  await expect(page.locator("#statusText")).toContainText("Measurement complete · Tooth 46 · M 25.0% · D 40.0%");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);
});

test("busy replacement load during active run restores committed file via nd-files and blocks landmark nudging", async ({ page }) => {
  const sample = syntheticPeriapicalPng();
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
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (!window.releaseBusyWorker) {
        const origOnMessage = this.onmessage;
        let heldResult = null;
        this.onmessage = (event) => {
          if (event.data?.type === "result") {
            heldResult = event;
          } else {
            origOnMessage?.(event);
          }
        };
        window.releaseBusyWorker = () => {
          if (heldResult) origOnMessage?.(heldResult);
        };
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#runButton").click();
  await page.waitForFunction(() => typeof window.releaseBusyWorker === "function");
  await expect(page.locator("#cancelButton")).toBeVisible();

  // Attempt keyboard nudging while running — must be ignored so landmarks stay frozen.
  await page.locator("#canvas").focus();
  await page.keyboard.press("Shift+ArrowDown");

  // Simulate a replacement drop/change while busy (page drop bypasses disabled input by dispatching change).
  await page.evaluate(() => {
    const inputEl = document.getElementById("imageInput");
    const dt = new DataTransfer();
    dt.items.add(new File(["replacement"], "replacement.png", { type: "image/png" }));
    inputEl.files = dt.files;
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("Wait for the current operation");
  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({ files: ["synthetic-periapical-molar.png"], cancelPending: true });

  // Release the running worker and verify the original un-nudged 25.0% / 40.0% snapshot completed cleanly.
  await page.evaluate(() => window.releaseBusyWorker());
  await expect(page.locator("#statusText")).toContainText("Measurement complete · Tooth 46 · M 25.0% · D 40.0%");
});
