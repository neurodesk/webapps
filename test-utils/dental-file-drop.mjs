import { expect } from '@playwright/test';

export async function checkReportViews(page) {
  const report = page.locator('#reportView, #report');
  const tab = page.locator('nd-viewer-toolbar [data-view="report"]');
  await tab.click();
  await expect(report).toBeVisible();
  await expect(page.locator('#canvas')).toBeHidden();
  await page.locator('nd-viewer-toolbar [data-view]').first().click();
  await expect(report).toBeHidden();
  await expect(page.locator('#canvas')).toBeVisible();
  await page.locator('#resultList [data-stage="provenance"] .nd-view-btn').click();
  await expect(tab).toHaveAttribute('aria-pressed', 'true');
  await expect(report).toBeVisible();
  const visual = page.locator('#resultList [data-stage="snapshot"] .nd-view-btn, #resultList [data-stage="heatmap"] .nd-view-btn').first();
  if (await visual.count()) {
    await visual.click();
    await expect(tab).toHaveAttribute('aria-pressed', 'false');
    await expect(report).toBeHidden();
    await expect(page.locator('#canvas')).toBeVisible();
    await page.locator('#resultList [data-stage="provenance"] .nd-view-btn').click();
    await expect(tab).toHaveAttribute('aria-pressed', 'true');
    await expect(report).toBeVisible();
  }
}

export async function checkReportReplacement(page, file) {
  await checkReportViews(page);
  await drop(page, 'body', { ...file, name: 'new-' + file.name });
  await expect(page.locator('#reportView')).toBeHidden();
  await expect(page.locator('#reportView')).toBeEmpty();
  await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
}

// The test route serves the same bytes as the local file upload.
async function drop(page, target, file) {
  await page.locator(target).evaluate(async (element, { url, name }) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not load ${name}`);
    const transfer = new DataTransfer();
    transfer.items.add(new File([await response.blob()], name));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  }, file);
  await expect(page.locator('#statusText')).toContainText(file.name, { timeout: 10000 });
}

export function dentalFileDropTests(test, routeExampleAssets, files, fields) {
  test('drops on individual file fields load each input and enable analysis', async ({ page }) => {
    await routeExampleAssets(page);
    await page.goto('./');
    for (const [index, field] of fields.entries()) await drop(page, field, files[index]);
    await expect(page.locator('#runBtn')).toBeEnabled();
  });

  if (fields[0] === '#t1Field') {
    test('Undo clears the baseline and makes it available for the next page drop', async ({ page }) => {
      await routeExampleAssets(page);
      await page.goto('./');
      await drop(page, 'body', files[0]);
      await expect(page.locator('#emptyState')).toBeHidden();
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect(page.locator('#emptyState')).toBeVisible();
      await expect(page.locator('#runBtn')).toBeDisabled();
      await drop(page, 'body', files[0]);
      await expect(page.locator('#emptyState')).toBeHidden();
    });
  }
}
