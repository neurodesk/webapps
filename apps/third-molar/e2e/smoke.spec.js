import { installTestExample } from "../../../test-utils/upload-only.mjs";
// Browser smoke tests for Third Molar Risk against the production build (`vite preview`):
// workspace boot, shared app bar & About/Cite/Privacy/theme, COOP/COEP isolation,
// collapsed technical console, corrupt upload recovery & nd-files restoration,
// example failure/retry, and cancellation via footer × during download, read, and worker run.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { generateThirdMolarCbctPhantom } from "@neurodesk/dental-core/phantoms3d";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = JSON.parse(
  readFileSync(new URL("../../../test/example-fixtures/third-molar.json", import.meta.url), "utf8"),
);

let cachedPhantomBuffer = null;
async function getPhantomBuffer() {
  if (!cachedPhantomBuffer) {
    const phantom = await generateThirdMolarCbctPhantom();
    cachedPhantomBuffer = Buffer.from(phantom.niiGz);
  }
  return cachedPhantomBuffer;
}

test("app boots on its workspace with analysis disabled and technical log collapsed", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#toothFdi")).toHaveValue("48");
  await expect(page.locator("#activeLandmark option")).toHaveCount(10);
  await expect(page.locator("input[data-rood-sign]")).toHaveCount(7);
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("shared app bar owns About, Cite, Privacy, and theme toggle", async ({ page }) => {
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
  await expect(dialog).toContainText("Winter");
  await expect(dialog).toContainText("Pell & Gregory");
  await expect(dialog).toContainText("Ganss");
  await expect(dialog).toContainText("Rood & Shehab");
  await expect(dialog).toContainText(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  await dialog.getByRole("button", { name: "Close" }).click();

  await bar.getByRole("button", { name: "Cite", exact: true }).click();
  const citeDialog = page.getByRole("dialog");
  await expect(citeDialog).toBeVisible();
  await expect(
    citeDialog.getByRole("heading", { name: `Cite ${automation.title}`, exact: true }),
  ).toBeVisible();
  await expect(citeDialog).toContainText("Rood");
  await expect(citeDialog).toContainText("Tantanapornkul");
  await citeDialog.getByRole("button", { name: "Close" }).click();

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

test("technical console has Analysis and Technical tabs and expands cleanly", async ({ page }) => {
  await page.goto("./");
  const consoleEl = page.locator("#technicalLog");
  await expect(consoleEl).toHaveClass(/collapsed/);
  await consoleEl.locator("[data-disclosure-toggle]").click();
  await expect(consoleEl).not.toHaveClass(/collapsed/);
  await expect(consoleEl.getByRole("tab", { name: "Analysis" })).toBeVisible();
  await expect(consoleEl.getByRole("tab", { name: "Technical" })).toBeVisible();
});

test("corrupt local upload resets progress, reports error, preserves prior volume, and restores nd-files", async ({ page }) => {
  const validBuf = await getPhantomBuffer();
  const example = examples[0];
  await page.goto("./");

  await page.evaluate(() => {
    window.recordedNdFiles = [];
    document.addEventListener("nd-files", (event) => {
      window.recordedNdFiles.push({
        files: [...(event.detail?.files ?? [])].map((f) => f.name),
        cancelPending: Boolean(event.detail?.cancelPending),
      });
    });
  });

  await page.locator("#imageInput").setInputFiles({
    name: example.files[0].name,
    mimeType: "application/gzip",
    buffer: validBuf,
  });
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name);
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not a valid nifti volume"),
  });

  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("NIfTI-1");
  const progressState = await page.locator("#progress").evaluate((el) => ({
    hasValue: el.hasAttribute("value"),
    value: el.value,
  }));
  expect(progressState).toEqual({ hasValue: true, value: 0 });
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name);
  await expect(page.locator("#runButton")).toBeEnabled();

  const events = await page.evaluate(() => window.recordedNdFiles);
  expect(events.at(-1)).toEqual({
    files: [example.files[0].name],
    cancelPending: true,
  });
});

for (const failure of ["download", "corrupt volume"]) {
  test(`a failed ${failure} can retry the same example and resets progress`, async ({ page }) => {
    const example = examples[0];
    const validBuf = await getPhantomBuffer();
    let attempts = 0;
    await page.context().route(example.files[0].url, (route) => {
      attempts++;
      if (attempts === 1) {
        return route.fulfill(
          failure === "download"
            ? { status: 503, body: "" }
            : { status: 200, contentType: "application/octet-stream", body: "corrupt bytes" },
        );
      }
      return route.fulfill({
        status: 200,
        contentType: "application/gzip",
        headers: { "access-control-allow-origin": "*" },
        body: validBuf,
      });
    });

    await page.goto("./");
    await installTestExample(page, example);
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
      "data-example-state",
      "error",
    );
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();
    expect(await page.locator("#progress").evaluate((el) => el.hasAttribute("value"))).toBe(true);

    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
      "data-example-state",
      "ready",
    );
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(attempts).toBe(2);
  });
}

test("cancelling an active worker analysis leaves no output and permits retry", async ({ page }) => {
  const validBuf = await getPhantomBuffer();
  const example = examples[0];
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: example.files[0].name,
    mimeType: "application/gzip",
    buffer: validBuf,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (message?.type === "analyze" && !window.heldWorkerOnce) {
        window.heldWorkerOnce = true;
        const origOnMessage = this.onmessage;
        this.onmessage = (event) => {
          if (event.data?.type === "progress") origOnMessage?.(event);
        };
      }
      return post.call(this, message, transfer);
    };
  });

  await page.locator("#runButton").click();
  await page.waitForFunction(() => window.heldWorkerOnce === true);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · FDI #48 /);
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);
});
