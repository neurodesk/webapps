// Browser tests against `vite preview` of the production build: the shared shell, input
// refusals, the example's failure, retry and cancellation paths. workflow.spec.js runs StarDist.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { encode as encodePng } from "fast-png";
import examples from "../examples.json" with { type: "json" };

const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));
const [example] = examples;
const [exampleFile] = example.files;

test("app boots into the workspace with the example offered", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  const options = await page.locator("select[data-neurodesk-example] option").evaluateAll((items) => items.map((item) => item.value).filter(Boolean));
  expect(options).toEqual(examples.map((item) => item.id));
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  const dialog = page.locator("#infoDialog");
  await expect(dialog.getByRole("heading", { name: `About ${automation.title}`, exact: true })).toBeVisible();
  await expect(dialog).toContainText("2D_versatile_fluo");
  await dialog.getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("a file that is not a 2D image is refused, and the run stays unavailable", async ({ page }) => {
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({ name: "scan.nii", mimeType: "application/octet-stream", buffer: Buffer.alloc(400, 1) });
  await expect(page.locator("#statusText")).toHaveText("scan.nii is not a TIFF, OME-TIFF or PNG image.");
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("a threshold outside 0.01-0.99 is refused at its field", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 90000 });
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#probThresh").fill("1.5");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("The probability threshold must be between 0.01 and 0.99.");
  await expect(page.locator("#advancedSettings")).toHaveAttribute("open", "");
  await page.locator("#resetSettings").click();
  await expect(page.locator("#probThresh")).toHaveValue("0.479071463157368");
  await page.locator("#model").selectOption("2D_versatile_he");
  await expect(page.locator("#probThresh")).toHaveValue("0.6924782541382084");
  await page.locator("#model").selectOption("3D_demo");
  await expect(page.locator("#probThresh")).toHaveValue("0.7079326182611463");
});

for (const failure of ["download", "unreadable image"]) {
  test(`a failed ${failure} can retry the same example`, async ({ page }) => {
    test.setTimeout(120000);
    let attempts = 0;
    await page.route(exampleFile.url, async (route) => {
      attempts++;
      if (attempts === 1) return route.fulfill({ status: failure === "download" ? 503 : 200, body: failure === "download" ? "" : "not an image" });
      return route.fulfill({ response: await route.fetch() });
    });
    await page.goto("./");
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 60000 });
    await expect(page.locator("#runButton")).toBeDisabled();
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 90000 });
    await expect(page.locator("#fileInfo")).toHaveText(`${exampleFile.name} · 512 × 512 · TIFF`);
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(attempts).toBe(2);
  });
}

test("cancelling the example download leaves no input and permits a retry", async ({ page }) => {
  test.setTimeout(120000);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let attempts = 0;
  await page.route(exampleFile.url, async (route) => {
    attempts++;
    if (attempts === 1) {
      await held;
      return route.abort('aborted');
    }
    return route.continue();
  });
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  release();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 90000 });
});

test("contrast Auto ignores hot-pixel outliers on 16-bit microscopy while Reset restores header bounds", async ({ page }) => {
  const data = new Uint16Array(32 * 32);
  for (let i = 0; i < data.length - 1; i++) data[i] = 100 + (i % 100);
  data[data.length - 1] = 65535;
  const png = Buffer.from(encodePng({ width: 32, height: 32, data, depth: 16, channels: 1 }));

  await page.goto("./");
  const toolbar = page.locator("#viewer nd-viewer-toolbar");
  const row = page.locator("#viewer nd-contrast-control");
  await expect(toolbar).toHaveAttribute("data-contrast", "inline");
  await expect(row).toBeHidden();
  await page.locator("#imageInput").setInputFiles({ name: "hotpixel.png", mimeType: "image/png", buffer: png });
  await expect(row).toBeVisible({ timeout: 30000 });
  const first = row.locator("[data-role=\"first\"]");
  const second = row.locator("[data-role=\"second\"]");
  const track = row.locator(".nd-contrast-track-area");
  expect(Number(await second.inputValue())).toBe(65535);

  // Wait for background refinement to produce the outlier-safe robust range before clicking the slider
  await expect.poll(() => row.evaluate((el) => el.adapter?.getTargets?.({ sample: false })?.[0]?.robustMax)).toBeLessThan(300);

  // On open, the slider domain must stay robust (not flattened to 65535): clicking 60% along track sets Max inside signal range
  const trackBox = await track.boundingBox();
  expect(trackBox).toBeTruthy();
  await page.mouse.click(trackBox.x + trackBox.width * 0.6, trackBox.y + trackBox.height / 2);
  const afterOpenSlider = Number(await second.inputValue());
  expect(afterOpenSlider).toBeGreaterThan(100);
  expect(afterOpenSlider).toBeLessThan(300);

  await row.getByRole("button", { name: "Auto", exact: true }).click();
  const autoMin = Number(await first.inputValue());
  const autoMax = Number(await second.inputValue());
  expect(autoMin).toBeGreaterThanOrEqual(100);
  expect(autoMin).toBeLessThanOrEqual(105);
  expect(autoMax).toBeGreaterThanOrEqual(194);
  expect(autoMax).toBeLessThanOrEqual(200);
  await expect.poll(() => row.evaluate((el) => {
    const t = el.adapter?.getTargets?.()[0];
    return t ? [t.min >= 100 && t.min <= 105, t.max >= 194 && t.max <= 200] : null;
  })).toEqual([true, true]);

  await row.getByRole("button", { name: "Reset", exact: true }).click();
  expect(Number(await second.inputValue())).toBe(65535);
  await expect.poll(() => row.evaluate((el) => el.adapter?.getTargets?.()[0]?.max)).toBe(65535);

  // After Reset, the slider domain must STILL stay robust (not re-flattened to 65535)
  await page.mouse.click(trackBox.x + trackBox.width * 0.6, trackBox.y + trackBox.height / 2);
  const afterResetSlider = Number(await second.inputValue());
  expect(afterResetSlider).toBeGreaterThan(100);
  expect(afterResetSlider).toBeLessThan(300);

  await row.getByRole("button", { name: "Reset", exact: true }).click();
  expect(Number(await second.inputValue())).toBe(65535);
});
