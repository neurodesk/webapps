import { welcomePlan, welcomeTitle } from './welcome.js';
import { welcomeMaterials } from './welcome-view.js';
import { duration } from '../live/engine.js';
import { lectures } from './autopilot.js';
import { starterPage, firstFrame } from './deck.js';
import { stages } from './festival.js';
import { boardAt, gamePlan, isPresentation, isWeeklyLecture, lectureDurations, lecturePlan, stepTitle, teachingCue, teachingNotes } from './lecture-run.js';
import { exploreBoard } from './lesson-board.js';
import { slideKeys, slideSwipes } from './slide-navigation.js';
import { promptsForWeek, materials } from './lesson-guide.js';
import { classMaterials } from './lesson-pack.js';
import { slide, slides } from './seminar.js';
import { topic, traceCard } from './study-bank.js';
import { action, box, codeBlock, disclose, field, group, node, note } from './study-tools.js';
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
  const timed = plan.week === 0 || isPresentation(plan);
  const lengths = lectureDurations(plan);
  const grid = node('div', '', 'rover-grid rover-experiment');
  const list = node('div', '', 'rover-stack');
  const preview = node('div', '', 'rover-stack');
  preview.id = 'teachPreview';
  preview.tabIndex = -1;
  const at = node('strong');
  const content = node('div', '', 'rover-stack');
  let index = 0;
  const back = action('teachBack', '← Previous step', () => show(index - 1));
  const next = action('teachNext', 'Next step →', () => show(index + 1));
  let elapsed = 0;
  const buttons = plan.steps.map((id, i) => {
    const time = elapsed + '–' + (elapsed + lengths[i]) + ' min';
    elapsed += lengths[i];
    const button = action('teachStep' + i, time + ' · ' + stepTitle(plan, i, label), () => {
      show(i);
      const top = preview.getBoundingClientRect().top;
      if (top < 0 || top > window.innerHeight * 0.75) preview.focus();
    });
    button.setAttribute('aria-controls', preview.id);
    return button;
  });
  function show(i) {
    const restore = content.contains(document.activeElement);
    index = i;
    for (const [k, b] of buttons.entries()) b.setAttribute('aria-pressed', String(i === k));
    back.disabled = i === 0;
    next.disabled = i === buttons.length - 1;
    at.textContent = 'Preview · ' + (i + 1) + ' of ' + buttons.length;
    content.replaceChildren(previewStep(plan, i, label));
    if (timed) content.append(...teachingCue(plan, i));
    if (restore) preview.focus({ preventScroll: true });
  }
  at.setAttribute('aria-live', 'polite');
  list.append(node('strong', 'Running order · ' + elapsed + ' min'), ...buttons);
  const controls = node('div', '', 'rover-header');
  controls.append(at, group(back, next));
  preview.append(controls, content);
  // In preview, walk through the example before changing steps.
  function move(direction) {
    const frame = content.querySelector(direction < 0 ? '#previewFigureBack' : '#previewFigureNext');
    const target = frame && !frame.disabled ? frame : direction < 0 ? back : next;
    if (target.disabled) return false;
    const focus = list.contains(document.activeElement);
    target.click();
    if (focus) buttons[index].focus({ preventScroll: true });
    return true;
  }
  grid.addEventListener('keydown', event => slideKeys(event, move));
  slideSwipes(preview, () => content.querySelector('[data-lesson]') || content.firstChild, move);
  grid.append(list, preview);
  show(0);
  if (practice) {
    const output = node('div', '', 'rover-stack');
    const simulate = action('simulateLecture', 'Simulate 30 students', () => {
      const run = rehearse(plan, 30, 70, 20, 1, works());
      output.replaceChildren(node('strong', 'Simulation only · some students disconnect halfway through'));
      for (const [i, step] of run.entries()) {
        const row = step.rows[0];
        output.append(action('', (i + 1) + '. ' + stepTitle(plan, i, label) + ' · ' + row.n + ' present', () => {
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
  editor, feedback, analytics, venue, clearStepWarning }) {
  const root = node('div', '', 'rover-stack');
  // Keep the introduction separate from the editable semester and its 14 weeks.
  const intro = welcomePlan();
  let welcomeMode = false;
  const selector = field('lectureWeek', 'Teaching week', [[0, 'Lecture 0 · Programming in the age of AI'], ...topics], 1, (value) => {
    if (Number(value) === 0) {
      clearStepWarning();
      welcomeMode = true;
      select(mode, true);
    } else configure(Number(value));
  });
  const overview = node('div', '', 'rover-stack');
  const here = node('input');
  here.type = 'checkbox';
  here.id = 'presentHere';
  here.checked = matchMedia('(max-width: 700px), (pointer: coarse)').matches;
  const destination = node('label', '', 'nd-check');
  destination.append(here, 'Present in this tab');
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
  const options = disclose('Lecturer tools', nav, document.getElementById('goLive'),
    document.getElementById('teachExtras'));
  options.id = 'teachOptions';
  const outline = disclose('Preview lecture');
  outline.id = 'lecturePreview';
  root.append(selector, feedback, overview, options, editor, venue, past);
  let mode = 'present';
  let draft;
  let source = 'plan';
  function showMaterials(plan) {
    // Custom plans use the weekly reference materials. Keep the guide independent
    // of the mutable plan editor and preserve the open disclosure while typing.
    const game = isPresentation(plan) && !isWeeklyLecture(plan);
    const key = plan.week + '/' + game;
    if (resources.dataset.lessonKey === key) return;
    if (plan.week === 0) {
      resources.replaceChildren(welcomeMaterials('intro'));
      resources.dataset.lessonKey = key;
      return;
    }
    const lesson = game ? gamePlan(plan.week) : lecturePlan(plan.week);
    resources.replaceChildren(materials(plan.week, lesson, i => stepTitle(lesson, i, label), lectureDurations(lesson)));
    resources.dataset.lessonKey = key;
  }
  function select(value, keepPreview = false) {
    mode = modes.some(([key]) => value === key) ? value : 'present';
    // Keep the lecturer's bookmark current without touching invitations or hidden workspaces.
    const url = new URL(location.href);
    if (draft && root.getClientRects().length && !['room', 'builder', 'assist', 'remote', 'display'].some(k => url.searchParams.has(k))) {
      for (const key of ['today', 'project', 'learn', 'quiz', 'arcade', 'mars', 'voyage', 'hunt', 'lab', 'live'])
        url.searchParams.delete(key);
      url.searchParams.set('teach', mode);
      url.searchParams.set('week', welcomeMode ? 0 : draft.week);
      history.replaceState(null, '', url);
    }
    const switched = buttons.includes(document.activeElement);
    for (const [i, button] of buttons.entries()) {
      button.setAttribute('aria-pressed', String(modes[i][0] === mode));
    }
    options.open = mode !== 'present';
    if (!keepPreview) outline.open = mode === 'rehearse';
    if (welcomeMode && mode === 'prepare') outline.open = true;
    editor.hidden = welcomeMode || mode !== 'prepare';
    past.hidden = welcomeMode || mode !== 'review';
    resources.hidden = mode === 'review';
    venue.hidden = welcomeMode || mode !== 'rehearse';
    overview.hidden = !welcomeMode && !['present', 'rehearse'].includes(mode);
    if (welcomeMode && mode === 'review') {
      overview.replaceChildren(note('Lecture 0 is ungraded. Discuss results in the room after closing each poll. Fewer than three replies are hidden. No survey results are added to semester records.'));
    } else if (draft && !overview.hidden) preview();
    if (draft && !editor.hidden) {
      editor.before(resources);
      showMaterials(draft);
    }
    refreshResults();
    if (switched) selector.querySelector('select').focus();
  }
  function preview() {
    const { week, discipline } = draft;
    const practice = mode === 'rehearse';
    const plan = welcomeMode ? intro : source === 'standard' ? lecturePlan(week, discipline)
      : source === 'games' ? gamePlan(week, discipline) : draft;
    showMaterials(plan);
    const header = node('div', '', 'rover-header');
    const live = action(
      practice ? 'rehearseLecture' : welcomeMode ? 'presentWelcome' : isPresentation(plan) ? 'presentFifty' : 'presentSaved',
      practice ? 'Open rehearsal room' : welcomeMode ? 'Start Lecture 0 · 50 min' : 'Start lecture · Week ' + week + ' · ' + lectureDurations(plan).reduce((a, b) => a + b) + ' min',
      () => start(plan, practice, here.checked ? 'here' : 'window'),
    );
    live.className = 'nd-btn nd-btn-primary';
    const regular = isWeeklyLecture(draft);
    const variants = [[ 'plan', regular ? 'Weekly lecture' : 'My weekly plan' ]];
    if (!regular) variants.push(['standard', 'Weekly lecture']);
    if (regular || !isPresentation(draft)) variants.push(['games', 'Lecture with a game']);
    const choice = field('lectureSource', 'Sequence', variants, source, v => {
      source = v;
      preview();
      const control = overview.querySelector('#lectureSource');
      if (outline.contains(control)) outline.open = true;
      control.focus();
    });
    const goal = welcomeMode ? welcomeTitle : isPresentation(plan) ? promptsForWeek[week - 1][0] : lectures[week - 1][0];
    header.append(node('strong', goal, 'rover-goal'));
    const summary = outline.querySelector('summary');
    summary.textContent = practice ? 'Preview and simulate' : 'Preview lecture';
    outline.replaceChildren(summary);
    if (!welcomeMode && regular && source === 'plan') outline.append(choice);
    outline.append(runningOrder(plan, label, practice, readWorks), resources);
    overview.replaceChildren(header);
    if (welcomeMode) {
      overview.append(note('50 min · Check an AI draft, explore Code Rover and try the first mission. Three optional experience surveys and one prediction. Close each poll to show totals with three or more replies.'));
      if (mode === 'prepare') {
        overview.append(outline);
        return;
      }
    } else if (!regular || source !== 'plan') overview.append(choice);
    const hint = note('');
    const describe = () => {
      hint.textContent = practice ? 'Rehearsal stays out of semester records.' : here.checked
        ? 'Show only the slides. Stop sharing before returning to your private desk.'
        : 'Opens a separate projector window. Keep this tab private.';
    };
    here.onchange = describe;
    describe();
    overview.append(live, destination, hint, outline);
  }
  function refreshResults() {
    if (!welcomeMode && draft && mode === 'review') review(results, readRecords(), draft.week, extract, example, configure);
  }
  function configurePlan(value) {
    welcomeMode = false;
    draft = value;
    source = 'plan';
    selector.querySelector('select').value = String(draft.week);
    select(mode, true);
  }
  function edited() {
    source = 'plan';
    if (mode === 'prepare') showMaterials(draft);
  }
  function open(task, week) {
    if (week === 0 || week === draft?.week) {
      welcomeMode = week === 0;
      selector.querySelector('select').value = String(week);
    }
    select(task);
  }
  return { root, select: open, refreshResults, configurePlan, edited };
}
