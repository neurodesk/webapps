import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { syntheticSingleCellUpload } from "../test/offline.mjs";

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
  const sample = syntheticSingleCellUpload();
  let attempts = 0;
  for (let i = 0; i < example.files.length; i++) {
    const f = example.files[i];
    const buf = sample[i].buffer;
    const ct = sample[i].mimeType;
    await page.context().route(f.url, (route) => {
      if (i === 0) {
        attempts += 1;
        if (attempts === 1) return route.fulfill({ status: 404, body: "" });
      }
      return route.fulfill({ status: 200, contentType: ct, headers: { "access-control-allow-origin": "*" }, body: buf });
    });
  }
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");
  await expect(page.locator("#runButton")).toBeEnabled();
});
