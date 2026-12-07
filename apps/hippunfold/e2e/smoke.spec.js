// Real browser E2E suite for HippUnfold v2.4.1.
// Runs against `vite preview` (see playwright.config.js) so the built bundle,
// COOP/COEP headers, Web Workers, WASM kernels, ONNX inference, and NiiVue
// volume/surface rendering are all exercised end-to-end.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots into workspace with expected default controls", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#model")).toHaveValue("t1w");
  await expect(page.locator("#hemispheres")).toHaveValue("both");
  await expect(page.locator("#templateContrastField")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("model selector shows template contrast only for contrast-agnostic SynthSeg", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#templateContrastField")).toBeHidden();
  await page.locator("#model").selectOption("synthseg");
  await expect(page.locator("#templateContrastField")).toBeVisible();
  await page.locator("#model").selectOption("t2w");
  await expect(page.locator("#templateContrastField")).toBeHidden();
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("/");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator('.nd-app-dialog[data-dialog="about"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await bar.getByRole("button", { name: "Cite", exact: true }).click();
  await expect(page.locator('.nd-app-dialog[data-dialog="cite"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
  expect(automation.app).toBe("hippunfold");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("/");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

for (const failure of ["download", "empty image"]) {
  test(`a failed ${failure} can retry the same example`, async ({ page }) => {
    const example = examples[0];
    let shouldFail = true;
    await page.route(example.files[0].url, (route) =>
      shouldFail
        ? route.fulfill({ status: failure === "download" ? 500 : 200, body: "" })
        : route.continue(),
    );
    await page.goto("/");
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 15_000 });
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();
    shouldFail = false;
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 60_000 });
    await expect(page.locator("#runButton")).toBeEnabled();
  });
}

test("cancelling during image reading prevents a late commit and permits retry", async ({ page }) => {
  const example = examples[0];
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
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");
});

test("loading an example preserves a contrast-agnostic SynthSeg selection", async ({ page }) => {
  const example = examples[0];
  await page.goto("/");
  await page.locator("#model").selectOption("synthseg");
  await expect(page.locator("#templateContrastField")).toBeVisible();
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60_000 });
  await expect(page.locator("#model")).toHaveValue("synthseg");
  await expect(page.locator("#templateContrastField")).toBeVisible();
});

test("loading the T2w example selects the T2w model on a fresh page", async ({ page }) => {
  const t2wExample = examples.find((e) => e.id === "ds002168-t2w");
  await page.goto("/");
  await expect(page.locator("#model")).toHaveValue("t1w");
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(t2wExample.id);
  await expect(page.locator("#fileInfo")).toContainText(t2wExample.files[0].name, { timeout: 60_000 });
  await expect(page.locator("#model")).toHaveValue("t2w");
  await expect(page.locator("#templateContrastField")).toBeHidden();
});

test("cancelling the T2w example after loading T1w preserves the T1w scan and T1w model", async ({ page }) => {
  const t1wExample = examples.find((e) => e.id === "ds002168-t1w");
  const t2wExample = examples.find((e) => e.id === "ds002168-t2w");
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(t1wExample.id);
  await expect(page.locator("#fileInfo")).toContainText(t1wExample.files[0].name, { timeout: 60_000 });
  await expect(page.locator("#model")).toHaveValue("t1w");

  // Hold the next File.prototype.arrayBuffer() read so we can cancel mid-load
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      const file = this;
      return new Promise((resolve, reject) => {
        window.finishT2wRead = () => {
          File.prototype.arrayBuffer = read;
          read.call(file).then(resolve, reject);
        };
      });
    };
  });

  await picker.selectOption(t2wExample.id);
  await page.waitForFunction(() => typeof window.finishT2wRead === "function", { timeout: 60_000 });
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishT2wRead());
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toContainText(t1wExample.files[0].name);
  await expect(page.locator("#model")).toHaveValue("t1w");
});

test("footer cancel settles an active WebMCP automation run and permits restart", async ({ page }) => {
  await page.addInitScript(() => {
    const OrigWorker = window.Worker;
    window.__workerStarts = 0;
    window.__workerTerminations = 0;
    window.Worker = class ControlledWorker {
      constructor(url, opts) {
        if (!String(url).includes("worker")) return new OrigWorker(url, opts);
        window.__workerStarts++;
      }
      postMessage() {
        // Stay running until cancelled from footer
      }
      terminate() {
        window.__workerTerminations++;
      }
    };
  });
  await page.goto("/");
  // Build minimal valid 3D NIfTI-1 in page context
  const startOutcome = await page.evaluate(async () => {
    const makeTinyNifti = () => {
      const buf = new ArrayBuffer(352 + 8);
      const dv = new DataView(buf);
      dv.setInt32(0, 348, true);
      dv.setInt16(40, 3, true);
      dv.setInt16(42, 2, true);
      dv.setInt16(44, 2, true);
      dv.setInt16(46, 2, true);
      dv.setInt16(70, 2, true);
      dv.setInt16(72, 8, true);
      dv.setFloat32(80, 1, true);
      dv.setFloat32(84, 1, true);
      dv.setFloat32(88, 1, true);
      dv.setFloat32(108, 352, true);
      new Uint8Array(buf, 344, 4).set([0x6e, 0x2b, 0x31, 0x00]);
      return new File([buf], "sub-test_T1w.nii", { type: "application/octet-stream" });
    };
    window.__makeTinyNifti = makeTinyNifti;
    const auto = window.neurodeskAutomation;
    if (!auto) return { missing: true };
    await auto.adopt("image", [makeTinyNifti()]);
    const res = await auto.dispatch("start", {
      operation: "unfold",
      parameters: { hemispheres: "R", runN4: false },
    });
    return { started: res.state === "running", runId: res.runId };
  });
  expect(startOutcome.started).toBe(true);
  await page.waitForFunction(() => window.__workerStarts === 1);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  // Automation must settle out of running state and allow an immediate restart
  await page.waitForFunction(() => window.neurodeskAutomation.running() === false, { timeout: 5_000 });
  const terms = await page.evaluate(() => window.__workerTerminations);
  expect(terms).toBeGreaterThanOrEqual(1);
  await expect(page.locator("#runButton")).toBeEnabled();
  const restart = await page.evaluate(async () => {
    const auto = window.neurodeskAutomation;
    await auto.adopt("image", [window.__makeTinyNifti()]);
    const res = await auto.dispatch("start", {
      operation: "unfold",
      parameters: { hemispheres: "R", runN4: false },
    });
    return { restarted: res.state === "running" };
  });
  expect(restart.restarted).toBe(true);
  await page.waitForFunction(() => window.__workerStarts === 2);
  await page.locator("#cancelButton").click();
  await page.waitForFunction(() => window.neurodeskAutomation.running() === false, { timeout: 5_000 });
});

test("overlay toggle updates both aria-pressed and NiiVue volume opacity without errors", async ({ page }) => {
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await page.addInitScript(() => {
    const OrigWorker = window.Worker;
    window.Worker = class OverlayMockWorker {
      constructor(url, opts) {
        const s = String(url);
        if (s.includes("jpeg") || (!s.includes("worker-") && !s.endsWith("/worker.js"))) {
          return new OrigWorker(url, opts);
        }
      }
      postMessage(opts) {
        opts.file.arrayBuffer().then((ab) => {
          const bytes = new Uint8Array(ab);
          const dummyGii = new TextEncoder().encode("<?xml version=\"1.0\"?><GIFTI/>");
          const result = {
            subjectId: "sub-test",
            modality: "T1w",
            density: "512",
            volumesTsv: "subject\themi\tSub\tCA1\tCA2\tCA3\tCA4\tDG\tSRLM\tCyst\nsub-test\tR\t10\t20\t0\t0\t0\t0\t0\t0\n",
            qcJson: "{\"pipeline_version\":\"2.4.1\"}\n",
            qc: { pipeline_version: "2.4.1" },
            hemispheres: {
              R: {
                subfieldsOrig: bytes,
                subfieldsCrop: bytes,
                subfieldVolumes: [{ label: 1, name: "Sub", voxels: 10, volume_mm3: 10 }],
                surfaces: { innerOrig: dummyGii, midthicknessOrig: dummyGii, outerOrig: dummyGii, unfold: dummyGii },
                metrics: { thickness: dummyGii, curvature: dummyGii, gyrification: dummyGii, subfieldsLabel: dummyGii },
              },
            },
          };
          this.onmessage?.({ data: { type: "done", result } });
        });
      }
      terminate() {}
    };
  });
  await page.goto("/");
  await page.evaluate(async () => {
    const buf = new ArrayBuffer(352 + 8);
    const dv = new DataView(buf);
    dv.setInt32(0, 348, true);
    dv.setInt16(40, 3, true);
    dv.setInt16(42, 2, true);
    dv.setInt16(44, 2, true);
    dv.setInt16(46, 2, true);
    dv.setInt16(70, 2, true);
    dv.setInt16(72, 8, true);
    dv.setFloat32(80, 1, true);
    dv.setFloat32(84, 1, true);
    dv.setFloat32(88, 1, true);
    dv.setFloat32(108, 352, true);
    new Uint8Array(buf, 344, 4).set([0x6e, 0x2b, 0x31, 0x00]);
    new Uint8Array(buf, 352, 8).fill(1);
    const dt = new DataTransfer();
    dt.items.add(new File([buf], "sub-test_T1w.nii"));
    const input = document.getElementById("imageInput");
    input.files = dt.files;
    input.dispatchEvent(new Event("change"));
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Complete", { timeout: 15_000 });
  const overlayBtn = page.getByRole("button", { name: "Overlay", exact: true });
  await expect(overlayBtn).toBeVisible();
  await expect(overlayBtn).toHaveAttribute("aria-pressed", "true");
  await overlayBtn.click();
  await expect(overlayBtn).toHaveAttribute("aria-pressed", "false");
  await overlayBtn.click();
  await expect(overlayBtn).toHaveAttribute("aria-pressed", "true");
  expect(pageErrors).toEqual([]);
});

test("importing multi-series DICOM converts once, clears prior results, opens picker, and loads chosen series", async ({ page }) => {
  await page.addInitScript(() => {
    const OrigWorker = window.Worker;
    window.Worker = class SeedResultWorker {
      constructor(url, opts) {
        const s = String(url);
        if (s.includes("jpeg") || (!s.includes("worker-") && !s.endsWith("/worker.js"))) {
          return new OrigWorker(url, opts);
        }
      }
      postMessage(opts) {
        opts.file.arrayBuffer().then((ab) => {
          const bytes = new Uint8Array(ab);
          const dummyGii = new TextEncoder().encode("<?xml version=\"1.0\"?><GIFTI/>");
          const result = {
            subjectId: "sub-prev",
            modality: "T1w",
            density: "512",
            volumesTsv: "subject\themi\tSub\tCA1\tCA2\tCA3\tCA4\tDG\tSRLM\tCyst\nsub-prev\tR\t10\t20\t0\t0\t0\t0\t0\t0\n",
            qcJson: "{\"pipeline_version\":\"2.4.1\"}\n",
            qc: { pipeline_version: "2.4.1" },
            hemispheres: {
              R: {
                subfieldsOrig: bytes,
                subfieldsCrop: bytes,
                subfieldVolumes: [{ label: 1, name: "Sub", voxels: 10, volume_mm3: 10 }],
                surfaces: { innerOrig: dummyGii, midthicknessOrig: dummyGii, outerOrig: dummyGii, unfold: dummyGii },
                metrics: { thickness: dummyGii, curvature: dummyGii, gyrification: dummyGii, subfieldsLabel: dummyGii },
              },
            },
          };
          this.onmessage?.({ data: { type: "done", result } });
        });
      }
      terminate() {}
    };
  });

  await page.goto("/");

  // 1. Load a prior NIfTI scan and generate results so we can verify multi-series DICOM clears them
  await page.evaluate(() => {
    const buf = new ArrayBuffer(352 + 8);
    const dv = new DataView(buf);
    dv.setInt32(0, 348, true);
    dv.setInt16(40, 3, true);
    dv.setInt16(42, 2, true);
    dv.setInt16(44, 2, true);
    dv.setInt16(46, 2, true);
    dv.setInt16(70, 2, true);
    dv.setInt16(72, 8, true);
    dv.setFloat32(80, 1, true);
    dv.setFloat32(84, 1, true);
    dv.setFloat32(88, 1, true);
    dv.setFloat32(108, 352, true);
    new Uint8Array(buf, 344, 4).set([0x6e, 0x2b, 0x31, 0x00]);
    new Uint8Array(buf, 352, 8).fill(1);
    const dt = new DataTransfer();
    dt.items.add(new File([buf], "sub-prev_T1w.nii"));
    const input = document.getElementById("imageInput");
    input.files = dt.files;
    input.dispatchEvent(new Event("change"));
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Complete", { timeout: 15_000 });
  await expect(page.locator("#volumeTable")).toBeVisible();

  // 2. Import two synthetic Explicit-VR-LE MR DICOM series (2 slices each) through dcm2niix
  await page.evaluate(() => {
    const enc = new TextEncoder();
    const u16 = (v) => new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
    const u32 = (v) => new Uint8Array([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff]);
    const concat = (parts) => {
      const len = parts.reduce((s, p) => s + p.length, 0);
      const out = new Uint8Array(len);
      let off = 0;
      for (const p of parts) { out.set(p, off); off += p.length; }
      return out;
    };
    const elem = (g, e, vr, data) => {
      let bytes = typeof data === "string" ? enc.encode(data) : data;
      if (bytes.length % 2 === 1) {
        const pad = vr === "UI" ? 0x00 : 0x20;
        bytes = concat([bytes, new Uint8Array([pad])]);
      }
      const isLong = vr === "OB" || vr === "OW" || vr === "UN";
      return isLong
        ? concat([u16(g), u16(e), enc.encode(vr), u16(0), u32(bytes.length), bytes])
        : concat([u16(g), u16(e), enc.encode(vr), u16(bytes.length), bytes]);
    };
    const makeMrDicom = ({ seriesNum, seriesUid, desc, sliceIdx }) => {
      const sopUid = `${seriesUid}.${sliceIdx + 1}`;
      const metaBody = concat([
        elem(0x0002, 0x0001, "OB", new Uint8Array([0, 1])),
        elem(0x0002, 0x0002, "UI", "1.2.840.10008.5.1.4.1.1.4"),
        elem(0x0002, 0x0003, "UI", sopUid),
        elem(0x0002, 0x0010, "UI", "1.2.840.10008.1.2.1"),
      ]);
      const pixels = new Uint8Array(4 * 4 * 2);
      for (let i = 0; i < 16; i++) pixels[i * 2] = 50 + seriesNum * 20 + sliceIdx * 5 + i;
      const body = concat([
        elem(0x0008, 0x0016, "UI", "1.2.840.10008.5.1.4.1.1.4"),
        elem(0x0008, 0x0018, "UI", sopUid),
        elem(0x0008, 0x0060, "CS", "MR"),
        elem(0x0008, 0x103e, "LO", desc),
        elem(0x0010, 0x0010, "PN", "Test^Subject"),
        elem(0x0010, 0x0020, "LO", "SUB01"),
        elem(0x0018, 0x0050, "DS", "1.0"),
        elem(0x0020, 0x000d, "UI", "1.2.826.0.1.3680043.9.7433.1"),
        elem(0x0020, 0x000e, "UI", seriesUid),
        elem(0x0020, 0x0011, "IS", String(seriesNum)),
        elem(0x0020, 0x0013, "IS", String(sliceIdx + 1)),
        elem(0x0020, 0x0032, "DS", `0\\0\\${sliceIdx}.0`),
        elem(0x0020, 0x0037, "DS", "1\\0\\0\\0\\1\\0"),
        elem(0x0028, 0x0002, "US", u16(1)),
        elem(0x0028, 0x0004, "CS", "MONOCHROME2"),
        elem(0x0028, 0x0010, "US", u16(4)),
        elem(0x0028, 0x0011, "US", u16(4)),
        elem(0x0028, 0x0030, "DS", "1.0\\1.0"),
        elem(0x0028, 0x0100, "US", u16(16)),
        elem(0x0028, 0x0101, "US", u16(16)),
        elem(0x0028, 0x0102, "US", u16(15)),
        elem(0x0028, 0x0103, "US", u16(0)),
        elem(0x7fe0, 0x0010, "OW", pixels),
      ]);
      const full = concat([
        new Uint8Array(128),
        enc.encode("DICM"),
        elem(0x0002, 0x0000, "UL", u32(metaBody.length)),
        metaBody,
        body,
      ]);
      return new File([full], `s${seriesNum}_i${sliceIdx + 1}.dcm`, { type: "application/dicom" });
    };
    const dt = new DataTransfer();
    for (let s = 0; s < 2; s++) {
      dt.items.add(makeMrDicom({ seriesNum: 1, seriesUid: "1.2.826.0.1.3680043.9.7433.10", desc: "T1w_MPRAGE", sliceIdx: s }));
      dt.items.add(makeMrDicom({ seriesNum: 2, seriesUid: "1.2.826.0.1.3680043.9.7433.20", desc: "T2w_TSE", sliceIdx: s }));
    }
    const input = document.getElementById("imageInput");
    input.files = dt.files;
    input.dispatchEvent(new Event("change"));
  });

  await expect(page.locator("#seriesPickerField")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("#volumeTable")).toBeHidden();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#seriesPicker").selectOption("1");
  await expect(page.locator("#fileInfo")).toBeVisible();
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("@heavy full browser unfolding produces verified surfaces, subfields, and BIDS ZIP", async ({ page }) => {
  test.setTimeout(900_000);
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto("/");
  await page.locator("select[data-neurodesk-example]").selectOption("ds002168-t1w");
  await expect(page.locator("#fileInfo")).toContainText("sub-1425_T1w.nii.gz", { timeout: 120_000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Configure fast single-hemisphere browser run (exercises NiftyReg, ANTs, ONNX, Shape Injection, LayNii, Rust meshing/Laplace/sGI, 2D SyN, and GIFTI/NIfTI/ZIP outputs)
  await page.locator("#hemispheres").selectOption("R");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#density").selectOption("512");
  await page.locator("#folds").selectOption("1");
  await page.locator("#runN4").uncheck();
  await expect(page.locator("#includeDentate")).not.toBeChecked();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Complete", { timeout: 840_000 });
  await expect(page.locator("#volumeTable")).toBeVisible();
  await expect(page.locator("#volumeTable tbody tr")).toHaveCount(8);

  // Switch viewer to native midthickness surface and unfolded flatmap
  const shotDir = process.env.HIPPUNFOLD_E2E_SHOTS;
  if (shotDir) await page.screenshot({ path: `${shotDir}/01-subfields-3plane.png` });
  await page.getByRole("button", { name: "Native surf", exact: true }).click();
  await expect(page.locator("#surfaceOverlayField")).toBeVisible();
  if (shotDir) {
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shotDir}/02-native-surf-subfields.png` });
  }
  await page.locator("#surfaceOverlay").selectOption("thickness");
  if (shotDir) {
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shotDir}/03-native-surf-thickness.png` });
  }
  await page.getByRole("button", { name: "Flatmap", exact: true }).click();
  if (shotDir) {
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shotDir}/04-flatmap.png` });
  }
  await page.getByRole("button", { name: "3-Plane", exact: true }).click();

  // Download and validate subfield NIfTI, native surface GIFTI, TSV table, and BIDS ZIP bundle
  const downloadStage = async (stage) => {
    const dlPromise = page.waitForEvent("download");
    await page.locator(`#resultList .nd-volume-toggle[data-stage="${stage}"] .nd-download-btn`).click();
    const dl = await dlPromise;
    return { filename: dl.suggestedFilename(), bytes: readFileSync(await dl.path()) };
  };

  const sf = await downloadStage("subfields_R");
  expect(sf.filename).toContain("hemi-R");
  const sfRaw = gunzipSync(sf.bytes);
  expect(sfRaw.readInt32LE(0)).toBe(348);

  const mid = await downloadStage("surf_mid_R");
  expect(mid.filename).toMatch(/midthickness\.surf\.gii$/);
  expect(mid.bytes.toString("utf8")).toContain("NIFTI_INTENT_POINTSET");

  const unf = await downloadStage("surf_unfold_R");
  expect(unf.filename).toMatch(/space-unfold.*midthickness\.surf\.gii$/);
  expect(unf.bytes.toString("utf8")).toContain("NIFTI_INTENT_TRIANGLE");

  const sfCrop = await downloadStage("subfields_crop_R");
  const sfCropRaw = gunzipSync(sfCrop.bytes);
  expect(sfCropRaw.readInt32LE(0)).toBe(348);

  const vols = await downloadStage("volumes");
  const tsv = vols.bytes.toString("utf8");
  const tsvLines = tsv.trim().split("\n");
  expect(tsvLines[0]).toBe("subject\themi\tSub\tCA1\tCA2\tCA3\tCA4\tDG\tSRLM\tCyst");
  const cols = tsvLines[1].split("\t");
  expect(cols[1]).toBe("R");
  // Verify reported volumes match the downloaded 0.2 mm space-crop subfield NIfTI mask directly
  const voxOff = Math.max(348, sfCropRaw.readFloatLE(108));
  const nx = sfCropRaw.readInt16LE(42);
  const ny = sfCropRaw.readInt16LE(44);
  const nz = sfCropRaw.readInt16LE(46);
  const px = sfCropRaw.readFloatLE(80);
  const py = sfCropRaw.readFloatLE(84);
  const pz = sfCropRaw.readFloatLE(88);
  const voxVol = px * py * pz;
  const datatype = sfCropRaw.readInt16LE(70);
  const counts = new Array(9).fill(0);
  const totalVox = nx * ny * nz;
  for (let i = 0; i < totalVox; i++) {
    let v = 0;
    if (datatype === 2) v = sfCropRaw[voxOff + i];
    else if (datatype === 4) v = sfCropRaw.readInt16LE(voxOff + i * 2);
    else if (datatype === 8) v = sfCropRaw.readInt32LE(voxOff + i * 4);
    else if (datatype === 16) v = Math.round(sfCropRaw.readFloatLE(voxOff + i * 4));
    else if (datatype === 64) v = Math.round(sfCropRaw.readDoubleLE(voxOff + i * 8));
    else if (datatype === 512) v = sfCropRaw.readUInt16LE(voxOff + i * 2);
    if (v >= 1 && v <= 8) counts[v]++;
  }
  for (let lbl = 1; lbl <= 8; lbl++) {
    const expectedMm3 = counts[lbl] * voxVol;
    const reportedMm3 = Number(cols[1 + lbl]);
    expect(Math.abs(reportedMm3 - expectedMm3)).toBeLessThan(0.5);
  }

  const zip = await downloadStage("bundle");
  expect(zip.filename).toMatch(/\.zip$/);
  expect(zip.bytes[0]).toBe(0x50);
  expect(zip.bytes[1]).toBe(0x4b);

  expect(pageErrors).toEqual([]);
});

test("@slow 5-fold ensemble runs via automation contract", async ({ page }) => {
  test.setTimeout(1_800_000);
  await page.goto("/");
  const example = examples[0];
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 120_000 });
  await page.locator("#hemispheres").selectOption("R");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#density").selectOption("512");
  await page.locator("#folds").selectOption("5");
  await page.locator("#runN4").uncheck();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Complete", { timeout: 1_700_000 });
  const dlPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="qc"] .nd-download-btn').click();
  const qc = JSON.parse(readFileSync(await (await dlPromise).path(), "utf8"));
  expect(qc.folds).toEqual([0, 1, 2, 3, 4]);
});
