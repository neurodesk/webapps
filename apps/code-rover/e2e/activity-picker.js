// Hubs keep the catalogue folded. Inside an activity the same picker is already open.
export async function pickActivity(page, id) {
  const picker = page.locator('#todayMode');
  await picker.waitFor({ state: 'attached' });
  if (await page.locator('#activityMenu:not([open])').count()) await page.click('#activityMenu > summary');
  await picker.selectOption(id);
}
