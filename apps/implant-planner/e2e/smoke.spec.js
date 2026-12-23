import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// Browser smoke tests for Implant Site Planner against the production build (`vite preview`):
// workspace boot, shared app bar & About/Privacy/theme, COOP/COEP isolation,
// corrupt upload recovery & nd-files restoration, strict non-example landmark guard,
// example failure/retry, cancellation via footer ×, and stale output clearing.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = regressionFixtures('implant-planner');

let cachedPhantomBuffer = null;
async function getPhantomBuffer() {
  if (!cachedPhantomBuffer) {
    const built = await generateMandibleCbctPhantom();
    cachedPhantomBuffer = Buffer.from(built.niiGz);
  }
  return cachedPhantomBuffer;
}

test("app boots on workspace with Evaluate disabled and technical log collapsed", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#toothFdi option")).toHaveCount(32);
  await expect(page.locator("#toothFdi")).toHaveValue("46");
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
  await expect(page.locator("#technicalLog")).toContainText("Analysis");
  await expect(page.locator("#technicalLog")).toContainText("Technical");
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
  await expect(dialog).toContainText("AAOMR");
  await expect(dialog).toContainText("Greenstein");
  await expect(dialog).toContainText("Spray");
  await expect(dialog).toContainText("scanner RAS mm");
  await expect(dialog).toContainText("not calibrated Hounsfield Units");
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

test("non-example upload does not fabricate crest/canal landmarks and rejects until crest is placed", async ({ page }) => {
  const buf = await getPhantomBuffer();
  await page.goto("./");
  // Same bytes under a different user filename must NOT auto-apply reference landmarks.
  await page.locator("#imageInput").setInputFiles({
    name: "user-mandible-cbct.nii.gz",
    mimeType: "application/gzip",
    buffer: buf,
  });
  await expect(page.locator("#fileInfo")).toContainText("user-mandible-cbct.nii.gz");
  await expect(page.locator("#fileInfo")).toContainText("Place crest entry point");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");

  // Programmatic automation still enforces crest requirement even without the button guard.
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "user-mandible-cbct.nii.gz",
    mimeType: "application/gzip",
    buffer: buf,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", { parameters: {} });
  });
  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 15000 },
    )
    .toBe("failed");
  const snap = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(snap.error?.message || String(snap.error)).toContain("crest entry landmark is required");

  // Placing a crest point on the axial pane enables evaluation.
  const box = await page.locator("#canvas").boundingBox();
  expect(box).not.toBeNull();
  await page.locator("#clickMode").selectOption("crest");
  await page.mouse.click(box.x + box.width * 0.28, box.y + box.height * 0.42);
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("corrupt local upload reports error, preserves prior input, and restores nd-files", async ({ page }) => {
  const buf = await getPhantomBuffer();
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
    name: "synthetic-cbct-mandible.nii.gz",
    mimeType: "application/gzip",
    buffer: buf,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-mandible.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not a valid nifti file"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("NIfTI-1");
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-mandible.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();

  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    files: ["synthetic-cbct-mandible.nii.gz"],
    cancelPending: true,
  });
});

for (const failure of ["download", "corrupt volume"]) {
  test(`a failed ${failure} can retry the same example cleanly`, async ({ page }) => {
    const example = examples[0];
    const buf = await getPhantomBuffer();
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
        body: buf,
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

test("cancelling an active worker evaluation leaves no output and permits a complete retry", async ({ page }) => {
  const buf = await getPhantomBuffer();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: "synthetic-cbct-mandible.nii.gz",
    mimeType: "application/gzip",
    buffer: buf,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (message?.action === "evaluate" && !window.heldWorkerOnce) {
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
  await expect(page.locator("#statusText")).toHaveText(/^Plan ready · FDI #46 /);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);
});

test("editing implant parameters clears stale output and collapses outputSection", async ({ page }) => {
  const buf = await getPhantomBuffer();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: "synthetic-cbct-mandible.nii.gz",
    mimeType: "application/gzip",
    buffer: buf,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);

  await page.locator("#lengthMm").fill("12");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("changing toothFdi away from #46 clears #46 preset landmarks and prevents inheriting #46 coordinates", async ({ page }) => {
  const buf = await getPhantomBuffer();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: "synthetic-cbct-mandible.nii.gz",
    mimeType: "application/gzip",
    buffer: buf,
  });
  await expect(page.locator("#fileInfo")).toContainText("Reference #46 landmarks loaded");

  await page.locator("#toothFdi").selectOption("36");
  await expect(page.locator("#statusText")).toContainText("cleared #46 reference landmarks");
  await expect(page.locator("#runButton")).toBeDisabled();

  const box = await page.locator("#canvas").boundingBox();
  expect(box).not.toBeNull();
  await page.locator("#clickMode").selectOption("crest");
  await page.mouse.click(box.x + box.width * 0.28, box.y + box.height * 0.42);
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("bundled DentVoxel FDI 46 example clears preset landmarks on tooth change and restores them on Reset", async ({ page }) => {
  test.setTimeout(120000);
  const manifest = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(manifest[0].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await expect(page.locator("#fileInfo")).toContainText("Preset #46 landmarks loaded");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#toothFdi").selectOption("36");
  await expect(page.locator("#statusText")).toContainText("cleared #46 starter landmarks");
  await expect(page.locator("#runButton")).toBeDisabled();

  await page.locator("#resetLandmarksBtn").click();
  await expect(page.locator("#toothFdi")).toHaveValue("46");
  await expect(page.locator("#runButton")).toBeEnabled();
});
