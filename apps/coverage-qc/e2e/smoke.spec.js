import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { syntheticCoverageUpload } from "../test/offline.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("boots on workspace with collapsed log and disabled run button", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("failed example download can retry cleanly", async ({ page }) => {
  const example = examples[0];
  const sample = syntheticCoverageUpload();
  let attempts = 0;
  await page.context().route(example.files[0].url, (route) => {
    attempts += 1;
    if (attempts === 1) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ status: 200, contentType: "application/octet-stream", headers: { "access-control-allow-origin": "*" }, body: sample.bam.buffer });
  });
  await page.context().route(example.files[1].url, (route) => (
    route.fulfill({ status: 200, contentType: "application/octet-stream", headers: { "access-control-allow-origin": "*" }, body: sample.bai.buffer })
  ));
  await page.context().route(example.files[2].url, (route) => (
    route.fulfill({ status: 200, contentType: "text/tab-separated-values", headers: { "access-control-allow-origin": "*" }, body: sample.bed.buffer })
  ));
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");
  await expect(page.locator("#runButton")).toBeEnabled();
});
