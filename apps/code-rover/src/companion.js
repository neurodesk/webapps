import { objectives } from './full-paper.js';
import { action, note, group, box, disclose } from './study-tools.js';
import { animation, pip } from './voyage-art.js';
import { personal } from './outpost.js';
const gear = ['Visor', 'Audio sensor', 'Radio aerial', 'Survey flag', 'Solar cap', 'Reactor', 'Crown'];
const gates = [1, 2, 4, 7, 10, 12, 14];
export function skills(data) {
  const systems = personal(data);
  return objectives.map((name, i) => {
    const w = i + 1;
    const coding = !!(data['week-' + w]?.solved || data['bug-' + w]?.solved || systems[i]);
    const reading = !!(
      data['academy-' + w]?.guided ||
      data['cadet-' + w]?.evidence?.[4] ||
      data['week-' + w]?.predicted
    );
    return { name, w, coding, reading, earned: coding && reading };
  });
}
export function companion({ player, week, open, mission }) {
  const all = skills(player.data),
    level = all.filter((r) => r.earned).length;
  const next = all.find((r) => r.w === week && !r.earned) || all.find((r) => !r.earned);
  const index = gates.findIndex((n) => n > level);
  const label = next
    ? 'Next upgrade · ' + gear[index] + ' at ' + gates[index] + (gates[index] === 1 ? ' topic' : ' topics')
    : 'All seven upgrades equipped';
  const view = animation(
    'Pip · ' + level + ' of 14 concepts · ' + label,
    ({ rect, circle, line, text }, t) => {
      const x = 155 + 10 * Math.sin(t * 6.28);
      rect(0, 180, 680, 52, 1);
      circle(570, 68, 52, 1);
      circle(581, 59, 42, 0);
      for (let i = 0; i < 34; i++) rect((i * 115) % 680, (i * 51) % 153, 2, 2, 3);
      pip({ rect, circle, line }, x, 138, t, level ? 'win' : 'ready', level);
      text('PIP / ' + level + ' OF 14', 273, 56, 5, 21);
      text('CODE + TRACE', 273, 84, 3, 15);
      all.forEach(({ coding, reading, earned }, i) => {
        const col = 273 + i * 25;
        rect(col, 101, 20, 13, coding ? 5 : 1);
        rect(col, 118, 20, 13, reading ? 4 : 1);
        text(String(i + 1), col + 1, 151, earned ? 5 : 2, 12);
      });
      text(index < 0 ? 'ALL SYSTEMS ONLINE' : 'NEXT / ' + gear[index].toUpperCase(), 273, 206, 4, 17);
    },
    3,
  );
  const detail = disclose(
    'Pip · ' + level + ' / 14 concepts · ' + label,
    view.panel,
    note(
      'Solve a mission, bug or engineering contract and practise a prediction or step trace for each topic. Upgrades stay earned.',
    ),
    ...(next
      ? [
          action('trainPip', 'Train with Pip · W' + next.w + ' · ' + next.name, () =>
            next.reading ? mission(next.w) : open('traceLab', next.w),
          ),
        ]
      : []),
    disclose(
      'Skills and upgrades',
      ...all.map((r) =>
        note(
          'W' +
            r.w +
            ' · ' +
            r.name +
            ' · ' +
            (r.earned
              ? 'Both complete'
              : r.reading
              ? 'Try coding'
              : r.coding
              ? 'Try tracing'
              : 'Code and trace'),
        ),
      ),
      group(...gear.map((g, i) => box(note((level >= gates[i] ? '✓ ' : '') + g + ' · ' + gates[i])))),
    ),
  );
  view.stop();
  detail.id = 'pipSkills';
  detail.ontoggle = () => (detail.open ? view.play() : view.stop());
  return detail;
}
