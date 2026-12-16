import { installTestExample } from "../../../test-utils/upload-only.mjs";
// Browser smoke tests for Mandibular Canal Tracer against the production build:
// workspace boot, shared app bar (About/Cite/Privacy/theme), console tabs,
// COOP/COEP isolation, verified-phantom-only seed auto-application, corrupt upload
// recovery & nd-files restoration, example failure/retry, cancellation via footer ×,
// and stale output clearing on parameter/seed edits.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { syntheticMandibleNifti } from "../test/offline.mjs";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = JSON.parse(
  readFileSync(new URL("../../../test/example-fixtures/canal-tracer.json", import.meta.url), "utf8"),
);

test("app boots on workspace with Trace Canal disabled and technical log collapsed", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#runButton")).toHaveText("Trace Canal");
  await expect(page.locator("#side")).toHaveValue("right");
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
  await expect(
    page.locator("#technicalLog").getByRole("tab", { name: "Analysis", exact: true }),
  ).toBeVisible();
  await expect(
    page.locator("#technicalLog").getByRole("tab", { name: "Technical", exact: true }),
  ).toBeVisible();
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
  await expect(dialog).toContainText("inferior alveolar nerve canal");
  await expect(dialog).toContainText(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  await dialog.getByRole("button", { name: "Close" }).click();

  await bar.getByRole("button", { name: "Cite", exact: true }).click();
  const citeDialog = page.locator('.nd-app-dialog[data-dialog="cite"]');
  await expect(citeDialog).toBeVisible();
  await expect(citeDialog).toContainText("Greenstein");
  await expect(citeDialog).toContainText("Angelopoulos");
  await citeDialog.getByRole("button", { name: /^(Close|×)$/ }).click();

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

test("non-phantom CBCT upload does NOT fabricate seeds and requires user seed placement", async ({ page }) => {
  const sample = await syntheticMandibleNifti();
  await page.goto("./");

  // Upload the exact same bytes under a different filename -> must NOT auto-apply seeds.
  await page.locator("#imageInput").setInputFiles({
    name: "patient-cbct-mandible.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await expect(page.locator("#fileInfo")).toContainText("patient-cbct-mandible.nii.gz");
  await expect(page.locator("#seedSummary")).toContainText("MF: not placed");
  await expect(page.locator("#seedSummary")).toContainText("MnF: not placed");
  await expect(page.locator("#runButton")).toBeDisabled();

  // Place Mandibular Foramen (start) and Mental Foramen (end) by clicking Axial panel.
  const canvas = page.locator("#mprCanvas");
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box.x + box.width * 0.14, box.y + box.height * 0.45);
  await expect(page.locator("#seedSummary")).not.toContainText("MF: not placed");
  await expect(page.locator("#runButton")).toBeDisabled();

  await page.mouse.click(box.x + box.width * 0.22, box.y + box.height * 0.65);
  await expect(page.locator("#seedSummary")).not.toContainText("MnF: not placed");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Switching mandibular side on a non-phantom scan must clear opposite-side seeds and disable Run.
  await page.locator("#side").selectOption("left");
  await expect(page.locator("#seedSummary")).toContainText("MF: not placed");
  await expect(page.locator("#seedSummary")).toContainText("MnF: not placed");
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("corrupt local upload resets progress, reports error, preserves prior input, and restores nd-files", async ({ page }) => {
  const valid = await syntheticMandibleNifti();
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
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-mandible.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not a valid nifti volume"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  const progressState = await page.locator("#progress").evaluate((el) => ({
    hasValue: el.hasAttribute("value"),
    value: el.value,
  }));
  expect(progressState).toEqual({ hasValue: true, value: 0 });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-mandible.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();

  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    files: ["synthetic-cbct-mandible.nii.gz"],
    cancelPending: true,
  });
});

for (const failure of ["download", "corrupt volume"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const sample = await syntheticMandibleNifti();
    let attempts = 0;
    await page.context().route(example.files[0].url, (route) => {
      attempts++;
      if (attempts === 1) {
        return route.fulfill(
          failure === "download"
            ? { status: 503, body: "" }
            : { status: 200, contentType: "application/octet-stream", body: "corrupt nifti bytes" },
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

test("cancelling an active worker trace via footer × leaves no output and permits retry", async ({ page }) => {
  const sample = await syntheticMandibleNifti();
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
      if (message?.action === "trace" && !window.heldTraceWorkerOnce) {
        window.heldTraceWorkerOnce = true;
        const origOnMessage = this.onmessage;
        this.onmessage = (event) => {
          if (event.data?.type === "progress") origOnMessage?.(event);
        };
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#runButton").click();
  await page.waitForFunction(() => window.heldTraceWorkerOnce === true);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Canal traced \(right\)/);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(5);
});

test("superseding #imageInput change while loading aborts in-flight load and commits new scan (Undo safe)", async ({ page }) => {
  const valid = await syntheticMandibleNifti();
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
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-mandible.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();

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
    mimeType: valid.mimeType,
    buffer: valid.buffer,
  });
  await page.waitForFunction(() => typeof window.finishHeldRead === "function");

  // Simulate Shell Undo restoring the previous valid scan while slow-replacement is still in flight.
  await page.locator("#imageInput").setInputFiles({
    name: valid.name,
    mimeType: valid.mimeType,
    buffer: valid.buffer,
  });

  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-mandible.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect
    .poll(() => page.evaluate(() => window.recordedNdFiles.at(-1)))
    .toEqual({
      files: ["synthetic-cbct-mandible.nii.gz"],
      cancelPending: false,
    });

  // When the superseded slow-replacement read later finishes, it must NOT clobber the committed scan.
  await page.evaluate(() => window.finishHeldRead());
  await page.waitForTimeout(150);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-mandible.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#statusText")).not.toHaveClass(/error/);
});

test("changing side or target CBCT grey value clears stale output and collapses outputSection", async ({ page }) => {
  const sample = await syntheticMandibleNifti();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(5);

  await page.locator("#side").selectOption("left");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Canal traced \(left\)/);
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  await page.locator("#advancedSettings > summary").click();
  await page.locator("#targetIntensity").fill("-180");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});
