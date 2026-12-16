import { node, action, group, note, box, codeBlock, status } from './study-tools.js';
import { traceCard, writing, topic } from './study-bank.js';

export function writingPad(id, locked = () => false) {
  const pad = node('canvas', '', 'nd-plot-canvas rover-plot');
  pad.width = 980;
  pad.height = 540;
  pad.id = id;
  pad.setAttribute(
    'aria-label',
    id === 'tracePad'
      ? 'Optional scratchpad. Select a checkpoint and type values to check your work.'
      : 'Write here using a pen or pointer, or use the text area below.',
  );
  pad.setAttribute('role', 'img');
  pad.style.touchAction = 'none';
  const ctx = pad.getContext('2d');
  const strokes = [];
  let active;
  const draw = () => {
    ctx.fillStyle = '#fffdf4';
    ctx.fillRect(0, 0, pad.width, pad.height);
    ctx.fillStyle = '#c6d5e2';
    for (let y = 38; y < pad.height; y += 38) ctx.fillRect(0, y, pad.width, 1);
    ctx.fillStyle = '#ffa497';
    ctx.fillRect(48, 0, 2, pad.height);
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#163965';
    for (const stroke of strokes) {
      ctx.beginPath();
      ctx.moveTo(stroke[0][0] - 0.2, stroke[0][1]);
      for (const [x, y] of stroke) ctx.lineTo(x, y);
      ctx.stroke();
    }
  };
  function add(e) {
    if (!active || locked()) return;
    const rect = pad.getBoundingClientRect();
    active.push([
      ((e.clientX - rect.left) * pad.width) / rect.width,
      ((e.clientY - rect.top) * pad.height) / rect.height,
    ]);
    draw();
  }
  pad.onpointerdown = (e) => {
    if (locked() || !e.isPrimary) return;
    pad.setPointerCapture(e.pointerId);
    active = [];
    strokes.push(active);
    add(e);
  };
  pad.onpointermove = (e) => {
    if (e.isPrimary && pad.hasPointerCapture(e.pointerId)) add(e);
  };
  pad.onlostpointercapture = () => {
    active = null;
  };
  draw();
  return { pad, strokes, draw };
}

export function handwriting(panel, week, version, player) {
  const q = traceCard(week, version),
    task = writing(week, version);
  let handed = false;
  const started = Date.now();
  const { pad, strokes, draw } = writingPad('writingPad', () => handed);
  const paper = node('textarea', '', 'rover-notes');
  paper.id = 'paperWorking';
  paper.rows = 4;
  paper.placeholder = 'Or type your working here. No execution or autocomplete.';
  paper.setAttribute('aria-label', 'Written working');
  const output = status('markingSteps');
  const review = node('div', '', 'rover-stack');
  const controls = group(
    action('penUndo', 'Undo stroke', () => {
      strokes.pop();
      draw();
    }),
    action('showRubric', 'Finish and mark my work', () => {
      handed = true;
      paper.readOnly = true;
      controls.hidden = true;
      const seconds = Math.floor((Date.now() - started) / 1000);
      output.textContent =
        'Time used · ' +
        Math.floor(seconds / 60) +
        ' min ' +
        (seconds % 60) +
        ' s. Compare one part at a time.';
      const marks = [];
      const total = status('handTotal');
      function criterion(text) {
        const label = node('label');
        const tick = node('input');
        tick.type = 'checkbox';
        marks.push(tick);
        label.append(tick, node('span', ' +1 · ' + text));
        return label;
      }
      const partA = criterion('Correct prediction with reasoning');
      const next = action('showWritten', 'Reveal part B', () => {
        next.hidden = true;
        review.append(
          node('strong', 'One possible solution'),
          codeBlock(task.code),
          ...task.marks.map(criterion),
          note('Credit correct logic in pseudocode separately from Python syntax.'),
          action('handMark', 'Record self-assessment', () => {
            const row = (player.data['week-' + week] ??= {});
            row.handScore = marks.filter((x) => x.checked).length;
            player.save();
            total.textContent = 'Recorded ' + row.handScore + ' / 4 on the knowledge map.';
          }),
          total,
        );
      });
      review.append(
        node('strong', 'A · Python prints ' + q.answer),
        ...q.steps.map(([line, why]) => box(codeBlock(line), node('span', why))),
        partA,
        next,
      );
    }),
  );
  panel.append(
    node('strong', topic(week) + ' · 5 minute paper', 'rover-title'),
    note(
      'Personal practice only. Use the pad, type, or work on paper. Changing activity, week or set clears this sheet. No handwriting is uploaded or saved.',
    ),
    node('span', 'A · Predict the output and show your reasoning.'),
    codeBlock(q.code),
    node('span', 'B · ' + task.prompt),
    pad,
    paper,
    controls,
    output,
    review,
  );
}
