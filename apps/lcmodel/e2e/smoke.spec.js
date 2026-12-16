import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// Browser tests against `vite preview` of the built app: the shared shell, and
// the examples through the real workflow (download, FID-A, LCModel, results).
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = [...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8")), ...regressionFixtures('lcmodel')];
const byId = Object.fromEntries(examples.map((e) => [e.id, e]));

test("app boots on the workspace", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#basisSelect option")).toHaveCount(28);
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("/");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(page.locator("#infoDialog")).toContainText("LCModel 6.3-1N");
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("/");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

async function selectExample(page, id) {
  await addRegressionFixture(page, byId[id]);
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(id);
  await expect(page.locator("#fileInfo")).toContainText(byId[id].files[0].name, { timeout: 300000 });
  await expect(page.locator("#runButton")).toBeEnabled();
}

// A row of the concentration table, by LCModel's metabolite name.
const resultRow = (page, name) => page.locator(`#concBody tr[data-metabolite="${name}"]`);
const cell = async (page, name, column) => (await resultRow(page, name).locator("td").nth(column).textContent()).trim();

async function concentration(page, name) {
  const row = page.locator("#concBody tr").filter({ has: page.locator("td:first-child", { hasText: new RegExp(`^${name.replace(/[+]/g, "\\+")}$`) }) });
  return (await row.locator("td").nth(1).textContent()).trim();
}

test("the synthetic LCModel test case reproduces LCModel's native table", async ({ page }) => {
  test.setTimeout(180000);
  await page.goto("/");
  await selectExample(page, "lcmodel-test");
  await expect(page.locator("#basisSelect")).toHaveValue("custom");
  await expect(page.locator("#hzpppmInput")).toHaveValue("127.786142");
  // The test case's control file leaves LCModel's own line-broadening prior.
  await page.locator("#fitSettings > summary").click();
  await expect(page.locator("#lineBroadening")).toHaveValue("widened");
  await page.locator("#lineBroadening").selectOption("lcmodel");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 150000 });
  // Native gfortran LCModel on the same files (exes/lcmodel/tests/data/test_lcm/native.table).
  expect(await concentration(page, "NAA")).toBe("1.91e-6");
  expect(await concentration(page, "Cr+PCr")).toBe("1.83e-6");
  await expect(page.locator("#concHeader")).toHaveText("Conc. (a.u.)");
  await expect(page.locator(".lcm-plot .lcm-fit")).toHaveCount(1);
  await page.locator("[data-view='metabolites'], .nd-view-tab:has-text('Metabolites')").first().click();
  await expect(page.locator(".lcm-plot .lcm-metabolite").first()).toBeVisible();
  const download = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Concentrations" }).getByRole("button", { name: "Download" }).click();
  const csv = readFileSync(await (await download).path(), "utf8");
  expect(csv.split("\n")[0]).toBe("Metabolite,Concentration,SD (%),/Cr+PCr");
  expect(csv).toContain("\nNAA,0.00000191,5,1.047\n");
  // The app's default, the widened prior, moves the same fit: NAA+NAAG 2.46e-6.
  await page.locator("#lineBroadening").selectOption("widened");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 150000 });
  expect(await concentration(page, "NAA+NAAG")).toBe("2.46e-6");
});

test("the GE PRESS phantom goes through FID-A and the recommended basis set", async ({ page }) => {
  test.setTimeout(300000);
  await page.goto("/");
  await selectExample(page, "ge-press-phantom");
  await expect(page.locator("#datasetSummary")).toContainText("TE 35 ms");
  await expect(page.locator("#datasetSummary")).toContainText("with water");
  await expect(page.locator("#basisSelect")).toHaveValue("press-3t-te35-shaped");
  await expect(page.locator("#basisAdvice")).toHaveClass(/success/);
  await expect(page.locator("#waterScaling")).toBeChecked();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 240000 });
  await expect(page.locator("#concHeader")).toHaveText("Conc. (mM)");
  const naa = Number(await concentration(page, "NAA"));
  expect(naa).toBeGreaterThan(5);
  expect(naa).toBeLessThan(12);
  await page.locator(".nd-view-tab:has-text('Preprocessing')").click();
  await expect(page.locator("#plotLabel")).toContainText("averages removed");
  const download = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "FID-A report" }).getByRole("button", { name: "Download" }).click();
  const report = JSON.parse(readFileSync(await (await download).path(), "utf8"));
  expect(report.pipeline).toBe("run_pressproc_GEauto");
  expect(report.conjugated).toBe(true);
});

test("the Bruker 7 T PRESS example fits with LCModel and QUEST time-domain fitting", async ({ page }) => {
  test.setTimeout(300000);
  await page.goto("/");
  await selectExample(page, "bruker-press-7t");
  await expect(page.locator("#datasetSummary")).toContainText("PRESS");
  await expect(page.locator("#datasetSummary")).toContainText("with water");
  await expect(page.locator("#basisSelect")).toHaveValue("press-7t-te11");
  await expect(page.locator("#basisAdvice")).toHaveClass(/success/);
  await expect(page.locator("#waterScaling")).toBeChecked();

  // LCModel frequency-domain fit
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 240000 });
  await expect(page.locator("#concHeader")).toHaveText("Conc. (mM)");
  const lcmNaa = Number(await concentration(page, "NAA+NAAG"));
  const lcmCr = Number(await concentration(page, "Cr+PCr"));
  expect(lcmNaa).toBeGreaterThan(5);
  expect(lcmNaa).toBeLessThan(11);
  expect(lcmCr).toBeGreaterThan(4);
  expect(lcmCr).toBeLessThan(10);

  // Switch to QUEST time-domain fitting
  await page.locator("#fitMethod").selectOption("quest");
  await page.locator("#fitSettings > summary").click();
  await expect(page.locator("#questOnlySettings")).toBeVisible();
  await expect(page.locator("#lcmodelOnlySettings")).toBeHidden();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 240000 });
  await expect(page.locator("#fitSummary")).toContainText("QUEST");
  await expect(page.locator("#concHeader")).toHaveText("Conc. (mM)");
  const questNaa = Number(await concentration(page, "NAA+NAAG"));
  const questCr = Number(await concentration(page, "Cr+PCr"));
  expect(questNaa).toBeGreaterThan(4.5);
  expect(questNaa).toBeLessThan(11);
  expect(questCr).toBeGreaterThan(4);
  expect(questCr).toBeLessThan(10);

  const curvesDownload = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "QUEST fit curves" }).getByRole("button", { name: "Download" }).click();
  const curvesCsv = readFileSync(await (await curvesDownload).path(), "utf8");
  expect(curvesCsv.split("\n")[0]).toMatch(/^ppm,data,fit,background,residual(?:,|$)/);

  const paramsDownload = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "QUEST fit parameters" }).getByRole("button", { name: "Download" }).click();
  const paramsJson = JSON.parse(readFileSync(await (await paramsDownload).path(), "utf8"));
  expect(paramsJson.background).toBe("subtract");
});

test("the Siemens SPECIAL example preprocesses and fits (178 MB download)", async ({ page }) => {
  test.skip(!process.env.LCMODEL_E2E_LARGE, "set LCMODEL_E2E_LARGE=1 to download the 178 MB twix example");
  test.setTimeout(900000);
  await page.goto("/");
  await selectExample(page, "siemens-special");
  await expect(page.locator("#basisSelect")).toHaveValue("special-3t-te8.5");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 600000 });
  expect(Number(await concentration(page, "NAA"))).toBeGreaterThan(3);
});

test("the Siemens 7 T STEAM example preprocesses and fits with its water reference (74 MB download)", async ({ page }) => {
  test.skip(!process.env.LCMODEL_E2E_LARGE, "set LCMODEL_E2E_LARGE=1 to download the 74 MB twix example");
  test.setTimeout(900000);
  await page.goto("/");
  await selectExample(page, "siemens-steam");
  await expect(page.locator("#datasetSummary")).toContainText("STEAM");
  await expect(page.locator("#datasetSummary")).toContainText("TE 11 ms");
  await expect(page.locator("#datasetSummary")).toContainText("TM 32 ms");
  await expect(page.locator("#datasetSummary")).toContainText("with water");
  await expect(page.locator("#basisSelect")).toHaveValue("steam-7t-te8");
  await expect(page.locator("#basisAdvice")).toHaveClass(/success/);
  await expect(page.locator("#waterScaling")).toBeChecked();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 600000 });
  await expect(page.locator("#concHeader")).toHaveText("Conc. (mM)");
  expect(Number(await concentration(page, "NAA+NAAG"))).toBeCloseTo(9.26, 1);
  expect(Number(await concentration(page, "Cr+PCr"))).toBeCloseTo(6.25, 1);
  await expect(page.locator("#technicalLog")).not.toContainText("MYBASI 11");
  const download = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Spectrum for LCModel" }).getByRole("button", { name: "Download" }).click();
  expect(readFileSync(await (await download).path(), "utf8")).toContain("seq= 'STEAM'");
});

test("the Siemens MEGA-PRESS example fits GABA on the difference spectrum (86 MB download)", async ({ page }) => {
  test.skip(!process.env.LCMODEL_E2E_LARGE, "set LCMODEL_E2E_LARGE=1 to download the 86 MB twix example");
  test.setTimeout(900000);
  await page.goto("/");
  await selectExample(page, "siemens-megapress");
  await expect(page.locator("#datasetSummary")).toContainText("MEGA-PRESS");
  await expect(page.locator("#basisSelect")).toHaveValue("megapress-3t-te68-diff");
  await expect(page.locator("#basisAdvice")).toHaveClass(/success/);
  await expect(page.locator("#ppmEnd")).toHaveValue("0.5");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 600000 });
  await expect(page.locator("#ratioHeader")).toHaveText("/NAA+NAAG");
  // GABA 0.075, MM3co 0.216, GABA+ 0.291 (packages/lcmodel/wasm session tests).
  await expect(page.locator("#concBody tr").first()).toHaveAttribute("data-metabolite", "GABA+MM3co");
  expect(Number(await cell(page, "GABA+MM3co", 3))).toBeCloseTo(0.291, 2);
  expect(Number(await cell(page, "GABA", 3))).toBeCloseTo(0.075, 2);
  expect(Number((await cell(page, "GABA", 2)).replace("%", ""))).toBeLessThan(20);
  // 1.95-1.2 ppm is left out of the fit: shaded, with the data drawn through it.
  await expect(page.locator("#plot .lcm-gap")).toHaveCount(1);
  await expect(page.locator("#plot polyline.lcm-data")).toHaveCount(1);
  await expect(page.locator("#plot polyline.lcm-fit")).toHaveCount(2);
  await expect(page.locator("#plotLabel")).toContainText("shaded: not fitted");
  await page.screenshot({ path: test.info().outputPath("siemens-megapress-fit.png") });
  await page.locator(".nd-view-tab:has-text('Metabolites')").click();
  await expect(page.locator("#plot .lcm-gap")).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath("siemens-megapress-metabolites.png") });
  await page.locator(".nd-view-tab:has-text('Preprocessing')").click();
  await expect(page.locator("#plotLabel")).toContainText("edit-OFF");
  const download = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Edit-OFF" }).getByRole("button", { name: "Download" }).click();
  expect(readFileSync(await (await download).path(), "utf8")).toContain("$NMID");
});

test("the Philips MEGA-PRESS example is detected as edited and fits GABA", async ({ page }) => {
  test.setTimeout(300000);
  await page.goto("/");
  await selectExample(page, "philips-megapress");
  // SDAT does not record editing; alternate transients show it.
  await expect(page.locator("#editedField")).toBeVisible();
  await expect(page.locator("#editedToggle")).toBeChecked();
  await expect(page.locator("#datasetSummary")).toContainText("MEGA-PRESS");
  await expect(page.locator("#datasetSummary")).toContainText("160 averages");
  await expect(page.locator("#basisSelect")).toHaveValue("megapress-3t-te68-diff");
  await expect(page.locator("#ppmEnd")).toHaveValue("0.5");
  await expect(page.locator("#fitMethod")).toHaveValue("lcmodel");
  await expect(page.locator("#fitMethod option[value='quest']")).toBeDisabled();
  await expect(page.locator("#fitMethodHint")).toBeVisible();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 240000 });
  await expect(page.locator("#ratioHeader")).toHaveText("/NAA+NAAG");
  // Default: the co-edited MM model. GABA+ leads; GABA and MM3co are flagged.
  await expect(page.locator("#mmModelField")).not.toHaveAttribute("hidden");
  await expect(page.locator("#mmModel")).toHaveValue("co-edited");
  await expect(page.locator("#concBody tr").first()).toHaveAttribute("data-metabolite", "GABA+MM3co");
  // The browser fit also scales to water with eddy-current correction, so its
  // numbers differ slightly from the session tests (0.293, 0.102, 0.191).
  expect(Number(await cell(page, "GABA+MM3co", 3))).toBeCloseTo(0.286, 2);
  expect(Number(await cell(page, "GABA", 3))).toBeCloseTo(0.091, 2);
  expect(Number(await cell(page, "MM3co", 3))).toBeCloseTo(0.195, 2);
  await expect(resultRow(page, "GABA").locator(".nd-info-icon")).toHaveCount(1);
  await expect(resultRow(page, "MM3co").locator(".nd-info-icon")).toHaveCount(1);
  await expect(page.locator("#modelNote")).toBeVisible();
  const csvDownload = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Concentrations" }).getByRole("button", { name: "Download" }).click();
  const csv = readFileSync(await (await csvDownload).path(), "utf8").split("\n");
  expect(csv[0]).toBe("Metabolite,Concentration,SD (%),/NAA+NAAG,Note");
  expect(csv[1]).toMatch(/^GABA\+MM3co,.*primary result$/);
  // The previous analysis: LCModel's mega-press-3 to 1.95 ppm, GABA is GABA+.
  await page.locator("#fitSettings > summary").click();
  await page.locator("#mmModel").selectOption("none");
  await expect(page.locator("#ppmEnd")).toHaveValue("1.95");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 240000 });
  // 0.241 in the session tests, without water scaling and ECC.
  expect(Number(await cell(page, "GABA", 3))).toBeCloseTo(0.236, 2);
  await expect(resultRow(page, "MM3co")).toHaveCount(0);
  await expect(page.locator("#modelNote")).toBeHidden();
  // A typed range survives switching back.
  await page.locator("#ppmEnd").fill("0.7");
  await page.locator("#mmModel").selectOption("co-edited");
  await expect(page.locator("#ppmEnd")).toHaveValue("0.7");
  await page.locator("#ppmEnd").fill("0.5");
  // Overriding the detection treats the transients as one unedited series.
  await page.locator("#editedToggle").uncheck();
  await expect(page.locator("#datasetSummary")).not.toContainText("MEGA-PRESS");
  await expect(page.locator("#basisSelect")).not.toHaveValue("megapress-3t-te68-diff");
  await expect(page.locator("#ppmEnd")).toHaveValue("0.2");
  await expect(page.locator("#concTable")).toBeHidden();
});

test("an uploaded .BASIS file becomes the selected basis set", async ({ page, request }) => {
  await page.goto("/");
  await expect(page.locator("#basisDrop")).toBeVisible();
  const basis = byId["lcmodel-test"].files.find((f) => f.name === "3t.basis");
  const response = await request.get(basis.url);
  await page.locator("#basisInput").setInputFiles({ name: "my.basis", mimeType: "text/plain", buffer: await response.body() });
  await expect(page.locator("#basisSelect")).toHaveValue("custom");
  await expect(page.locator("#basisSelect option:checked")).toHaveText("Your basis set: my.basis");
  await expect(page.locator("#basisInfo")).toContainText("my.basis");
  await page.locator("#basisSelect").selectOption("press-3t-te30");
  await expect(page.locator("#basisInfo")).toBeHidden();
});

test("a failed download can retry the same example", async ({ page }) => {
  const example = byId["lcmodel-test"];
  let attempts = 0;
  await page.context().route(example.files[0].url, (route) => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 503, body: "" }) : route.continue();
  });
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await expect(page.locator("#runButton")).toBeDisabled();
  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(attempts).toBe(2);
});

test("cancelling a fit stops it and the fit can run again", async ({ page }) => {
  test.setTimeout(240000);
  await page.goto("/");
  await selectExample(page, "lcmodel-test");
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 150000 });
});

test("end-to-end per-step error propagation decomposes uncertainty and exports budget files", async ({ page }) => {
  test.setTimeout(300000);
  await page.goto("/");
  await selectExample(page, "ge-press-phantom");
  await page.locator("#fitSettings > summary").click();
  await page.locator("#errorBudget").selectOption("full");
  await expect(page.locator("#placementSdField")).toBeVisible();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 240000 });

  // Open Error budget tab and verify variance chart + step breakdown + method sensitivities.
  await page.locator(".nd-view-tab:has-text('Error budget')").click();
  await expect(page.locator("#budgetView")).toBeVisible();
  await expect(page.locator("#budgetView .lcm-budget-svg")).toBeVisible();
  await expect(page.locator("#budgetView")).toContainText("Preprocessing (FID-A)");
  await expect(page.locator("#budgetView")).toContainText("Water reference scaling");
  await expect(page.locator("#budgetView")).toContainText("Method sensitivities");

  // Download CSV and JSON error budgets and check schema + variance shares.
  const dlCsv = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Error propagation budget (.csv)" }).getByRole("button", { name: "Download" }).click();
  const csv = readFileSync(await (await dlCsv).path(), "utf8");
  expect(csv.split("\n")[0]).toContain("Total SD (%)");
  expect(csv).toContain("NAA");

  const dlJson = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Error propagation budget (.json)" }).getByRole("button", { name: "Download" }).click();
  const budget = JSON.parse(readFileSync(await (await dlJson).path(), "utf8"));
  expect(budget.schemaVersion).toBe(1);
  expect(budget.tier).toBe("full");
  expect(budget.steps.find((s) => s.id === "preprocessing")?.assessed).toBe(true);
  expect(budget.steps.find((s) => s.id === "waterScaling")?.assessed).toBe(true);
  const naa = budget.metabolites.find((m) => m.name === "NAA+NAAG" || m.name === "NAA");
  expect(naa?.totalSdPercent).toBeGreaterThan(0);
});

test("open human 2D semi-LASER MRSI example quantifies voxels, renders interactive maps, and exports NIfTI bundle", async ({ page }) => {
  test.setTimeout(300000);
  await page.goto("/");
  await selectExample(page, "siemens-mrsi-slaser-3t");
  await expect(page.locator("#datasetSummary")).toContainText("MRSI 16×16×1");
  await expect(page.locator("#basisSelect")).toHaveValue("slaser-3t-te40");
  await expect(page.locator("#basisAdvice")).toHaveClass(/success/);
  await expect(page.locator("#fitMethod")).toHaveValue("quest");
  await expect(page.locator("#mrsiSection")).toBeVisible();
  await expect(page.locator("#mrsiCanvas")).toBeVisible();

  // Set SNR threshold to focus on high-SNR core brain voxels for fast deterministic CI coverage.
  await page.locator("#mrsiSection > summary").click();
  await page.locator("#mrsiSnrThreshold").fill("75");
  await page.locator("#mrsiSnrThreshold").dispatchEvent("change");
  await expect(page.locator("#runButton")).toContainText("Fit MRSI grid");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("MRSI fit done", { timeout: 240000 });

  // Verify interactive map, representative voxel spectrum, and summary table.
  await expect(page.locator("#mrsiCanvas")).toBeVisible();
  await expect(page.locator("#mrsiVoxelPlot svg")).toBeVisible();
  await expect(page.locator("#mrsiVoxelTable table")).toBeVisible();
  await expect(page.locator("#mrsiSummaryTable")).toContainText("NAA+NAAG");
  await expect(page.locator("#mrsiSummaryTable")).toContainText("Cr+PCr");

  // Regression: the MRSI grid canvas must stay in its own flow pane and never
  // stretch over the controls, voxel spectrum, metabolite table, or summary.
  const overlaps = (a, b) =>
    a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
  const assertMrsiLayout = async () => {
    const canvas = page.locator("#mrsiCanvas");
    const box = await canvas.boundingBox();
    const intrinsic = await canvas.evaluate((el) => ({ w: el.width, h: el.height }));
    const controlsBox = await page.locator(".lcm-mrsi-controls").boundingBox();
    const plotBox = await page.locator("#mrsiVoxelPlot").boundingBox();
    const tableBox = await page.locator("#mrsiVoxelTable").boundingBox();
    const summaryBox = await page.locator("#mrsiSummaryTable").boundingBox();
    expect(Math.abs(box.width / box.height - intrinsic.w / intrinsic.h)).toBeLessThan(0.02);
    expect(box.width).toBeGreaterThanOrEqual(200);
    expect(box.width).toBeLessThanOrEqual(intrinsic.w + 4);
    expect(overlaps(box, controlsBox)).toBe(false);
    expect(overlaps(box, plotBox)).toBe(false);
    expect(overlaps(box, tableBox)).toBe(false);
    expect(overlaps(box, summaryBox)).toBe(false);
    const hostOverflow = await page.locator("#mrsiView").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(hostOverflow).toBe(false);
    return box;
  };
  const box = await assertMrsiLayout();

  // Click a different voxel on the canvas and verify the inspector updates.
  const beforeTitle = await page.locator("#mrsiVoxelTitle").textContent();
  const clickFrac = beforeTitle?.includes("(8, 8, 0)") ? 0.35 : 0.5;
  await page.locator("#mrsiCanvas").click({ position: { x: box.width * clickFrac, y: box.height * clickFrac } });
  await expect(page.locator("#mrsiVoxelTitle")).not.toHaveText(beforeTitle ?? "");
  await page.locator("#mrsiMaxSd").fill("30");
  await page.locator("#mrsiMaxSd").dispatchEvent("input");

  // Narrow/phone viewport stacks cleanly with no overlap or sideways host scroll.
  const desktopViewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await assertMrsiLayout();
  if (desktopViewport) await page.setViewportSize(desktopViewport);

  // Verify CSV and NIfTI ZIP bundle downloads.
  const dlCsv = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "MRSI per-voxel table" }).getByRole("button", { name: "Download" }).click();
  const csv = readFileSync(await (await dlCsv).path(), "utf8");
  expect(csv.split("\n")[0]).toContain("world_x_mm");
  expect(csv).toContain("fitted");

  const dlZip = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "MRSI NIfTI maps" }).getByRole("button", { name: "Download" }).click();
  const zipPath = await (await dlZip).path();
  expect(readFileSync(zipPath).byteLength).toBeGreaterThan(2000);
});
