import { expect } from '@playwright/test';

// An app with separate file fields hides the selector. Other apps
// keep its file and folder actions in the same place as before.
export async function verifyUploadPicker(page) {
  const picker = page.locator('nd-example-selector[data-upload-only]');
  await expect(picker).toHaveCount(1);
  await expect(picker.locator('option:not([value=""])')).toHaveCount(0);
  await expect(page.locator('input[type="file"][data-neurodesk-input]').first()).toBeEnabled();
  if (await picker.isVisible()) {
    const selector = picker.locator('select');
    await expect(selector).toBeEnabled();
    await expect(selector).toHaveAccessibleName('Input');
    await expect(selector.locator('option').first()).toHaveText('Load data…');
    await expect(selector.locator('option[data-action="files"]')).toHaveCount(1);
  } else {
    await expect(page.locator('.nd-file').first()).toBeVisible();
  }
}

// Exercise the dormant download lifecycle only in tests that simulate a
// cancellation or retry. Normal workflow tests use the local file inputs.
export async function installTestExample(page, example) {
  const control = page.locator('nd-example-selector[data-upload-only]');
  await expect(control).toHaveCount(1);
  await control.evaluate((element, fixture) => { element.examples = [fixture]; }, example);
}

export async function uploadFiles(page, inputs) {
  for (const [selector, file, confirmation] of inputs) {
    const { name, mimeType, buffer } = file;
    await page.locator(selector).setInputFiles({ name, mimeType, buffer });
    if (confirmation) await expect(page.locator(confirmation)).toContainText(name, { timeout: 60000 });
  }
}
