import { allGames, rounds } from './constellation.js';
import { stageExercise } from './crew-practice.js';
import { action, box, note, codeBlock, disclose, group, node } from './study-tools.js';

const explanations = {
  cascade: [
    'Power ran short first. Trace its impact on the cooling pumps.',
    'Working cooling fell below demand. Check how many pumps have power.',
    'Water was the first shortage. Distinguish installed filters from working filters.',
  ],
  exchange: [
    'Trades did not beat holding. Check the change in cash as well as the amount of ore.',
    'The bot never sold at a high price. Compare both inventory states.',
  ],
  sabotage: [
    'The chosen input did not reproduce the fault. Test the boundary and its neighbours.',
    'The probe caught the fault. Recalculate the reference value at that input.',
  ],
  inspector: [
    'The selection came before the faulty component. Trace one more signal.',
    'The selection was downstream. Check what that component actually received.',
  ],
  bots: [
    'The distance penalty was zero. Compare it with a rule that favours nearby crystals.',
    'The test fell short. Predict where the rover would switch rules after collecting six energy.',
  ],
};
export function teachingChoice(s) {
  const { campaign: e, campaignDesk: desk } = s;
  const rows = desk?.released;
  if (!e || !rows?.length) return;
  const [w, g, stage, n, hits] = rows.at(-1);
  const kind = allGames[g]?.[0];
  if (kind !== e.kind || w !== e.week || n < 3 || stage !== (e.closed ? e.stage : e.stage - 1)) return;
  const q = stageExercise(kind, stage, w);
  const idea = explanations[kind]?.[desk.cause] ?? q.why;
  const evidence = 'crew/' + e.id + '/' + stage;
  const text = rounds[kind][stage] + ' · ' + hits + ' / ' + n + ' met the practice target. ';
  if (hits * 10 < 7 * n) return { text: text + idea, extra: 'demo', code: q.code, evidence, q };
  if (hits * 10 >= 9 * n)
    return { text: text + 'Try a boundary case in a new context.', extra: 'apply', evidence, q };
  return { text: text + 'Ask partners to explain the approach before continuing.', q };
}
export function examplePanel(s, start) {
  const advice = teachingChoice(s);
  const panel = box();
  if (!advice) return panel;
  panel.append(
    node('strong', 'Teaching suggestion · mixed levels of support'),
    note(advice.text),
    disclose(
      'Preview a demonstration',
      codeBlock(advice.q.code),
      note('Expected output · ' + advice.q.answer),
      note(advice.q.follow)
    )
  );
  if (s.campaign.closed && !s.hold && start)
    panel.append(group(action('routeDemo', 'Open code demonstration', () => start(s, advice.q.code))));
  return panel;
}
