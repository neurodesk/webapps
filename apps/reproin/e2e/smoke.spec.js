// Built-app browser tests (vite preview, see playwright.config.js): shell contract, the example
// through conversion and ZIP download, example failure/retry, cancellation, and a data-gated session.
import { test, expect } from "@playwright/test";
import { verifyStandaloneDialog } from "../../../test-utils/standalone-dialog.mjs";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const example = examples[0];
// ReproIn sessions keep their Investigator/Study root, so the dataset sits below bids/.
const DATASET = "bids/crlab/AgingBrain";
const T1 = `${DATASET}/sub-ro/ses-1/anat/sub-ro_ses-1_T1w`;

async function downloadDataset(page) {
  const downloadPromise = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").first().getByRole("button", { name: "Download", exact: true }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("bids.zip");
  return readFileSync(await download.path());
}

test("app boots cross-origin isolated with the shared app bar", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
});

test("Standalone links the reproinx release with its dcm2niix prerequisite", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-neurodesk-shell-control="standalone"]:visible').first().click();
  const dialog = page.locator("#neurodeskStandaloneDialog");
  await expect(dialog).toContainText("dcm2niix v1.0.20261011 or later");
  // reproinx has no models; an external command line states its own prerequisites instead.
  await expect(dialog).not.toContainText("Models");
  await expect(dialog.getByRole("link", { name: "rordenlab/reproin-rs", exact: true })).toHaveAttribute("href", "https://github.com/rordenlab/reproin-rs");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  // A desktop window can be narrow enough to put Standalone inside Menu.
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.locator(".nd-app-bar:visible .nd-app-bar__disclosure")).toBeVisible();
  await expect(page.locator('[data-neurodesk-shell-control="standalone"]:visible')).toHaveCount(0);
  await verifyStandaloneDialog(page, "reproin");
});

test(`example ${example.id} converts to BIDS and downloads the dataset`, async ({ page }) => {
  test.setTimeout(300000);
  await page.goto("/");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toHaveText(`${example.files.length} DICOM files`, { timeout: 240000 });
  await expect(page.locator("#sessionSummary")).toBeVisible();
  await expect(page.locator("#sessionRows tr").first()).toBeVisible({ timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("BIDS dataset ready", { timeout: 120000 });
  await expect(page.locator("#sessionSummary")).toBeHidden({ timeout: 60000 });
  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#location")).toHaveText(`${T1.slice(5)}.nii.gz`);
  const zip = await downloadDataset(page);
  for (const name of [`${T1}.nii.gz`, `${T1}.json`, `${DATASET}/dataset_description.json`, `${DATASET}/participants.tsv`]) {
    expect(zip.includes(name), name).toBe(true);
  }
  await page.locator(`#resultList .nd-volume-toggle[data-stage="${T1.slice(5)}.nii.gz"] .nd-view-btn`).click();
  await expect(page.locator("#emptyState")).toBeHidden();
});

test("Undo restores an example after a replacement page drop", async ({ page }) => {
  test.setTimeout(180000);
  await page.goto("/");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toHaveText(`${example.files.length} DICOM files`, { timeout: 120000 });
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["replacement"], "replacement.dcm", { type: "application/dicom" }));
    window.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await expect(page.locator("#fileInfo")).toHaveText("1 DICOM file");
  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#fileInfo")).toHaveText(`${example.files.length} DICOM files`);
});

test("cancelling archive creation never publishes the dataset", async ({ page }) => {
  test.setTimeout(300000);
  await page.goto("/");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toHaveText(`${example.files.length} DICOM files`, { timeout: 240000 });
  await page.evaluate(() => {
    const stream = Blob.prototype.stream;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    window.releaseArchive = () => { Blob.prototype.stream = stream; release(); };
    Blob.prototype.stream = function () {
      const output = stream.call(this);
      const getReader = output.getReader.bind(output);
      output.getReader = (...args) => {
        const reader = getReader(...args);
        const read = reader.read.bind(reader);
        reader.read = async () => {
          window.archiveStarted = true;
          await gate;
          return read();
        };
        return reader;
      };
      return output;
    };
  });
  await page.locator("#runButton").click();
  await page.waitForFunction(() => window.archiveStarted === true, null, { timeout: 120000 });
  await page.locator("#cancelButton").click();
  await page.evaluate(() => window.releaseArchive());
  await expect(page.locator("#statusText")).toHaveText("Conversion cancelled", { timeout: 120000 });
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("a failed example download can retry", async ({ page }) => {
  test.setTimeout(90000);
  const directory = process.env.REPROIN_E2E_DICOM_DIR;
  test.skip(!directory, "run node scripts/e2e-test-data.mjs reproin and export REPROIN_E2E_DICOM_DIR");
  let attempts = 0;
  // CI provisions the checksummed example. Keep retry behavior independent of the remote host.
  for (const file of example.files) {
    const body = readFileSync(join(directory, file.name));
    await page.context().route(file.url, (route) => {
      if (file === example.files[0] && ++attempts === 1) {
        return route.fulfill({ status: 503, body: "" });
      }
      return route.fulfill({ status: 200, contentType: "application/dicom", body });
    });
  }
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await expect(page.locator("#runButton")).toBeDisabled();
  await picker.selectOption(example.id);
  const selector = page.locator("[data-neurodesk-examples]");
  await expect(selector).not.toHaveAttribute("data-example-state", "loading", { timeout: 60000 });
  expect(await selector.getAttribute("data-example-state"), await selector.innerText()).toBe("ready");
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(attempts).toBe(2);
});

test("cancelling a conversion leaves no result and permits a rerun", async ({ page }) => {
  await page.goto("/");
  // A converter worker that never answers holds the run open until cancelled.
  await page.evaluate(() => {
    globalThis.RealWorker = globalThis.Worker;
    globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} };
  });
  await page.locator("#dicomInput").setInputFiles({ name: "slice.dcm", mimeType: "application/dicom", buffer: Buffer.from("dicom") });
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Conversion cancelled");
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#sessionSummary")).toBeVisible();
  await expect(page.locator("#sessionLead")).not.toContainText("Inspecting");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#runButton")).toBeEnabled();
});

// The example session as a folder upload (`node scripts/e2e-test-data.mjs reproin`), or any local
// ReproIn session. REPROIN_E2E_ZIP_OUT saves the ZIP for comparison with the native reproinx output.
test("a local ReproIn session converts to BIDS", async ({ page }) => {
  const dir = process.env.REPROIN_E2E_DICOM_DIR;
  test.skip(!dir, "set REPROIN_E2E_DICOM_DIR to a ReproIn DICOM session");
  test.setTimeout(300000);
  await page.goto("/");
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => join(entry.parentPath, entry.name));
  await page.locator("#dicomInput").setInputFiles(files);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("BIDS dataset ready", { timeout: 240000 });
  await expect(page.locator("#statusText")).not.toContainText("failed");
  const zip = await downloadDataset(page);
  for (const name of ["/dataset_description.json", "_bold.nii.gz", "_epi.nii.gz", "_scans.tsv"]) expect(zip.includes(name), name).toBe(true);
  if (process.env.REPROIN_E2E_ZIP_OUT) writeFileSync(process.env.REPROIN_E2E_ZIP_OUT, zip);
});
