import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned synthetic plasmid detects SNP and 3-bp deletion and downloads VCF", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("pSYN-verify-reads.fastq", { timeout: 60000 });
  await expect(page.locator("#refInfo")).toContainText("pSYN-verify.gb");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Verified pSYN_Verify:", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Coverage Track", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Discrepancies", exact: true }).click();
  await expect(page.locator("#report")).toContainText("GFP");
  await expect(page.locator("#report")).toContainText("DEL");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Discrepancies (VCF)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const vcf = readFileSync(await dl.path(), "utf8");
  expect(vcf).toContain("##fileformat=VCFv4.2");
  expect(vcf).toContain("pSYN_Verify");
  expect(vcf).toContain("TYPE=SNP");
  expect(vcf).toContain("TYPE=DEL");
});
