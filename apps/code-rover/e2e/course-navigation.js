import { semesterKey } from '../src/save-keys.js';

export async function readSlides(page) {
  const settings = page.locator('#classSettings');
  if (!await settings.evaluate(el => el.open)) await settings.locator(':scope > summary').click();
  await page.check('#readSlides');
  await settings.locator(':scope > summary').click();
}

// Exercise a previous release's saved content through the read-only Teach view.
export async function earlierLecture(page, week, plan) {
  const prior = { schema: Number(semesterKey.split(':').at(-1)), goal: 5, records: {},
    plans: { [week]: { when: '', discipline: 0, ...plan } } };
  await page.evaluate(([key, value]) => localStorage.setItem(key, JSON.stringify(value)), [semesterKey, prior]);
  await page.goto(new URL('?teach=present&week=' + week, page.url()).href);
  await lecturerTools(page);
  await page.click('#previewSaved');
}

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
