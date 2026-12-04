// Browser tests against `vite preview` of the production build: shared shell, PETPVC
// IY / RBV / GTM / RL regression pins (verified against native PETPVC 1.2.12 in verify_native.mjs Suite 6),
// regional uptake table and CSV/TSV/JSON downloads, subject-replacement safety & Undo, atomic example
// cancellation, strict input refusals, failure/retry, and stale-viewer reset.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  inflate,
  makeDynamic4dPet,
  makeMismatchedMask,
  makeSyntheticDiscreteMask,
  makeSyntheticPetPhantom,
  niftiFile,
  primaryExample,
  primaryMaskFile,
  primaryPetFile,
  sha256,
} from "./fixtures.mjs";

const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));
const expected = JSON.parse(readFileSync(new URL("./expected.json", import.meta.url), "utf8"));

async function downloadRow(page, label) {
  const event = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: label }).getByRole("button", { name: "Download" }).click();
  const download = await event;
  return { name: download.suggestedFilename(), bytes: readFileSync(await download.path()) };
}

test("app boots in workspace with idle status and disabled run", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#maskRequirement")).toHaveText("required");
});

test("shared app bar owns About, Cite, Privacy and theme toggle", async ({ page }) => {
  await page.goto("/");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: "About", exact: true }).click();
  const about = page.getByRole("dialog", { name: `About ${automation.title}` });
  await expect(about).toBeVisible();
  await expect(about.getByRole("heading", { name: `About ${automation.title}`, exact: true })).toBeVisible();
  await expect(about).toContainText("Iterative Yang");
  await about.getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("pinned reference metadata matches primary example", () => {
  expect(expected.example.id).toBe(primaryExample.id);
  expect(expected.example.petSha256).toBe(primaryPetFile.sha256);
  expect(expected.example.maskSha256).toBe(primaryMaskFile.sha256);
});

test("hosted HRRT brain PET example reproduces pinned @neurodesk/petpvc outputs across IY, RBV, GTM, and mask-free RL", async ({ page }) => {
  test.setTimeout(180000);
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(primaryExample.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 120000 });
  await expect(page.locator("#fileInfo")).toContainText("78 × 94 × 85");
  await expect(page.locator("#fwhmX")).toHaveValue("2.5");
  await expect(page.locator("#runButton")).toBeEnabled();

  // 1. Default IY run
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("IY partial volume correction ready", { timeout: 120000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const iyNifti = await downloadRow(page, "Corrected PET (IY)");
  expect(iyNifti.name).toBe("ds001421_sub01_hrrt_pet_pvc_iy.nii.gz");
  expect(sha256(inflate(iyNifti.bytes))).toBe(expected.regressionPins.IY.correctedNiftiSha256);

  const iyCsv = await downloadRow(page, "Regional uptake (CSV)");
  const iyCsvText = iyCsv.bytes.toString("utf8");
  expect(iyCsvText).toContain("Striatum");
  expect(iyCsvText).toContain("Cerebral Cortex");

  // Regions tab renders 8 named anatomical regions
  await page.locator('.nd-view-tab[data-view="regions"]').click();
  await expect(page.locator("#regionsReport")).toBeVisible();
  await expect(page.locator("#regionsBody tr")).toHaveCount(8);
  await expect(page.locator("#regionsBody")).toContainText("Striatum");

  // 2. Switching method clears stale outputs and resets hidden Regions tab to Multi
  await page.locator("#method").selectOption("RBV");
  await expect(page.locator("#regionsReport")).toBeHidden();
  await expect(page.locator('.nd-view-tab[data-view="multiplanar"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#iterationsField")).toBeHidden();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("RBV partial volume correction ready", { timeout: 120000 });
  const rbvNifti = await downloadRow(page, "Corrected PET (RBV)");
  expect(sha256(inflate(rbvNifti.bytes))).toBe(expected.regressionPins.RBV.correctedNiftiSha256);

  // 3. GTM run (no voxel output; automatically opens Regions tab and offers TSV + JSON)
  await page.locator("#method").selectOption("GTM");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("GTM partial volume correction ready", { timeout: 120000 });
  await expect(page.locator("#regionsReport")).toBeVisible();
  await expect(page.locator("#downloadTsvBtn")).toBeVisible();

  const gtmTsv = await downloadRow(page, "GTM table (TSV)");
  const tsvLines = gtmTsv.bytes.toString("utf8").trim().split("\n");
  expect(tsvLines[0]).toBe("REGION\tMEAN");
  expect(tsvLines).toHaveLength(9);
  const striatumGtm = Number(tsvLines[4].split("\t")[1]);
  expect(Math.abs(striatumGtm - expected.regressionPins.GTM.striatumCorrectedMean)).toBeLessThan(1e-2);

  const gtmJson = await downloadRow(page, "GTM matrix (JSON)");
  const matObj = JSON.parse(gtmJson.bytes.toString("utf8"));
  expect(matObj.matrix).toHaveLength(8);
  expect(Math.abs(matObj.conditionNumber - expected.regressionPins.GTM.conditionNumber)).toBeLessThan(1e-4);

  // 4. Mask-free RL run: remove mask, verify Run stays enabled and reproduces exact RL NIfTI
  await page.locator("#method").selectOption("RL");
  await expect(page.locator("#maskRequirement")).toHaveText("optional");
  await page.locator("#clearMask").click();
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("RL partial volume correction ready", { timeout: 120000 });
  const rlNifti = await downloadRow(page, "Corrected PET (RL)");
  expect(sha256(inflate(rlNifti.bytes))).toBe(expected.regressionPins.RL.correctedNiftiSha256);
});

test("replacing PET clears prior subject mask even on matching grid, and page-drop Undo restores both", async ({ page }) => {
  await page.goto("/");

  // Load Subject A PET + Mask
  await page.locator("#imageInput").setInputFiles(niftiFile("subject_a.nii", makeSyntheticPetPhantom()));
  await expect(page.locator("#statusText")).toHaveText("subject_a.nii loaded", { timeout: 30000 });
  await page.locator("#maskInput").setInputFiles(niftiFile("subject_a_mask.nii", makeSyntheticDiscreteMask()));
  await expect(page.locator("#statusText")).toHaveText("Mask subject_a_mask.nii loaded", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Drop Subject B PET on the window (same grid as Subject A): must route to PET, clear Subject A's mask, and disable Run.
  const subjectB = Array.from(makeSyntheticPetPhantom());
  await page.evaluate((bytes) => {
    const file = new File([new Uint8Array(bytes)], "subject_b.nii", { type: "application/octet-stream" });
    const dt = new DataTransfer();
    dt.items.add(file);
    window.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, subjectB);

  await expect(page.locator("#fileInfo")).toContainText("subject_b.nii", { timeout: 30000 });
  await expect(page.locator("#clearMask")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();

  // Click Undo in status bar: must restore BOTH subject_a.nii AND subject_a_mask.nii and re-enable Run.
  const undoBtn = page.getByRole("button", { name: "Undo" });
  await expect(undoBtn).toBeVisible();
  await undoBtn.click();
  await expect(page.locator("#fileInfo")).toContainText("subject_a.nii", { timeout: 30000 });
  await expect(page.locator("#clearMask")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#maskField")).toContainText("subject_a_mask.nii");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("refuses 4D dynamic PET and grid-mismatched mask while preserving valid loaded inputs", async ({ page }) => {
  await page.goto("/");

  // Refuses 4D dynamic PET
  await page.locator("#imageInput").setInputFiles(niftiFile("dynamic_pet.nii", makeDynamic4dPet()));
  await expect(page.locator("#statusText")).toContainText("3 dynamic frames", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeDisabled();

  // Loads valid 3D PET + matching 3D mask
  await page.locator("#imageInput").setInputFiles(niftiFile("phantom_pet.nii", makeSyntheticPetPhantom()));
  await expect(page.locator("#statusText")).toHaveText("phantom_pet.nii loaded", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeDisabled(); // IY still requires mask

  await page.locator("#maskInput").setInputFiles(niftiFile("phantom_parc.nii", makeSyntheticDiscreteMask()));
  await expect(page.locator("#statusText")).toHaveText("Mask phantom_parc.nii loaded", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Dropping mismatched mask shows clear error and keeps the valid mask active
  await page.locator("#maskInput").setInputFiles(niftiFile("wrong_grid.nii", makeMismatchedMask()));
  await expect(page.locator("#statusText")).toContainText("does not match PET grid", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("example fetch failure offers retry and succeeds once network recovers", async ({ page }) => {
  test.setTimeout(150000);
  let attempts = 0;
  await page.context().route(primaryPetFile.url, (route) => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 503, body: "" });
    return route.fallback();
  });

  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(primaryExample.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeDisabled();
  await picker.selectOption(primaryExample.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 120000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(attempts).toBe(2);
});

test("cancelling during example second-file (mask) read preserves previously loaded PET and mask", async ({ page }) => {
  test.setTimeout(150000);
  await page.goto("/");

  // Start with an existing valid PET + mask session
  await page.locator("#imageInput").setInputFiles(niftiFile("existing_pet.nii", makeSyntheticPetPhantom()));
  await expect(page.locator("#statusText")).toHaveText("existing_pet.nii loaded", { timeout: 30000 });
  await page.locator("#maskInput").setInputFiles(niftiFile("existing_mask.nii", makeSyntheticDiscreteMask()));
  await expect(page.locator("#statusText")).toHaveText("Mask existing_mask.nii loaded", { timeout: 30000 });

  // Pause specifically on the SECOND file read (the example mask)
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      const file = this;
      if (file.name.includes("hrrt_parc")) {
        return new Promise((resolve, reject) => {
          window.finishMaskRead = () => {
            File.prototype.arrayBuffer = read;
            read.call(file).then(resolve, reject);
          };
        });
      }
      return read.call(file);
    };
  });

  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(primaryExample.id);
  await page.waitForFunction(() => typeof window.finishMaskRead === "function", null, { timeout: 120000 });
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishMaskRead());
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");

  // Previous workspace must remain completely intact!
  await expect(page.locator("#fileInfo")).toContainText("existing_pet.nii");
  await expect(page.locator("#maskField")).toContainText("existing_mask.nii");
  await expect(page.locator("#fwhmX")).toHaveValue("5");
  await expect(page.locator("#runButton")).toBeEnabled();
});
