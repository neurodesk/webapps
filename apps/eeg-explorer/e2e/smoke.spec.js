// Real browser smoke test for EEG Explorer.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

function padAscii(str, len) {
  const out = new Uint8Array(len);
  out.fill(0x20);
  for (let i = 0; i < Math.min(str.length, len); i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function makeTinyEdf(channelLabels = ["Fp1", "Fp2", "O1", "O2"]) {
  const ns = channelLabels.length;
  const fs = 128;
  const numRecords = 4;
  const headerBytes = 256 + ns * 256;
  const recBytes = ns * fs * 2;
  const buf = new Uint8Array(headerBytes + numRecords * recBytes);
  const dv = new DataView(buf.buffer);
  buf.set(padAscii("0", 8), 0);
  buf.set(padAscii("SECRET_PATIENT_NAME", 80), 8);
  buf.set(padAscii("SECRET_RECORDING_ID", 80), 88);
  buf.set(padAscii("01.01.24", 8), 168);
  buf.set(padAscii("12.00.00", 8), 176);
  buf.set(padAscii(String(headerBytes), 8), 184);
  buf.set(padAscii(String(numRecords), 8), 236);
  buf.set(padAscii("1", 8), 244);
  buf.set(padAscii(String(ns), 4), 252);
  let off = 256;
  const write = (w, fn) => {
    for (let i = 0; i < ns; i++) buf.set(padAscii(String(fn(i)), w), off + i * w);
    off += ns * w;
  };
  write(16, (i) => channelLabels[i]);
  write(80, () => "");
  write(8, () => "uV");
  write(8, () => -1000);
  write(8, () => 1000);
  write(8, () => -10000);
  write(8, () => 10000);
  write(80, () => "");
  write(8, () => fs);
  write(32, () => "");
  let pos = headerBytes;
  for (let r = 0; r < numRecords; r++) {
    for (let c = 0; c < ns; c++) {
      for (let s = 0; s < fs; s++) {
        const t = (r * fs + s) / fs;
        const v = Math.round(150 * Math.sin(2 * Math.PI * 10 * t + c * 0.4));
        dv.setInt16(pos + s * 2, v, true);
      }
      pos += fs * 2;
    }
  }
  return Buffer.from(buf);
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

test("64-ch EDF and 32-ch 24-bit BDF examples run, switch all 5 views, export verified CSV/SVG/JSON, and protect privacy", async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.goto("./");

  await expect(page.locator("#recordingInput")).toHaveAttribute("data-neurodesk-input", "dataset");

  // Example 1: 64-channel Eyes-Closed EDF (ds003775)
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[0].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });
  await expect(page.locator("#fileInfo")).toContainText("64 EEG ch");
  // Raw EEG traces must render immediately on load before clicking Analyze EEG
  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#gl1")).toBeVisible();
  await expect(page.locator("#location")).toContainText("Raw preview");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });

  // Switch across all 5 viewer tabs
  for (const label of ["PSD", "Spectrogram", "Topomap", "Band power", "Traces"]) {
    await page.locator(".nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
    if (label === "Band power") {
      await expect(page.locator("#report table tbody tr")).toHaveCount(64);
    } else {
      await expect(page.locator("#gl1")).toBeVisible();
    }
  }

  // Verify downloaded metrics CSV, topomap SVG, and provenance JSON
  const [metricsDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="metrics"] .nd-download-btn').click(),
  ]);
  const metricsText = await readFile(await metricsDl.path(), "utf8");
  const lines = metricsText.trim().split("\n");
  expect(lines.length).toBe(65);
  const oz = lines.find((l) => l.startsWith("Oz,Oz,good,"));
  expect(oz).toBeTruthy();

  const [topoDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="topomap"] .nd-download-btn').click(),
  ]);
  const topoSvg = await readFile(await topoDl.path(), "utf8");
  expect(topoSvg).toContain("<svg");

  const [provDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] .nd-download-btn').click(),
  ]);
  const prov = JSON.parse(await readFile(await provDl.path(), "utf8"));
  expect(prov.recording.eegChannelCount).toBe(64);
  expect(prov.recording.goodChannelCount).toBe(64);
  expect(Math.abs(prov.summary.bands.alpha.relMedianPct - 64.41)).toBeLessThan(0.5);

  // Example 2: 32-channel 24-bit BDF (ds002778, 60 Hz notch, excludes 8 EXG + Status)
  await picker.selectOption(examples[1].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });
  await expect(page.locator("#notchHz")).toHaveValue("60");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });

  const [prov2Dl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] .nd-download-btn').click(),
  ]);
  const prov2 = JSON.parse(await readFile(await prov2Dl.path(), "utf8"));
  expect(prov2.recording.format).toBe("BDF");
  expect(prov2.recording.eegChannelCount).toBe(32);
  expect(prov2.recording.nonEegChannelCount).toBe(9);
  expect(prov2.preprocessing.appliedNotchFreqs).toContain(60);
});

test("personal EDF drop + Undo restores previous recording and strips patient/recording IDs from provenance", async ({
  page,
}) => {
  await page.goto("./");
  const edfA = makeTinyEdf(["Fp1", "Fp2", "O1", "O2"]);
  const edfB = makeTinyEdf(["F3", "F4", "C3", "C4"]);

  await page.locator("#recordingInput").setInputFiles({
    name: "subj_a.edf",
    mimeType: "application/octet-stream",
    buffer: edfA,
  });
  await expect(page.locator("#recordingFiles")).toContainText("subj_a.edf");

  // Page-wide drop replaces recording A with B
  await page.evaluate((arr) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(arr)], "subj_b.edf", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, Array.from(edfB));
  await expect(page.locator("#recordingFiles")).toContainText("subj_b.edf");

  // Undo restores recording A
  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#recordingFiles")).toContainText("subj_a.edf");

  // Run analysis on A and verify patient/recording IDs never leak into provenance
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 30000 });
  const [provDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] .nd-download-btn').click(),
  ]);
  const provText = await readFile(await provDl.path(), "utf8");
  expect(provText).not.toContain("SECRET_PATIENT_NAME");
  expect(provText).not.toContain("SECRET_RECORDING_ID");

  // Dropping an invalid file between A and C must NOT poison Undo: Undo after C must restore A
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([1, 2, 3, 4])], "corrupt.edf", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#statusText")).toContainText(/too small|valid|error|header/i, { timeout: 10000 });
  await expect(page.locator("#recordingFiles")).toContainText("subj_a.edf");

  await page.evaluate((arr) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(arr)], "subj_c.edf", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, Array.from(edfB));
  await expect(page.locator("#recordingFiles")).toContainText("subj_c.edf");
  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#recordingFiles")).toContainText("subj_a.edf");

  // Invalid high-pass cutoff (> 40 Hz) reports error visibly in status bar instead of failing silently
  await page.locator("#highpassHz").fill("55");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("High-pass cutoff must be between 0 and 40 Hz");
});
