import { readSlides } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { boardPage, exampleCode, lessons } from '../src/illustrated-lessons.js';
import { sessionPlan } from '../src/session-bank.js';
import { topic } from '../src/study-bank.js';

async function download(page, selector) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.click(selector)]);
  return readFile(await file.path(), 'utf8');
}

test('Illustrated 20 · preview and private guide stay separate from the student materials', async ({ page }) => {
  const [first, second] = lessons[7];
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto('./?teach=present&week=8');
  await page.click('#lecturePreview > summary');
  const preview = page.locator('#teachPreview');
  await expect(preview.locator('[data-lesson="8/0/0"]')).toContainText(first.ask);
  await expect(preview.getByRole('img')).toHaveAccessibleName(/.+/);
  await page.locator('#previewFigureNext').press('Enter');
  await expect(page.locator('#previewFigureNext')).toBeFocused();
  await expect(preview).toContainText(first.rule);
  await expect(preview.getByRole('img')).not.toHaveAccessibleName(/Selected values/);
  await expect(preview.locator('svg')).not.toContainText('[8, 5, 9]');
  await page.locator('#previewFigureBack').press('Enter');
  await expect(preview).toContainText(first.ask);
  await page.click('#teachStep3');
  await expect(preview).toContainText('First check');
  await page.click('#previewFigureNext');
  await expect(preview).toContainText(second.ask);
  expect(await preview.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.locator('summary').filter({ hasText: 'Teaching materials · standard lecture' }).click();
  await page.click('#weeklyGuide > summary');
  await page.click('#weeklyGuide details:first-of-type > summary');
  await expect(page.locator('#weeklyGuide')).toContainText(first.cue);
  await page.getByText('Optional copies', { exact: true }).click();
  const notes = await download(page, '#speakerScript');
  const book = JSON.parse(await download(page, '#exampleBook'));
  for (const item of [first, second]) {
    expect(notes).toContain(item.cue);
    expect(notes).toContain(item.because);
    expect(JSON.stringify(book)).not.toContain(item.cue);
  }
  expect(book.cells.filter((c) => c.cell_type === 'code')).toHaveLength(4);
  await page.evaluate(() => { window.open = () => null; });
  await page.click('#exampleSheet');
  await expect(page.locator('#materialsNotice')).toContainText('Allow pop-ups');
});

test('Illustrated 20 · students can predict, change inputs and run an example at their own pace', async ({ page }) => {
  test.setTimeout(130000);
  await page.goto('./?today=slides&week=1');
  const panel = page.locator('details').filter({ has: page.locator('#studyCase') }).last();
  await page.locator('summary').filter({ hasText: 'Illustrated examples' }).click();
  await expect(panel).toContainText(lessons[0][0].ask);
  // Switch cases and step forward during startup. Neither detached result
  // should block or overwrite the run of the edited program.
  await page.click('#studyFigureRun');
  await page.selectOption('#studyCase', '1');
  await page.click('#studyFigureRun');
  await page.selectOption('#studyCase', '0');
  for (let i = 0; i < 3; i++) await page.click('#studyFigureNext');
  await expect(panel.locator('mark')).toHaveText('start = 8');
  await page.click('#studyFigureRun');
  await expect(panel.locator('#studyFigureRun')).toBeEnabled({ timeout: 110000 });
  await expect(panel.locator('#studyFigureRun + div')).toHaveText('14');
  await expect(panel.locator('#studyFigureRun + div')).toHaveRole('status');
  await page.selectOption('#studyCase', '1');
  await expect(panel).toContainText(lessons[0][1].ask);
  await expect(panel.locator('mark')).toHaveCount(0);
});

test('Illustrated 20 · all diagrams, programs and results fit a presentation screen', async ({ page }) => {
  test.setTimeout(60000);
  await page.goto('./?display=1#test-lesson');
  await expect(page.getByText('Waiting for the lecturer display…')).toBeVisible();
  const slides = lessons.flatMap((cases, i) => cases.flatMap((_, board) =>
    Array.from({ length: board ? 6 : 5 }, (__, n) => ({
      week: i + 1, part: board ? 'explain' : 'brief', board, frame: n - board,
      page: board ? null : boardPage(i + 1, board),
    }))));
  for (let w = 1; w <= 14; w++) {
    slides.push({ week: w, part: 'brief', board: 0, frame: 0, page: 'Week ' + w + ' · ' + topic(w) +
      '\nPredict what changes when we alter one input. Explain the rule, test it in Python and apply it to the class challenge.' });
    for (let slot = 0; slot < 4; slot++) {
      const s = sessionPlan(w, slot);
      if (s) slides.push({ week: s.plan.week, part: 'brief', board: slot === 1 ? 1 : 0, frame: 0, page: s.plan.pages[0] });
    }
  }
  for (const [width, height] of [[1280, 720], [1024, 768]]) {
    await page.setViewportSize({ width, height });
    const problems = await page.evaluate(async (segments) => {
      const main = document.querySelector('main');
      const link = new BroadcastChannel('rover-display-test-lesson');
      const errors = [];
      try {
        for (const [id, seg] of segments.entries()) {
          await new Promise((resolve) => {
            const signal = new MutationObserver(() => { signal.disconnect(); resolve(); });
            signal.observe(main, { childList: true, subtree: true });
            link.postMessage({ room: 'TESTTEST', practiceRoom: true, online: 1200, voted: 0, solved: 0,
              questions: [], phase: 'lobby', segment: { ...seg, id: id + 1 } });
          });
          const mode = document.getElementById('bigStage');
          if (mode.getAttribute('aria-expanded') === 'true') mode.click();
          const card = main.querySelector('[data-lesson]');
          const tag = card.dataset.lesson;
          const svg = card.querySelector('svg');
          if (seg.week === 9 && seg.board === 1 && svg) {
            const predict = seg.frame === 0 || seg.frame === 3;
            if (svg.querySelectorAll('circle').length !== (predict ? 2 : 3) ||
                svg.getAttribute('aria-label').includes('s at 4 m') === predict) errors.push([tag, 'middle point']);
          }
          const { bottom, right } = card.getBoundingClientRect();
          if (bottom > innerHeight + 1 || right > innerWidth + 1) errors.push([tag, bottom, right]);
          for (const el of card.querySelectorAll('svg text')) {
            const b = el.getBBox();
            if (b.x < -1 || b.y < -1 || b.x + b.width > 501 || b.y + b.height > 213)
              errors.push([tag, el.textContent, b.x, b.y]);
          }
        }
      } finally {
        link.close();
      }
      return errors;
    }, slides);
    expect(problems, width + ' × ' + height).toEqual([]);
    await expect(page.locator('#slideNext, #slidePrevious')).toHaveCount(0);
  }
});

test('Illustrated 20 · frame changes survive a pause and sync to the projector and a late student', async ({ page, browser }) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  test.setTimeout(80000);
  let moves = 0;
  page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
    if (typeof payload === 'string' && payload.includes('"type":"illustrate"')) moves++;
  }));
  await page.goto('./?teach=rehearse&week=8');
  const [screen] = await Promise.all([page.context().waitForEvent('page'), page.click('#rehearseLecture')]);
  const student = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 320, height: 760 } });
  const tablet = await browser.newPage({ serviceWorkers: 'block' });
  const [first, second] = lessons[7];
  const viewers = [screen, student];
  try {
    await expect(screen.locator('[data-lesson="8/0/0"]')).toContainText(first.ask);
    await expect(page.locator('#classTitle')).toHaveText('Week 8 · NumPy and CSV');
    await expect(page.locator('#classStats')).toBeEmpty();
    await expect(page.locator('#lessonRecommendation')).toBeHidden();
    await expect(page.locator('#pilotPanel')).toContainText('Allow 5 min for Predict.');
    await expect(screen.locator('body')).not.toContainText('0 voted');
    await page.click('#courseMenu > summary');
    await page.click('#teach');
    await expect(page.locator('#backToCourse')).toHaveText('Return to class');
    await page.press('#backToCourse', 'Enter');
    await expect(page.locator('#joinLive')).toBeFocused();
    await expect(page.locator('#currentSlide')).toBeVisible();
    await page.locator('#classFigureNext').evaluate(el => { el.click(); el.click(); });
    await expect(screen.locator('[data-lesson="8/0/1"]')).toBeVisible();
    expect(moves).toBe(1);
    const room = (await page.innerText('#classCode')).split(' ')[1];
    await student.goto(new URL('?room=' + room, page.url()).href);
    await student.check('#lowData');
    await student.click('#joinRoom');
    await expect(student.locator('#listen')).toBeVisible();
    await readSlides(student);
    await expect(student.locator('#currentSlide')).toBeVisible();
    expect(await student.locator('#currentSlide').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    for (const viewer of viewers) {
      await expect(viewer.locator('[data-lesson="8/0/1"]')).toContainText(first.rule);
      await expect(viewer.locator('body')).not.toContainText(first.cue);
      await expect(viewer.locator('body')).not.toContainText(first.because);
      await expect(viewer.locator('#classFigureNext, #presentFigure')).toHaveCount(0);
    }
    await page.click('#pauseLive');
    await expect(screen.locator('[data-lesson]')).toHaveCount(0);
    await page.click('#pauseLive');
    await expect(student.locator('[data-lesson="8/0/1"]')).toBeVisible();
    if (!await page.locator('#desk').evaluate(el => el.open)) await page.click('#deskLabel');
    await page.click('[aria-controls="deskTools"]');
    await page.locator('summary').filter({ hasText: 'Lecturer remote' }).click();
    const file = await download(page, '#inviteRemote');
    await tablet.goto(new URL('?remote=1', page.url()).href);
    await tablet.locator('#remoteKey').setInputFiles({ name: 'clicker.json', mimeType: 'application/json', buffer: Buffer.from(file) });
    await expect(tablet.locator('#remoteNext')).toHaveText('Next example frame');
    await tablet.click('#remoteNext');
    for (const viewer of viewers) await expect(viewer.locator('[data-lesson="8/0/2"]')).toContainText(first.why);
    await page.locator('#classFigureNext').press('Enter');
    await expect(screen.locator('[data-lesson="8/0/3"]')).toBeVisible();
    await page.locator('#classFigureNext').press('Enter');
    await expect(screen.locator('[data-lesson="8/0/4"]')).toBeVisible();
    await expect(page.locator('#advancePlan')).toBeFocused();
    await expect(tablet.locator('#remoteNext')).toContainText('Next planned activity');
    await page.click('#advancePlan');
    await expect(student.locator('#responseCard0')).toBeVisible();
    await expect(screen.locator('[data-lesson]')).toHaveCount(0);
    await page.click('#advancePlan');
    await expect(screen.locator('body')).toContainText('Check closed · No responses received.');
    await page.click('#advancePlan');
    await expect(page.locator('#broadcastDemo')).toBeVisible();
    const published = await screen.locator('[data-demo]').innerText();
    await page.locator('#campaignStage summary').filter({ hasText: 'Try another input' }).click();
    page.once('dialog', (dialog) => dialog.accept());
    await page.click('#tryFigure0B');
    await expect(page.locator('#syncDemo')).not.toBeChecked();
    await expect(page.locator('#codeAlong')).toHaveValue(exampleCode(first, true));
    await expect(screen.locator('[data-demo]')).toHaveText(published);
    await page.click('#sealCampaign');
    await page.click('#advancePlan');
    await expect(student.locator('[data-lesson="8/1/-1"]')).toContainText('First check');
    await expect(student.locator('[data-lesson="8/1/-1"]')).toContainText('Practise in pairs');
    await page.click('#classFigureNext');
    for (const viewer of viewers) await expect(viewer.locator('[data-lesson="8/1/0"]')).toContainText(second.ask);
    await expect(page.locator('#advancePlan')).toContainText('5 / 5 · Check understanding');
    await expect(page.locator('#pilotPanel')).toContainText('Allow 8 min for Check understanding.');
    await page.click('#advancePlan');
    for (let i = 0; i < 3; i++) await student.fill('#responseCard' + i, String(i));
    await student.click('#answerSlide');
    await expect(student.locator('#currentSlide')).toContainText('Response received');
    await expect(page.locator('#advancePlan')).toContainText('Close check and show results');
    await expect(page.locator('#followPlan')).toBeHidden();
    await expect(tablet.locator('#remoteNext')).toHaveText('Close check and show results');
    await expect(tablet.locator('#remoteNext')).toBeEnabled();
    await tablet.click('#remoteNext');
    await expect(student.locator('#currentSlide')).toContainText('Check closed · Class results');
    await expect(page.locator('#advancePlan')).toBeHidden();
  } finally {
    await page.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    for (const viewer of [...viewers, tablet]) await viewer.close();
  }
});
