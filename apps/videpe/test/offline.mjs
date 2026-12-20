import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

export async function verifyOffline(page) {
  const picker = page.locator('select[data-neurodesk-example]');
  await picker.selectOption('scalp-eeg-eloreta-mri');
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', {
    timeout: 180000,
  });
  await expect(page.getByRole('button', { name: 'Reset', exact: true })).toBeVisible();
  const canvasCount = await page.locator('canvas').count();
  assert.ok(canvasCount >= 1, 'Expected rendered EEG/NiiVue canvases after loading offline example');
  return { example: 'scalp-eeg-eloreta-mri', canvasCount };
}
