// Real browser smoke test for Cartilage T1rho.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

function buildSyntheticNiftiGz(dims, spacing, values, datatype = 16) {
  const is4d = dims.length === 4;
  const nTotal = dims.reduce((a, b) => a * b, 1);
  const bpv = datatype === 2 ? 1 : 4;
  const raw = new ArrayBuffer(352 + nTotal * bpv);
  const dv = new DataView(raw);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, is4d ? 4 : 3, true);
  dv.setInt16(42, dims[0], true);
  dv.setInt16(44, dims[1], true);
  dv.setInt16(46, dims[2], true);
  dv.setInt16(48, is4d ? dims[3] : 1, true);
  dv.setInt16(70, datatype, true);
  dv.setInt16(72, bpv * 8, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, spacing[0], true);
  dv.setFloat32(84, spacing[1], true);
  dv.setFloat32(88, spacing[2], true);
  dv.setFloat32(92, 1, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  dv.setUint8(123, is4d ? 10 : 2);
  dv.setInt16(252, 1, true);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, spacing[0], true);
  dv.setFloat32(300, spacing[1], true);
  dv.setFloat32(320, spacing[2], true);
  const magic = "n+1\0";
  for (let i = 0; i < 4; i += 1) dv.setUint8(344 + i, magic.charCodeAt(i));
  if (datatype === 2) new Uint8Array(raw, 352, nTotal).set(values);
  else new Float32Array(raw, 352, nTotal).set(values);
  return gzipSync(Buffer.from(raw));
}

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

analysisBrowserTests(test, automation.app, examples[0]);

test("tibial 200 Hz dispersion example parity and baseline-offset model export", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");

  await expect(page.locator("#imageInput")).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#bone_maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[1].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });
  await expect(page.locator("#timesMs")).toHaveValue("0, 4, 8, 16, 32, 64, 128");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="relaxation_time_ms"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="fit_status_map"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="decay_curve"]')).toHaveCount(1);

  const [provDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const prov = JSON.parse(await readFile(await provDownload.path(), "utf8"));
  expect(prov.counts.valid).toBe(1750);
  expect(Math.abs(prov.compartments[0].medianTimeMs - 57.33)).toBeLessThan(0.05);

  // Switch to baseline-offset model and verify offset_map is produced
  await page.locator("#model").selectOption("mono_offset_nls");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="offset_map"]')).toHaveCount(1);
});

test("personal scan requires timing, bone_mask produces laminar gradient, and companion Undo stays synchronized", async ({
  page,
}) => {
  test.setTimeout(90000);
  await page.goto("./");

  const nx = 6;
  const ny = 6;
  const nz = 1;
  const tes = [10, 20, 30, 40, 50, 60];
  const nVox = nx * ny * nz;
  const scanData = new Float32Array(nVox * tes.length);
  const cartData = new Uint8Array(nVox);
  const boneData = new Uint8Array(nVox);
  for (let y = 1; y <= 4; y += 1) {
    boneData[0 + nx * y] = 1;
    cartData[1 + nx * y] = 1; // Deep: T2 = 38 ms
    cartData[2 + nx * y] = 1; // Superficial: T2 = 58 ms
  }
  for (let i = 0; i < nVox; i += 1) {
    const x = i % nx;
    const T = x === 1 ? 38 : x === 2 ? 58 : 0;
    if (!T) continue;
    for (let f = 0; f < tes.length; f += 1) {
      scanData[f * nVox + i] = f === 0 ? 120 : 400 * Math.exp(-tes[f] / T);
    }
  }
  const scanGz = buildSyntheticNiftiGz([nx, ny, nz, tes.length], [0.5, 0.5, 1], scanData, 16);
  const cartGz = buildSyntheticNiftiGz([nx, ny, nz], [0.5, 0.5, 1], cartData, 2);
  const boneGz = buildSyntheticNiftiGz([nx, ny, nz], [0.5, 0.5, 1], boneData, 2);

  // Upload personal scan without times -> Run must stay disabled until times are entered
  await page.locator("#imageInput").setInputFiles({ name: "knee_t2.nii.gz", mimeType: "application/gzip", buffer: scanGz });
  await expect(page.locator("#imageFiles")).toContainText("knee_t2.nii.gz");
  await expect(page.locator("#runButton")).toBeDisabled();

  await page.locator("#maskInput").setInputFiles({ name: "knee_cart.nii.gz", mimeType: "application/gzip", buffer: cartGz });
  await page.locator("#bone_maskInput").setInputFiles({ name: "knee_bone.nii.gz", mimeType: "application/gzip", buffer: boneGz });
  await page.locator("#contrast").selectOption("t2");
  await page.locator("#dropFirstEcho").selectOption("yes");
  await page.locator("#timesMs").fill(tes.join(", "));
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="laminar_zone_map"]')).toHaveCount(1);

  const [provDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const prov = JSON.parse(await readFile(await provDownload.path(), "utf8"));
  expect(prov.laminarApplied).toBe(true);
  expect(Math.abs(prov.compartments[0].deepMedianMs - 38)).toBeLessThan(0.1);
  expect(Math.abs(prov.compartments[0].superficialMedianMs - 58)).toBeLessThan(0.1);
  expect(Math.abs(prov.compartments[0].laminarDeltaMs - 20)).toBeLessThan(0.1);

  // Replacing personal scan A with personal scan B clears stale timesMs and disables Run
  await page.locator("#imageInput").setInputFiles({ name: "knee_t2_b.nii.gz", mimeType: "application/gzip", buffer: scanGz });
  await expect(page.locator("#imageFiles")).toContainText("knee_t2_b.nii.gz");
  await expect(page.locator("#timesMs")).toHaveValue("");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#bone_maskFiles")).toBeHidden();

  // Clearing primary series resets inputs cleanly
  await page.locator("#imageClear").click();
  await expect(page.locator("#imageFiles")).toBeHidden();

  // Loading Example 1 then adding a bone mask preserves scan, cartilage mask, and timesMs
  await page.locator("select[data-neurodesk-example]").selectOption(examples[0].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });
  await expect(page.locator("#maskFiles")).toContainText("human_femoral_cartilage_mask.nii.gz");
  await page.locator("#bone_maskInput").setInputFiles({ name: "extra_bone.nii.gz", mimeType: "application/gzip", buffer: boneGz });
  await expect(page.locator("#bone_maskFiles")).toContainText("extra_bone.nii.gz");
  await expect(page.locator("#imageFiles")).toContainText("human_femoral_cartilage_t1rho_500hz.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("human_femoral_cartilage_mask.nii.gz");
  await expect(page.locator("#timesMs")).toHaveValue("0, 4, 8, 16, 32, 64, 128");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Dropping a new scan on the primary slot clears stale masks & timing, and Undo restores all
  await page.evaluate(
    async ({ bytes, name }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(bytes)], name, { type: "application/gzip" }));
      const target = document.getElementById("imageInput")?.closest("nd-file-field");
      target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    },
    { bytes: Array.from(scanGz), name: "replacement_scan.nii.gz" }
  );
  await expect(page.locator("#imageFiles")).toContainText("replacement_scan.nii.gz");
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#bone_maskFiles")).toBeHidden();
  await expect(page.locator("#timesMs")).toHaveValue("");
  await expect(page.locator("#runButton")).toBeDisabled();

  const undoBtn = page.locator(".nd-status-undo");
  await expect(undoBtn).toBeVisible();
  await undoBtn.click();
  await expect(page.locator("#imageFiles")).toContainText("human_femoral_cartilage_t1rho_500hz.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("human_femoral_cartilage_mask.nii.gz");
  await expect(page.locator("#bone_maskFiles")).toContainText("extra_bone.nii.gz");
  await expect(page.locator("#timesMs")).toHaveValue("0, 4, 8, 16, 32, 64, 128");
  await expect(page.locator("#runButton")).toBeEnabled();
});
