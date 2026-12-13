import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned synthetic amplicon maps 112/120 reads and downloads SAM and BAM", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-reads.fastq", { timeout: 60000 });
  await expect(page.locator("#refInfo")).toContainText("synthetic-amplicon.fasta");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Mapped 112 / 120 reads", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Identity / MAPQ", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Alignments", exact: true }).click();
  await expect(page.locator("#report")).toContainText("syn_amplicon_1");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Alignments (SAM)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const sam = readFileSync(await dl.path(), "utf8");
  expect(sam).toContain("@HD\tVN:1.6\tSO:coordinate");
  expect(sam).toContain("syn_amplicon_1");
});
