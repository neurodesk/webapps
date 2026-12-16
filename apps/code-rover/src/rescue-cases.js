import { emergency } from './odyssey.js';
import { topic } from './study-bank.js';
export const lanes = ['Guided', 'Independent', 'Extension'];
// Each misconception is paired with a concrete counterexample. The final
// specimen is generated independently of the class ballot and coding task.
export const reasoning = [
  [
    'Multiplication comes before subtraction.',
    'Subtract from the number of pods first.',
    'If there are zero pods, does the beacon still draw two cells?',
    'Multiply the two inputs before accounting for the load.',
  ],
  [
    'Convert the signed reading to a number before subtracting.',
    'Remove the spaces and subtract directly from the string.',
    'Does stripping whitespace change the Python type?',
    'Use int on one padded sample.',
  ],
  [
    'Count a final truck whenever a partial load remains.',
    'Discard the remainder because only full trucks count.',
    'Where does one extra crate go after the full trucks leave?',
    'Work out the whole loads and the remainder separately.',
  ],
  [
    'A partial final pump cycle still takes one hour.',
    'Stop as soon as less than one full load remains.',
    'What happens to the last litre?',
    'While any water remains, drain one load and count an hour.',
  ],
  [
    'Leave the last element out of the sum.',
    'Subtract one from the sum of all weights.',
    'What if the last crate weighs nine kilos?',
    'Try a slice with a negative stop.',
  ],
  [
    'Skip empty fields before converting the rest to integers.',
    'Convert every field before checking for blanks.',
    'What does int("") do?',
    'Split on commas. Test whether the field is nonempty first.',
  ],
  [
    'Use a fallback only when the key is missing.',
    'A missing key automatically returns zero with square brackets.',
    'What happens if the manifest has only a water key?',
    'Try dict.get with an explicit default.',
  ],
  [
    'Select all rows and the second column.',
    'Select the second row and every column.',
    'How many runoff readings are there in a three-row, two-column table?',
    'Read each pair as [rain, runoff]. Circle one value per row. Use a[:, 1] for column 1.',
  ],
  [
    'Exclude readings equal to the alarm threshold.',
    'Include a reading at the threshold.',
    'Would a current exactly at the limit trigger the alarm?',
    'Make a Boolean mask, then count the true elements.',
  ],
  [
    'Use the magnitude of the gap, even when actual is lower.',
    'Keep a negative error when actual is lower.',
    'Would swapping the direction of the error change its size?',
    'Check both orders of the two readings using abs.',
  ],
  [
    'Multiply the rate by elapsed time.',
    'Multiply the rate by the ending clock reading.',
    'Should a convoy waiting for zero hours use fuel in this model?',
    'Subtract the start time before converting hours to litres.',
  ],
  [
    'Two names refer to the same tank object.',
    'Assigning the tank to another variable duplicates it.',
    'Which object changes if spare is an alias for main?',
    'Create one Tank, alias it and update the litres attribute.',
  ],
  [
    'Clamp the volume at zero after every pumping step.',
    'Subtract all pumping at the end and clamp just once.',
    'Can an idle pump store past capacity for later rain?',
    'For each reading, add inflow and remove water without going negative.',
  ],
  [
    'Stop at the first low reading.',
    'Count every safe value, even after the first low one.',
    'Does a later recovery undo an earlier stop?',
    'Return the index of the first failing reading or the list length.',
  ],
];
export function specimen(w, seed, lane = 1, route = 1, offset = 0) {
  const k = 3 + route + (Math.floor(seed / 11) % (w === 7 && offset ? 9 : 3));
  const base = emergency(w, k - 3);
  const a = 2 + 2 * offset + (seed % 11),
    b = a + 2 + (Math.floor(seed / 121) % 5);
  const extras = [
    [a, b, 0, a + 5],
    [String(a), ' ' + b, '0', ' ' + (k + 2)],
    [a * k + 1, k * b, a, k - 1],
    [a * k - 1, k + 1, b * k, 0],
    [[a, b, 9], [8], [a, 0, b], [b, a, 1, 2]],
    [a + ',,' + k + ',' + (seed % 2 ? b : 0), ',,' + b, '', b + ',' + k + ',,' + a],
    [{ cells: a }, { water: b }, { cells: b }, { cells: 0 }],
    [
      [
        [a, b],
        [k, 1],
        [b, a],
      ],
      [[a, 0]],
      [
        [b, 2],
        [1, b],
      ],
      [[2, a]],
    ],
    [[a, k, seed % 2 ? b : 0, k + 1], [k], [k + 1, b, a], [a, k + 2]],
    [
      [a, b],
      [b, 1],
      [a, a],
      [k, b + 5],
    ],
    [
      [a, b],
      [k, k],
      [0, a],
      [a, a + 4],
    ],
    [a, b, 0, k],
    [
      [a, 0, b + 10],
      [0, b],
      [k, k],
      [0, a, 22],
    ],
    [[k, k - 1, k + b, a], [k + 1, k, 2], [1, b], []],
  ][w - 1];
  // Paper cases deliberately distinguish the target rule from Pip's mistaken
  // shortcut. Keep inputs outside the coding set, including across different seeds.
  if (offset) {
    const tail = Array.from({ length: seed % 6 }, (_, i) => k + i + 1);
    if (w === 2) extras[0] = ' ' + a + ' ';
    if (w === 3 || w === 4) extras[0] = (a + 10) * k + (w === 3 ? 1 : -1);
    if (w === 6) extras[0] = [a, '', k - 1, ...tail].join(',');
    if (w === 7) extras[0] = { water: b };
    if (w === 9) extras[0] = [a, k, 0, ...tail];
    if (w === 10) extras[0] = [a + 2 + (seed % 7), a];
    if (w === 11) {
      const start = (offset === 12 ? 1 : 7) + (seed % 6);
      extras[0] = [start, start + 7 + (Math.floor(seed / 7) % 6)];
    }
    if (w === 13) extras[0] = [0, 1, a + 2 * k];
    if (w === 14) extras[0] = [a, ...tail, k - 1, b];
  }
  const solve = [
    (x) => x * k - 2,
    (x) => Number(x) - k,
    (x) => Math.ceil(x / k),
    (x) => Math.ceil(x / k),
    (x) => x.slice(0, -1).reduce((s, n) => s + n, k),
    (x) => x.split(',').filter((s) => s !== '' && Number(s) >= k).length,
    (x) => (x.cells ?? 0) + k,
    (x) => x.reduce((s, r) => s + r[1], 0) * k,
    (x) => x.filter((n) => n > k).length,
    (x) => Math.abs(x[1] - x[0]) * k,
    (x) => (x[1] - x[0]) * k,
    (x) => x + k,
    (x) => x.reduce((v, n) => Math.max(0, v + n - k), 0),
    (x) => {
      const i = x.findIndex((n) => n < k);
      return i < 0 ? x.length : i;
    },
  ][w - 1];
  const inputs = lane === 0 ? extras.slice(0, 2) : lane === 1 ? extras : [...extras, ...base.inputs];
  const ext = lane === 2;
  const goal =
    base.goal +
    (ext ? ' Also implement audit(xs) to return the largest result over these nonempty test cases.' : '');
  const runner =
    '\n_cases = ' +
    JSON.stringify(inputs) +
    '\nsamples = [solve(x) for x in _cases]' +
    (ext ? '\nsamples.append(audit(_cases))' : '') +
    '\nprint(samples)';
  const extra = ext ? '\n\ndef audit(xs):\n    return 0' : '';
  const answer = inputs.map(solve);
  if (ext) answer.push(Math.max(...answer));
  const guide = reasoning[w - 1][3];
  return {
    week: w,
    site: base.site,
    inputs,
    answer,
    goal,
    guide,
    k,
    runner,
    starter: base.starter.replace('return 0', (lane === 0 ? '# ' + guide + '\n    ' : '') + 'return 0') + extra,
    solution: base.solution + (ext ? '\n\ndef audit(xs):\n    return max(solve(x) for x in xs)' : ''),
  };
}
export function checkpoint(w, seed, route = 1, offset = 12) {
  const s = specimen(w, seed, 1, route, offset);
  const key = s.answer[0];
  return { prompt: s.goal, input: JSON.stringify(s.inputs[0]), key };
}
export const matches = (values, task) =>
  Array.isArray(values) &&
  values.length === task.answer.length &&
  values.every((x, i) => Number.isInteger(x) && x === task.answer[i]);
export function paperMap(data) {
  return reasoning.map((_, i) => {
    const week = i + 1,
      practice = data['drill-' + week],
      cross = data['crossing-' + week],
      exam = data['academy-' + week],
      rescue = data['sortie-' + week],
      record = rescue?.log;
    const paper = !!(
      rescue?.practised ||
      practice?.practised ||
      (cross?.solved && !cross.needsReview) ||
      record?.[6] === 2
    );
    const independent = !!(rescue?.stretched || practice?.stretched || (record?.[5] === 2 && record[7] > 0));
    const trouble = !!(
      practice?.needsReview ||
      ((cross?.needsReview || exam?.needsReview) && !practice?.practised) ||
      (record?.[6] === 1 && !practice?.practised)
    );
    const level = trouble ? 0 : paper && independent ? 3 : paper ? 2 : independent ? 1 : 0;
    return {
      week,
      name: topic(week),
      level,
      paper,
      independent,
      trouble,
      rank: trouble ? -10 : level * 10 + Math.min(8, practice?.tries || 0),
    };
  });
}
export function nextDrill(data) {
  const row = paperMap(data).sort((a, b) => a.rank - b.rank || a.week - b.week)[0];
  return { week: row.week, lane: row.level === 3 ? 2 : row.independent || row.paper ? 1 : 0 };
}
