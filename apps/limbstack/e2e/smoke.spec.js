import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { download as downloadOutput } from "../../../test-utils/analysis-workflow.mjs";
import { verifyOffline } from "../test/offline.mjs";
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync, unzipSync } from "fflate";
import { writeNiftiBuffer } from "@neurodesk/limbstack/nifti";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = [...regressionFixtures('limbstack'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];

/** A small volume with a bright cylinder. */
const nifti = (name, outside, inside, z = 0) => ({
  name,
  mimeType: "application/octet-stream",
  buffer: Buffer.from(writeNiftiBuffer({
    dims: [32, 32, 8],
    affine: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 5, z, 0, 0, 0, 1],
    data: Float32Array.from({ length: 8192 }, (_, i) => (Math.hypot((i % 32) - 16, (Math.floor(i / 32) % 32) - 16) < 10 ? inside : outside)),
    datatype: "float32",
  })),
});

test.describe("LimbStack MRI", () => {
  test("boots into workspace with COOP/COEP cross-origin isolation active", async ({ page }) => {
    await page.goto("./");
    await expect(page.locator("#viewer")).toBeVisible();
    await expect(page.locator("#statusText")).toContainText("Drag and drop files");
    await expect(page.locator("#runButton")).toBeDisabled();
    const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
    expect(isolated).toBe(true);
  });

  test("loads hosted synthetic 3-stack limb example, processes all modalities, displays report, and downloads outputs", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("./");

    // Select hosted synthetic 3-stack limb example
    const selector = page.locator("select[data-neurodesk-example]");
    await expect(selector).toBeVisible();
    await addRegressionFixture(page, regressionFixtures('limbstack')[0]);
    await selectExample(page, "synthetic-lower-limb");

    // Wait for classification summary to appear and Run to enable
    await expect(page.locator("#fileInfo")).toContainText("3 stacks", { timeout: 30_000 });
    await expect(page.locator("#fileInfo")).toContainText("FSE 3");
    await expect(page.locator("#fileInfo")).toContainText("UTE 2");
    await expect(page.locator("#fileInfo")).toContainText("DTI 3 AP+PA");
    await expect(page.locator("#runButton")).toBeEnabled();
    const preview = await page.locator("#gl1").screenshot();

    // Run full multi-stack processing with real WASM engines (mrdegibbs, PyHySCO, Shoreline, Greedy)
    await page.locator("#tractSettings > summary").click();
    await page.locator("#trackScale").selectOption("0.25");
    await page.locator("#runButton").click();
    const outputsAtFullProgress = await page.waitForFunction(() => {
      const outputs = document.querySelectorAll("#resultList [data-stage]").length;
      return document.querySelector("#status progress").value === 1 && { outputs };
    }, null, { timeout: 120_000 });
    expect((await outputsAtFullProgress.jsonValue()).outputs).toBeGreaterThan(0);
    await expect(page.locator("#statusText")).toContainText("Done");
    await expect(page.locator("#technicalLog")).toContainText("Applied mrdegibbs ringing removal");
    await expect(page.locator("#technicalLog")).not.toContainText("Gibbs correction continues on one thread");
    await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

    // Verify LabelLegend rendered color swatches for GM and SOL and NiiVue viewer loaded output
    await expect(page.locator("#legendBar .nd-legend-swatch")).toHaveCount(2);
    await expect(page.locator("#emptyState")).toBeHidden();

    // Verify all expected output stages exist (including editable limb compartment body mask)
    for (const stage of ["fse-stitched", "fse-resampled", "body-mask", "ute-des", "dti-stitched", "fa", "md", "labels", "tracts", "metrics"]) {
      await expect(page.locator(`#resultList .nd-volume-toggle[data-stage="${stage}"]`)).toBeVisible();
    }
    // Exercise NiiVue 1.0 rendering across mask, labels, overlay, and 3D tract layers
    for (const stage of ["body-mask", "labels", "ute-des", "fa", "tracts"]) {
      await page.locator(`#resultList .nd-volume-toggle[data-stage="${stage}"] .nd-view-btn`).click();
    }
    const editButtons = page.locator("#resultList").getByRole("button", { name: "Edit" });
    await expect(editButtons).toHaveCount(2);
    // Open the built-in MaskEditor on the limb body mask and cancel cleanly
    await editButtons.first().click();
    await expect(page.getByRole("button", { name: "Apply" })).toBeVisible({ timeout: 10_000 });
    // Nothing may replace the results or start a run under an open edit
    for (const id of ["runButton", "retrackButton", "downloadAllButton", "openTractStudio", "imageInput", "segInput", "transformInput"]) {
      await expect(page.locator(`#${id}`)).toBeDisabled();
    }
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Apply" })).toBeHidden({ timeout: 5_000 });
    await expect(page.locator("#runButton")).toBeEnabled();
    await expect(page.locator("#openTractStudio")).toBeEnabled();

    // Verify Shoreline + PyHySCO + Greedy succeeded without falling back silently or viewer render errors
    const logText = await page.locator("#technicalLog").textContent();
    expect(logText).not.toContain("SDC/Eddy skipped");
    expect(logText).not.toContain("eddy.rotated_bvecs");
    expect(logText).not.toContain("Viewer render warning");

    // Switch to Report tab and confirm GM & SOL quantitative metrics
    await page.locator('.nd-view-tab[data-view="report"]').click();
    await expect(page.locator("#reportView")).toBeVisible();
    await expect(page.locator("#metricsBody")).toContainText("Medial Gastrocnemius");
    await expect(page.locator("#metricsBody")).toContainText("Soleus");

    // Download CSV metrics and verify header & rows
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#downloadCsvBtn").click(),
    ]);
    expect(download.suggestedFilename()).toBe("muscle_metrics.csv");
    const stream = await download.createReadStream();
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    const csv = Buffer.concat(chunks).toString("utf8");
    expect(csv).toContain("ROI,Muscle");
    expect(csv).toContain("GM,Medial Gastrocnemius");
    expect(csv).toContain("SOL,Soleus");

    // The bundle holds the same volumes as the individual downloads, and the study cannot change while it is built
    const pendingBundle = page.waitForEvent("download");
    const inputsHeld = await page.evaluate(() => {
      document.querySelector("#downloadAllButton").click();
      return document.querySelector("#imageInput").disabled;
    });
    expect(inputsHeld).toBe(true);
    const bundle = readFileSync(await (await pendingBundle).path());
    await expect(page.locator("#imageInput")).toBeEnabled();
    const { bytes: fa } = await downloadOutput(page, '#resultList [data-stage="fa"] .nd-download-btn');
    const bundled = unzipSync(new Uint8Array(bundle));
    expect(Object.keys(bundled)).toEqual(expect.arrayContaining(["DTI_FA.nii.gz", "DTI_tensor.nii.gz", "tracts/GM.tck", "muscle_metrics.csv", "provenance.json"]));
    expect(Buffer.from(gunzipSync(bundled["DTI_FA.nii.gz"])).equals(Buffer.from(gunzipSync(new Uint8Array(fa))))).toBe(true);

    // Re-run tractography with updated FA cutoff (tractSettings is already open)
    await page.locator("#faCutoff").fill("0.15");
    await page.locator("#retrackButton").click();
    await expect(page.locator("#statusText")).toContainText("Tractography updated", { timeout: 30_000 });

    // A painted label edit survives a click on another result, and Apply puts it in the outputs
    const labels = () => downloadOutput(page, '#resultList [data-stage="labels"] .nd-download-btn').then(({ bytes }) => gunzipSync(new Uint8Array(bytes)));
    const before = await labels();
    await editButtons.last().click();
    await expect(page.getByRole("button", { name: "Apply" })).toBeVisible({ timeout: 10_000 });
    await page.locator('.nd-view-tab[data-view="coronal"]').click();
    const canvas = await page.locator("#gl1").boundingBox();
    await page.mouse.move(canvas.x + canvas.width * 0.1, canvas.y + canvas.height * 0.1);
    await page.mouse.down();
    await page.mouse.move(canvas.x + canvas.width * 0.7, canvas.y + canvas.height * 0.7, { steps: 12 });
    await page.mouse.up();
    await page.locator('#resultList [data-stage="fa"] .nd-view-btn').click();
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(page.locator("#statusText")).toContainText("Tractography updated", { timeout: 30_000 });
    expect(Buffer.from(await labels()).equals(Buffer.from(before))).toBe(false);

    // Cancelling a new run drops the tractography state, so label editing is refused before anyone draws
    await page.locator("#runButton").click();
    await page.locator("#cancelButton").click();
    await expect(page.locator("#statusText")).toContainText("Processing cancelled");
    await expect(page.locator("#retrackButton")).toBeDisabled();
    await editButtons.last().click();
    await expect(page.locator("#statusText")).toContainText("Process the study again");
    await expect(page.getByRole("button", { name: "Apply" })).toBeHidden();

    // A new study replaces the old results while the tracts still load, the report waits for them and its tab is open
    await page.evaluate(() => {
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (...args) {
        if (args[0]?.type || globalThis.releaseView) send.apply(this, args); // the app's own workers have a type
        else globalThis.releaseView = () => send.apply(this, args);
      };
    });
    await page.locator('#resultList [data-stage="tracts"] .nd-view-btn').click();
    await page.waitForFunction(() => globalThis.releaseView);
    await page.locator('#resultList [data-stage="metrics"] .nd-view-btn').click();
    await page.locator('.nd-view-tab[data-view="report"]').click();
    await expect(page.locator("#metricsBody")).toContainText("Soleus");
    const loaded = selectExample(page, "synthetic-lower-limb");
    await expect(page.locator("#resultList [data-stage]")).toHaveCount(0, { timeout: 30_000 });
    const early = await Promise.race([loaded.then(() => true), page.waitForTimeout(3000)]);
    expect(early, "the new study waits for the view in progress").toBeUndefined();
    await page.evaluate(() => globalThis.releaseView());
    await loaded;
    await expect(page.locator("#reportView")).toBeHidden();
    await expect(page.locator("#metricsBody tr")).toHaveCount(0);
    await page.locator("#technicalLog .nd-console-title").click(); // opened by the refusal above, it makes the viewer smaller
    await expect.poll(async () => (await page.locator("#gl1").screenshot()).equals(preview)).toBe(true);

    expect(errors).toEqual([]);
  });

  test("an applied label edit stays in use for later runs of the study", async ({ page }) => {
    test.setTimeout(300_000);
    const fixture = regressionFixtures("limbstack")[0];
    const files = fixture.files.filter(({ name }) => /fse|12dir_AP|label/i.test(name));
    const status = page.locator("#statusText");
    const run = async (click) => {
      await click();
      await expect(page.locator("#cancelButton")).toBeVisible({ timeout: 30_000 });
      await expect(status).toContainText("Done", { timeout: 120_000 });
    };
    const labels = () => downloadOutput(page, '#resultList [data-stage="labels"] .nd-download-btn')
      .then(({ bytes }) => Buffer.from(gunzipSync(new Uint8Array(bytes))).toString("base64"));
    // Each edit paints a line at its own height, so that every edit changes other voxels
    const edit = async (stage, height) => {
      await page.locator(`#resultList [data-stage="${stage}"]`).getByRole("button", { name: "Edit" }).click();
      await expect(page.getByRole("button", { name: "Apply" })).toBeVisible({ timeout: 10_000 });
      await page.locator('.nd-view-tab[data-view="coronal"]').click();
      const canvas = await page.locator("#gl1").boundingBox();
      const y = canvas.y + canvas.height * height;
      await page.mouse.move(canvas.x + canvas.width * 0.3, y);
      await page.mouse.down();
      await page.mouse.move(canvas.x + canvas.width * 0.7, y, { steps: 12 });
      await page.mouse.up();
      await page.getByRole("button", { name: "Apply" }).click();
    };
    await page.goto("./");
    await addRegressionFixture(page, { ...fixture, id: "one-direction", files });
    await selectExample(page, "one-direction");
    // Keep the runs short: this test is about the labels
    await page.locator("#dtiSettings > summary").click();
    await page.locator("#optDegibbs").uncheck();
    await page.locator("#optSdcEddy").uncheck();
    await page.locator("#tractSettings > summary").click();
    await page.locator("#optTrack").uncheck();
    await page.locator("#trackScale").selectOption("0.25");
    await run(() => page.locator("#runButton").click());
    await expect(page.locator("#retrackButton")).toBeDisabled();
    await expect(page.locator('#resultList [data-stage="tracts"]')).toHaveCount(0);
    const original = await labels();
    await edit("labels", 0.3);
    await expect(status).toContainText("Muscle metrics updated", { timeout: 120_000 });
    await expect(page.locator('#resultList [data-stage="tracts"]')).toHaveCount(0);
    await expect(page.locator("#openTractStudio")).toBeHidden();
    const [bundleDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#downloadAllButton").click(),
    ]);
    const bundled = unzipSync(new Uint8Array(readFileSync(await bundleDownload.path())));
    expect(Object.keys(bundled).filter((name) => /\.(tck|vtk|trx)$/i.test(name))).toEqual([]);
    expect(JSON.parse(Buffer.from(bundled["provenance.json"]).toString("utf8")).retracked).toBe(false);
    await expect(page.locator("#retrackButton")).toBeDisabled();
    await page.locator("#optTrack").check();
    await expect(page.locator("#retrackButton")).toBeEnabled();
    await page.locator("#optTrack").uncheck();
    await expect(page.locator("#retrackButton")).toBeDisabled();
    const edited = await labels();
    expect(edited).not.toBe(original);

    await run(() => edit("body-mask", 0.4));
    expect(await labels() === edited, "a body mask edit keeps the label edit").toBe(true);

    await page.locator("#cancelButton").evaluate((button) => {
      new MutationObserver((_, observer) => {
        if (button.hidden) return;
        observer.disconnect();
        button.click();
      }).observe(button, { attributes: true });
    });
    await edit("labels", 0.5);
    await expect(status).toHaveText("Muscle metrics update cancelled (your label edits are kept)", { timeout: 30_000 });
    await run(() => page.locator("#runButton").click());
    const editedTwice = await labels();
    expect([original, edited].includes(editedTwice), "a cancelled re-tracking keeps the label edit").toBe(false);

    await page.evaluate(() => {
      const { postMessage } = Worker.prototype;
      Worker.prototype.postMessage = function (message, ...rest) {
        if (message?.type !== "retrack") return postMessage.call(this, message, ...rest);
        Worker.prototype.postMessage = postMessage;
        throw new Error("Re-tracking failed");
      };
    });
    await edit("labels", 0.7);
    await expect(status).toHaveText("Re-tracking failed (your label edits are kept)", { timeout: 30_000 });
    await page.locator("#optTrack").check();
    await expect(page.locator("#retrackButton")).toBeDisabled(); // its worker still has the labels from before the edit
    await page.locator("#optTrack").uncheck();
    await page.locator("#bodyPart").selectOption("thigh");
    await run(() => page.locator("#runButton").click());
    const last = await labels();
    expect([original, edited, editedTwice].includes(last), "a failed re-tracking or a switch to the thigh keeps the label edit").toBe(false);

    await page.locator("#segmentationMode").selectOption("uploaded");
    await run(() => page.locator("#runButton").click());
    await expect(status).toContainText("label edits not used");
    expect(await labels() === original, "another segmentation setting does not use the label edit").toBe(true);
    await page.locator("#segmentationMode").selectOption("auto");
    await run(() => page.locator("#runButton").click());
    expect(await labels() === last, "the first setting uses the label edit again").toBe(true);

    await selectExample(page, "one-direction");
    await run(() => page.locator("#runButton").click());
    expect(await labels() === original, "a newly loaded study starts without label edits").toBe(true);
  });

  test("erasing all muscle labels keeps their names selectable so repainted regions keep their muscle name", async ({ page }) => {
    test.setTimeout(180_000);
    const fixture = regressionFixtures("limbstack")[0];
    const baseFiles = fixture.files.filter(({ name }) => /FSE_Leg1|12dir_AP_Leg1/i.test(name));
    const labelData = new Uint16Array(32 * 32 * 3);
    const sliceOffset = 32 * 32; // middle slice k = 1 only, so one axial erase clears every label
    for (let j = 12; j < 18; j++) {
      for (let i = 10; i < 16; i++) labelData[sliceOffset + j * 32 + i] = 8141; // GM_L
      for (let i = 17; i < 23; i++) labelData[sliceOffset + j * 32 + i] = 8131; // SOL_L
    }
    const labelBytes = writeNiftiBuffer({
      dims: [32, 32, 3],
      affine: [-3, 0, 0, 46.5, 0, 3, 0, -46.5, 0, 0, 5, 5, 0, 0, 0, 1],
      data: labelData,
      datatype: "uint16",
    });

    await page.goto("./");
    await addRegressionFixture(page, { ...fixture, id: "one-stack-labels", files: baseFiles, automation: undefined });
    await selectExample(page, "one-stack-labels");
    await page.locator("#segInput").setInputFiles({
      name: "muscle_labels.nii.gz",
      mimeType: "application/octet-stream",
      buffer: Buffer.from(labelBytes),
    });
    await expect(page.locator("#statusText")).toContainText("Added 1 muscle segmentation file(s)");
    await page.locator("#dtiSettings > summary").click();
    await page.locator("#optDegibbs").uncheck();
    await page.locator("#optSdcEddy").uncheck();
    await page.locator("#tractSettings > summary").click();
    await page.locator("#optTrack").uncheck();
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toContainText("Done", { timeout: 120_000 });
    await expect(page.locator("#metricsBody")).toContainText("GM_L");
    await expect(page.locator("#metricsBody")).toContainText("SOL_L");

    const openLabelEditor = async () => {
      await page.locator('#resultList [data-stage="labels"]').getByRole("button", { name: "Edit" }).click();
      await expect(page.getByRole("button", { name: "Apply" })).toBeVisible({ timeout: 10_000 });
    };

    // Erase every labeled voxel on the single populated axial slice
    await openLabelEditor();
    await page.locator('.nd-view-tab[data-view="axial"]').click();
    await page.locator('nd-mask-editor button[data-tool="erase"]').click();
    await page.locator('nd-mask-editor input[type="range"]').fill("25");
    const canvas = await page.locator("#gl1").boundingBox();
    for (const fy of [0.3, 0.5, 0.7]) {
      await page.mouse.move(canvas.x + canvas.width * 0.15, canvas.y + canvas.height * fy);
      await page.mouse.down();
      await page.mouse.move(canvas.x + canvas.width * 0.85, canvas.y + canvas.height * fy, { steps: 12 });
      await page.mouse.up();
    }
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(page.locator("#statusText")).toContainText("Muscle metrics updated · 0 ROI(s)", { timeout: 60_000 });
    await expect(page.locator("#metricsBody tr")).toHaveCount(0);

    // Re-open the editor: previously offered muscle names must still be in the Label select
    await openLabelEditor();
    const labelSelect = page.locator("nd-mask-editor select");
    await expect(labelSelect).toBeVisible();
    const options = await labelSelect.locator("option").allTextContents();
    expect(options).toEqual([
      "1 — GM_L (Medial Gastrocnemius (L))",
      "2 — SOL_L (Soleus (L))",
    ]);

    // Paint SOL_L back and apply: metrics table must show SOL_L / Soleus (L), not ROI1
    await labelSelect.selectOption("2");
    await page.locator('nd-mask-editor input[type="range"]').fill("15");
    await page.locator('.nd-view-tab[data-view="axial"]').click();
    await page.mouse.move(canvas.x + canvas.width * 0.35, canvas.y + canvas.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(canvas.x + canvas.width * 0.65, canvas.y + canvas.height * 0.5, { steps: 12 });
    await page.mouse.up();
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(page.locator("#statusText")).toContainText("Muscle metrics updated · 1 ROI(s)", { timeout: 60_000 });
    await expect(page.locator("#metricsBody")).toContainText("SOL_L");
    await expect(page.locator("#metricsBody")).toContainText("Soleus (L)");
    await expect(page.locator("#metricsBody")).not.toContainText("ROI1");
    await expect(page.locator("#metricsBody")).not.toContainText("Region 1");

    // Repeated edits keep every previously offered muscle name
    await openLabelEditor();
    await expect(labelSelect.locator("option")).toHaveText([
      "1 — GM_L (Medial Gastrocnemius (L))",
      "2 — SOL_L (Soleus (L))",
    ]);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Apply" })).toBeHidden({ timeout: 5_000 });
  });

  for (const [scan, files, size, voxel, offset] of [
    ["FSE", /FSE_Leg1|12dir_AP_Leg1/i, 32, 3, 46.5],
    ["diffusion", /12dir_AP_Leg1/i, 24, 4, 46],
  ]) test(`label editor opens when the label map affine differs from the ${scan} scan by float32 rounding`, async ({ page }) => {
    test.setTimeout(120_000);
    const fixture = regressionFixtures("limbstack")[0];
    const baseFiles = fixture.files.filter(({ name }) => files.test(name));
    const labelData = new Uint16Array(size * size * 14);
    labelData.fill(8141, 7 * size * size, 7 * size * size + 40);
    const shiftedLabels = writeNiftiBuffer({
      dims: [size, size, 14],
      affine: [-voxel, 0, 0, offset, 0, voxel, 0, -offset, 0, 0, 5, -20 + 2e-5, 0, 0, 0, 1],
      data: labelData,
      datatype: "uint16",
    });

    await page.goto("./");
    await addRegressionFixture(page, { ...fixture, id: "shifted-affine", files: baseFiles });
    await selectExample(page, "shifted-affine");
    await page.locator("#segInput").setInputFiles({
      name: "muscle_labels.nii.gz",
      mimeType: "application/octet-stream",
      buffer: Buffer.from(shiftedLabels),
    });
    await expect(page.locator("#statusText")).toContainText("Added 1 muscle segmentation file(s)");
    await page.locator("#dtiSettings > summary").click();
    await page.locator("#optDegibbs").uncheck();
    await page.locator("#optSdcEddy").uncheck();
    await page.locator("#tractSettings > summary").click();
    await page.locator("#optTrack").uncheck();
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toContainText("Done", { timeout: 60_000 });

    await page.locator('#resultList [data-stage="labels"]').getByRole("button", { name: "Edit" }).click();
    await expect(page.getByRole("button", { name: "Apply" })).toBeVisible({ timeout: 10_000 });
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Apply" })).toBeHidden({ timeout: 5_000 });
  });

  test("added masks replace the label map, and a scan is not taken for a transform", async ({ page }) => {
    const fixture = regressionFixtures("limbstack")[0];
    const files = fixture.files.filter(({ name }) => /fse|label/i.test(name));
    const status = page.locator("#statusText");
    await page.goto("./");
    await addRegressionFixture(page, { ...fixture, id: "no-diffusion", files });
    await selectExample(page, "no-diffusion");
    await page.locator("#transformInput").setInputFiles(nifti("Ax_T1_FSE_Leg4.nii", 1, 200));
    await expect(status).toContainText("No Slicer transform found");
    await expect(page.locator("#fileInfo")).toContainText("3 stacks");

    await page.locator("#segInput").setInputFiles([nifti("left_GM.nii", 0, 1), nifti("right_GM.nii", 0, 1)]);
    await expect(status).toContainText("Added 2 muscle segmentation file(s)");
    await page.locator("#runButton").click();
    await expect(status).toContainText("Done", { timeout: 60_000 });
    await expect(page.locator("#technicalLog")).toContainText("muscle_labels.nii.gz is not used");
    await expect(page.locator("#metricsBody")).toContainText("GM_L");
    await expect(page.locator("#metricsBody")).toContainText("GM_R");
    await expect(page.locator('#resultList [data-stage="labels"]')).toHaveCount(0);
  });

  test("a study without diffusion offers no label edit, and stays locked while transforms are read", async ({ page }) => {
    const fixture = regressionFixtures("limbstack")[0];
    const files = fixture.files.filter(({ name }) => /fse|label/i.test(name));
    await page.goto("./");
    await addRegressionFixture(page, { ...fixture, id: "no-diffusion", files });
    await selectExample(page, "no-diffusion");
    await expect(page.locator("#fileInfo")).toContainText("labels loaded");
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toContainText("Done", { timeout: 60_000 });
    await expect(page.locator('#resultList [data-stage="labels"]')).toBeVisible();
    await expect(page.locator("#resultList").getByRole("button", { name: "Edit" })).toHaveCount(1);

    // Files that are still being read cannot end up in the next study
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function () {
        await new Promise((resolve) => { globalThis.finishReading = resolve; });
        return read.call(this);
      };
    });
    const transform = { name: "leg.tfm", mimeType: "text/plain", buffer: Buffer.from("#Insight Transform File V1.0\n") };
    await page.locator("#transformInput").setInputFiles(transform);
    await page.waitForFunction(() => globalThis.finishReading);
    await expect(page.locator("#imageInput")).toBeDisabled();
    await expect(page.locator("#runButton")).toBeDisabled();
    await page.locator("#cancelButton").click();
    await page.evaluate(() => globalThis.finishReading());
    await expect(page.locator("#statusText")).toContainText("Import cancelled");
    await expect(page.locator("#imageInput")).toBeEnabled();

    await page.locator("#transformInput").setInputFiles(transform);
    await page.evaluate(() => globalThis.finishReading());
    await expect(page.locator("#statusText")).toContainText("Added 1 Slicer transform file(s)");
    await expect(page.locator("#runButton")).toBeEnabled();
  });

  test("a drop with a table and an automation run both use their own study", async ({ page }) => {
    const image = (leg) => nifti(`Ax_T1_FSE_Leg${leg}.nii`, 1, 200, leg * 30);
    const loaded = (study) => expect(page.locator("#statusText")).toContainText(`Loaded ${study} `);
    await page.goto("./");
    await page.locator("#imageInput").setInputFiles([image(1), image(2)]);
    await loaded("2 stacks");
    await page.evaluate(([name, base64]) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["id,age"], "demographics.csv"));
      transfer.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name));
      document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }, [image(3).name, image(3).buffer.toString("base64")]);
    await loaded("1 stack");

    // The user opens another study while the run still reads its transform
    const transfer = page.locator("#neurodesk-input-transfer");
    const automation = (command, request) =>
      page.evaluate((args) => globalThis.neurodeskAutomation.dispatch(...args), [command, request]);
    await transfer.setInputFiles(image(3));
    await automation("adopt", { role: "images" });
    await transfer.setInputFiles({ name: "leg.tfm", mimeType: "text/plain", buffer: Buffer.from("1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n") });
    await automation("adopt", { role: "transform" });
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      let reads = 0; // the first is for the checksum in the report
      File.prototype.arrayBuffer = async function () {
        if (this.name === "leg.tfm" && ++reads === 2) await new Promise((resolve) => { globalThis.finishReading = resolve; });
        return read.call(this);
      };
    });
    await automation("start", { operation: "process", parameters: { segmentationMode: "none" } });
    await page.waitForFunction(() => globalThis.finishReading);
    await page.locator("#imageInput").setInputFiles([image(1), image(2)]);
    await loaded("2 stacks");
    await page.evaluate(() => globalThis.finishReading());
    await expect.poll(async () => (await automation("snapshot")).state, { timeout: 30_000 }).toBe("succeeded");
    await expect(page.locator("#fileInfo")).toContainText("1 stack ");
  });

  test("handles example download failure and retries cleanly", async ({ page }) => {
    const example = examples[0];
    let shouldFail = true;
    await page.route(example.files[0].url, (route) =>
      shouldFail
        ? route.fulfill({ status: 500, body: "Internal Server Error" })
        : route.continue(),
    );

    await page.goto("./");
    const selector = page.locator("select[data-neurodesk-example]");
    await addRegressionFixture(page, example);
    await selector.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 20_000 });
    await expect(page.locator("#runButton")).toBeDisabled();

    // Retry should succeed once network recovers
    shouldFail = false;
    await addRegressionFixture(page, example);
    await selectExample(page, example.id);
    await expect(page.locator("#fileInfo")).toContainText("3 stacks");
    await expect(page.locator("#runButton")).toBeEnabled();
  });

  for (const [name, script] of [["crash", 'throw new Error("refused")'], ["never answer", ""]]) {
    test(`Gibbs correction finishes on one thread when its workers ${name}`, async ({ page }) => {
      test.setTimeout(90_000);
      await page.route(/pipeline-worker-[^/]*\.js/, async (route) => {
        const response = await route.fetch();
        const workers = `const Native = self.Worker;
          const url = URL.createObjectURL(new Blob([${JSON.stringify(script)}], { type: "text/javascript" }));
          self.Worker = class extends Native {
            constructor(script, options) { super(/\\/worker-/.test(script) ? url : script, options); }
          };`; // only the Gibbs workers; the distortion correction starts others
        await route.fulfill({ response, body: `${workers}\n${await response.text()}` });
      });
      const fixture = regressionFixtures("limbstack")[0];
      const files = fixture.files.filter((file) => /12dir_AP_Leg[12]/.test(file.name));
      await page.goto("./");
      await addRegressionFixture(page, { ...fixture, id: "diffusion", files });
      await selectExample(page, "diffusion");
      await page.locator("#runButton").click();
      await expect(page.locator("#statusText")).toContainText("Done", { timeout: 60_000 });
      await expect(page.locator("#technicalLog")).toContainText("Gibbs correction continues on one thread");
    });
  }

  test("cancelling an in-flight example download leaves UI clean and allows retry", async ({ page }) => {
    const example = examples[0];
    let releaseHold = null;
    await page.route(example.files[0].url, async (route) => {
      if (releaseHold === null) {
        await new Promise((resolve) => { releaseHold = resolve; });
        await route.abort();
      } else {
        await route.continue();
      }
    });

    await page.goto("./");
    const selector = page.locator("select[data-neurodesk-example]");
    await addRegressionFixture(page, example);
    await selector.selectOption(example.id);

    const cancelBtn = page.getByRole("button", { name: "Cancel example download" });
    await expect(cancelBtn).toBeVisible({ timeout: 10_000 });
    await cancelBtn.click();
    if (releaseHold) releaseHold();

    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(selector).toBeEnabled({ timeout: 10_000 });

    // Retry after cancellation succeeds
    await addRegressionFixture(page, example);
    await selectExample(page, example.id);
    await expect(page.locator("#fileInfo")).toContainText("3 stacks", { timeout: 30_000 });
    await expect(page.locator("#runButton")).toBeEnabled();
  });
});

test("public calf slabs reconstruct the stitched anatomical grid", async ({ page }) => {
  test.setTimeout(180000);
  await page.goto("./");
  const picker = page.locator("select[data-neurodesk-example]");
  await expect(picker.locator("option").nth(1)).toHaveAttribute("value", "bolsterlee-calf-s04");
  const result = await verifyOffline(page, { download: selector => downloadOutput(page, selector) });
  expect(result.filename).toBe("FSE_stitched_native.nii.gz");
});
