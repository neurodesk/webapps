import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test.describe("EMG Explorer", () => {
  test("analyzes Example 1 (HipBridgeEMG 8-ch) and exports channels & bursts CSV", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await page.goto("/");
    const picker = page.locator("select[data-neurodesk-example]");
    await selectExample(page, "hipbridge-prone-hip-extension");
    await expect(page.locator("#fileInfo")).toContainText("8 ch · 1000 Hz");

    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 120000 });
    await expect(page.locator("#location")).toContainText("Right Biceps femoris caput longus");
    await expect(page.locator("#location")).toContainText("4 bursts");

    // Cycle viewer tabs
    await page.getByRole("button", { name: "Spectrum & Fatigue" }).click();
    await page.getByRole("button", { name: "All Channels" }).click();
    await page.getByRole("button", { name: "Metrics" }).click();
    await expect(page.locator("#report")).toBeVisible();
    await expect(page.locator("#report")).toContainText("Left Rectus femoris");
    await expect(page.locator("#report")).toContainText("7.5%");

    // Verify CSV download
    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('#resultList .nd-volume-toggle[data-stage="channels"] .nd-download-btn').click(),
    ]);
    expect(dl.suggestedFilename()).toBe("emg-explorer_channels.csv");
    expect(errors).toEqual([]);
  });

  test("analyzes Example 2 (Biceps Pushups fatigue) and verifies non-overlapping fatigue slope", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await page.goto("/");
    const picker = page.locator("select[data-neurodesk-example]");
    await selectExample(page, "biceps-pushups-fatigue");

    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 120000 });
    await expect(page.locator("#location")).toContainText("biceps_ch4_uV");
    await expect(page.locator("#location")).toContainText("MDF slope -0.454 Hz/s");

    await page.getByRole("button", { name: "Metrics" }).click();
    await expect(page.locator("#report")).toContainText("-0.740");
    expect(errors).toEqual([]);
  });

  test("handles personal CSV upload, atomic Undo rollback, and strict invalid parameter rejection", async ({ page }) => {
    await page.goto("/");

    // Load Example 1 first (sets inputUnit = mV)
    await selectExample(page, "hipbridge-prone-hip-extension");
    await expect(page.locator("#inputUnit")).toHaveValue("mV");

    // Upload personal synthetic CSV via file input (resets inputUnit to uV and offers Undo)
    const rows = ["time_s,test_muscle"];
    for (let i = 0; i < 1000; i += 1) {
      const v = i >= 300 && i < 700 ? 80 * Math.sin((2 * Math.PI * 80 * i) / 1000) : 2 * Math.sin(i);
      rows.push(`${(i / 1000).toFixed(3)},${v.toFixed(4)}`);
    }
    await page.locator("#primaryInput").setInputFiles({
      name: "personal-emg.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(rows.join("\n"), "utf8"),
    });
    await expect(page.locator("#fileInfo")).toContainText("1 ch · 1000 Hz");
    await expect(page.locator("#inputUnit")).toHaveValue("uV");

    // Click Undo in footer -> restores Example 1 AND inputUnit = mV atomically
    await page.locator("#statusText button", { hasText: "Undo" }).click();
    await expect(page.locator("#fileInfo")).toContainText("8 ch · 1000 Hz", { timeout: 30000 });
    await expect(page.locator("#inputUnit")).toHaveValue("mV");

    // Blank required numeric parameter must fail explicitly instead of silently falling back
    await page.locator("#lowCutHz").fill("");
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toContainText("High-pass cutoff");

    // Failed replacement (corrupt .gz) must NOT clobber retained Example 1 mV unit
    await page.locator("#lowCutHz").fill("20");
    await page.locator("#primaryInput").setInputFiles({
      name: "fake.csv.gz",
      mimeType: "application/gzip",
      buffer: Buffer.from("not-a-gzip-stream", "utf8"),
    });
    await expect(page.locator("#statusText")).toContainText("gzip");
    await expect(page.locator("#inputUnit")).toHaveValue("mV");
  });

  test("example menu shows loaded example, restores prompt on Clear and Undo, and allows reloading", async ({ page }) => {
    await page.goto("/");
    const picker = page.locator("select[data-neurodesk-example]");
    const selectedText = () => picker.evaluate((select) => select.selectedOptions[0]?.textContent ?? "");

    await expect(picker).toHaveValue("");
    expect(await selectedText()).toBe("Choose an example…");

    // 1. Load Example 1 -> menu shows the example's label while value stays empty.
    await selectExample(page, examples[0].id);
    await expect(page.locator("#fileInfo")).toContainText("8 ch · 1000 Hz");
    await expect(picker).toHaveValue("");
    expect(await selectedText()).toBe(examples[0].label);

    // 2. Clear -> menu restores the prompt and footer offers Undo.
    await page.locator("#primaryClear").click();
    await expect(page.locator("#fileInfo")).toBeHidden();
    await expect(page.locator("#statusText")).toContainText("Cleared input.");
    await expect(picker).toHaveValue("");
    expect(await selectedText()).toBe("Choose an example…");

    // 3. Undo after Clear -> restores the input while menu keeps the prompt.
    await page.locator("#statusText button", { hasText: "Undo" }).click();
    await expect(page.locator("#fileInfo")).toContainText("8 ch · 1000 Hz", { timeout: 30000 });
    await expect(picker).toHaveValue("");
    expect(await selectedText()).toBe("Choose an example…");

    // 4. Choosing the same example again still reloads it and shows its name.
    await selectExample(page, examples[0].id);
    expect(await selectedText()).toBe(examples[0].label);
  });

  test.describe("example cancellation, failure, and retry", () => {
    test.use({ serviceWorkers: "block" });

    test("supports example download cancellation via footer ×, network failure, and retry", async ({ page }) => {
      await page.goto("/");
      const glob = "**/emg-explorer/biceps-pushups-fatigue.csv.gz*";
      const picker = page.locator("select[data-neurodesk-example]");
      const wrapper = page.locator("[data-neurodesk-examples]");

      // 1. Cancel via footer × during hung download
      const pending = [];
      await page.route(glob, (route) => {
        pending.push(route);
      });
      await picker.selectOption("biceps-pushups-fatigue");
      await expect(wrapper).toHaveAttribute("data-example-state", "loading");
      await expect(page.locator("#cancelButton")).toBeVisible();
      await page.locator("#cancelButton").click();
      await expect(wrapper).toHaveAttribute("data-example-state", "cancelled", { timeout: 10000 });
      await page.unroute(glob);
      await Promise.all(pending.map((r) => r.abort().catch(() => {})));

      // 2. Network failure -> error state
      await page.route(glob, (route) =>
        route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" }, body: "Not found" }),
      );
      await picker.selectOption("biceps-pushups-fatigue");
      await expect(wrapper).toHaveAttribute("data-example-state", "error", { timeout: 15000 });

      // 3. Retry after recovery -> ready & runs cleanly
      await page.unroute(glob);
      await selectExample(page, "biceps-pushups-fatigue");
      await page.locator("#runButton").click();
      await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 120000 });
    });
  });
});
