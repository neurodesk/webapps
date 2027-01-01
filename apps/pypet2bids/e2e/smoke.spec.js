// End-to-end Playwright browser tests for PyPET2BIDS against the built preview bundle.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { unzipSync, strFromU8 } from "fflate";
import { downloadedBytes, selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots with shared bar, information dialogs, theme switch, and COOP/COEP", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true })).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test("DICOM example converts with metadata overrides, blood TSV/JSON, report view, and BIDS ZIP", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("/");
  const fetched = downloadedBytes(page, example.files[0].url);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("GeneralElectricSignaPETMR-Aarhus.zip", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  expect((await fetched).length).toBeGreaterThan(1_000_000);

  // Supply metadata overrides and PMOD blood input
  await page.locator("#metadataOverrides > summary").click();
  await page.locator("#metaInjectedMass").fill("5");
  await page.locator("#metaModeOfAdministration").selectOption("bolus");
  await page.locator("#metaAcquisitionMode").selectOption("list mode");
  await page.locator("#metaReconFilterType").fill("Gaussian");

  await page.locator("#bloodSection > summary").click();
  await page.locator("#bloodInput").setInputFiles([
    {
      name: "whole_blood.bld",
      mimeType: "text/plain",
      buffer: Buffer.from("sample-time[minutes]\twhole-blood[kBq/cc]\n0.5\t15.2\n1.0\t42.1\n5.0\t12.8\n"),
    },
    {
      name: "parent_fraction.bld",
      mimeType: "text/plain",
      buffer: Buffer.from("sample-time[minutes]\tparent-fraction\n0.5\t0.97\n1.0\t0.88\n5.0\t0.61\n"),
    },
  ]);
  await page.locator("#bloodMetaboliteMethod").fill("HPLC");
  await page.locator("#bloodMetaboliteRecovery").check();

  // Collapse and reopen metadata disclosure to confirm values persist
  await page.locator("#metadataOverrides > summary").click();
  await page.locator("#metadataOverrides > summary").click();
  await expect(page.locator("#metaInjectedMass")).toHaveValue("5");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Converted sub-01_trc-FDG_pet", { timeout: 60000 });

  // Download and inspect NIfTI
  const niiPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="nifti"] .nd-download-btn').click();
  const niiDl = await niiPromise;
  expect(niiDl.suggestedFilename()).toBe("sub-01_trc-FDG_pet.nii.gz");
  const rawNii = gunzipSync(readFileSync(await niiDl.path()));
  expect([rawNii.readInt16LE(42), rawNii.readInt16LE(44), rawNii.readInt16LE(46)]).toEqual([128, 128, 89]);

  // Download and inspect enriched PET-BIDS JSON
  const jsonPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="sidecar"] .nd-download-btn').click();
  const jsonDl = await jsonPromise;
  const meta = JSON.parse(readFileSync(await jsonDl.path(), "utf8"));
  expect(meta.Manufacturer).toBe("GE");
  expect(meta.TracerName).toBe("FDG");
  expect(meta.TracerRadionuclide).toBe("18Fluorine");
  expect(meta.ModeOfAdministration).toBe("bolus");
  expect(meta.SpecificRadioactivity).toBeGreaterThan(1e12);
  expect(meta.DecayCorrectionFactor).toEqual([1.0319]);
  expect(meta.ScatterFraction).toEqual([0.304542]);

  // Download and inspect BIDS ZIP bundle (including blood files)
  const zipPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="bidsZip"] .nd-download-btn').click();
  const zipDl = await zipPromise;
  const zipEntries = unzipSync(readFileSync(await zipDl.path()));
  expect(Object.keys(zipEntries)).toContain("dataset_description.json");
  expect(Object.keys(zipEntries)).toContain("sub-01/pet/sub-01_trc-FDG_pet.nii.gz");
  expect(Object.keys(zipEntries)).toContain("sub-01/pet/sub-01_trc-FDG_pet.json");
  expect(Object.keys(zipEntries)).toContain("sub-01/pet/sub-01_trc-FDG_recording-manual_blood.tsv");
  expect(Object.keys(zipEntries)).toContain("sub-01/pet/sub-01_trc-FDG_recording-manual_blood.json");
  const bloodTsv = strFromU8(zipEntries["sub-01/pet/sub-01_trc-FDG_recording-manual_blood.tsv"]);
  expect(bloodTsv).toContain("time\twhole_blood_radioactivity\tmetabolite_parent_fraction");
  expect(bloodTsv).toContain("30\t15.2\t0.97");

  // Open PET-BIDS report view and verify TAC + Blood charts and checklist render
  await page.getByRole("button", { name: "PET-BIDS report", exact: true }).click();
  await expect(page.locator("#reportView")).toBeVisible();
  await expect(page.locator("#reportView")).toContainText("BIDS PET mandatory metadata checklist");
  await expect(page.locator("#reportView canvas.nd-chart")).toHaveCount(2);
});

test("ECAT 7.2 multiframe real-data example converts directly in TypeScript to 4D NIfTI + BIDS JSON with frame slider", async ({ page }) => {
  test.setTimeout(180000);
  await page.goto("/");
  await selectExample(page, "siemens-hrrt-ecat7");
  await expect(page.locator("#fileInfo")).toContainText("ECAT 72 · 256×256×207×3", { timeout: 90000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Converted sub-01_pet · 256×256×207×3", { timeout: 120000 });

  // 4D frame slider becomes visible and changes frame readout
  await expect(page.locator("#frameSlider")).toBeVisible();
  await page.locator("#frameSlider").fill("2");
  await page.locator("#frameSlider").dispatchEvent("input");
  await expect(page.locator("#location")).toContainText("Frame 3 / 3");

  const jsonPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="sidecar"] .nd-download-btn').click();
  const jsonDl = await jsonPromise;
  const meta = JSON.parse(readFileSync(await jsonDl.path(), "utf8"));
  expect(meta.Manufacturer).toBe("Siemens");
  expect(meta.ManufacturersModelName).toBe("HRRT");
  expect(meta.FrameTimesStart).toEqual([0, 300, 600]);
  expect(meta.FrameDuration).toEqual([300, 300, 300]);
  expect(meta.ReconMethodName).toBe("3D Ordered Subset Expectation Maximization Ordinary Poisson");
  expect(meta.ReconMethodParameterValues).toEqual([16, 6]);

  // Clear button resets outputs, viewer, and frame controls
  await page.locator("#clearButton").click();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#frameSlider")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("WebMCP convert-pet-bids automation handles blood artifacts, examination isolation, and genuine ECAT 7 conversion", async ({ page }) => {
  test.setTimeout(180000);
  const dicomExample = examples[0];
  const ecatExample = examples[1];
  await page.goto("/");

  // Pollute interactive UI state with different subject/blood/metadata to prove automation isolation
  await page.locator("#subject").fill("LEAKED");
  await page.locator("#metadataOverrides > summary").click();
  await page.locator("#metaTracerName").fill("LEAKED_TRACER");

  // 1) DICOM + blood WebMCP submission must export all 5 declared artifacts and ignore leaked UI state
  const zipRes = await page.request.get(dicomExample.files[0].url);
  expect(zipRes.ok()).toBe(true);
  const zipBytes = await zipRes.body();

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "GeneralElectricSignaPETMR-Aarhus.zip",
    mimeType: "application/zip",
    buffer: zipBytes,
  });
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" }));

  await page.locator("#neurodesk-input-transfer").setInputFiles([
    {
      name: "whole_blood.bld",
      mimeType: "text/plain",
      buffer: Buffer.from("sample-time[minutes]\twhole-blood[kBq/cc]\n0.5\t11.5\n1.0\t33.0\n"),
    },
  ]);
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "blood" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        subject: "02",
        session: "pet1",
        omitIdentifiers: true,
        bloodRecording: "manual",
      },
    });
  });

  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state), {
      timeout: 60000,
    })
    .toBe("succeeded");
  const report = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).report);
  expect(report.provenance.sourceKind).toBe("dicom");
  expect(report.provenance.dims).toEqual([128, 128, 89, 1]);
  expect(report.artifacts.nifti.filename).toBe("sub-02_ses-pet1_trc-FDG_pet.nii.gz");
  expect(report.artifacts.bids.filename).toBe("sub-02_ses-pet1_pet-bids.zip");
  expect(report.artifacts.bloodTsv.filename).toBe("sub-02_ses-pet1_trc-FDG_recording-manual_blood.tsv");
  expect(report.artifacts.bloodJson.filename).toBe("sub-02_ses-pet1_trc-FDG_recording-manual_blood.json");

  for (const artifactId of ["nifti", "sidecar", "bids", "bloodTsv", "bloodJson"]) {
    const dlPromise = page.waitForEvent("download");
    await page.evaluate((id) => globalThis.neurodeskAutomation.dispatch("download", { artifactId: id }), artifactId);
    const dl = await dlPromise;
    if (artifactId === "sidecar") {
      const sidecar = JSON.parse(readFileSync(await dl.path(), "utf8"));
      expect(sidecar.TracerName).toBe("FDG"); // NOT LEAKED_TRACER
      expect(sidecar.InstitutionName).toBeUndefined();
    } else if (artifactId === "bloodTsv") {
      expect(readFileSync(await dl.path(), "utf8")).toContain("30\t11.5");
    }
  }

  // 2) Consecutive genuine ECAT 7 WebMCP run without blood must NOT reuse prior run's blood or DICOM state
  const ecatRes = await page.request.get(ecatExample.files[0].url);
  expect(ecatRes.ok()).toBe(true);
  const ecatBytes = await ecatRes.body();

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "ECAT7_multiframe.v.gz",
    mimeType: "application/gzip",
    buffer: ecatBytes,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        subject: "03",
        omitIdentifiers: true,
      },
    });
  });

  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state), {
      timeout: 120000,
    })
    .toBe("succeeded");
  const ecatReport = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).report);
  expect(ecatReport.provenance.sourceKind).toBe("ecat7");
  expect(ecatReport.provenance.dims).toEqual([256, 256, 207, 3]);
  expect(ecatReport.artifacts.bloodTsv).toBeUndefined();
  expect(ecatReport.artifacts.bloodJson).toBeUndefined();

  const ecatSidecarDlPromise = page.waitForEvent("download");
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("download", { artifactId: "sidecar" }));
  const ecatSidecar = JSON.parse(readFileSync(await (await ecatSidecarDlPromise).path(), "utf8"));
  expect(ecatSidecar.ManufacturersModelName).toBe("Siemens ECAT");

  // Clear inputs must be enabled after an automation-only run and clear the results
  await expect(page.locator("#clearButton")).toBeEnabled();
  await page.locator("#clearButton").click();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);

  // 3) Mixed ECAT + DICOM automation submission must be rejected explicitly (never silently discarding DICOMs)
  await page.locator("#neurodesk-input-transfer").setInputFiles([
    { name: "GeneralElectricSignaPETMR-Aarhus.zip", mimeType: "application/zip", buffer: zipBytes },
    { name: "ECAT7_multiframe.v.gz", mimeType: "application/gzip", buffer: ecatBytes },
  ]);
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", { parameters: { subject: "04" } });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state), {
      timeout: 60000,
    })
    .toBe("failed");
  const mixedSnap = await page.evaluate(async () => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(mixedSnap.error.message).toMatch(/Mixed ECAT 7 .*and DICOM/i);
});

for (const failure of ["download", "empty file"]) {
  test(`a failed ${failure} can retry the same example`, async ({ page }) => {
    const example = examples[0];
    let attempts = 0;
    const realBytes = await (await page.request.get(example.files[0].url)).body();
    await page.route(example.files[0].url, (route) => {
      attempts += 1;
      return attempts === 1
        ? route.fulfill({ status: failure === "download" ? 503 : 200, body: "" })
        : route.fulfill({ status: 200, body: realBytes });
    });
    await page.goto("/");
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();
    await selectExample(page, example.id);
    await expect(page.locator("#runButton")).toBeEnabled({ timeout: 30000 });
    expect(attempts).toBe(2);
  });
}

test("cancelling during example reading prevents late commit and permits retry", async ({ page }) => {
  const example = examples[0];
  const realBytes = await (await page.request.get(example.files[0].url)).body();
  await page.route(example.files[0].url, (route) => route.fulfill({ status: 200, body: realBytes }));
  await page.goto("/");
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      const file = this;
      return new Promise((resolve, reject) => {
        window.finishExampleRead = () => {
          File.prototype.arrayBuffer = read;
          read.call(file).then(resolve, reject);
        };
      });
    };
  });
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await page.waitForFunction(() => typeof window.finishExampleRead === "function");
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishExampleRead());
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 30000 });
});
