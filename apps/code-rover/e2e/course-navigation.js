// Follow the same disclosures as students and staff on the course site.
export async function moreAction(page, selector) {
  const summary = page.locator('#courseMenu > summary');
  await summary.waitFor();
  if (!(await summary.evaluate(el => el.parentElement.open))) await summary.click();
  await page.click(selector);
}

export async function lecturerTools(page) {
  await page.locator('#teachOptions').waitFor({ state: 'attached' });
  if (!(await page.locator('#tutor').isVisible())) await moreAction(page, '#teach');
  const summary = page.locator('#teachOptions > summary');
  await summary.waitFor();
  if (!(await summary.evaluate(el => el.parentElement.open))) await summary.click();
}
