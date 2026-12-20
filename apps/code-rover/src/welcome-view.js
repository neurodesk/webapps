import { action, box, codeBlock, disclose, group, node, note } from './study-tools.js';
import { welcome, welcomeIndex } from './welcome.js';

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
export function welcomeSlide(segment, submit, answered, { practice, reflect } = {}) {
  const index = welcomeIndex(segment);
  const item = welcome[index];
  if (!item) return box(note('Return to Teach and reload Lecture 0.'));
  const closed = segment.part === 'showTotals';
  const card = box(node('span', 'Lecture 0 · ' + (index + 1) + ' / ' + welcome.length +
    (item.poll ? reflect ? ' · Think it through' : closed ? ' · Results' : ' · Optional poll' : ''), 'rover-reward'),
    node('strong', item.title, 'rover-title'));
  card.classList.add('nd-illustrated-example');
  card.dataset.welcome = String(index);
  if (item.lead) card.append(node('div', item.lead));
  if (item.journey && item.code) {
    const layout = node('div', '', 'nd-example-pair');
    layout.append(journey(item.journey), codeBlock(item.code));
    card.append(layout);
  } else if (item.journey) card.append(journey(item.journey));
  else if (item.code && !(practice && item.practice)) card.append(codeBlock(item.code));
  for (const [label, explanation] of item.lines || []) {
    const line = node('div', '', 'rover-choice');
    line.append(node('b', label + ' · '), node('span', explanation));
    card.append(line);
  }
  if (item.task) card.append(node('div', reflect && item.solo || item.task, 'rover-goal'));
  if (practice && item.practice) card.append(practice.cell(index));
  if (!item.poll) return card;

  const total = closed && segment.tally?.reduce((a, b) => a + b, 0);
  const choices = node('div', '', 'rover-stack');
  const message = node('div', '', 'rover-meta');
  message.setAttribute('role', 'status');
  card.append(node('div', item.poll[0]), choices, message);
  for (const [pick, label] of item.poll.slice(1).entries()) {
    const title = 'ABC'[pick] + ' · ' + label;
    if (reflect) {
      const choice = action('', title, () => {
        reflect.set(index, pick);
        for (const el of choices.children) el.setAttribute('aria-pressed', String(el === choice));
      });
      choice.setAttribute('aria-pressed', String(reflect.get(index) === pick));
      choices.append(choice);
    } else if (submit && !answered && !closed) {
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
  message.textContent = reflect ? 'Choose one or skip. Your choice stays in this practice session.'
    : closed ? total >= 3 ? 'Poll closed · class totals only.' : 'Poll closed · fewer than three replies. Results hidden.'
    : answered ? 'Vote received. Wait for the class discussion.'
    : 'Choose one or skip. No marks. Results appear after closing with at least three replies.';
  return card;
}

export function welcomeGuide(prefix) {
  let minute = 0;
  const sections = welcome.map(item => {
    const start = minute;
    minute += item.minutes;
    return disclose(start + '–' + minute + ' min · ' + item.title,
      node('div', item.cue), ...(item.practice ? [codeBlock(item.practice.code)] : []));
  });
  const guide = disclose('Private teaching guide · Lecture 0',
    note('Close each optional poll before discussing the results.'),
    note('Students can edit and run the rover code in the room or revisit it under Learn.'),
    ...sections);
  guide.id = prefix + 'Guide';
  return guide;
}
