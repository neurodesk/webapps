import { animation } from './voyage-art.js';
import { node, note, box, group, action, field, status, codeBlock } from './study-tools.js';
export const lenses = [
  'Slicing a NumPy array',
  'Following a loop',
  'Shared memory',
  'Instance state',
  'Comparing a model',
];
export const lensFor = (w) => [4, 2, 3, 1, 2, 1, 2, 0, 0, 4, 4, 3, 4, 1][w - 1];
export function scene(id, n) {
  const at = n - 1,
    rows = [
      [4, 8, 2],
      [7, 5, 9],
      [3, 6, 1],
    ],
    values = rows.map((r) => r[at]);
  const models = [
    [
      'import numpy as np\na = np.array([[4,8,2], [7,5,9], [3,6,1]])\nprint(a[:, ' + at + '].sum())',
      values.reduce((x, y) => x + y),
      [
        'The colon takes all three rows.',
        'Column ' + at + ' contains ' + values.join(', ') + '.',
        'Add the selected values, leaving the other columns alone.',
      ],
    ],
    [
      'total = 0\nfor k in range(1, ' + (n + 2) + '):\n    total += k\nprint(total)',
      ((n + 1) * (n + 2)) / 2,
      [
        'Start the accumulator at zero.',
        'range excludes ' + (n + 2) + '. The final k is ' + (n + 1) + '.',
        'Each iteration adds one value. The dedented print runs once.',
      ],
    ],
    [
      'a = [4, 7]\nb = a\nc = a[:]\nb[0] += ' + n + '\nprint(a[0] + c[0])',
      8 + n,
      [
        'The two names a and b point at the same list.',
        'Slicing creates a separate list for c.',
        'Changing b also updates a. The first element of c stays 4.',
      ],
    ],
    [
      'class Cart:\n    def __init__(self, x):\n        self.x = x\na = Cart(2)\nb = Cart(5)\na.x += ' +
        n +
        '\nprint(a.x + b.x)',
      7 + n,
      [
        'Two constructor calls make two carts.',
        'Move cart a by ' + n + '. Only its x changes.',
        'Add the new x of a to the unchanged x of b.',
      ],
    ],
    [
      'speed = ' + n + '\ntime = 4\nobserved = 13\nmodel = speed*time\nprint(observed - model)',
      13 - 4 * n,
      [
        'Model a constant speed of ' + n + ' metres per second.',
        'After 4 seconds the model predicts ' + 4 * n + ' metres.',
        'The observed distance is 13 m. Subtract the model to find the residual.',
      ],
    ],
  ];
  const [code, answer, steps] = models[id];
  return {
    code,
    answer: String(answer),
    steps,
    draw: ({ rect, text, circle, line }, p) => {
      text(lenses[id], 20, 28, 5, 19);
      const t = Math.max(0, Math.min(1, p * 2 - 0.48));
      if (id === 0)
        rows.forEach((row, i) =>
          row.forEach((v, j) => {
            const selected = j === at && p > i / 6;
            rect(49 + 94 * j, 53 + 51 * i, 84, 41, selected ? 5 : 1);
            text(String(v), 81 + 94 * j, 80 + 51 * i, selected ? 0 : 3, 21);
            if (selected) {
              const z = Math.min(1, t * 1.5 - i * 0.15);
              if (z > 0) text(String(v), 350 + z * 120, 80 + 51 * i, 4, 20);
            }
          }),
        );
      if (id === 1) {
        let total = 0;
        const step = Math.floor(p * (n + 1));
        for (let i = 1; i <= n + 1; i++) {
          total += i;
          const x = 38 + (i - 1) * 149;
          rect(x, 67, 119, 64, i <= step ? 5 : 1);
          text('k = ' + i, x + 15, 107, i <= step ? 0 : 3, 19);
          if (i <= step) text('sum ' + total, x + 11, 161, 4, 18);
        }
      }
      if (id === 2) {
        for (const [j, name] of ['a', 'b', 'c'].entries()) {
          const y = 66 + 58 * j;
          text(name, 49, y, 3, 23);
          line(74, y - 4, 270, j === 2 ? 166 : 83, 2, 3);
        }
        rect(270, 59, 200, 52, 5);
        text('[ ' + (4 + Math.round(t * n)) + ', 7 ]', 294, 92, 0, 22);
        rect(270, 141, 200, 52, 4);
        text('[ 4, 7 ]', 294, 174, 0, 22);
      }
      if (id === 3) {
        for (const j of [0, 1]) {
          const y = 89 + 78 * j,
            x = 72 + 80 * (j ? 5 : 2 + t * n);
          line(74, y + 14, 583, y + 14, 1, 4);
          rect(x - 20, y - 17, 59, 23, j ? 4 : 5);
          rect(x - 5, y - 34, 27, 18, 2);
          for (const a of [x - 7, x + 27]) circle(a, y + 6, 9, 7);
          text((j ? 'b' : 'a') + '.x = ' + (j ? 5 : 2 + Math.round(t * n)), 25, y, 3, 18);
        }
      }
      if (id === 4) {
        line(70, 177, 565, 177, 2);
        line(70, 177, 70, 42, 2);
        line(70, 177, 70 + p * 455, 177 - p * n * 36, 5, 4);
        circle(525, 60, 7, 4);
        text('observed 13', 539, 62, 4);
        if (p > 0.78) {
          line(525, 60, 525, 177 - p * n * 36, 6, 4);
          text('model ' + 4 * n, 364, 165, 5);
        }
        text('time (s)', 280, 204, 2);
      }
      if (p >= 1) text('Output  ' + answer, 516, 218, 5, 18);
    },
  };
}
export function lensPanel(id, n = 2) {
  const root = box(),
    controls = group(),
    pane = box(),
    caption = status('lensCaption');
  let player,
    step = 0;
  function show() {
    player?.stop();
    const q = scene(id, n);
    player = animation(q.steps.join(' '), q.draw, 5);
    player.stop();
    player.seek([0, 0.55, 1][step]);
    const output = node('input');
    output.placeholder = 'Predict the printed output';
    output.setAttribute('aria-label', 'Expected printed output');
    const response = status('lensResult');
    pane.replaceChildren(
      codeBlock(q.code),
      group(
        output,
        action('lensCheck', 'Predict', () => {
          response.textContent =
            output.value.trim() === q.answer
              ? 'Correct · ' + q.answer
              : 'Compare one step at a time. ' + q.steps[0];
        }),
      ),
      response,
      player.panel,
    );
    caption.textContent = q.steps[step] + (step === 2 ? ' Output · ' + q.answer : '');
  }
  controls.append(
    field(
      'lensMode',
      'Visual model',
      lenses.map((v, i) => [i, v]),
      id,
      (v) => {
        id = +v;
        step = 0;
        show();
      },
    ),
    field(
      'lensValue',
      'Change the input',
      [
        [1, '1'],
        [2, '2'],
        [3, '3'],
      ],
      n,
      (v) => {
        n = +v;
        step = 0;
        show();
      },
    ),
  );
  const move = (k) => {
    step = k;
    const q = scene(id, n);
    player.stop();
    player.seek([0, 0.55, 1][step]);
    caption.textContent = q.steps[step] + (step === 2 ? ' Output · ' + q.answer : '');
  };
  show();
  root.append(
    controls,
    pane,
    group(...['Set up', 'Trace', 'Result'].map((t, i) => action('lensStep' + i, t, () => move(i)))),
    caption,
  );
  return { root, stop: () => player?.stop() };
}
export function animationLab(panel, { week }) {
  const v = lensPanel(lensFor(week));
  panel.append(v.root);
  return v.stop;
}
export function coachSteps(task, result, code) {
  if (!task?.week || (!result.error && result.checks.every(Boolean))) return [];
  if(result.error?.includes('Time limit'))return ['Python ran out of time. Identify the longest repeated step.','Write the loop condition and the value that should change on each pass. Does continue skip that update?','Try a three-step case in Visualise. Watch whether the value approaches the stopping point.'];
  const first = result.checks?.findIndex((x) => !x) ?? -1;
  const check = task.checks?.[first]?.[0],
    kind = result.error?.split(':')[0];
  const line = Array.from((result.traceback || '').matchAll(/line (\d+)/g)).at(-1)?.[1];
  const current = line && code.split('\n')[Number(line) - 1];
  const suggestions = {
    NameError: 'Check the spelling and whether this name exists on every path into this line.',
    TypeError: 'Print the types on both sides of the operation. Does input() still return a string?',
    IndexError: 'Compare the index with len for the same axis. Try the last valid index.',
    KeyError: 'Inspect the keys actually present before this lookup.',
    SyntaxError: 'Read the line above as well. Match brackets, quotes and any required colon.',
    IndentationError: 'Check which statements should run inside this block.',
    ZeroDivisionError: 'What value can the denominator take at the first iteration?',
    ValueError: 'Check the values going into this conversion or array operation.',
  };
  return [
    current
      ? 'Inspect line ' + line + ' · ' + current.trim().slice(0, 130)
      : check
      ? 'Start with the first failing check · ' + check
      : 'Review the last operation.',
    suggestions[kind] || task.hints?.[0] || 'Trace one iteration on paper.',
    task.hints?.[1] || 'Choose the smallest input and write down the expected result before running it.',
  ];
}
const recent = new WeakMap();
export function compareRun(task,result,code) {
  const issue=result.error?.split(':')[0]||result.checks?.findIndex(x=>!x);
  const before=recent.get(task);
  if(issue===-1){recent.delete(task);return ''}
  const lines=code.split('\n');
  recent.set(task,{issue,lines});
  if(!before)return '';
  if(before.issue!==issue)return 'This run reached a different error or check. Trace what changed before editing again.';
  const changed=lines.findIndex((line,i)=>line!==before.lines[i]);
  return changed<0 && lines.length===before.lines.length?'The same code reached the same obstacle. Try a smaller input or trace one step.':
   'The same obstacle remains. Predict the value immediately after line '+((changed<0?lines.length:changed)+1)+', then check it in the replay.';
}
export function coachPanel(task, result, code, open) {
  const list = coachSteps(task, result, code);
  const comparison=compareRun(task,result,code);
  if (!list.length) return null;
  let i = 0;
  const next = action('nextClue', 'Next clue', () => {
    next.before(note(list[++i]));
    if (i === list.length - 1)
      next.replaceWith(action('tryLens', 'Explore this topic visually', () => open('visual', task.week)));
  });
  return box(node('strong', 'Private coding coach'), note(list[0]),...(comparison?[note(comparison)]:[]),next,action('coachTrace','Trace this run',()=>document.getElementById('visualise').click()));
}
