import { today, topic } from './study-bank.js';
import { drill, notebookQueue } from './learning-data.js';
import { readinessRows } from './recall.js';
import { action, node, box, note, group, status, codeBlock, disclose } from './study-tools.js';
import { cue } from './crew-audio.js';

// Reserved for the delayed application. Use a different setting and representation
// from the mission. Only the first answer is recorded, on the student's device.
export function application(w, seed) {
  const a = 3 + (seed % 9),
    b = 2 + (Math.floor(seed / 9) % 4);
  const [prompt, code, answer, why] = [
    [
      'Shelf space',
      'kits = ' + a + '\nprint(2 + (kits + 2) // 3)',
      2 + Math.floor((a + 2) / 3),
      'Two shelves are reserved. The rest fit three kits each. Adding two before integer division rounds up.',
    ],
    [
      'Sewing a serial label',
      'batch = "0' + a + '"\nprint(batch[-1] * 2 + str(' + b + '))',
      String(a).slice(-1).repeat(2) + b,
      'Repeat the last character twice. The converted suffix is also text.',
    ],
    [
      'Café change',
      'def tip(x):\n    x += 2\n    return x\nbill = ' + a + '\nprint(tip(bill) - bill + ' + b + ')',
      2 + b,
      'The function changes its own x. The original bill is still available for subtraction.',
    ],
    [
      'Folding a paper strip',
      'length = ' +
        (a * b + 1) +
        '\nfolds = 0\nwhile length > ' +
        b +
        ':\n    length //= 2\n    folds += 1\nprint(folds)',
      halves(a * b + 1, b),
      'Each fold discards the fraction. Test the new length before folding again.',
    ],
    [
      'Swapping seats',
      'aisle = [' + a + ', ' + b + ']\nrow = [aisle, aisle[:]]\naisle.reverse()\nprint(row[0][0] + row[1][0])',
      a + b,
      'Only the first row shares the reversed list. The slice is a separate list.',
    ],
    [
      'Counting catalogue tags',
      'labels = [" ' +
        a +
        'A", "A' +
        b +
        ' ", " A0"]\nprint(sum(int(s.strip()[1]) for s in labels if s.strip().startswith("A")))',
      b,
      'Filter after removing spaces. Only labels starting with A contribute.',
    ],
    [
      'Museum tickets',
      't = {"adult": ' +
        a +
        '}\nfor k in ["child", "adult", "child"]:\n    t[k] = t.get(k, ' +
        b +
        ') + 1\nprint(t["child"] + t["adult"])',
      a + b + 3,
      'Only the first child ticket uses the default. Each pass adds one.',
    ],
    [
      'Satellite image crop',
      'import numpy as np\npixels = np.arange(' +
        a +
        ', ' +
        (a + 12) +
        ').reshape(3, 4)\nprint(pixels[::2, -2].sum())',
      2 * a + 12,
      'Take rows 0 and 2. In each row, count two places from the right.',
    ],
    [
      'Camera exposure',
      'import numpy as np\nx = np.array([' +
        a +
        ', -' +
        b +
        ', 0, ' +
        (a + b) +
        '])\nprint(x[(x > 0) & (x < ' +
        (a + b) +
        ')].sum())',
      a,
      'Both conditions must hold. A value exactly at the upper bound is excluded.',
    ],
    [
      'Calibrating a kitchen scale',
      'tare = ' + b + '\nraw = ' + (a + b) + '\nprint(round(100 * abs((raw-tare) - 20) / 20, 1))',
      ((20 - a) * 5).toFixed(1),
      'Subtract the container first. Compare the net mass with 20. The rounded result is a float.',
    ],
    [
      'Depth from a tide chart',
      'minutes = [0, ' +
        b +
        ', ' +
        (b + 4) +
        ']\nlevel = [' +
        a +
        ', ' +
        (a + 2) +
        ', ' +
        (a - 2) +
        ']\nprint((level[-1]-level[0])/(minutes[-1]-minutes[0]))',
      (-2 / (b + 4)).toString(),
      'The whole interval includes both time gaps. Use the end and start depths.',
    ],
    [
      'Shared ticket counter',
      'class Desk:\n    def __init__(self):\n        self.n = ' +
        a +
        '\ndesks = [Desk()] * ' +
        b +
        '\ndesks[-1].n += 2\nprint(desks[0].n)',
      a + 2,
      'The list repeats one object reference. A change through the final entry reaches the first.',
    ],
    [
      'Running a cinema queue',
      'queue = ' +
        a +
        '\nfor arrivals in [0, ' +
        b +
        ', 1]:\n    queue = max(0, queue + arrivals - 4)\nprint(queue)',
      [0, b, 1].reduce((n, x) => Math.max(0, n + x - 4), a),
      'Apply the lower limit after every screening. Empty seats cannot be banked.',
    ],
    [
      'Reading a damaged barcode',
      'total = 0\nfor digit in [' +
        a +
        ', -1, ' +
        b +
        ', 0, 9]:\n    if digit < 0: continue\n    if digit == 0: break\n    total += digit\nprint(total)',
      a + b,
      'Ignore the negative marker. The zero terminates the scan before 9.',
    ],
  ][w - 1];
  return { prompt, code, answer: String(answer), why };
}
function halves(n, b) {
  let i = 0;
  while (n > b) {
    n = Math.floor(n / 2);
    i++;
  }
  return i;
}
export function schedule(data, w, day = today()) {
  const row = (data['flight-' + w] ??= {});
  return (row.application ??= [day, Math.floor(Math.random() * 10000), 0, 0]);
}
export function playlist(data, w, day = today()) {
  const items = [];
  for (const r of readinessRows(data, day)) {
    const plan = data['flight-' + r.w]?.application;
    if (plan && !plan[2] && day >= plan[0] + 7)
      items.push({ w: r.w, type: 'delay', score: 200 + day - plan[0], why: 'Seven-day challenge due' });
    if (r.last && (r.mismatch || !r.hit || r.due <= day))
      items.push({ w: r.w, type: 'compare', score: r.mismatch ? 120 : 50, why: r.state });
    const paper = data['paperlab-' + r.w];
    if (paper?.sealed && paper.handScore !== 7)
      items.push({ w: r.w, type: 'written', score: 75, why: 'Review your paper marks' });
  }
  for (const error of notebookQueue(data))
    if (!error.retried)
      items.push({
        w: error.week,
        type: 'retry',
        score: 80 + Math.min(error.count, 40),
        why: error.label + ' · ' + error.count + ' attempts',
        error,
      });
  return items.length
    ? items.sort((a, b) => b.score - a.score)
    : [{ w, type: 'book', score: 0, why: 'Start with a new prediction' }];
}
export function mix(panel, { week, player, open }) {
  const day = today();
  const { data } = player;
  function build() {
    const list = playlist(data, week, day);
    panel.replaceChildren(
      node('strong', 'My revision playlist', 'rover-title'),
      note(
        'Ordered by overdue challenges, confident misses, recurring mistakes and paper work. Only this device sees the list.',
      ),
    );
    for (const item of list.slice(0, 5)) {
      const w = item.w,
        frame = box(node('strong', 'W' + w + ' · ' + topic(w)), note(item.why));
      panel.append(frame);
      if (!item.error && item.type !== 'delay') {
        frame.append(
          action(
            '',
            item.type === 'written'
              ? 'Review paper'
              : item.type === 'compare'
              ? 'Compare programs'
              : 'Open chapter',
            () => open(item.type, w),
          ),
        );
        continue;
      }
      const row = data['flight-' + w]?.application,
        err = item.error;
      const q = err ? drill(err.index, w, err.count % 20) : application(w, row[1]);
      const output = status(''),
        guess = node('input');
      guess.setAttribute('aria-label', 'Week ' + w + ' predicted output');
      guess.autocomplete = 'off';
      frame.append(
        note(
          err
            ? 'Predict the output.'
            : 'New setting · ' + q.prompt + ' · one recorded prediction before feedback.',
        ),
        codeBlock(q.code),
        guess,
      );
      const submit = action('', err ? 'Check retry' : 'Record first prediction', () => {
        if (!guess.value.trim()) {
          output.textContent = 'Enter a prediction first.';
          return;
        }
        const ok = guess.value.trim() === q.answer;
        if (!err) {
          if (day < row[0] + 7 || row[2] || data['flight-' + w]?.application !== row) {
            build();
            return;
          }
          row[2] = day;
          row[3] = ok ? 2 : 1;
        } else if (ok) data['log-' + w]['retry' + err.index] = err.count;
        player.save();
        cue(ok);
        output.textContent = (ok ? 'Correct. ' : 'Python prints ' + q.answer + '. ') + q.why;
        if (ok || !err) submit.disabled = guess.disabled = true;
        if (!ok && !err) frame.append(action('', 'Practise this concept', () => open('compare', w)));
      });
      frame.append(group(submit), output);
    }
    panel.append(action('refreshPlaylist', 'Refresh my playlist', build));
    const timeline = box(
      node('strong', 'Seven-day challenges'),
      note(
        'Passing a weekly mission starts the clock. Returning with older saved work starts it here. One prediction per topic. Other practice stays open.',
      ),
    );
    let changed = false;
    for (let w = 1; w <= 14; w++) {
      if (!data['flight-' + w]?.application && data['week-' + w]?.solved) {
        schedule(data, w, day);
        changed = true;
      }
      const a = data['flight-' + w]?.application;
      if (!a) continue;
      const left = a[0] + 7 - day;
      timeline.append(
        note(
          'W' +
            w +
            ' · ' +
            (a[2]
              ? a[3] === 2
                ? 'Correct on first prediction'
                : 'Try the concept again'
              : left > 0
              ? 'Opens in ' + left + ' days'
              : 'Ready'),
        ),
      );
      if (a[3] === 1) timeline.append(action('', 'Revisit W' + w, () => open('book', w)));
    }
    if (changed) player.save();
    panel.append(disclose('My schedule and results', timeline));
  }
  build();
}
