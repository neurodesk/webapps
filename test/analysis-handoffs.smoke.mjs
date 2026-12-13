// Run on the composite site to exercise actual same-host, single-use transfers.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { chromium, expect as baseExpect } from "@playwright/test";
import { repoRoot } from "../scripts/lib/apps-registry.mjs";
import { exampleCachePath } from "../scripts/lib/example-asset-cache.mjs";
import { serveSite } from "../test-utils/serve-site.mjs";
import { imageResult, series } from "../packages/analysis-workspace/src/volume.js";

const expect = baseExpect.configure({ timeout: 120000 });
const site = await serveSite(process.env.HANDOFF_SITE_DIR ?? join(repoRoot, "dist"));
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
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(90000);
  try {
    await page.goto(site.origin + "/" + id + "/");
    if (id === "brkraw") {
      const example = await firstExample(id);
      if (cache)
        for (const f of example.files)
          await page.route(f.url, (r) =>
            r.fulfill({ path: exampleCachePath(cache, f.url), headers: { "access-control-allow-origin": "*" } })
          );
      await page.locator("select[data-neurodesk-example]").selectOption(example.id);
      await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");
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
    console.log("PASS", id, target);
  } catch (error) {
    failures.push([id, target, error.message, await page.locator("#statusText").allTextContents()].join(" "));
    console.error(failures.at(-1));
  } finally {
    await page.close();
  }
}
try {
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
    for (const [slot, role] of [
      ["fixed", "image"],
      ["moving", "template"],
    ]) {
      const file = await input(role);
      const picker = page.locator(`#${slot}Input`);
      // setInputFiles can dispatch a change while ANTs is still initializing its viewers.
      await expect(picker).toBeEnabled();
      await picker.setInputFiles(file);
      await expect(page.locator(`#${slot}Info`)).toContainText(file.name);
    }
    await send("#reuseTransforms");
    await expect(page.locator("#inverseWarpFiles")).toContainText("InverseWarp");
    await expect(page.locator("#runButton")).toBeDisabled();
    await page.locator("#movingInput").setInputFiles(await input("labels"));
    // Centroid of Allen thalamus (549) in the example atlas, in RAS mm.
    await page
      .locator("#pointsInput")
      .setInputFiles({ name: "centre.csv", mimeType: "text/csv", buffer: Buffer.from("x,y,z\n-5.685,-7.007,-4.019") });
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toHaveText("Analysis complete");
    await page.locator('[data-stage="landmarks"] .nd-view-btn').click();
    const centre = page.locator("#report tbody td");
    await expect(centre).toHaveCount(3);
    const [x, y, z] = (await centre.allTextContents()).map(Number);
    // The centroid mapped as a point should be close to the transferred region.
    expect(Math.hypot(x - 0.922, y + 1.991, z - 2.183)).toBeLessThan(0.6);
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
  await site.close();
}
if (failures.length) throw new Error(failures.join("\n"));
