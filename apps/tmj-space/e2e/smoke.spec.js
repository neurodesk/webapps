import { installTestExample } from "../../../test-utils/upload-only.mjs";
// Browser smoke tests for TMJ Joint Space against the production build (`vite preview`):
// workspace boot, shared app bar (About/Cite/Privacy/theme), console channels,
// COOP/COEP isolation, corrupt upload recovery, non-example center guard,
// example failure/retry, and cancellation via footer ×.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { syntheticTmjNiftiGz } from "../test/offline.mjs";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = JSON.parse(
  readFileSync(new URL("../../../test/example-fixtures/tmj-space.json", import.meta.url), "utf8"),
);

test("app boots on workspace with Measure disabled and collapsed console with Analysis & Technical tabs", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#runButton")).toHaveText("Measure Joint Spaces");
  await expect(page.locator("#side")).toHaveValue("bilateral");
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);

  // Expand console and verify Analysis and Technical channel tabs
  await page.locator("#technicalLog [data-disclosure-toggle]").click();
  await expect(page.locator("#technicalLog")).not.toHaveClass(/collapsed/);
  await expect(page.locator("#technicalLog").getByRole("tab", { name: "Analysis" })).toBeVisible();
  await expect(page.locator("#technicalLog").getByRole("tab", { name: "Technical" })).toBeVisible();
});

test("shared app bar owns About, Cite, Privacy, and theme toggle", async ({ page }) => {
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
  await expect(dialog).toContainText("Ikeda & Kawamura (2009, 2011)");
  await expect(dialog).toContainText("Pullinger & Hollender (1986)");
  await expect(dialog).toContainText(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  await dialog.getByRole("button", { name: "Close" }).click();

  await bar.getByRole("button", { name: "Cite", exact: true }).click();
  const citeDialog = page.getByRole("dialog");
  await expect(citeDialog).toBeVisible();
  await expect(
    citeDialog.getByRole("heading", { name: `Cite ${automation.title}`, exact: true }),
  ).toBeVisible();
  await expect(citeDialog).toContainText("Ikeda");
  await expect(citeDialog).toContainText("Pullinger");
  await citeDialog.getByRole("button", { name: "Close" }).click();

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

test("non-example upload does not fabricate condyle centers and rejects measurement until placed", async ({ page }) => {
  const sample = await syntheticTmjNiftiGz();
  await page.goto("./");

  // Upload the exact same bytes under a different filename -> must NOT auto-apply phantom centers
  await page.locator("#imageInput").setInputFiles({
    name: "patient-cbct.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("patient-cbct.nii.gz");
  await expect(page.locator("#statusText")).toContainText("place condyle center on Axial slice");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("Right condyle center is not set");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("corrupt local upload resets progress, preserves prior volume, and emits nd-files cancelPending", async ({ page }) => {
  const valid = await syntheticTmjNiftiGz();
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
    name: "corrupt.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not a valid nifti file"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#fileInfo")).toContainText(valid.name);
  await expect(page.locator("#runButton")).toBeEnabled();

  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    files: [valid.name],
    cancelPending: true,
  });
});

for (const failure of ["download", "corrupt nifti"]) {
  test(`a failed ${failure} example load can retry and resets progress`, async ({ page }) => {
    const example = examples[0];
    const sample = await syntheticTmjNiftiGz();
    let attempts = 0;
    await page.context().route(example.files[0].url, (route) => {
      attempts++;
      if (attempts === 1) {
        return route.fulfill(
          failure === "download"
            ? { status: 503, body: "" }
            : { status: 200, contentType: "application/gzip", body: "corrupt nifti bytes" },
        );
      }
      return route.fulfill({
        status: 200,
        contentType: "application/gzip",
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

    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
      "data-example-state",
      "ready",
    );
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(attempts).toBe(2);
  });
}

test("cancelling an active worker measurement leaves no output and permits retry", async ({ page }) => {
  const sample = await syntheticTmjNiftiGz();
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
      if (message?.action === "measure" && !window.heldMeasureOnce) {
        window.heldMeasureOnce = true;
        const origOnMessage = this.onmessage;
        this.onmessage = (event) => {
          if (event.data?.type === "progress") origOnMessage?.(event);
        };
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#runButton").click();
  await page.waitForFunction(() => window.heldMeasureOnce === true);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Measured · R AJS /);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);
});

test("a newer file load (Undo replay) supersedes an in-flight decode instead of rejecting as busy", async ({ page }) => {
  const sample = await syntheticTmjNiftiGz();
  await page.goto("./");

  // Hold the very first decode worker response to simulate a slow in-flight load
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (message?.action === "decode" && !window.heldFirstDecode) {
        window.heldFirstDecode = true;
        const origOnMessage = this.onmessage;
        this.onmessage = (event) => {
          if (event.data?.type === "progress") origOnMessage?.(event);
        };
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#imageInput").setInputFiles({
    name: "slow-first.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await page.waitForFunction(() => window.heldFirstDecode === true);

  // Immediately replay a replacement load (as Undo does) while the first decode is still in flight
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await expect(page.locator("#fileInfo")).toContainText(sample.name);
  await expect(page.locator("#statusText")).not.toHaveClass(/error/);
  await expect(page.locator("#runButton")).toBeEnabled();
});
