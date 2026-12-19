import { census, cycleLine, emptySeason, served, serviceHours, supplyRule } from './outpost-season.js';
import { action, box, disclose, group, node, note, status } from './study-tools.js';

export function lifePanel(e) {
  const record = e.habitat || emptySeason;
  const before = census(record, e.week - 1);
  const current = census(record, e.closed ? e.week : e.week - 1);
  const healthy = serviceHours(e.history);
  const slider = node('input');
  slider.type = 'range';
  slider.min = 0;
  slider.max = 18;
  slider.value = healthy;
  slider.id = 'serviceBudget';
  const caption = node('label', 'Explore healthy hours this week');
  caption.htmlFor = slider.id;
  const outlook = status('harvestForecast');
  const project = () => {
    const trial = [...record];
    trial[e.week - 1] = Number(slider.value).toString(19);
    const next = census(trial.join(''), e.week);
    outlook.textContent = cycleLine(next.weeks.at(-1)) + ' · Next opening reserve ' + next.reserve + '.';
  };
  slider.oninput = project;
  project();
  const report = box(
    node('strong', current.residents + ' residents · ' + current.food + ' rations in storage', 'rover-title'),
    note(
      'This run · ' +
        healthy +
        ' of ' +
        e.history.length * 6 +
        ' settled hours with all services online. Started with ' +
        before.reserve +
        ' reserve before the eclipse.',
    ),
    disclose(
      'Explore food supply and migration',
      note(
        'Try a different weekly total locally. This projection replaces the week for comparison only. A recorded week requires three submissions at every desk in every shift.',
      ),
      caption,
      slider,
      outlook,
      group(
        action('forecastFull', 'All services online', () => {
          slider.value = 18;
          project();
        }),
        action('forecastObserved', 'Use hours so far', () => {
          slider.value = healthy;
          project();
        }),
      ),
      note(supplyRule),
      ...current.weeks.map((r) => note(cycleLine(r))),
    ),
  );
  report.id = 'settlementLife';
  return report;
}
export function disruption(row) {
  if (served(row)) return 'All services online · harvest +2';
  const symptoms = ['power outage', 'pump fault', 'transit backlog', 'radio interruption'].filter((_, i) =>
    i ? row[i] > 0 : !row[0],
  );
  return symptoms.join(' · ') + ' · harvest +0';
}
