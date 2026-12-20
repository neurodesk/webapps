import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { action, box, codeBlock, disclose, group, node, note } from './study-tools.js';
import { welcome, welcomeIndex, welcomeTitle } from './welcome.js';

// The same trip in minutes and seconds makes the conversion visible only
// after the prediction. Distances along the line represent equal intervals.
function journey([speed, a, b, c, distance]) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 532 120');
  svg.setAttribute('width', '100%');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Rover at ' + speed + '. Time from start at equal intervals: ' +
    [a, b, c].join(', ') + (distance === '? m' ? '. Find the distance.' : '. Distance ' + distance + '.'));
  const ink = 'currentColor';
  const accent = 'var(--nd-color-primary, currentColor)';
  function draw(tag, attributes, text = '') {
    const part = document.createElementNS(ns, tag);
    for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
    part.textContent = text;
    svg.append(part);
  }
  const caption = (x, y, text) => draw('text',
    { x, y, fill: ink, 'font-size': 22, 'font-weight': 600, 'text-anchor': 'middle' }, text);
  draw('path', { d: 'M52 76 H472', stroke: ink, 'stroke-width': 2 });
  for (const x of [52, 192, 332]) {
    draw('path', { d: 'M' + (x + 42) + ' 51 h56 m-10 -8 l10 8 -10 8', fill: 'none', stroke: accent, 'stroke-width': 4 });
  }
  draw('path', { d: 'M19 44 H67 L84 55 V62 H19 Z', fill: accent });
  draw('path', { d: 'M39 45 V34 H52 V39 H40', fill: 'none', stroke: ink, 'stroke-width': 3 });
  for (const cx of [30, 52, 74]) draw('circle', { cx, cy: 67, r: 8, fill: ink });
  draw('path', { d: 'M472 76 V32 l31 10 -31 10', stroke: accent, fill: accent, 'stroke-width': 3 });
  for (const [index, text] of ['Start', a, b, c].entries()) {
    const x = 52 + 140 * index;
    draw('circle', { cx: x, cy: 76, r: 4, fill: ink });
    caption(x, 108, text);
  }
  caption(52, 23, speed);
  caption(472, 23, distance);
  return svg;
}

// This renderer is shared by the public screen, student, and preview. Speaker
// prompts never enter the slide, even while a poll is open.
export function welcomeSlide(segment, submit, answered) {
  const index = welcomeIndex(segment);
  const item = welcome[index];
  if (!item) return box(note('Return to Teach and reload Lecture 0.'));
  const closed = segment.part === 'showTotals';
  const card = box(node('span', 'Lecture 0 · ' + (index + 1) + ' / ' + welcome.length +
    (item.poll ? closed ? ' · Results' : ' · Optional poll' : ''), 'rover-reward'),
    node('strong', item.title, 'rover-title'));
  card.classList.add('nd-illustrated-example');
  card.dataset.welcome = String(index);
  if (item.lead) card.append(node('div', item.lead));
  if (item.journey && item.code) {
    const layout = node('div', '', 'nd-example-pair');
    layout.append(journey(item.journey), codeBlock(item.code));
    card.append(layout);
  } else if (item.journey) card.append(journey(item.journey));
  else if (item.code) card.append(codeBlock(item.code));
  for (const [label, explanation] of item.lines || []) {
    const line = node('div', '', 'rover-choice');
    line.append(node('b', label + ' · '), node('span', explanation));
    card.append(line);
  }
  if (item.task) card.append(node('div', item.task, 'rover-goal'));
  if (!item.poll) return card;

  const total = closed && segment.tally?.reduce((a, b) => a + b, 0);
  const choices = node('div', '', 'rover-stack');
  const message = node('div', '', 'rover-meta');
  message.setAttribute('role', 'status');
  card.append(node('div', item.poll[0]), choices, message);
  for (const [pick, label] of item.poll.slice(1).entries()) {
    const title = 'ABC'[pick] + ' · ' + label;
    if (submit && !answered && !closed) {
      choices.append(action('pollAnswer' + pick, title, () => {
        if (submit({ type: 'respond', step: segment.id, pick })) message.textContent = 'Sending…';
      }));
    } else if (total >= 3) {
      const votes = segment.tally[pick];
      const bar = node('progress');
      bar.max = total;
      bar.value = votes;
      bar.setAttribute('aria-label', title);
      choices.append(group(node('span', title), bar,
        node('b', votes + ' / ' + total + ' · ' + Math.round(votes * 100 / total) + '%')));
    } else choices.append(node('div', title, 'rover-choice'));
  }
  message.textContent = closed ? total >= 3 ? 'Poll closed · class totals only.' : 'Poll closed · fewer than three replies. Results hidden.'
    : answered ? 'Vote received. Wait for the class discussion.'
    : 'Choose one or skip. No marks. Results appear after closing with at least three replies.';
  return card;
}

export function welcomeNotebook() {
  const text = s => ({ cell_type: 'markdown', metadata: {}, source: s });
  const code = s => ({ cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: s });
  return JSON.stringify({ nbformat: 4, nbformat_minor: 4, metadata: { kernelspec: { name: 'python3', language: 'python', display_name: 'Python 3' } },
    cells: [
      text('# Lecture 0 · Can we trust the draft?\n' + welcome[3].lead + '\n' + welcome[3].task),
      text('First predict what the draft prints. Run it and compare that number with the distance you expected.'),
      code(welcome[4].code),
      text('Repair the calculation below. Include units in the names you choose.'),
      code('speed_m_s = 2\nminutes = 3\n# Convert the time, then print the distance in metres.'),
      text('Try 0 minutes and 0.5 minutes. Which test would expose a missing conversion?'),
      code('minutes = 0.5\n# Repeat your calculation here.'),
      text('## Week 1 · Reach the beacon\n' + welcome.at(-1).lead + '\n' + welcome.at(-1).task),
      code(welcome.at(-1).code),
    ] }, null, 2);
}
export function welcomeMaterials(prefix = 'welcome') {
  const staff = prefix !== 'welcome';
  const save = (data, name, type) => downloadFile(new File([data], 'ENGG1001-Lecture-0-' + name, { type }));
  const notebook = action(prefix + 'Book', 'Student notebook', () =>
    save(welcomeNotebook(), 'practice.ipynb', 'application/x-ipynb+json'));
  const paper = action(prefix + 'Paper', 'Paper exercise', () =>
    save(['ENGG1001 · Lecture 0', welcomeTitle, welcome[3].lead, welcome[3].task, welcome[4].code, welcome[4].task,
      'Repair the calculation. What should happen at 0 and 0.5 minutes? Which test detects the error?',
      welcome.at(-1).lead, welcome.at(-1).code, welcome.at(-1).task].join('\n\n'), 'exercise.txt', 'text/plain'));
  if (!staff) return group(notebook, paper);
  const guide = action(prefix + 'Guide', 'Private teaching guide', () => {
    let t = 0;
    const lines = ['ENGG1001 · Lecture 0 · Private teaching guide · 50 min',
      'Three background surveys and one prediction. All are optional. Close each poll to discuss aggregate replies.'];
    for (const s of welcome) {
      lines.push(t + '–' + (t + s.minutes) + ' min · ' + s.title,
        [s.lead, s.code, ...(s.poll || []), ...(s.lines || []).map(row => row.join(' · ')), s.task, s.cue].filter(Boolean).join('\n'));
      t += s.minutes;
    }
    save(lines.join('\n\n'), 'private-guide.txt', 'text/plain');
  });
  return disclose('Lecture 0 materials', group(notebook, paper), guide,
    note('Share only the notebook and exercise. The private guide includes worked answers.'));
}
