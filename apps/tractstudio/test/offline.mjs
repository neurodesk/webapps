import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { parseTck } from "../src/io/tck.js";
import { selectExample } from "../../../test-utils/load-example.mjs";

/**
 * Offline desktop suite verification: loads the locked ENIGMA white matter atlas + MNI152 T1
 * example (served from the offline bundle), applies geometric QC flagging + non-destructive
 * rejection, prepares refined TCK and JSON provenance exports, and validates both downloads.
 */
export async function verifyOffline(page, { download }) {
  await selectExample(page, "enigma-mni");
  await expect(page.locator("#tractInfo")).toContainText("enigma_display.trx", { timeout: 60_000 });
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 30_000 });

  // Switch to QC workspace, flag loops/sharp kinks, and reject them non-destructively.
  await page.locator("#tabQc").click();
  await page.locator("#qcMaxAngle").fill("60");
  await page.locator("#qcRejectFlaggedBtn").click();
  await expect(page.locator("#qcSummary")).toContainText("Rejected");

  // Export refined TCK and provenance history JSON.
  await page.locator("#exportFormat").selectOption("tck");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Prepared");

  const tck = await download('#resultList .nd-volume-toggle[data-stage="tractogram"] .nd-download-btn');
  const hist = await download('#resultList .nd-volume-toggle[data-stage="history"] .nd-download-btn');

  const parsed = parseTck(tck.bytes);
  assert.ok(parsed.offsets.length > 10, "Refined TCK must contain valid streamlines");

  const history = JSON.parse(new TextDecoder().decode(hist.bytes));
  assert.equal(history.schemaVersion, "tractstudio-history/1.0");
  assert.equal(history.app, "tractstudio");
  assert.match(history.source.sha256, /^[a-f0-9]{64}$/);
  assert.ok(parsed.offsets.length - 1 <= history.source.streamlineCount);

  return {
    filename: tck.filename,
    tckBytes: tck.bytes.length,
    streamlinesExported: parsed.offsets.length - 1,
    historyOperations: history.operations.length,
  };
}
