import { action, box, disclose, group, node, note, status, codeBlock } from './study-tools.js';
import { today } from './study-bank.js';
import { application, revisionLevel } from './field-revision.js';
import { limit, sensors, service, stations } from './connected-games.js';
import { jobs } from './world.js';

// Per teaching week, retain at most eight missed rules. Each signed date is a
// first result (+ correct, − missed). Zero means unattempted. No live identifiers.
const natural = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
export function validReturns(list) {
  return (
    Array.isArray(list) &&
    list.length <= 8 &&
    list.every((r) => {
      if (!Array.isArray(r) || r.length !== 7) return false;
      const [day, type, mode, x, v, seven, month] = r;
      const stamp = (d, delay) =>
        Number.isSafeInteger(d) && (!d || (Math.abs(d) >= day + delay && Math.abs(d) <= 1000000));
      return (
        natural(day, 1000000) &&
        natural(type, 3) &&
        natural(mode, [11, 2, 3, 13][type]) &&
        natural(x, [8, 11, 64, 65535][type]) &&
        natural(Math.abs(v), [9, 4, 4, 1000000][type]) &&
        (type === 3 || v >= 0) &&
        stamp(seven, 7) &&
        Math.abs(seven) < day + 28 &&
        stamp(month, 28) &&
        (!seven || !month || Math.abs(month) > Math.abs(seven))
      );
    })
  );
}
export function mergeReturns(a = [], b = []) {
  const map = new Map();
  for (const r of [...a, ...b]) {
    const key = r.slice(0, 3).join('/');
    const old = map.get(key);
    if (!old) {
      map.set(key, r.slice());
      continue;
    }
    // Two tabs may discover a different first failure on the same day. Never mix their prompts.
    if (old[3] !== r[3]) continue;
    for (const i of [5, 6])
      if (r[i] && (!old[i] || Math.abs(r[i]) < Math.abs(old[i]) || r[i] === -Math.abs(old[i]))) old[i] = r[i];
    if (old[6] && Math.abs(old[5]) >= Math.abs(old[6])) old[5] = 0;
  }
  return [...map.values()].sort((x, y) => y[0] - x[0] || x[1] - y[1] || x[2] - y[2]).slice(0, 8);
}
export function logError(player, w, sample, day = today()) {
  const event = [day, ...sample.slice(0, 4), 0, 0];
  if (!validReturns([event])) return;
  const r = (player.data['lens-' + w] ??= {});
  r.returns = mergeReturns(r.returns, [event]);
  return event;
}
export function returnProblem(r, variant) {
  const [, type, mode, input] = r;
  if (type === 3) {
    const q = application(mode + 1, (input + [0, 13, 41, 83][variant]) % 65536);
    return { prompt: q.prompt, answer: q.answer, why: q.why };
  }
  if (type === 1) {
    const i = (input + 5 * variant) % 12;
    return {
      prompt:
        'Slope, load and dust · ' +
        sensors(i).join(', ') +
        '. Maximum safe speed in m/s? Start at 4. Deduct slope, ' +
        (mode === 1 ? 2 : 1) +
        ' per load and ' +
        (mode === 2 ? 2 : 1) +
        ' per dust flag. Minimum 1.',
      answer: limit(i, mode),
      why: 'Subtract each penalty once, then apply the lower limit.',
    };
  }
  if (type === 0) {
    const j = mode % 4,
      stage = Math.floor(mode / 4),
      load = (input + 2 * variant) % 9;
    return {
      prompt:
        stations[j] +
        ' · load ' +
        load +
        '. Add ' +
        service(0, j, stage) +
        ' and cap the setting at 9. Which level?',
      answer: service(load, j, stage),
      why: 'The maximum applies after the adjustment.',
    };
  }
  const d = variant ? (input + variant * 3) % 13 : input,
    unit = [2, 4, 2, 2][mode];
  return {
    prompt:
      jobs[mode] +
      ' · demand ' +
      d +
      ', ' +
      unit +
      ' per level. Round up and limit the setting to four. Which level?',
    answer: Math.min(4, Math.ceil(d / unit)),
    why: 'Round up to supply a partial unit, then apply the capacity limit.',
  };
}
export function dueReturn(r, day = today()) {
  if (r[6] || day < r[0] + 7 || day > 1000000) return 0;
  if (day >= r[0] + 28) return !r[5] || day > Math.abs(r[5]) ? 28 : 0;
  return r[5] ? 0 : 7;
}
function prediction(q, mark) {
  const input = node('input'),
    message = status('');
  input.type = 'number';
  input.step = '1';
  input.setAttribute('aria-label', 'Your predicted whole number');
  const check = action('', mark ? 'Keep my first prediction' : 'Check practice', () => {
    const n = input.valueAsNumber;
    if (!Number.isSafeInteger(n)) {
      message.textContent = 'Enter a whole number.';
      return;
    }
    const ok = n === q.answer;
    if (mark && !mark(ok)) {
      message.textContent = 'This check has changed. Reopen After class.';
      return;
    }
    message.textContent = (ok ? 'Correct. ' : 'Expected ' + q.answer + '. ') + q.why;
    if (mark || ok) input.disabled = check.disabled = true;
  });
  return box(node('p', q.prompt), group(input, check), message);
}
export function personalReplay(player, week, rows) {
  const first = rows.findIndex((r) => r[3] !== r[4]),
    step = node('input'),
    label = node('div');
  step.type = 'range';
  step.min = '1';
  step.max = String(rows.length);
  step.value = String(Math.max(0, first) + 1);
  step.setAttribute('aria-label', 'Private controller replay');
  const describe = (r, i) => 'Step ' + (i + 1) + ' · ' + r[5] + ' · yours ' + r[3] + ' · target ' + r[4];
  step.oninput = () => (label.textContent = describe(rows[+step.value - 1], +step.value - 1));
  step.oninput();
  const panel = box(
    node('strong', first < 0 ? 'Every decision matches' : 'First difference · step ' + (first + 1)),
    label,
    step,
    disclose('All decisions on this device', ...rows.map((r, i) => note(describe(r, i)))),
  );
  if (first >= 0) {
    const ev = logError(player, week, rows[first]);
    if (ev) {
      player.save();
      panel.append(disclose('Try the same rule with a different input', prediction(returnProblem(ev, 1))));
    }
  }
  return panel;
}
export function returnPanel(player) {
  const all = [];
  for (let w = 1; w <= 14; w++)
    for (const r of player.data['lens-' + w]?.returns || []) all.push({ w, r, due: dueReturn(r) });
  if (!all.length)
    return note(
      'A missed controller setting or engineering application adds a private 7- and 28-day check here.',
    );
  const panel = disclose(
    'Revisit my mistakes · ' + all.filter((x) => x.due).length + ' due',
    note(
      'First predictions only, by local calendar day. A missed seven-day window stays unobserved. A repeat miss suggests revisiting a rule. It cannot tell why you missed it.',
    ),
  );
  panel.id = 'delayedRules';
  const stamp = (r, i) =>
    r[i]
      ? (r[i] < 0 ? 'miss' : 'hit') + ' on day ' + (Math.abs(r[i]) - r[0])
      : i === 5 && today() >= r[0] + 28
        ? 'missed window'
        : 'pending';
  for (const { w, r, due } of all.sort((a, b) => Number(!!b.due) - Number(!!a.due) || b.r[0] - a.r[0])) {
    const label = node('strong');
    const refresh = (v) =>
      (label.textContent =
        'W' +
        w +
        ' · ' +
        ['Settlement', 'Rover', 'Network', 'Application'][v[1]] +
        ' · 7 days ' +
        stamp(v, 5) +
        ' · 28 days ' +
        stamp(v, 6));
    refresh(r);
    const card = box(label);
    if (due)
      card.append(
        prediction(returnProblem(r, due === 7 ? 2 : 3), (ok) => {
          const current = player.data['lens-' + w]?.returns?.find((x) =>
            x.slice(0, 4).every((n, i) => n === r[i]),
          );
          if (!current || dueReturn(current) !== due) return false;
          current[due === 7 ? 5 : 6] = today() * (ok ? 1 : -1);
          player.save();
          refresh(current);
          return true;
        }),
      );
    else {
      const q = returnProblem(r, 0);
      card.append(
        disclose(
          'Original mistake and practice',
          codeBlock(q.prompt),
          note('Your first value ' + r[4] + ' · expected ' + q.answer),
          prediction(returnProblem(r, 1)),
        ),
      );
    }
    panel.append(card);
  }
  return panel;
}
export const validPapers = (a) =>
  Array.isArray(a) &&
  a.length <= 6 &&
  a.every(
    (r) =>
      Array.isArray(r) &&
      r.length === 3 &&
      natural(r[0], Number.MAX_SAFE_INTEGER) &&
      natural(r[1], 4) &&
      natural(r[2], 2),
  );
export const mergePapers = (a = [], b = []) =>
  [...new Map([...b, ...a].map((r) => [r[0], r.slice()])).values()].sort((x, y) => y[0] - x[0]).slice(0, 6);
export function paperSupport(data, w) {
  const marks = data['lens-' + w]?.papers || [];
  if (!marks.length) return revisionLevel(data, w);
  if (marks[0][1] < 3) return 2;
  return marks[0][1] === 4 ? Math.max(0, marks[0][2] - 1) : Math.max(1, marks[0][2]);
}
