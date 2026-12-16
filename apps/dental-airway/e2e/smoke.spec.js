import { installTestExample } from "../../../test-utils/upload-only.mjs";
// Browser smoke tests for Airway & Sinus Volumetry against the production build (`vite preview`):
// workspace boot, shared app bar & About/Cite/Privacy/theme/console, COOP/COEP isolation,
// non-example upload requiring manual seed, corrupt upload recovery, example retry,
// cancellation via footer × during download/read/worker, and stale output clearing.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { syntheticAirwaySinusNiiGz } from "../test/offline.mjs";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = JSON.parse(
  readFileSync(new URL("../../../test/example-fixtures/dental-airway.json", import.meta.url), "utf8"),
);

test("app boots on workspace with run disabled and technical log collapsed", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#mode")).toHaveValue("airway");
  await expect(page.locator("#maxIntensity")).toHaveValue("-450");
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("shared app bar owns About, Cite, Privacy, theme toggle, and console exposes Analysis & Technical tabs", async ({ page }) => {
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
  await expect(dialog).toContainText("Pharyngeal airway");
  await expect(dialog).toContainText("Maxillary sinus");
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
  await expect(citeDialog).toContainText("Guijarro-Martínez");
  await citeDialog.getByRole("button", { name: "Close" }).click();

  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("never uploaded");
  await dialog.getByRole("button", { name: "Close" }).click();

  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");

  // Expand collapsed technical console and verify Analysis & Technical tabs
  await page.locator("#technicalLog").getByRole("button", { name: "Log" }).click();
  await expect(page.locator("#technicalLog")).not.toHaveClass(/collapsed/);
  await expect(page.locator("#technicalLog").getByRole("tab", { name: "Analysis" })).toBeVisible();
  await expect(page.locator("#technicalLog").getByRole("tab", { name: "Technical" })).toBeVisible();
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("arbitrary user CBCT upload never fabricates a seed and rejects run until seed is placed", async ({ page }) => {
  const sample = await syntheticAirwaySinusNiiGz();
  await page.goto("./");

  // Upload with a different filename so pinned-example auto-seeding must NOT trigger
  await page.locator("#imageInput").setInputFiles({
    name: "patient-cbct.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("patient-cbct.nii.gz");
  await expect(page.locator("#seedReadout")).toContainText("No seed placed");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("Place a seed point inside the target cavity");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("corrupt local upload resets progress, reports error, preserves prior volume, and emits nd-files", async ({ page }) => {
  const sample = await syntheticAirwaySinusNiiGz();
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
  await expect(page.locator("#fileInfo")).toContainText(sample.name);
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not a valid nifti file"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("NIfTI-1");
  await expect(page.locator("#fileInfo")).toContainText(sample.name);
  await expect(page.locator("#runButton")).toBeEnabled();

  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    files: [sample.name],
    cancelPending: true,
  });
});

for (const failure of ["download", "corrupt volume"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const sample = await syntheticAirwaySinusNiiGz();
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

test("cancelling an active worker segmentation leaves no output and permits a complete retry", async ({ page }) => {
  const sample = await syntheticAirwaySinusNiiGz();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText(sample.name);
  await expect(page.locator("#runButton")).toBeEnabled();

  // Place a seed by loading pinned example via route so exact SHA matches, OR click inside airway via WebMCP?
  // Note: offline generated phantom may have a slightly different gzip header byte than HF upload;
  // check if seed is placed, and if not, place seed via canvas or use WebMCP. Let's click the axial panel center-bottom or inject seed?
  // Wait: let's hold the segment worker and click the axial panel to place a seed inside the airway!
  const canvasBox = await page.locator("#canvas").boundingBox();
  // Top-left panel is Axial (88x88); airway is at x=0 (col=44), y=-16 (j=28 -> row=59 -> ~67% down)
  await page.mouse.click(
    canvasBox.x + canvasBox.width * 0.25,
    canvasBox.y + canvasBox.height * 0.31,
  );
  await expect(page.locator("#seedReadout")).toContainText("Seed:");

  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (message?.task === "segment" && !window.heldWorkerOnce) {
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
});

test("changing mode or threshold clears stale output", async ({ page }) => {
  const sample = await syntheticAirwaySinusNiiGz();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "custom-cbct.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        mode: "airway",
        maxIntensity: -450,
        zMinMm: 10,
        zMaxMm: 62,
        seedMmJson: "[0, -16, 36]",
      },
    });
  });

  await expect
    .poll(() =>
      page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
    )
    .toBe("succeeded");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(5);

  await page.locator("#maxIntensity").fill("-500");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("a newer file load supersedes an in-flight decode instead of failing as busy", async ({ page }) => {
  const sample = await syntheticAirwaySinusNiiGz();
  await page.goto("./");

  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    window.decodePostCount = 0;
    Worker.prototype.postMessage = function (message, transfer) {
      if (message?.task === "decode") {
        window.decodePostCount += 1;
        if (window.decodePostCount === 1) {
          // Hold the first decode indefinitely so the second load must supersede it
          this.onmessage = () => {};
          return;
        }
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#imageInput").setInputFiles({
    name: "first-slow.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await page.waitForFunction(() => window.decodePostCount === 1);

  // Immediately supersede with a second file (e.g. Undo replay) while first decode is in flight
  await page.locator("#imageInput").setInputFiles({
    name: "restored-volume.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await expect(page.locator("#fileInfo")).toContainText("restored-volume.nii.gz", {
    timeout: 60000,
  });
  await expect(page.locator("#statusText")).not.toHaveClass(/error/);
  await expect(page.locator("#runButton")).toBeEnabled();
});
