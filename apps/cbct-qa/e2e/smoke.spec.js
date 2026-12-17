import studies from '../examples.json' with { type: 'json' };
import { verifyPublicDental } from '../../../test-utils/public-dental.mjs';
import { expect, test } from '@playwright/test';
import { dentalFileDropTests, checkReportReplacement } from '../../../test-utils/dental-file-drop.mjs';
import { routeExampleAssets, uploadFixture } from '../test/offline.mjs';
import examples from '../../../test/example-fixtures/cbct-qa.json' with { type: 'json' };

const [study] = studies;
test('real Catphan download retries and exports independently checked measurements', async ({ page }) => {
  test.setTimeout(240000);
  await page.context().route(study.files[0].url, route => route.abort(), { times: 1 });
  await page.goto('./');
  await page.locator('select[data-neurodesk-example]').selectOption(study.id);
  await expect(page.locator('nd-example-selector')).toHaveAttribute('data-example-state', 'error');
  await verifyPublicDental(page, study);
  await uploadFixture(page);
  await expect(page.locator('#protocolReadout')).not.toContainText('RadRepro');
  await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
});

dentalFileDropTests(test, routeExampleAssets, examples[0].files, ['#phantomField']);

test('the phone snapshot keeps chart labels inside the plot and separates the MTF values', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await routeExampleAssets(page);
  await page.goto('./');
  // Measure the actual canvas text used for both display and the PNG download.
  await page.evaluate(() => {
    const ctx = document.getElementById('canvas').getContext('2d');
    const frame = ctx.strokeRect.bind(ctx);
    const draw = ctx.fillText.bind(ctx);
    let chart;
    ctx.strokeRect = (x, y, w, h) => {
      chart = { x, y, right: x + w, bottom: y + h, labels: [] };
      window.qaChart = chart;
      frame(x, y, w, h);
    };
    ctx.fillText = (text, x, y) => {
      if (chart && !text.startsWith('Axial slice')) {
        const { width } = ctx.measureText(text);
        const left = x - (ctx.textAlign === 'center' ? width / 2 : ctx.textAlign === 'right' ? width : 0);
        chart.labels.push({ text, left, right: left + width, y });
      }
      draw(text, x, y);
    };
  });
  const labels = async () => {
    const chart = await page.evaluate(() => window.qaChart);
    for (const label of chart.labels) {
      expect(label.left, label.text).toBeGreaterThanOrEqual(chart.x);
      expect(label.right, label.text).toBeLessThanOrEqual(chart.right);
    }
    return chart.labels;
  };
  await uploadFixture(page);
  await expect(page.locator('#runBtn')).toBeEnabled({ timeout: 15000 });
  await labels();
  await page.locator('#runBtn').click();
  await expect(page.locator('#statusText')).toContainText('MTF50', { timeout: 20000 });
  const result = await labels();
  const title = result.find(label => label.text.startsWith('Presampled MTF'));
  const values = result.find(label => label.text.includes('MTF50'));
  expect(values.y - title.y).toBeGreaterThanOrEqual(12);
});

test('loads SEDENTEXCT QA phantom, runs worker physics QA suite, displays MTF50, and downloads CSV', async ({ page }) => {
  await routeExampleAssets(page);
  await page.goto('./');

  await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
  await uploadFixture(page);
  await expect(page.locator('#runBtn')).toBeEnabled({ timeout: 15000 });

  await page.locator('#runBtn').click();
  await expect(page.locator('#statusText')).toContainText('MTF50', { timeout: 20000 });
  await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
  await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(3);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#resultList .nd-volume-toggle').last().getByRole('button', { name: /download/i }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('cbct-qa-metrics.csv');
  await checkReportReplacement(page, examples[0].files[0]);
});

test('cancels in-flight example download via footer cancel button', async ({ page }) => {
  let releaseRoute;
  const blocked = new Promise((resolve) => { releaseRoute = resolve; });
  await page.context().route(study.files[0].url, async (route) => {
    await blocked;
    await route.abort();
  });

  await page.goto('./');
  await page.locator('select[data-neurodesk-example]').selectOption(study.id);
  await expect(page.locator('#cancelButton')).toBeVisible({ timeout: 5000 });
  await page.locator('#cancelButton').click();
  releaseRoute();
  await expect(page.locator('#runBtn')).toBeDisabled();
  await expect(page.locator('#cancelButton')).toBeHidden({ timeout: 5000 });
});
