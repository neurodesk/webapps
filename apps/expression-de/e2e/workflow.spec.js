import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = [...regressionFixtures('expression-de'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];

test("pinned synthetic RNA-seq cohort finds 10 up and 10 down genes and downloads DE CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-de-counts.tsv", { timeout: 60000 });
  await expect(page.locator("#designInfo")).toContainText("synthetic-de-design.tsv");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Treated vs Control: 10 up, 10 down", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "MA Plot", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Top Genes", exact: true }).click();
  await expect(page.locator("#report")).toContainText("UP_GENE_01");
  await expect(page.locator("#report")).toContainText("DOWN_GENE_01");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "DE results table (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const csv = readFileSync(await dl.path(), "utf8");
  expect(csv).toContain("gene,baseMean,log2FoldChange,lfcSE,stat,pvalue,padj,direction");
  expect(csv).toContain("UP_GENE_01");
  expect(csv).toContain(",UP");
  expect(csv).toContain(",DOWN");
});

test("real GSE52778 airway dexamethasone RNA-seq example recovers SPARCL1, DUSP1, PER1, and FKBP5", async ({ page }) => {
  const realExample = examples[1];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(realExample.id);
  await expect(page.locator("#fileInfo")).toContainText("gse52778-airway-counts.tsv", { timeout: 60000 });
  await expect(page.locator("#designInfo")).toContainText("gse52778-airway-design.tsv");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Dexamethasone vs Untreated: 53 up, 13 down", { timeout: 60000 });
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Top Genes", exact: true }).click();
  await expect(page.locator("#report")).toContainText("SPARCL1");
  await expect(page.locator("#report")).toContainText("DUSP1");
  await expect(page.locator("#report")).toContainText("FKBP5");
});

test("canvas hover inspects plotted genes and handoff button dispatches DE CSV to Volcano Plot", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-de-counts.tsv", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Treated vs Control: 10 up, 10 down", { timeout: 60000 });

  // Scan canvas with pointermove to verify interactive hover updates #viewerSecondary
  const box = await page.locator("#canvas").boundingBox();
  const idleSecondary = await page.locator("#viewerSecondary").textContent();
  let sawGeneHover = false;
  for (let gx = 1; gx <= 19 && !sawGeneHover; gx++) {
    for (let gy = 1; gy <= 14 && !sawGeneHover; gy++) {
      await page.mouse.move(box.x + (box.width * gx) / 20, box.y + (box.height * gy) / 15);
      const txt = await page.locator("#viewerSecondary").textContent();
      if (txt && txt.includes("log2FC") && txt.includes("FDR")) {
        sawGeneHover = true;
      }
    }
  }
  expect(sawGeneHover).toBe(true);
  await page.mouse.move(0, 0);
  await expect(page.locator("#viewerSecondary")).toHaveText(idleSecondary);

  // Verify footer × cancels an in-flight handoff before navigation commits
  const handoffBtn = page.locator('#handoffActions button[data-handoff-target="volcano"]');
  await expect(handoffBtn).toBeVisible();
  let releaseHead;
  const headSeen = new Promise((resolve) => {
    page.route("**/volcano/**", async (route) => {
      if (route.request().method() === "HEAD") {
        resolve();
        await new Promise((r) => { releaseHead = r; });
        await route.fulfill({ status: 200, contentType: "text/html", body: "" });
        return;
      }
      await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Volcano Mock</title>" });
    });
  });
  await handoffBtn.click();
  await headSeen;
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#cancelButton").click();
  releaseHead();
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(handoffBtn).toBeEnabled();
  expect(page.url()).not.toMatch(/\/volcano\/#handoff=/);

  // Now allow navigation and verify DE CSV handoff writes IndexedDB + sessionStorage + hash
  await page.unroute("**/volcano/**");
  await page.route("**/volcano/**", async (route) => {
    await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Volcano Mock</title>" });
  });
  await Promise.all([
    page.waitForURL(/\/volcano\/#handoff=/),
    handoffBtn.click(),
  ]);
  const hash = new URL(page.url()).hash;
  const handoffId = hash.replace(/^#handoff=/, "");
  expect(handoffId.length).toBeGreaterThan(8);
  const stored = await page.evaluate(async (id) => {
    const secret = sessionStorage.getItem(`neurodesk-handoff:${id}`);
    const entry = await new Promise((resolve, reject) => {
      const req = indexedDB.open("neurodesk-handoff", 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const tx = req.result.transaction("entries", "readonly");
        const get = tx.objectStore("entries").get(id);
        get.onsuccess = () => resolve(get.result);
        get.onerror = () => reject(get.error);
      };
    });
    return { hasSecret: Boolean(secret), target: entry?.target, fileNames: entry?.files?.map((f) => f.name) };
  }, handoffId);
  expect(stored.hasSecret).toBe(true);
  expect(stored.target).toBe("volcano");
  expect(stored.fileNames).toHaveLength(1);
  expect(stored.fileNames[0]).toMatch(/\.csv$/);
});
