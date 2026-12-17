import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { syntheticExpressionDeUpload } from "../test/offline.mjs";

const examples = regressionFixtures('expression-de');

test("boots on workspace with collapsed log and disabled run button", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("failed example download can retry cleanly", async ({ page }) => {
  const example = examples[0];
  const sample = syntheticExpressionDeUpload();
  let attempts = 0;
  await page.context().route(example.files[0].url, (route) => {
    attempts += 1;
    if (attempts === 1) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ status: 200, contentType: "text/tab-separated-values", headers: { "access-control-allow-origin": "*" }, body: sample.counts.buffer });
  });
  await page.context().route(example.files[1].url, (route) => (
    route.fulfill({ status: 200, contentType: "text/tab-separated-values", headers: { "access-control-allow-origin": "*" }, body: sample.design.buffer })
  ));
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");
  await expect(page.locator("#runButton")).toBeEnabled();
});
