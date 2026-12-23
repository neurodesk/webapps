import { expect } from '@playwright/test';
import { playbook } from '../src/football.js';
import { semesterKey } from '../src/save-keys.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

export async function verifyOdyssey({
  host,
  display,
  tablet,
  students,
  start,
  close,
  click,
  see,
  select,
  frames,
}) {
  await host.click('[aria-controls="deskReports"]');
  await expect(host.locator('#classTwin canvas')).toBeVisible();
  await host.click('[aria-controls="deskLive"]');
  await select(host, 'campaignGame', 'football');
  await click(host, 'launchCampaign');
  await see(host, 'cupNotice', 'Choose a tutorial');
  await select(host, 'tutorialGroup', 2);
  await start('football');
  await Promise.all(
    students.map(async (p) => {
      await p.fill('#campaignPython', playbook.example + '\n# SECRET_PLAY');
      await click(p, 'practiceMatch');
      await expect(p.locator('#sendCampaign')).toBeEnabled({ timeout: 90000 });
      await click(p, 'sendCampaign');
      await see(p, 'campaignReceipt', 'recorded');
    }),
  );
  await see(host, 'campaignStage', '3 submitted');
  await see(host, 'campaignDesk', 'Tutorial 3');
  await expect(display.locator('body')).not.toContainText('Tutorial 3');
  host.once('dialog', (d) => d.dismiss());
  await click(host, 'sealCampaign');
  await expect(host.locator('#sealCampaign')).toBeEnabled();
  host.once('dialog', (d) => {
    assert(d.message().includes('Tutorial 3'));
    return d.accept();
  });
  await close();
  await see(students[0], 'campaignStage', 'My match score');
  await expect(display.locator('body')).toContainText('Tutorial average');
  const stats = await host.evaluate(
    (k) => Object.values(JSON.parse(localStorage.getItem(k)).records).at(-1).fixtures,
    semesterKey,
  );
  assert.deepEqual(stats[0].slice(1, 3), [2, 3]);
  host.once('dialog', (d) => d.accept());
  await start('compare');
  for (let stage = 0; stage < 2; stage++) {
    await see(students[0], 'campaignStage', stage ? 'Second prediction' : 'First prediction');
    if (stage) await see(students[0], 'campaignStage', 'A way to think about it');
    await Promise.all(
      students.map(async (p) => {
        await select(p, 'studyPick', 1);
        await click(p, 'sendCampaign');
        await see(p, 'campaignReceipt', 'recorded');
      }),
    );
    await see(host, 'campaignDesk', stage ? '3 completed' : '3 started');
    await expect(display.locator('body')).not.toContainText('A way to think about it');
    await see(tablet, 'remoteNext', stage ? 'Close and reveal' : 'Next stage');
    await click(host, 'sealCampaign');
  }
  await see(host, 'campaignDesk', 'withheld');
  await see(students[0], 'campaignStage', 'Try both explanations');
  const safe = [];
  for (const p of students) {
    const log = frames.get(p);
    assert(!JSON.stringify(log).includes('SECRET_PLAY'));
    for (const f of log) {
      if (!['compare', 'football'].includes(f.campaign?.kind)) continue;
      const e = f.campaign;
      assert(
        !e.arms &&
          !e.trial &&
          !e.best &&
          !e.seed &&
          !f.term &&
          !f.campaignDesk &&
          !('arm' in (f.me?.cadet || {})),
      );
      if (!e.closed) assert(!e.reveal && !e.final);
      if (e.kind === 'compare') assert(!('entries' in e) && !('key' in e.question));
      safe.push(e);
    }
  }
  assert(safe.length > 9);
  if (process.env.ODYSSEY_FRAMES)
    await writeFile(
      process.env.ODYSSEY_FRAMES,
      JSON.stringify(
        {
          student: safe,
          projectorText: await display
            .locator('body')
            .innerText()
            .then((s) => s.replace(/[A-HJ-NP-Z2-9]{8}/g, '[room]')),
        },
        null,
        2,
      ),
    );
  console.log('Robot tactics, cup, projector, private twin, volunteer comparison and suppression passed.');
}
