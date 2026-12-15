// Browser tests of the topup method (packages/topup, threaded WebAssembly) against `vite preview`:
// the FSL licence gate, a synthetic pair whose field must agree in sign with PyHySCO's, the
// automation operation and its licence parameter, and (when TOPUP_E2E_PAIR is set) a real pair against
// the native topup-rs command line's field.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import { adoptPair, syntheticPair } from "./fixtures.mjs";

async function fieldOf(page) {
  const event = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Field map (Hz)" }).getByRole("button", { name: "Download" }).click();
  return readNiftiFrames(gunzipSync(readFileSync(await (await event).path()))).data;
}

async function chooseTopup(page, answer = "I agree") {
  await page.locator("#method").selectOption("topup");
  const dialog = page.locator("#fslLicenceDialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("solely for non-commercial purposes");
  await dialog.getByRole("button", { name: answer }).click();
  await expect(dialog).toBeHidden();
}

function correlation(a, b) {
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = 0; i < a.length; i++) {
    n++; sa += a[i]; sb += b[i]; saa += a[i] * a[i]; sbb += b[i] * b[i]; sab += a[i] * b[i];
  }
  return (sab - sa * sb / n) / Math.sqrt((saa - sa * sa / n) * (sbb - sb * sb / n));
}

test("topup asks for the FSL licence once; declining keeps the previous method", async ({ page }) => {
  await page.goto("/");
  await chooseTopup(page, "Cancel");
  await expect(page.locator("#method")).toHaveValue("pyhysco");
  await chooseTopup(page);
  await expect(page.locator("#method")).toHaveValue("topup");
  await expect(page.locator("#pairHint")).toContainText("non-commercial");
  await page.reload();
  await page.locator("#method").selectOption("topup");
  await expect(page.locator("#fslLicenceDialog")).toBeHidden();
  await expect(page.locator("#method")).toHaveValue("topup");
  // The licence and the source the dialog links to are served beside the WebAssembly.
  for (const path of ["topup-wasm/LICENCE.FSL.txt", "topup-wasm/topup-rs-source.tar.gz", "topup-wasm/topup_rs_wasm_bg.wasm"]) {
    expect((await page.request.get(new URL(path, page.url()).href)).ok(), path).toBe(true);
  }
});

test("topup estimates a field on a synthetic pair with PyHySCO's sign", async ({ page }) => {
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles(syntheticPair());
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Field estimated", { timeout: 60000 });
  const pyhysco = await fieldOf(page);

  await chooseTopup(page);
  await page.locator("#imageInput").setInputFiles(syntheticPair());
  await expect(page.locator("#fileInfo")).toContainText("b = 0 volumes 2/3");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Field estimated with topup", { timeout: 120000 });
  for (const label of ["topup field coefficients", "topup movement parameters", "topup acqparams", "Corrected image 2 (QC)"]) {
    await expect(page.locator("#resultList")).toContainText(label);
  }
  const topup = await fieldOf(page);
  expect(topup.length).toBe(pyhysco.length);
  expect(topup.every(Number.isFinite)).toBe(true);
  const r = correlation(topup, pyhysco);
  expect(r, `topup vs PyHySCO field correlation ${r.toFixed(3)}`).toBeGreaterThan(0.5);
});

test("the topup automation operation needs acceptFslLicence, then estimates the field", async ({ page }) => {
  const snapshot = () => page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  const start = (parameters) => page.evaluate((parameters) => globalThis.neurodeskAutomation.dispatch("start", { operation: "topup", parameters }), parameters);
  await page.goto("/");
  await adoptPair(page);
  await start({});
  await expect.poll(async () => (await snapshot()).state, { timeout: 30000 }).toBe("failed");
  expect(JSON.stringify((await snapshot()).error)).toMatch(/acceptFslLicence/);
  await adoptPair(page);
  await start({ acceptFslLicence: true });
  await expect.poll(async () => (await snapshot()).state, { timeout: 120000 }).toBe("succeeded");
  const { report } = await snapshot();
  expect(report.provenance).toMatchObject({ method: "topup-rs-2203.5-port", config: "b02b0.cnf", reference: "image1_sub-01_dir-AP_dwi.nii.gz" });
  expect(Object.keys(report.artifacts).sort()).toEqual(["acqparams", "corrected1", "corrected2", "field", "fieldcoef", "movpar", "sidecar"]);
});

// A real pair: TOPUP_E2E_PAIR is a folder with pa_b0.nii.gz and ap_b0.nii.gz (one b0 each, as
// the SDC audit's prep writes them) and TOPUP_E2E_NATIVE the native topup-rs --fout of the same
// pair (PA first). The browser's field must equal it to float32 rounding.
test("topup in the browser reproduces the native command line on a real pair", async ({ page }) => {
  const dir = process.env.TOPUP_E2E_PAIR;
  test.skip(!dir || !process.env.TOPUP_E2E_NATIVE, "TOPUP_E2E_PAIR and TOPUP_E2E_NATIVE are not set");
  test.setTimeout(600000);
  const readout = Number(process.env.TOPUP_E2E_TRT ?? "0.0632499");
  const json = (value) => Buffer.from(JSON.stringify(value));
  await page.goto("/");
  await chooseTopup(page);
  await page.locator("#imageInput").setInputFiles([
    { name: "a_dir-PA_epi.nii.gz", mimeType: "application/gzip", buffer: readFileSync(`${dir}/pa_b0.nii.gz`) },
    { name: "a_dir-PA_epi.json", mimeType: "application/json", buffer: json({ PhaseEncodingDirection: "j", TotalReadoutTime: readout }) },
    { name: "b_dir-AP_epi.nii.gz", mimeType: "application/gzip", buffer: readFileSync(`${dir}/ap_b0.nii.gz`) },
    { name: "b_dir-AP_epi.json", mimeType: "application/json", buffer: json({ PhaseEncodingDirection: "j-", TotalReadoutTime: readout }) },
  ]);
  await expect(page.locator("#fileInfo")).toContainText("a_dir-PA_epi.nii.gz");
  const started = Date.now();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Field estimated with topup", { timeout: 600000 });
  console.log(`topup browser run: ${((Date.now() - started) / 1000).toFixed(1)} s (page), ${await page.locator("#statusText").textContent()}`);
  const browser = await fieldOf(page);
  const native = readNiftiFrames(gunzipSync(readFileSync(process.env.TOPUP_E2E_NATIVE))).data;
  expect(browser.length).toBe(native.length);
  let max = 0, same = 0;
  for (let i = 0; i < native.length; i++) {
    const d = Math.abs(browser[i] - native[i]);
    if (d === 0) same++;
    max = Math.max(max, d);
  }
  console.log(`topup browser vs native: ${same}/${native.length} voxels identical, max |difference| ${max} Hz`);
  expect(max).toBeLessThan(1e-3);
});
