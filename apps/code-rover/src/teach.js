import { duration } from '../live/engine.js';
import { lectures } from './autopilot.js';
import { starterPage, firstFrame } from './deck.js';
import { stages } from './festival.js';
import { boardAt, cues, isPresentation, lectureDurations, lecturePlan, teachingNotes } from './lecture-run.js';
import { exploreBoard } from './lesson-board.js';
import { notesPanel, promptsForWeek, materials } from './lesson-guide.js';
import { classMaterials } from './lesson-pack.js';
import { slide, slides } from './seminar.js';
import { topic, traceCard } from './study-bank.js';
import { action, box, codeBlock, field, group, node, note } from './study-tools.js';
import { latestEvidence, rehearse } from './teaching-simulator.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';

const modes = [
  ['present', 'Present a lecture'],
  ['prepare', 'Prepare a lecture'],
  ['rehearse', 'Rehearse'],
  ['review', 'Review a lecture'],
];

// Preview uses the same slide renderer as the projector, without a submission handler.
// A live game gets its actual data on launch. Only show the stage names here.
function previewStep(plan, i, label) {
  const { week, steps, pages, forks } = plan;
  const part = steps[i];
  const page = pages?.[i] ?? starterPage(part);
  const board = boardAt(plan, i);
  if (board !== undefined)
    return exploreBoard({ week, part, page, board, frame: firstFrame(part) }, 'previewFigure');
  if (['brief', 'opinion'].includes(part) || slides.some(([id]) => id === part))
    return slide({ week, part, page });
  const content = box(node('strong', label(part), 'rover-title'));
  if (part === 'demo')
    content.append(
      codeBlock(page || traceCard(week, 4).code),
      note('Students can edit and run a private copy of the code you publish.'),
    );
  else if (part === 'fork')
    content.append(...forks[i].map((id, n) => node('span', (n ? 'Extend · ' : 'Reteach · ') + label(id))));
  else if (stages[part])
    content.append(...stages[part].map((title, n) => node('span', 'Stage ' + (n + 1) + ' · ' + title)));
  else content.append(note('The live activity opens when you advance to this step.'));
  return content;
}

function runningOrder(plan, label, practice, works) {
  const timed = isPresentation(plan);
  const lengths = lectureDurations(plan);
  const grid = node('div', '', 'rover-grid rover-experiment');
  const list = node('div', '', 'rover-stack');
  const preview = node('div', '', 'rover-stack');
  preview.id = 'teachPreview';
  preview.tabIndex = -1;
  const at = node('strong');
  const content = node('div', '', 'rover-stack');
  let index = 0;
  const back = action('teachBack', 'Previous step', () => show(index - 1));
  const next = action('teachNext', 'Next step', () => show(index + 1));
  let elapsed = 0;
  const buttons = plan.steps.map((id, i) => {
    const time = elapsed + '–' + (elapsed + lengths[i]) + ' min';
    elapsed += lengths[i];
    const button = action('teachStep' + i, time + ' · ' + label(id), () => {
      show(i);
      const top = preview.getBoundingClientRect().top;
      if (top < 0 || top > window.innerHeight * 0.75) preview.focus();
    });
    button.setAttribute('aria-controls', preview.id);
    return button;
  });
  function show(i) {
    index = i;
    for (const [k, b] of buttons.entries()) b.setAttribute('aria-pressed', String(i === k));
    back.disabled = i === 0;
    next.disabled = i === buttons.length - 1;
    at.textContent = 'Preview · ' + (i + 1) + ' of ' + buttons.length;
    content.replaceChildren(previewStep(plan, i, label));
    if (timed) content.append(node('span', cues[i]), notesPanel(plan.week, i));
  }
  at.setAttribute('aria-live', 'polite');
  list.append(node('strong', 'Running order · ' + elapsed + ' min'), ...buttons);
  const controls = node('div', '', 'rover-header');
  controls.append(at, group(back, next));
  preview.append(controls, content);
  grid.append(list, preview);
  show(0);
  if (practice) {
    const output = node('div', '', 'rover-stack');
    const simulate = action('simulateLecture', 'Simulate 30 students', () => {
      const run = rehearse(plan, 30, 70, 20, 1, works());
      output.replaceChildren(node('strong', 'Simulation only · some students disconnect halfway through'));
      for (const [i, step] of run.entries()) {
        const row = step.rows[0];
        output.append(action('', (i + 1) + '. ' + label(step.id) + ' · ' + row.n + ' present', () => {
          show(i);
          preview.focus();
        }));
        for (const r of step.rows) {
          if (r.hits != null) output.append(note((r.label ? r.label + ' · ' : '') + r.hits + ' simulated successes'));
        }
      }
      output.tabIndex = -1;
      output.focus();
    });
    preview.append(simulate, output);
  }
  return grid;
}

// No zeroes or session labels for hidden groups. A later check replaces only the
// same task within its own class. Rehearsal rooms never enter the semester record.
export function classesFor(records, week, extract) {
  const classes = [];
  for (const id of Object.keys(records).sort().reverse()) {
    const rows = latestEvidence(extract(records[id]).filter((r) => r.week === week));
    if (rows.length) classes.push({ id, rows });
  }
  return classes;
}

function review(panel, records, week, extract, example, configure) {
  const sessions = classesFor(records, week, extract);
  if (!sessions.length) {
    panel.replaceChildren(
      node('strong', 'No completed checks for Week ' + week),
      note('Close a check with at least three replies. Rehearsals stay out of these results.'),
    );
    for (const id of Object.keys(records).sort().reverse()) {
      const row = extract(records[id]).find((r) => r.n >= 3);
      if (!row) continue;
      panel.append(action('teachLatest', 'Review Week ' + row.week + ' from the latest class with results', () => {
        configure(row.week);
        panel.querySelector('select')?.focus();
      }));
      break;
    }
    return;
  }
  const results = node('div', '', 'rover-stack');
  function show(session) {
    const rows = session.rows;
    const lowest = rows[0];
    const data = node('div', '', 'rover-stack');
    for (const row of rows) {
      const title = row.label + ' · ' + row.hits + ' / ' + row.n + ' correct';
      const bar = node('progress');
      bar.max = row.n;
      bar.value = row.hits;
      bar.setAttribute('aria-label', title);
      data.append(node('span', title), bar);
    }
    const revisit = lowest.hits * 10 < lowest.n * 7;
    const notes = action('teachDownload', 'Download private notes', () => {
      const text = teachingNotes({}, rows);
      downloadFile(new File([text], 'ENGG1001-week-' + week + '-notes.txt', { type: 'text/plain' }));
    });
    results.replaceChildren(
      node('strong', 'Completed checks · ' + topic(week)),
      note('Each check needs three responses. Different students may have answered each time.'),
      data,
      box(
        node('strong', (revisit ? 'Revisit' : 'Extend') + ' · ' + lowest.label),
        node('span', revisit ? lowest.advice : 'Change an input and ask the class to predict the new result.'),
        classMaterials([lowest], example, 'teach'),
      ),
      notes,
    );
  }
  const options = sessions.map(({ id }, i) => [
    i,
    (i === 0 ? 'Latest · ' : '') + new Date(Number(id) - duration).toLocaleString(),
  ]);
  const picker = field('teachSession', 'Class on this device', options, 0, (i) => show(sessions[i]));
  panel.replaceChildren(picker, results);
  show(sessions[0]);
}

export function teachWorkspace({ topics, label, configure, start, readWorks, readRecords, extract, example,
  editor, feedback, analytics, venue }) {
  const root = node('div', '', 'rover-stack');
  const selector = field('lectureWeek', 'Teaching week', topics, 1, (value) => configure(Number(value)));
  const overview = node('div', '', 'rover-stack');
  const resources = node('div');
  const results = node('div', '', 'rover-stack');
  results.id = 'teachResults';
  const past = node('div', '', 'rover-stack');
  past.append(results, analytics);
  const buttons = modes.map(([key, name]) =>
    action('teach' + key[0].toUpperCase() + key.slice(1), name, () => select(key)),
  );
  const nav = group(...buttons);
  nav.setAttribute('role', 'group');
  nav.setAttribute('aria-label', 'Teaching tasks');
  root.append(nav, selector, feedback, overview, resources, editor, venue, past);
  let mode = 'present';
  let draft;
  let standard = false;
  function select(value) {
    mode = modes.some(([key]) => value === key) ? value : 'present';
    // Direct links can be bookmarked after changing weeks. Never rewrite a
    // room invitation, student link or mission-builder URL from a hidden panel.
    const url = new URL(location.href);
    if (draft && url.searchParams.has('teach') && root.getClientRects().length) {
      url.searchParams.set('teach', mode);
      url.searchParams.set('week', draft.week);
      history.replaceState(null, '', url);
    }
    for (const [i, button] of buttons.entries()) button.setAttribute('aria-pressed', String(modes[i][0] === mode));
    editor.hidden = mode !== 'prepare';
    past.hidden = mode !== 'review';
    resources.hidden = mode === 'review';
    venue.hidden = mode !== 'rehearse';
    overview.hidden = !['present', 'rehearse'].includes(mode);
    if (draft && !overview.hidden) preview();
    refreshResults();
  }
  function preview() {
    const { week, discipline } = draft;
    const practice = mode === 'rehearse';
    const plan = standard ? lecturePlan(week, discipline) : draft;
    const header = node('div', '', 'rover-header');
    const live = action(
      practice ? 'rehearseLecture' : isPresentation(plan) ? 'presentFifty' : 'presentSaved',
      practice ? 'Open rehearsal room' : 'Present Week ' + week + ' · ' + lectureDurations(plan).reduce((a, b) => a + b) + ' min',
      () => start(plan, practice),
    );
    header.append(node('strong', isPresentation(plan) ? promptsForWeek[week - 1][0] : lectures[week - 1][0], 'rover-goal'), live);
    overview.replaceChildren();
    if (!isPresentation(draft)) {
      const choice = field('lectureSource', 'Sequence', [['plan', 'My weekly plan'], ['standard', '50-minute lecture']],
        standard ? 'standard' : 'plan', (v) => {
          standard = v === 'standard';
          preview();
          overview.querySelector('select').focus();
        });
      overview.append(choice);
    }
    overview.append(
      header,
      note(practice
        ? 'Step through locally or open a separate room. Neither adds semester results.'
        : 'Opens a room and projector. Keep this tab private. You control every step.'),
      runningOrder(plan, label, practice, readWorks),
    );
  }
  function refreshResults() {
    if (draft && mode === 'review') review(results, readRecords(), draft.week, extract, example, configure);
  }
  function configurePlan(value) {
    draft = value;
    standard = false;
    const lesson = lecturePlan(value.week);
    resources.replaceChildren(materials(value.week, lesson, label, lectureDurations(lesson)));
    selector.querySelector('select').value = String(draft.week);
    select(mode);
  }
  return { root, select, refreshResults, configurePlan, edited() { standard = false; } };
}
