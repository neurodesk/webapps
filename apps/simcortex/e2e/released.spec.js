import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import release from "../../../models/simcortex.manifest.json" with { type: "json" };
import { loadCatalogueMRI, verifyReleasedReconstruction } from "../test/released-workflow.mjs";

test.use({ serviceWorkers: "allow" });

test("approved assets are delivered to an isolated browser without inference", async ({ page }) => {
  test.skip(process.env.SIMCORTEX_RELEASED_ASSETS !== "1", "Requires the pinned public assets to be enabled");
  test.setTimeout(3 * 60 * 1000);
  await page.goto(process.env.SIMCORTEX_HOSTED_URL || "./");
  await expect.poll(() => page.evaluate(() => crossOriginIsolated)).toBe(true);
  for (const asset of release.assets.filter(asset => /^(models|templates)\//.test(asset.filename))) {
    const received = await page.evaluate(async url => {
      const response = await fetch(url, { credentials: "omit", cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
      const bytes = await response.arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return { size: bytes.byteLength, sha256: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") };
    }, asset.url);
    if (received.sha256 === asset.sha256_uncompressed) continue;
    expect(received, asset.filename).toEqual({ size: asset.bytes, sha256: asset.sha256 });
  }
});

test("released models reconstruct and download both spaces from the catalogue example", { tag: '@heavy' }, async ({ page }) => {
  test.skip(process.env.SIMCORTEX_RELEASED_ASSETS !== "1", "Requires the pinned public assets to be enabled");
  test.setTimeout(45 * 60 * 1000);
  await page.goto("./");
  await loadCatalogueMRI(page);
  await verifyReleasedReconstruction(page, async selector => {
    const pending = page.waitForEvent("download");
    await page.locator(selector).click();
    const download = await pending;
    return { bytes: await readFile(await download.path()), filename: download.suggestedFilename() };
  });
});
