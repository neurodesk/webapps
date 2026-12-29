import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

export async function verifyOffline(page) {
  await selectExample(page, 'scalp-eeg-eloreta-mri');
  await expect(page.getByRole('button', { name: 'Reset', exact: true })).toBeVisible();
  const canvasCount = await page.locator('canvas').count();
  assert.ok(canvasCount >= 1, 'Expected rendered EEG/NiiVue canvases after loading offline example');
  return { example: 'scalp-eeg-eloreta-mri', canvasCount };
}
