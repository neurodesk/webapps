import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned synthetic pSYN19 plasmid maps features, switches views, and downloads GenBank", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("pSYN19.gb", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Map ready · pSYN19 (2,400 bp)", { timeout: 60000 });

  for (const label of ["Linear", "Features & Sites"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }
  await expect(page.locator("#report")).toContainText("EcoRI");
  await expect(page.locator("#report")).toContainText("lacZ_syn");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Annotated GenBank (.gb)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const gb = readFileSync(await dl.path(), "utf8");
  expect(gb).toContain("LOCUS       pSYN19");
});
