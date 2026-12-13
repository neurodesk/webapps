import { fieldwork, rocks, simulate } from './fieldwork.js';
import { crewIcon } from './landscape.js';
import { createEditor } from './editor.js';
import { node, note, action, group, box, codeBlock, status, disclose } from './study-tools.js';

const colours = ['#14213c', '#243859', '#ffc477', '#72efe1', '#e45c68', '#f0f6ff'];
function scene(canvas, week) {
  canvas.width = 480;
  canvas.height = 226;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  const icons = [crewIcon(0), crewIcon(1)];
  const rect = (x, y, w, h, c) => {
    ctx.fillStyle = colours[c];
    ctx.fillRect(Math.round(x), Math.round(y), w, h);
  };
  const label = (s, x, y, c = 5) => {
    ctx.fillStyle = colours[c];
    ctx.font = 'bold 15px monospace';
    ctx.fillText(s, x, y);
  };
  const rover = (x, y, i = 0, scale = 1.5) => ctx.drawImage(icons[i], x - 12 * scale, y - 10 * scale, 24 * scale, 21 * scale);
  function sample(path, t) {
    const pos = Math.max(0, Math.min(1, t)) * (path.length - 1);
    const i = Math.floor(pos);
    return path[i] + ((path[i + 1] ?? path[i]) - path[i]) * (pos - i);
  }
  return (result, t) => {
    rect(0, 0, 480, 226, 0);
    for (let i = 0; i < 82; i++) rect((73 * i + 43) % 480, 19 + i * i % 180, 1, 1, 5);
    const values = result?.values || [];
    const show = Math.ceil(values.length * t);
    label('W' + week + '  /  ' + fieldwork[week - 1].title.toUpperCase(), 12, 21, 3);
    if ([4, 7, 14].includes(week)) {
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 5; x++) {
          const a = 36 + 46 * x, b = 37 + 46 * y;
          const rock = rocks.some(([u, v]) => u === x && v === y);
          rect(a, b, 43, 43, rock ? 4 : 1);
          if (rock) label('×', a + 16, b + 28, 0);
          if (x === 4 && y === 3) label('END', a + 8, b + 27, 3);
          if (week === 14 && x === 2 && y === 2) label('POD', a + 8, b + 27, 2);
        }
      }
      const path = result?.path || [[0, 0]];
      for (const [x, y] of path.slice(0, Math.floor(t * (path.length - 1)))) rect(55 + 46 * x, 56 + 46 * y, 5, 5, 3);
      rover(57 + 46 * sample(path.map(p => p[0]), t), 58 + 46 * sample(path.map(p => p[1]), t));
      ['0   East  →', '1   South ↓', '2   West  ←', '3   North ↑'].forEach((s, i) => label(s, 300, 68 + 30 * i));
      return;
    }
    if (result?.kind === 'track' || !result) {
      for (let x = 0; x < 480; x += 4) {
        const h = Math.round(25 + 21 * Math.cos(x / 38) + 14 * Math.sin(x / 24));
        rect(x, 135 - h, 4, 72 + h, 1);
      }
      rect(0, 154, 480, 72, 1);
      rect(0, 154, 480, 3, 2);
      const x = d => 38 + Math.max(-0.03, Math.min(1.14, d / (result?.target || 1))) * 355;
      rect(392, 67, 3, 90, 5);
      rect(395, 68, 35, 18, 3);
      const d = sample(result?.path || [0], t);
      rover(x(d), 128, 0, 2.6);
      if (result?.second) rover(x(sample(result.second, t)), 176, 1);
      label(result ? 'A  ' + d.toFixed(1) + ' m' : 'RUN YOUR PYTHON TO BEGIN', 14, 212);
      label(result?.second ? 'B  ' + sample(result.second, t).toFixed(1) + ' m' : result ? 'TARGET ' + result.target + ' m' : 'STANDBY', 300, 212, 2);
      return;
    }
    if (result.kind === 'heat' || result.kind === 'trials') {
      const heat = result.kind === 'heat', cols = heat ? 4 : 20;
      const dx = heat ? 110 : 22, dy = heat ? 55 : 32;
      values.slice(0, Math.min(show, heat ? 12 : 100)).forEach((v, i) => {
        const x = 20 + i % cols * dx, y = 39 + Math.floor(i / cols) * dy;
        rect(x, y, dx - 3, dy - 3, heat ? (v > 40 ? 4 : 3) : (v ? 3 : 4));
        label(heat ? Math.round(v) + '°C' : v ? '✓' : '×', x + (heat ? 27 : 4), y + (heat ? 32 : 20), 0);
      });
      return;
    }
    const max = Math.max(1, ...values, ...result.reference || []);
    const width = 440 / values.length;
    values.forEach((v, i) => {
      const x = 20 + i * width;
      rect(x, 61, Math.max(1, width - 4), 135, 1);
      const h = Math.max(0, Math.min(1, t * values.length - i)) * Math.max(0, v) * 135 / max;
      rect(x, 196 - h, Math.max(1, width - 4), Math.ceil(h), 3);
      if (result.reference?.[i] != null) rect(x, 196 - result.reference[i] * 135 / max, width - 4, 3, 2);
      if (i < show && values.length <= 10) label(String(Math.round(v * 10) / 10), x + 6, 50);
    });
    label('READINGS  /  ' + result.unit + (result.reference ? '    GOLD = LIMIT' : ''), 20, 217, 2);
  };
}

export function playground({ player, awards, execute, changeWeek, stop, contest }) {
  let frame;
  const pause = () => cancelAnimationFrame(frame);
  function show(panel, week) {
    const task = fieldwork[week - 1];
    const row = player.data['week-' + week] ??= {};
    const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', task.title + '. ' + task.goal);
    const draw = scene(canvas, week);
    draw(null, 0);
    const out = status('labResult');
    const enter = contest(week);
    const submit = action('submitField', 'Send these samples to the class challenge', () => {
      if (result?.ok && !enter(result.values)) out.textContent = 'This challenge has closed or the connection is offline.';
    });
    submit.hidden = true;
    const chart = node('img', '', 'rover-plot');
    chart.alt = 'Your Python plot. Numerical samples are listed below.';
    chart.hidden = true;
    const stream = codeBlock('');
    const editorRoot = node('div');
    editorRoot.id = 'labEditor';
    const caption = node('strong', '', 'rover-reward');
    const captionText = () => {
      caption.textContent = (row.expedition ? '★ ' + task.sample + ' collected' : 'Collect ' + task.sample + ' · +40 XP') +
        (row.best ? ' · Personal best ' + row.best : '');
    };
    captionText();
    let result;
    const slider = node('input', '', 'nd-trace-slider');
    slider.type = 'range';
    slider.max = 100;
    slider.value = 0;
    slider.setAttribute('aria-label', 'Simulation replay position');
    slider.oninput = () => { pause(); draw(result, slider.value / 100); };
    const play = action('replayLab', 'Replay', animate);
    const freeze = action('pauseLab', 'Pause', pause);
    const controls = group(play, freeze, slider);
    controls.hidden = true;
    function animate() {
      pause();
      const start = performance.now();
      const tick = time => {
        const t = Math.max(0, Math.min(1, (time - start) / 3500));
        slider.value = Math.round(t * 100);
        draw(result, t);
        if (t < 1) frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    }
    const editor = createEditor(editorRoot, run, source => {
      stop();
      row.labCode = source;
      player.save();
      clear();
    });
    editorRoot.querySelector('.cm-content').setAttribute('aria-label', 'Engineering Python cell');
    editor.open(row.labCode ?? task.starter);
    function clear() {
      pause();
      result = undefined;
      chart.hidden = controls.hidden = submit.hidden = true;
      stream.textContent = out.textContent = '';
      draw(null, 0);
    }
    async function run() {
      clear();
      const answer = await execute({ telemetry: true, checks: [] }, editor.read(), out);
      if (!answer) return;
      try { result = simulate(week, answer.samples, answer.image); }
      catch (error) { out.textContent = error.message; return; }
      if (answer.image) {
        chart.src = 'data:image/png;base64,' + answer.image;
        chart.hidden = false;
      }
      const first = result.ok && !row.expedition;
      if (result.ok) {
        submit.hidden = !enter;
        row.expedition = true;
        row.best = Math.max(row.best || 0, result.score || 0);
        player.save();
        captionText();
        awards();
      }
      out.textContent = (first ? '★ +40 XP · ' : result.ok ? '✓ Complete · ' : 'Try again · ') + result.message;
      stream.textContent = (answer.text ? answer.text + '\n' : '') + 'samples = [' + answer.samples.map(v => +v.toFixed(3)).join(', ') + ']';
      canvas.setAttribute('aria-label', task.title + '. ' + result.message);
      controls.hidden = false;
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
        slider.value = 100;
        draw(result, 1);
      } else animate();
      out.scrollIntoView({ block: 'nearest' });
    }
    const grid = node('div', '', 'rover-grid');
    const cell = node('div', '', 'rover-cell');
    cell.append(group(action('runLab', '▶ Run simulation', run), action('restoreLab', 'Reset code', () => editor.reset(task.starter)),
      action('nextLab', 'Next stop →', () => changeWeek(week % 14 + 1))), editorRoot);
    const preview = node('div', '', 'rover-stack');
    preview.append(canvas, controls, out, submit, chart, stream);
    grid.append(cell, preview);
    panel.append(node('strong', 'Stop ' + week + ' · ' + task.title, 'rover-title'), caption, node('span', task.goal, 'rover-goal'),
      grid, box(disclose('Field hint', node('p', task.hint)), disclose('One working program', codeBlock(task.solution))),
      note('Each stop awards XP once. Only the class submission button shares numerical samples. Select Map to see your expedition.'));
    if ([4, 7, 14].includes(week)) preview.prepend(note('Grid 5 × 4 · x increases east, y south. Blocked cells (2,0), (1,1), (3,1), (3,2).'));
  }
  return { show, pause };
}
