import { expect } from '@playwright/test';

export async function verifyPublicStacks(page, example) {
  const rows = page.locator('#stackRows [data-stack]');
  await expect(rows).toHaveCount(4);
  await expect(page.locator('#protocol')).toHaveValue('fetal-brain');
  await expect(page.locator('#pvrHint')).toBeVisible();
  await expect(page.locator('#stackHint')).toBeHidden();
  for (const [index, file] of example.files.entries()) {
    const row = rows.nth(index);
    await expect(row).toContainText(file.name + (index === 0 ? ' · 98 slices' : ' · 84 slices'));
    await expect(page.locator('#thickness-' + index)).toHaveValue('2.5');
    if (index) await row.getByRole('button', { name: 'View' }).click();
    await expect(page.locator('#imageLabel')).toContainText('stack ' + (index + 1) + ' of 4', { timeout: 30000 });
    await expect(page.locator('#viewerError')).toBeHidden();
    await expect(page.locator('#gl1')).toBeVisible();
  }
  for (let index = 0; index < 4; index++) {
    const thickness = page.locator('#thickness-' + index);
    await thickness.fill('3');
    await thickness.blur();
  }
  await expect(page.locator('#pvrHint')).toBeHidden();
}
