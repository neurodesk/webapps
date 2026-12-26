// Shared helpers for the BISON full-pipeline browser tests (T1 and T1+FLAIR).
// With BISON_BROWSER_OUTPUT set, each output is also written to <it>/<example id>/,
// which packages/bison/validation/browser-reference.mjs records for the command line's check.
import { expect } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { unzipSync } from "fflate";
import { downloaded } from "./fixtures.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

export const examples = JSON.parse(await readFile(new URL("../examples.json", import.meta.url), "utf8"));
export const SLUGS = ["ventricles", "csf", "cerebellar-gm", "cerebellar-wm", "brainstem", "deep-gm", "cortical-gm", "wm"];
export const RUN_TIMEOUT = 3 * 60 * 60 * 1000;

// Downloads the labels and the mask from their rows and every output from "Download all (zip)":
// headless Chromium refuses a page's 11th download, as Chrome asks the user to allow multiple
// downloads. Checks names and NIfTI headers, and writes the files to BISON_BROWSER_OUTPUT/<example
// id>/ when that variable is set.
export async function checkDownloads(page, example, slugs) {
  const stem = example.files.find((file) => file.role === "t1").name.replace(/\.nii\.gz$/, "");
  const expected = [`${stem}_bison-labels.nii.gz`, ...slugs.map((slug) => `${stem}_bison-prob-${slug}.nii.gz`), `${stem}_bison-mask.nii.gz`];
  const buttons = page.locator("#resultList .nd-download-btn");
  // The first rows are the inputs.
  const inputs = example.files.length;
  await expect(buttons).toHaveCount(inputs + expected.length);
  for (const k of [0, expected.length - 1]) {
    const pending = page.waitForEvent("download");
    await buttons.nth(inputs + k).click();
    expect((await downloaded(await pending)).name).toBe(expected[k]);
  }
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download all (zip)" }).click();
  const zip = await downloaded(await pending);
  const files = unzipSync(new Uint8Array(zip.bytes));
  expect(Object.keys(files).sort()).toEqual([...expected].sort());
  for (const [name, bytes] of Object.entries(files)) {
    const header = gunzipSync(bytes).subarray(0, 352);
    expect(header.readInt32LE(0)).toBe(348);
    expect(header.readInt16LE(40)).toBe(3);
    if (process.env.BISON_BROWSER_OUTPUT) {
      const directory = join(process.env.BISON_BROWSER_OUTPUT, example.id);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, name), bytes);
    }
  }
}

export async function runExample(page, example, status) {
  // A run peaks near 3 GB, but some hosted runners make Chromium report 4 GB, which the app refuses.
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "deviceMemory", { configurable: true, get: () => 8 });
  });
  await page.goto("./");
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.evaluate(() => { window.__bisonSawRunning = false; });

  let uncaughtError = null;
  let rejectPageError;
  const pageErrorPromise = new Promise((_, reject) => {
    rejectPageError = reject;
  });
  const onPageError = (error) => {
    uncaughtError = error;
    rejectPageError(new Error(`BISON page threw an uncaught error before reaching "${status}": ${error.message}`));
  };
  page.on("pageerror", onPageError);

  try {
    await page.locator("#runButton").click();
    const waitHandle = page.waitForFunction(
      ({ expected }) => {
        const el = document.getElementById("statusText");
        const cancel = document.getElementById("cancelButton");
        const run = document.getElementById("runButton");
        if (!el) return null;
        const text = (el.textContent || "").trim();
        if (cancel && !cancel.hidden) window.__bisonSawRunning = true;
        if (text === expected) return { ok: true, text };
        if (el.classList.contains("error")) return { ok: false, text };
        if (window.__bisonSawRunning && cancel?.hidden && run && !run.disabled) return { ok: false, text };
        return null;
      },
      { expected: status },
      { timeout: RUN_TIMEOUT - 600000, polling: 500 },
    );
    const handle = await Promise.race([waitHandle, pageErrorPromise]);
    if (uncaughtError) throw uncaughtError;
    const outcome = await handle.jsonValue();
    if (!outcome.ok) {
      throw new Error(`BISON run failed before reaching "${status}": ${outcome.text || "(empty status)"}`);
    }
  } finally {
    page.off("pageerror", onPageError);
  }
}
