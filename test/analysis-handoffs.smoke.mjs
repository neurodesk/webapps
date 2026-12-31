// Run on the composite site to exercise actual same-host, single-use transfers.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { chromium, expect as baseExpect } from "@playwright/test";
import { repoRoot } from "../scripts/lib/apps-registry.mjs";
import { SITES_DIR } from "../scripts/lib/catalog-sites.mjs";
import { exampleCachePath } from "../scripts/lib/example-asset-cache.mjs";
import { siteUnderTest } from "../test-utils/site-catalog.mjs";
import { navigateDeployed } from "../test-utils/deployed-navigation.mjs";
import { waitForAppIsolation } from "../test-utils/deployed-isolation.mjs";
import { openTiffStackPages, writeTiffStack } from "../packages/components/src/file-io/tiff.js";
import { smokeApps } from "../scripts/lib/smoke-apps.mjs";
import { selectExample } from "../test-utils/load-example.mjs";
import { serveSite } from "../test-utils/serve-site.mjs";
import { imageResult, physical, series, volume } from "../packages/analysis-workspace/src/volume.js";

const expect = baseExpect.configure({ timeout: 120000 });
const { apps, siteDir, catalog } = await siteUnderTest();
const sources = smokeApps(apps).apps;
const site = process.env.BASE_URL ? null : await serveSite(process.env.HANDOFF_SITE_DIR ?? siteDir);
// Exercise Table Cleaner on its published Data Science catalogue in local runs too.
const tableSite = site && !catalog && !process.env.HANDOFF_SITE_DIR && sources.some(app => app.id === "table-cleaner")
  ? await serveSite(join(repoRoot, SITES_DIR, "datascience"))
  : null;
const browser = await chromium.launch({
  args: ["--enable-webgl", "--use-gl=angle", "--use-angle=swiftshader"],
});
const cache = process.env.EXAMPLE_ASSET_CACHE;
const failures = [];
async function firstExample(id) {
  const [example] = JSON.parse(await readFile(join(repoRoot, "apps", id, "examples.json"), "utf8"));
  return example;
}
async function loadInput(file) {
  const buffer = cache
    ? await readFile(exampleCachePath(cache, file.url))
    : Buffer.from(await (await fetch(file.url)).arrayBuffer());
  expect(createHash("sha256").update(buffer).digest("hex")).toBe(file.sha256);
  return { name: file.name, mimeType: "application/octet-stream", buffer };
}
async function check(id, target, exercise) {
  const source = sources.find(app => app.id === id);
  if (!source) return;
  expect(apps.some(app => app.id === target), id + " needs a local " + target).toBe(true);
  const page = await browser.newPage({ serviceWorkers: site ? "block" : "allow" });
  page.setDefaultTimeout(90000);
  try {
    const localSite = id === "table-cleaner" && tableSite ? tableSite : site;
    const base = (process.env.BASE_URL || localSite.origin).replace(/\/$/, "") + "/";
    const url = new URL(source.path + "/", base).href;
    await navigateDeployed(page, url);
    await waitForAppIsolation(page, id, url, { optional: true });
    if (id === "brkraw") {
      const example = await firstExample(id);
      if (cache)
        for (const f of example.files)
          await page.route(f.url, (r) =>
            r.fulfill({ path: exampleCachePath(cache, f.url), headers: { "access-control-allow-origin": "*" } })
          );
      await selectExample(page, example.id);
    } else if (id === "cbct-ceph" || id === "limbstack") {
      // Exercise file transfer and scale on real CBCT and diffusion data. The DWI
      // is a brain acquisition, so this checks transport only, not limb anatomy.
      const example = await firstExample(id === "cbct-ceph" ? "tooth-segmentation" : "dwi2trx");
      const files = await Promise.all(example.files.map(loadInput));
      if (id === "limbstack") {
        // Tracking requires a seed region. Use a high-signal mask from the
        // first acquired b=0 frame on the native diffusion grid.
        const scan = files[example.files.findIndex((f) => f.role === "image")];
        const grid = await series(new File([scan.buffer], scan.name));
        const n = grid.dims.reduce((a, b) => a * b);
        const mask = Uint8Array.from(grid.data.subarray(0, n), (v) => Number(v > 475));
        const { bytes } = imageResult("b0 signal", grid, mask, true);
        files.push({ name: "b0-labels.nii", mimeType: "application/x-nifti", buffer: Buffer.from(bytes) });
      }
      await expect(page.locator("#imageInput")).toBeEnabled();
      await page.locator("#imageInput").setInputFiles(files);
      await expect(page.locator("#runButton")).toBeEnabled();
    }
    const send = async (selector) => {
      await page.locator("#runButton").click();
      await expect(page.locator(selector)).toBeVisible({ timeout: 240000 });
      await page.locator(selector).click();
      await page.waitForURL((url) => url.pathname.endsWith("/" + target + "/"));
    };
    await exercise(page, send);
    await expect.poll(() => new URL(page.url()).hash).toBe("");
    expect(new URL(page.url()).origin).toBe(new URL(base).origin);
    console.log("PASS", id, target);
  } catch (error) {
    failures.push([id, target, error.message, await page.locator("#statusText").allTextContents()].join(" "));
    console.error(failures.at(-1));
  } finally {
    await page.close();
  }
}
async function openTable(page, stage, target) {
  await page.locator("#runButton").click();
  const picker = page.locator("#resultList .nd-result-handoff");
  await picker.locator("summary").click();
  await expect(page.locator(`[data-transfer-target="${target}"]`)).toHaveCount(0);
  const result = picker.getByRole("combobox", { name: "Result", exact: true });
  if (await result.count()) await result.selectOption(stage);
  await picker.getByRole("combobox", { name: "App", exact: true }).selectOption(target);
  await picker.getByRole("button", { name: "Open in this tab" }).click();
  await page.waitForURL(url => url.pathname.endsWith("/" + target + "/"));
}

async function readCsv(page, stage) {
  await page.locator("#runButton").click();
  const button = page.locator(`#resultList [data-stage="${stage}"] .nd-download-btn`);
  await expect(button).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent("download"), button.click()]);
  return readFile(await file.path(), "utf8");
}

function labelCentre({ data, dims: [width, height], affine }, label) {
  let count = 0;
  let x = 0;
  let y = 0;
  let z = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] !== label) continue;
    count++;
    x += i % width;
    y += Math.floor(i / width) % height;
    z += Math.floor(i / (width * height));
  }
  expect(count, `Voxels with label ${label}`).toBeGreaterThan(0);
  return physical(affine, x / count, y / count, z / count);
}

try {
  await check("roi-statistics", "radiomics", async (page, send) => {
    const example = await firstExample("roi-statistics");
    await selectExample(page, example.id);
    await send('[data-transfer-target="radiomics"]');
    for (const file of example.files) {
      await expect(page.locator("#" + file.role + "Files")).toHaveText(file.name);
    }
    const csv = await readCsv(page, "metrics");
    expect(csv.trimEnd().split("\n")).toHaveLength(8);
    expect(csv).toContain(",124437,");
  });
  await check("table-cleaner", "cohort-explorer", async (page) => {
    const cohortExample = await firstExample("cohort-explorer");
    const file = await loadInput(cohortExample.files[0]);
    await page.locator("#datasetInput").setInputFiles(file);
    await expect(page.locator("#runButton")).toBeEnabled();
    await openTable(page, "table", "cohort-explorer");
    await expect(page.locator("#tablesFiles")).toContainText("msc_longitudinal_t1w_morphometry_table-cleaner.csv");
    const csv = await readCsv(page, "metrics");
    expect(csv).toContain("session-1-run-1,icvs_gm,10,0.41427");
    expect(csv).toContain("session-2-run-2,icvs_gm,10,0.41382");
  });
  for (const target of ["table-profile", "histogram"]) {
    await check("cohort-explorer", target, async (page) => {
      await selectExample(page, "msc-longitudinal-mriqc");
      await openTable(page, "metrics", target);
      await expect(page.locator("#fileInfo")).toHaveText("cohort-explorer_metrics.csv");
      const csv = await readCsv(page, "table");
      if (target === "table-profile") {
        expect(csv).toContain("visit,Text,0,4,");
        expect(csv).toContain("n,Numeric,0,1,10,");
      } else {
        expect(csv.trimEnd().split("\n").slice(1).reduce((n, line) => n + Number(line.split(",")[2]), 0)).toBe(4);
      }
    });
  }
  await check("cellpose", "cell-tracker", async (page) => {
    // Average two non-overlapping 40-frame windows from DANDI 000249 to
    // suppress shot noise. Only check label transport and acquisition order.
    const [movie] = (await firstExample("calcium-imaging")).files;
    const { buffer } = await loadInput(movie);
    const { width, height, readPage } = await openTiffStackPages(
      buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    );
    const windows = ["gcamp-400-439-mean", "gcamp-440-479-mean"];
    for (const [i, name] of windows.entries()) {
      const sum = new Float64Array(width * height);
      for (let j = 0; j < 40; j++) {
        const frame = await readPage(40 * i + j);
        for (let k = 0; k < frame.length; k++) sum[k] += frame[k];
      }
      const data = Uint16Array.from(sum, value => Math.round(value / 40));
      await page.locator("#imageInput").setInputFiles({
        name: name + ".tif",
        mimeType: "image/tiff",
        buffer: Buffer.from(writeTiffStack({ width, height, data })),
      });
      await expect(page.locator("#fileInfo")).toContainText(name);
      await page.locator("#diameter").fill("15");
      await page.locator("#runButton").click();
      const add = page.getByRole("button", { name: "Add label frame" });
      await expect(add).toBeEnabled({ timeout: 240000 });
      await add.click();
      await expect(page.getByRole("button", { name: "Clear frames (" + (i + 1) + ")" })).toBeVisible();
    }
    await page.locator('[data-transfer-target="cell-tracker"]').click();
    await page.waitForURL(url => url.pathname.endsWith("/cell-tracker/"));
    const labels = windows.map((name, i) => "frame-" + (i + 1) + "-" + name + "_cellpose_labels.tif");
    await expect(page.locator("#framesFiles")).toHaveText(labels.join(", "));
    const csv = await readCsv(page, "metrics");
    for (const [index, label] of labels.entries()) expect(csv).toContain(index + "," + label + ",");
  });
  await check("brkraw", "brainchomp", async (page, send) => {
    await send("#openBrainchomp");
    await expect(page.locator("#fileInfo")).toContainText(".nii.gz");
  });
  for (const [view, target] of [
    ["lateral-right", "ceph-tracer"],
    ["pa", "pa-ceph"],
  ]) {
    await check("cbct-ceph", target, async (page, send) => {
      await page.locator("#viewSelect").selectOption(view);
      await send("#traceProjection");
      await expect(page.locator("#fileInfo")).toContainText("cbct-ceph-raw.png");
      await expect(page.locator("#fileInfo")).toContainText("midplane");
      await expect
        .poll(async () => Number(await page.locator("#pixelsPerMm").inputValue()))
        .toBeGreaterThan(0);
      if (view === "pa") await expect(page.locator("#calibrationMode")).toHaveValue("manual");
    });
  }
  await check("ants", "transform-studio", async (page, send) => {
    const example = await firstExample("rodent-atlas");
    const input = (role) => loadInput(example.files.find((file) => file.role === role));
    const fixed = await input("image");
    for (const [slot, file] of [
      ["fixed", fixed],
      ["moving", await input("template")],
    ]) {
      const picker = page.locator(`#${slot}Input`);
      // setInputFiles can dispatch a change while ANTs is still initializing its viewers.
      await expect(picker).toBeEnabled();
      await picker.setInputFiles(file);
      await expect(page.locator(`#${slot}Info`)).toContainText(file.name);
    }
    await send("#reuseTransforms");
    await expect(page.locator("#inverseWarpFiles")).toContainText("InverseWarp");
    await expect(page.locator("#runButton")).toBeDisabled();
    const labels = await input("labels");
    await page.locator("#movingInput").setInputFiles(labels);
    await page.locator("#interpolation").selectOption("nearest");
    const thalamus = 549;
    const point = labelCentre(await volume(new File([labels.buffer], labels.name)), thalamus);
    await page
      .locator("#pointsInput")
      .setInputFiles({ name: "centre.csv", mimeType: "text/csv", buffer: Buffer.from("x,y,z\n" + point.join(",")) });
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toHaveText("Analysis complete");
    await page.locator('[data-stage="landmarks"] .nd-view-btn').click();
    const centre = page.locator("#report tbody td");
    await expect(centre).toHaveCount(3);
    const [x, y, z] = (await centre.allTextContents()).map(Number);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('[data-stage="resampled"] .nd-download-btn').click(),
    ]);
    const reference = await volume(new File([fixed.buffer], fixed.name));
    const exported = new File([await readFile(await download.path())], download.suggestedFilename());
    const [cx, cy, cz] = labelCentre(await volume(exported, reference), thalamus);
    // A nonlinear warp need not map the centroid exactly onto the warped region's centroid.
    expect(Math.hypot(x - cx, y - cy, z - cz), "Thalamus centroid distance in RAS mm").toBeLessThan(0.6);
  });
  await check("limbstack", "tractstudio", async (page, send) => {
    // The diffusion example has a single phase-encoding direction.
    await page.locator("#dtiSettings > summary").click();
    await page.locator("#optSdcEddy").uncheck();
    await page.locator("#optDegibbs").uncheck();
    await page.locator("#tractSettings > summary").click();
    await page.locator("#trackScale").selectOption("0.25");
    await send("#openTractStudio");
    await expect(page.locator("#tractInfo")).toContainText(".tck");
    await expect(page.locator("#volumeInfo")).toContainText("DTI_FA");
  });
} finally {
  await browser.close();
  await tableSite?.close();
  await site?.close();
}
if (failures.length) throw new Error(failures.join("\n"));
