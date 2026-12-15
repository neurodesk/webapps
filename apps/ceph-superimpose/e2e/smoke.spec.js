import { installTestExample } from "../../../test-utils/upload-only.mjs";
// Browser smoke tests for Ceph Superimpose against the production build (`vite preview`):
// workspace boot, shared app bar & About/Privacy/theme, COOP/COEP isolation,
// corrupt upload recovery & nd-files restoration, example failure/retry, and cancellation.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { syntheticSerialCephPair } from "../test/offline.mjs";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = JSON.parse(
  readFileSync(new URL("../../../test/example-fixtures/ceph-superimpose.json", import.meta.url), "utf8"),
);

test("app boots on its workspace with superimposition disabled and technical log collapsed", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#method")).toHaveValue("cranial-base-kabsch");
  await expect(page.locator("#activeLandmark option")).toHaveCount(19);
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("shared app bar owns About, Privacy, and theme toggle", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();

  await bar.getByRole("button", { name: "About", exact: true }).click();
  const dialog = page.locator("#infoDialog");
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("heading", { name: `About ${automation.title}`, exact: true }),
  ).toBeVisible();
  await expect(dialog).toContainText("Björk");
  await expect(dialog).toContainText("Pancherz");
  await expect(dialog).toContainText(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  await dialog.getByRole("button", { name: "Close" }).click();

  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("never uploaded");
  await dialog.getByRole("button", { name: "Close" }).click();

  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("corrupt local upload resets progress, reports error, preserves prior T1 input, and restores nd-files", async ({ page }) => {
  const pair = syntheticSerialCephPair();
  await page.goto("./");

  await page.evaluate(() => {
    window.recordedNdFiles = [];
    document.addEventListener("nd-files", (event) => {
      window.recordedNdFiles.push({
        targetId: event.target?.id ?? "",
        files: [...(event.detail?.files ?? [])].map((f) => f.name),
        cancelPending: Boolean(event.detail?.cancelPending),
      });
    });
  });

  await page.locator("#t1Input").setInputFiles({
    name: pair.t1.name,
    mimeType: pair.t1.mimeType,
    buffer: pair.t1.buffer,
  });
  await expect(page.locator("#t1FileInfo")).toContainText("synthetic-ceph-t1.png");

  await page.locator("#t1Input").setInputFiles({
    name: "corrupt.dcm",
    mimeType: "application/dicom",
    buffer: Buffer.from("not a valid radiograph"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#t1FileInfo")).toContainText("synthetic-ceph-t1.png");

  const progressState = await page.locator("#progress").evaluate((el) => ({
    hasValue: el.hasAttribute("value"),
    value: el.value,
  }));
  expect(progressState).toEqual({ hasValue: true, value: 0 });

  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    targetId: "t1Input",
    files: ["synthetic-ceph-t1.png"],
    cancelPending: true,
  });
});

for (const failure of ["download", "corrupt image"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const pair = syntheticSerialCephPair();
    let t1Attempts = 0;

    await page.context().route(example.files[0].url, (route) => {
      t1Attempts++;
      if (t1Attempts === 1) {
        return route.fulfill(
          failure === "download"
            ? { status: 503, body: "" }
            : { status: 200, contentType: "image/png", body: "corrupt bytes" },
        );
      }
      return route.fulfill({
        status: 200,
        contentType: "image/png",
        body: pair.t1.buffer,
      });
    });
    await page.context().route(example.files[1].url, (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/png",
        body: pair.t2.buffer,
      }),
    );

    await page.goto("./");
    await installTestExample(page, example);
    const picker = page.locator("select[data-neurodesk-example]");
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
      "data-example-state",
      "error",
      { timeout: 30000 },
    );
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();

    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
      "data-example-state",
      "ready",
      { timeout: 30000 },
    );
    await expect(page.locator("#t1FileInfo")).toContainText(example.files[0].name);
    await expect(page.locator("#t2FileInfo")).toContainText(example.files[1].name);
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(t1Attempts).toBe(2);
  });
}

test("cancelling during example reading prevents late commit and permits retry", async ({ page }) => {
  const example = examples[0];
  const pair = syntheticSerialCephPair();

  await page.context().route(example.files[0].url, (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: pair.t1.buffer }),
  );
  await page.context().route(example.files[1].url, (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: pair.t2.buffer }),
  );

  await page.goto("./");
  await installTestExample(page, example);
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      const file = this;
      return new Promise((resolve, reject) => {
        window.finishExampleRead = () => {
          File.prototype.arrayBuffer = read;
          read.call(file).then(resolve, reject);
        };
      });
    };
  });

  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(example.id);
  await page.waitForFunction(() => typeof window.finishExampleRead === "function");
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishExampleRead());

  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
    "data-example-state",
    "cancelled",
  );
  await expect(page.locator("#t1FileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();

  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
    "data-example-state",
    "ready",
    { timeout: 30000 },
  );
  await expect(page.locator("#runButton")).toBeEnabled();
});
