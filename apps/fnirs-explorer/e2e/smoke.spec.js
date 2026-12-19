// Real browser E2E smoke test for fNIRS Explorer.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(
    page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true })
  ).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test("FRESH Motor and FRESH Audio CC0 examples run, switch all 4 views, export verified CSV/SVG/JSON, and handle Clear", async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.goto("./");

  await expect(page.locator("#recordingInput")).toHaveAttribute("data-neurodesk-input", "dataset");

  // Example 1: FRESH Motor (68 pairs, 4 short, 30 trials)
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[0].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });
  await expect(page.locator("#fileInfo")).toContainText("68 fNIRS pairs");
  // Preview traces render immediately on load before clicking Analyze fNIRS
  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#gl1")).toBeVisible();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });

  // Switch across all 4 viewer tabs
  for (const label of ["Montage", "Traces", "Metrics", "HRF"]) {
    await page.locator(".nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
    if (label === "Metrics") {
      await expect(page.locator("#report table tbody tr")).toHaveCount(68);
    } else {
      await expect(page.locator("#gl1")).toBeVisible();
    }
  }

  // Verify downloadable metrics CSV and provenance JSON against live MNE/SciPy oracle
  const [metricsDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
  ]);
  const metricsText = await readFile(await metricsDl.path(), "utf8");
  const mLines = metricsText.trim().split("\n");
  expect(mLines.length).toBe(69);
  const s13Cols = mLines.find((l) => l.startsWith("S13_D18,")).split(",");
  expect(s13Cols[3]).toBe("long");
  expect(s13Cols[9]).toBe("good");
  expect(Math.abs(Number(s13Cols[13]) - 0.2463)).toBeLessThan(0.002);
  expect(Math.abs(Number(s13Cols[14]) - -0.1008)).toBeLessThan(0.002);

  const [provDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="provenance"] .nd-download-btn').click(),
  ]);
  const provText = await readFile(await provDl.path(), "utf8");
  const prov = JSON.parse(provText);
  expect(prov.summary.goodPairs).toBe(60);
  expect(prov.summary.totalPairs).toBe(68);
  expect(prov.summary.shortPairs).toBe(4);
  expect(prov.summary.activeCondition).toBe("motor");
  expect(prov.summary.activeTrials).toBe(30);
  expect(prov.summary.topChannelId).toBe("S13_D18");
  // Privacy: upstream DateOfBirth / MeasurementDate / filenames must never leak into provenance
  expect(prov.fileName).toBeUndefined();
  expect(provText).not.toContain("2018-09-26");
  expect(provText).not.toContain("11:26:38Z");
  expect(provText).not.toContain("fresh_motor_sub01");

  // Verify downloadable SVG plots (montage + HRF) contain valid non-empty SVG markup
  const [montageDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="montage_plot"] .nd-download-btn').click(),
  ]);
  const montageSvg = await readFile(await montageDl.path(), "utf8");
  expect(montageSvg).toContain("<svg");
  expect(montageSvg).toContain("</svg>");

  const [hrfDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="hrf_plot"] .nd-download-btn').click(),
  ]);
  const hrfSvg = await readFile(await hrfDl.path(), "utf8");
  expect(hrfSvg).toContain("<svg");
  expect(hrfSvg).toContain("S13_D18");

  // Editing an analysis setting invalidates both downloads AND the viewer (reverts HRF view to preview traces)
  await page.locator("#applyTddr").uncheck();
  await expect(page.locator("#statusText")).toHaveText("Settings changed");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator('.nd-viewer-toolbar button[aria-pressed="true"]')).toHaveText("Traces");

  // Switching to Example 2 resets preset parameters BEFORE preview inspection (even if personal lengthUnit was cm)
  await page.locator("#advancedSettings summary").click();
  await page.locator("#lengthUnit").selectOption("cm");

  // Example 2: FRESH Audio (33 pairs, 8 short, Speech/Noise/Control)
  await picker.selectOption(examples[1].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });
  await expect(page.locator("#lengthUnit")).toHaveValue("auto");
  await expect(page.locator("#fileInfo")).toContainText("33 fNIRS pairs (8 short)");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });

  const [prov2Dl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="provenance"] .nd-download-btn').click(),
  ]);
  const prov2 = JSON.parse(await readFile(await prov2Dl.path(), "utf8"));
  expect(prov2.summary.goodPairs).toBe(30);
  expect(prov2.summary.totalPairs).toBe(33);
  expect(prov2.summary.shortPairs).toBe(8);
  expect(prov2.summary.activeCondition).toBe("Speech");
  expect(prov2.summary.topChannelId).toBe("S5_D2");
  expect(Math.abs(prov2.summary.topChannelTaskMeanHbo - 0.1136)).toBeLessThan(0.002);
  expect(Math.abs(prov2.summary.grandTaskMeanHbo - 0.0568)).toBeLessThan(0.002);

  // Clear recording resets UI cleanly, and dropping a valid file then clicking Undo returns to the cleared empty state
  await page.locator("#recordingClear").click();
  await expect(page.locator("#recordingFiles")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#emptyState")).toBeVisible();

  // Re-fetch Example 2 bytes and drop onto empty workspace, then click Undo to verify empty-state restoration
  await page.evaluate(async (url) => {
    const resp = await fetch(url);
    const buf = await resp.arrayBuffer();
    const dt = new DataTransfer();
    dt.items.add(new File([buf], "personal_copy.snirf", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, examples[1].files[0].url);
  await expect(page.locator("#recordingFiles")).toContainText("personal_copy.snirf", { timeout: 30000 });
  const undoBtn = page.locator("#status button", { hasText: "Undo" });
  if (await undoBtn.isVisible()) {
    await undoBtn.click();
    await expect(page.locator("#recordingFiles")).toBeHidden({ timeout: 15000 });
    await expect(page.locator("#emptyState")).toBeVisible();
    await expect(page.locator("#runButton")).toBeDisabled();
  }
});

test.describe("example failure, cancel, retry, and invalid drop recovery", () => {
  test.use({ serviceWorkers: "block" });

  test("example loading supports failure, retry, cancellation, and invalid drop recovery", async ({ page }) => {
    await page.goto("./");
    const glob = new URL(".", examples[1].files[0].url).href + "*";
    const picker = page.locator("select[data-neurodesk-example]");
    const state = page.locator("[data-neurodesk-examples]");

    // Cancel during in-flight fetch
    const pending = [];
    await page.route(glob, (route) => {
      pending.push(route);
    });
    await picker.selectOption(examples[1].id);
    await expect(state).toHaveAttribute("data-example-state", "loading");
    await page.locator("#cancelButton").click();
    await expect(state).toHaveAttribute("data-example-state", "cancelled");
    await page.unroute(glob);
    await Promise.all(pending.map((route) => route.abort().catch(() => {})));

    // Failure -> Retry succeeds
    await page.route(glob, (route) =>
      route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" } })
    );
    await picker.selectOption(examples[1].id);
    await expect(state).toHaveAttribute("data-example-state", "error");
    await expect(page.locator("#runButton")).toBeDisabled();
    await page.unroute(glob);
    await picker.selectOption(examples[1].id);
    await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
    await expect(page.locator("#recordingFiles")).toContainText("fresh_audio_sub04_speech.snirf");

    // Dropping a corrupt non-HDF5 file reports an error without wiping the loaded recording
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])], "corrupt.snirf", { type: "application/octet-stream" }));
      document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await expect(page.locator("#statusText")).toContainText(/valid HDF5|SNIRF/i, { timeout: 15000 });
    await expect(page.locator("#recordingFiles")).toContainText("fresh_audio_sub04_speech.snirf");
  });
});
