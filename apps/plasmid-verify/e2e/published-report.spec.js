import { expect, test } from '@playwright/test';
import { verifyUploadPicker } from '../../../test-utils/upload-only.mjs';

test('published study totals are available offline and leave the workspace empty', async ({ page }) => {
  await page.goto('./');
  await verifyUploadPicker(page);
  const toggle = page.getByText('View published report', { exact: true });
  const table = page.getByRole('table', { name: 'Plasmid design review' });
  await expect(table).toBeHidden();
  await page.context().setOffline(true);
  await toggle.press('Enter');
  await expect(table.getByRole('row')).toHaveText([/Plasmids reviewed\s*2,521/, /With significant errors\s*384 \(15%\)/]);
  await expect(page.getByRole('link', { name: 'Bai et al. (2025)' })).toHaveAttribute('href', 'https://doi.org/10.1093/nar/gkaf697');
  await expect(page.getByRole('link', { name: 'CC BY 4.0' })).toHaveAttribute('href', 'https://creativecommons.org/licenses/by/4.0/');
  await toggle.press('Space');
  await expect(table).toBeHidden();
  await verifyUploadPicker(page);
  await expect(page.locator('#datasetInput')).toHaveValue('');
  await expect(page.locator('#maskInput')).toHaveValue('');
  await expect(page.locator('#runButton')).toBeDisabled();
  await expect(page.locator('#resultList [data-stage]')).toHaveCount(0);
  await expect(page.locator('#report')).toBeHidden();
  await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
});
