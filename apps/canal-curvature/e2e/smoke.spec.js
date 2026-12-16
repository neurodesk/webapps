import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// Browser smoke tests against the production build (`vite preview`):
// workspace boot, shared app bar & About/Privacy/theme, COOP/COEP isolation,
// corrupt local upload recovery & Undo hygiene, example failure/retry,
// and cancellation via footer × during download, decode, and worker runs.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { syntheticCanalPng } from "../test/offline.mjs";

const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));
const examples = [...regressionFixtures('canal-curvature'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const cache = new Map();

async function pinnedExampleBytes(example) {
  const file = example.files[0];
  if (!cache.has(file.url)) {
    const response = await fetch(file.url);
    if (!response.ok) throw new Error(`${file.name}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== file.sha256) {
      throw new Error(`${file.name}: SHA-256 does not match examples.json`);
    }
    cache.set(file.url, bytes);
  }
  return cache.get(file.url);
}

test("app boots on its workspace with measurement disabled and technical log collapsed", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("shared app bar owns About, Privacy, disclaimer, and theme toggle", async ({ page }) => {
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
  await expect(dialog).toContainText("Schneider");
  await expect(dialog).toContainText("10–20°");
  await expect(dialog).toContainText("25–70°");
  await expect(dialog).toContainText("Weine");
  await expect(dialog).toContainText("Pruett");
  await expect(dialog).toContainText(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  await dialog.getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("corrupt local upload resets progress, reports error, preserves prior input, and restores nd-files", async ({ page }) => {
  const valid = syntheticCanalPng();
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
  await expect(page.locator("#fileInfo")).toContainText(valid.name);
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
  await expect(page.locator("#fileInfo")).toContainText(valid.name);
  await expect(page.locator("#runButton")).toBeEnabled();
  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({ files: [valid.name], cancelPending: true });
});

for (const failure of ["download", "corrupt image"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const bytes = await pinnedExampleBytes(example);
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
        body: bytes,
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
  const sample = syntheticCanalPng();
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
  const bytes = await pinnedExampleBytes(example);
  await page.context().route(example.files[0].url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      headers: { "access-control-allow-origin": "*" },
      body: bytes,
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
  const sample = syntheticCanalPng();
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
  await expect(page.locator("#statusText")).toHaveText(/^Measurement complete · Schneider /);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);
});

test("busy replacement upload restores committed file via nd-files and landmark edits are blocked while running", async ({ page }) => {
  const valid = syntheticCanalPng();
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
  await expect(page.locator("#fileInfo")).toContainText(valid.name);
  await expect(page.locator("#runButton")).toBeEnabled();

  const initialLocation = await page.locator("#location").textContent();

  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (!window.heldBusyWorker) {
        window.heldBusyWorker = true;
        const origOnMessage = this.onmessage;
        window.heldWorkerMessages = [];
        this.onmessage = (event) => {
          if (event.data?.type === "progress") {
            origOnMessage?.(event);
          } else {
            window.heldWorkerMessages.push(event);
            window.releaseBusyWorker = () => {
              for (const queued of window.heldWorkerMessages) origOnMessage?.(queued);
            };
          }
        };
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#runButton").click();
  await page.waitForFunction(() => typeof window.releaseBusyWorker === "function");
  await expect(page.locator("#canvas")).toHaveAttribute("aria-busy", "true");

  // Attempt keyboard nudge and canvas click while running -> landmarks must stay unchanged
  await page.locator("#canvas").focus();
  await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#canvas").click({ position: { x: 100, y: 100 }, force: true });
  expect(await page.locator("#location").textContent()).toBe(initialLocation);

  // Dispatch a replacement file change event while busy (simulating Undo/drop race)
  await page.evaluate(() => {
    const input = document.getElementById("imageInput");
    const dt = new DataTransfer();
    dt.items.add(new File(["other"], "rejected-while-busy.png", { type: "image/png" }));
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("Wait for the current operation to finish");
  await expect(page.locator("#fileInfo")).toContainText(valid.name);
  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({ files: [valid.name], cancelPending: true });

  // Release the held worker and verify measurement finishes cleanly
  await page.evaluate(() => window.releaseBusyWorker());
  await expect(page.locator("#statusText")).toHaveText(/^Measurement complete · Schneider /);
  await expect(page.locator("#canvas")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);
});
