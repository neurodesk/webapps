import { node, action, box, group, note, status, codeBlock } from './study-tools.js';
import { traceCard, writing } from './study-bank.js';
import { infer, topics } from './inference.js';

// Local nearest-neighbour classifier. Normalise isolated ink columns to a
// common grid. Training examples are generated locally from available fonts.
function signature(points) {
  let x = Infinity,
    y = Infinity,
    r = 0,
    b = 0;
  for (const [i, j] of points) {
    x = Math.min(i, x);
    y = Math.min(j, y);
    r = Math.max(i, r);
    b = Math.max(j, b);
  }
  const grid = new Array(144).fill(0);
  const scale = 10 / Math.max(r - x + 1, b - y + 1);
  for (const [i, j] of points) {
    const u = 6 + (i - (x + r) / 2) * scale,
      v = 6 + (j - (y + b) / 2) * scale;
    for (let a = Math.floor(u); a <= Math.ceil(u); a++)
      for (let k = Math.floor(v); k <= Math.ceil(v); k++) {
        grid[k * 12 + a] = Math.max(grid[k * 12 + a], (1 - Math.abs(a - u)) * (1 - Math.abs(k - v)));
      }
  }
  return grid;
}
function ink(ctx, x, y, w, h) {
  const pixels = ctx.getImageData(x, y, w, h).data;
  let lo = 255,
    hi = 0;
  const grey = [];
  for (let i = 0; i < pixels.length; i += 4) {
    const value = (pixels[i] + 2 * pixels[i + 1] + pixels[i + 2]) / 4;
    grey.push(value);
    lo = Math.min(lo, value);
    hi = Math.max(hi, value);
  }
  if (hi - lo < 45) return [];
  const pts = [];
  for (let i = 0; i < grey.length; i++) if (grey[i] < lo + (hi - lo) * 0.46) pts.push([i % w, Math.floor(i / w)]);
  return pts;
}
let training;
function templates() {
  const tile = node('canvas');
  tile.width = tile.height = 60;
  const ctx = tile.getContext('2d', { willReadFrequently: true }),
    out = [];
  for (const font of ['monospace', 'serif', 'sans-serif', 'cursive'])
    for (const type of ['', 'bold', 'italic']) {
      ctx.font = type + ' 44px ' + font;
      for (let d = 0; d <= 9; d++) {
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, 60, 60);
        ctx.fillStyle = '#111';
        ctx.fillText(String(d), 8, 45);
        out.push([d, signature(ink(ctx, 0, 0, 60, 60))]);
      }
    }
  return out;
}
export function readDigits(ctx, x, y, w, h) {
  const pts = ink(ctx, x, y, w, h);
  if (!pts.length || pts.length > w * h * 0.6) return '';
  const columns = Array.from({ length: w }, () => []);
  for (const p of pts) columns[p[0]].push(p);
  const groups = [];
  let current = [];
  for (const col of [...columns, []]) {
    if (col.length) current.push(...col);
    else {
      if (current.length > 6) groups.push(current);
      current = [];
    }
  }
  if (groups.length > 6) return '';
  training ??= templates();
  return groups
    .map((g) => {
      const picture = signature(g);
      const votes = training
        .map(([d, ref]) => [d, ref.reduce((sum, v, i) => sum + (v - picture[i]) ** 2, 0)])
        .sort((a, b) => a[1] - b[1]);
      const [[a], [b], [c]] = votes;
      return a === b || a === c || b !== c ? a : b;
    })
    .join('');
}
export function photoPractice(panel, w, version) {
  const q = traceCard(w, version),
    task = writing(w, version);
  const input = node('input');
  input.type = 'file';
  input.id = 'paperPhoto';
  input.accept = 'image/png,image/jpeg,image/webp';
  input.dataset.neurodeskInput = 'metadata';
  input.setAttribute('aria-label', 'Photograph or choose a page');
  const raw = node('canvas'),
    canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute(
    'aria-label',
    'Your local page with a box around the digits. Adjust the four sliders or type the result below.',
  );
  const area = box(),
    msg = status('photoStatus'),
    opt = node('input'),
    label = node('label', 'Allow local digit recognition and topic suggestions for this sheet ');
  opt.type = 'checkbox';
  opt.id = 'photoConsent';
  label.prepend(opt);
  const answer = node('input');
  answer.id = 'photoValue';
  answer.setAttribute('aria-label', 'What you wrote as output');
  const self = node('textarea', '', 'rover-notes');
  self.rows = 4;
  self.setAttribute('aria-label', 'Your reasoning or code question');
  const feedback = status('photoFeedback');
  let rect,
    serial = 0;
  function redraw() {
    const [left, top, right, bottom] = sliders.map((i) => +i.value);
    const x = Math.floor((left * raw.width) / 100),
      y = Math.floor((top * raw.height) / 100),
      w = Math.floor((right * raw.width) / 100) - x,
      h = Math.floor((bottom * raw.height) / 100) - y;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(raw, 0, 0);
    ctx.strokeStyle = '#e75a14';
    ctx.lineWidth = 2;
    ctx.strokeRect(x, y, w, h);
    rect = w >= 3 && h >= 4 ? [x, y, w, h] : null;
    msg.textContent = rect
      ? 'Adjust the box to include only the digits on one line.'
      : 'Move the right and bottom edges past the left and top.';
  }
  const sliders = ['Left', 'Top', 'Right', 'Bottom'].map((name, i) => {
    const item = node('input');
    item.type = 'range';
    item.min = 0;
    item.max = 100;
    item.value = i < 2 ? 0 : 100;
    item.setAttribute('aria-label', name + ' edge, percent');
    item.oninput = redraw;
    return item;
  });
  const detect = action('readInk', 'Suggest digits', () => {
    if (!rect || !opt.checked) return;
    const guess = readDigits(raw.getContext('2d'), ...rect);
    if (guess) answer.value = guess;
    msg.textContent = guess
      ? 'Tentative reading · ' + guess + '. Correct any mistakes before comparing.'
      : 'No clear digits found. Try a closer crop or type your answer.';
  });
  detect.disabled = true;
  opt.onchange = () => {
    detect.disabled = !opt.checked;
  };
  function clear() {
    serial++;
    raw.width = canvas.width = 0;
    area.hidden = true;
    input.value = '';
    opt.checked = false;
    detect.disabled = true;
    answer.value = self.value = msg.textContent = '';
    feedback.replaceChildren();
    rect = null;
  }
  const forget = action('forgetPhoto', 'Remove photo and notes', clear);
  area.append(
    canvas,
    group(...sliders.map((v, i) => box(note(['Left', 'Top', 'Right', 'Bottom'][i]), v))),
    group(detect, forget),
  );
  area.hidden = true;
  input.onchange = async () => {
    const [file] = input.files;
    clear();
    if (!file) return;
    if (file.size > 12e6 || !/^image\/(png|jpeg|webp)$/.test(file.type)) {
      msg.textContent = 'Choose a PNG, JPEG or WebP under 12 MB.';
      return;
    }
    const id = serial;
    try {
      const picture = await createImageBitmap(file);
      try {
        if (id !== serial || !panel.isConnected) return;
        const scale = Math.min(1, 900 / Math.max(picture.width, picture.height));
        canvas.width = raw.width = Math.max(1, Math.round(picture.width * scale));
        canvas.height = raw.height = Math.max(1, Math.round(picture.height * scale));
        const ctx = raw.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, raw.width, raw.height);
        ctx.drawImage(picture, 0, 0, raw.width, raw.height);
        sliders.forEach((s, i) => {
          s.value = i < 2 ? 0 : 100;
        });
        area.hidden = false;
        redraw();
      } finally {
        picture.close();
      }
    } catch {
      if (id === serial) msg.textContent = 'Unable to open that image. You can still type your answer.';
    }
  };
  panel.append(
    node('strong', 'Paper camera · compare your own page'),
    note(
      'Write on paper, then choose a photo without names. The photo and notes stay in this view. Nothing is saved or uploaded. Recognition is optional and approximate. It reads separated dark digits on white paper, not full Python programs.',
    ),
    codeBlock(q.code),
    node('p', 'What is printed? Then try this on paper. ' + task.prompt),
    input,
    label,
    area,
    msg,
    note('Check or type your output'),
    answer,
    note('Describe a line you are unsure about. This is never run.'),
    self,
    action('comparePhoto', 'Compare with the guide', () => {
      if (!answer.value.trim()) {
        feedback.textContent = 'Type or confirm your output first.';
        return;
      }
      const right = Number(answer.value) === Number(q.answer);
      feedback.replaceChildren(
        node(
          'strong',
          right
            ? 'Output matches. Can you explain why?'
            : 'Trace the first point of difference. Expected ' + q.answer + '.',
        ),
        ...q.steps.map(([line, reason]) => box(codeBlock(line), note(reason))),
        note('Practice guide · one point per item. Award logic separately from syntax.'),
        ...task.marks.map((text) => note('□ ' + text)),
        codeBlock(task.code),
      );
      if (opt.checked && self.value.trim()) {
        const i = infer(self.value);
        feedback.prepend(
          node(
            'p',
            i < 0
              ? 'No clear topic match. Try the checklist.'
              : 'Possible topic · ' + topics[i][0] + '. ' + topics[i][2] + ' ' + topics[i][3],
          ),
        );
      }
    }),
    feedback,
  );
  return clear;
}
