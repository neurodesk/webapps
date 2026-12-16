import { installTestExample } from "../../../test-utils/upload-only.mjs";
// Browser smoke tests for PA Ceph against the production build (`vite preview`):
// workspace boot, shared app bar & About/Privacy/theme, COOP/COEP isolation,
// corrupt upload recovery & nd-files restoration, pre-read size guard,
// monotonic loadSeq superseding on rapid input change, example failure/retry/cancel,
// worker cancellation, and stale-output invalidation.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { syntheticPaCephPng } from "../test/offline.mjs";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = JSON.parse(
  readFileSync(new URL("../../../test/example-fixtures/pa-ceph.json", import.meta.url), "utf8"),
);

test("app boots on its workspace with analysis disabled, 19 PA landmarks, and technical log collapsed", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#msrMode")).toHaveValue("grummons-z-perp");
  await expect(page.locator("#viewerLeftIsPatientRight")).toBeChecked();
  await expect(page.locator("#activeLandmark option")).toHaveCount(19);
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
  await expect(page.locator("#canvas")).toHaveCSS("touch-action", "none");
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
  await expect(dialog).toContainText("Grummons");
  await expect(dialog).toContainText("Ricketts");
  await expect(dialog).toContainText("Z-plane");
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
  const valid = syntheticPaCephPng();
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
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pa-ceph.png");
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
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pa-ceph.png");
  await expect(page.locator("#runButton")).toBeEnabled();

  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    files: ["synthetic-pa-ceph.png"],
    cancelPending: true,
  });
});

test("oversized file is rejected before calling file.arrayBuffer()", async ({ page }) => {
  await page.goto("./");
  const arrayBufferCalled = await page.evaluate(async () => {
    let called = false;
    const fakeFile = new File(["x"], "huge.png", { type: "image/png" });
    Object.defineProperty(fakeFile, "size", { value: 100 * 1024 * 1024 });
    fakeFile.arrayBuffer = () => {
      called = true;
      return Promise.resolve(new ArrayBuffer(1));
    };
    const input = document.getElementById("imageInput");
    Object.defineProperty(input, "files", {
      value: [fakeFile],
      configurable: true,
    });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    return called;
  });
  expect(arrayBufferCalled).toBe(false);
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("exceeds maximum supported file size");
});

for (const failure of ["download", "corrupt image"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const sample = syntheticPaCephPng();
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
    await installTestExample(page, example);
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
      "data-example-state",
      "error",
    );
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();
    expect(await page.locator("#progress").evaluate((el) => el.hasAttribute("value"))).toBe(true);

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
  const sample = syntheticPaCephPng();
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
  await installTestExample(page, example);
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  const picker = page.getByRole("combobox", { name: "Input", exact: true });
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
});

test("monotonic loadSeq supersedes an in-flight slow load when a newer file is selected", async ({ page }) => {
  const sample = syntheticPaCephPng();
  await page.goto("./");

  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    window.holdFirst = true;
    File.prototype.arrayBuffer = function () {
      const file = this;
      if (window.holdFirst && file.name === "slow-first.png") {
        window.holdFirst = false;
        return new Promise((resolve, reject) => {
          window.finishSlowFirst = () => read.call(file).then(resolve, reject);
        });
      }
      return read.call(file);
    };
  });

  await page.locator("#imageInput").setInputFiles({
    name: "slow-first.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await page.waitForFunction(() => typeof window.finishSlowFirst === "function");

  // Trigger a second load while the first is still pending: monotonic loadSeq supersedes first!
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pa-ceph.png");

  // Completing the stale first read must NOT overwrite the newer committed file!
  await page.evaluate(() => window.finishSlowFirst());
  await page.waitForTimeout(100);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pa-ceph.png");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("cancelling an active worker analysis leaves no output and permits a complete retry", async ({ page }) => {
  const sample = syntheticPaCephPng();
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
  await expect(page.locator("#statusText")).toHaveText(/^PA analysis complete · Me /);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);
});
