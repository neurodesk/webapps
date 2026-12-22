import { welcomePlan, welcomeTitle } from './welcome.js';
import { welcomeGuide } from './welcome-view.js';
import { duration } from '../live/engine.js';
import { starterPage, firstFrame } from './deck.js';
import { stages } from './festival.js';
import { boardAt, isPresentation, lectureDurations, stepTitle, teachingCue, teachingNotes } from './lecture-run.js';
import { exploreBoard } from './lesson-board.js';
import { slideKeys, slideSwipes } from './slide-navigation.js';
import { promptsForWeek, materials } from './lesson-guide.js';
import { classMaterials } from './lesson-pack.js';
import { slide, slides } from './seminar.js';
import { topic, traceCard } from './study-bank.js';
import { action, box, codeBlock, disclose, field, group, node, note } from './study-tools.js';
import { latestEvidence, rehearse } from './teaching-simulator.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';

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

function runningOrder(plan, label, works) {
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

// One launcher. Previewing, rehearsing and opening earlier plans never modify a lecture.
export function teachWorkspace({ topics, label, configure, start, readWorks, readRecords, extract, example,
  settings, feedback, analytics, venue, clearStepWarning, onPreview }) {
  const root = node('div', '', 'rover-stack');
  const selector = field('lectureWeek', 'Lecture', [[0, 'Lecture 0 · Programming in the age of AI'], ...topics], 1,
    value => chooseWeek(Number(value)));
  const weekInput = selector.querySelector('select');
  const here = node('input');
  here.type = 'checkbox';
  here.id = 'presentHere';
  here.checked = matchMedia('(max-width: 700px), (pointer: coarse)').matches;
  const destination = node('label', '', 'nd-check');
  destination.append(here, 'Present in this tab');
  const hint = note('');
  here.onchange = () => {
    hint.textContent = here.checked ? 'Stop sharing before returning to the private desk.'
      : 'Share the new window. This tab stays private.';
  };
  here.onchange();
  const launch = group();
  const preview = disclose('Preview and rehearse');
  preview.id = 'lecturePreview';
  const results = node('div', '', 'rover-stack');
  results.id = 'teachResults';
  const past = disclose('Results and backup', results, analytics);
  past.firstChild.id = 'teachReview';
  const options = disclose('Lecturer tools', document.getElementById('goLive'), past,
    settings, venue, document.getElementById('teachExtras'));
  options.id = 'teachOptions';
  root.append(selector, feedback, launch, destination, hint, preview, options);

  let current, weekly;
  function address(task = 'present') {
    const url = new URL(location.href);
    if (!current || !root.getClientRects().length ||
      ['room', 'builder', 'assist', 'remote', 'display'].some(k => url.searchParams.has(k))) return;
    for (const key of ['today', 'project', 'learn', 'quiz', 'arcade', 'mars', 'voyage', 'hunt', 'lab', 'live'])
      url.searchParams.delete(key);
    url.searchParams.set('teach', task);
    url.searchParams.set('week', current.week);
    history.replaceState(null, '', url);
  }
  function refreshResults() {
    if (!current || !past.open) return;
    if (current.week === 0) results.replaceChildren(note('Survey results stay out of semester records. Close a poll to see totals, even for one vote.'));
    else review(results, readRecords(), current.week, extract, example, configure);
  }
  past.ontoggle = refreshResults;

  function render(plan, title) {
    current = plan;
    const { week } = plan;
    const intro = week === 0;
    const minutes = lectureDurations(plan);
    const duration = minutes.reduce((a, b) => a + b, 0);
    const open = practice => start(plan, practice, here.checked ? 'here' : 'window');
    const name = title ? 'Start · ' + title : intro ? 'Start Lecture 0' : 'Start lecture';
    const live = action(intro ? 'presentWelcome' : title ? 'presentSaved' : 'presentFifty',
      name + ' · ' + duration + ' min', () => open(false));
    live.className = 'nd-btn nd-btn-primary';
    launch.replaceChildren(live);
    if (title) launch.append(action('backToWeekly', 'Back to weekly lecture', () => {
      render(weekly);
      launch.firstChild.focus();
    }));

    const practice = action('rehearseLecture', 'Start rehearsal', () => open(true));
    const content = node('div', '', 'rover-stack');
    content.append(group(practice), note('Students can join. Rehearsals add no class results or scheduled reviews.'),
      node('strong', title || (intro ? welcomeTitle : promptsForWeek[week - 1][0])),
      runningOrder(plan, label, readWorks));
    if (intro) content.append(welcomeGuide('intro'));
    else if (isPresentation(plan)) content.append(materials(week, plan, i => stepTitle(plan, i, label), minutes));
    preview.replaceChildren(preview.firstChild, content);
    settings.hidden = intro;
    if (!intro) onPreview(plan);
    refreshResults();
  }
  function configurePlan(plan) {
    clearStepWarning();
    weekly = plan;
    weekInput.value = String(plan.week);
    render(plan);
    address();
  }
  function chooseWeek(week) {
    if (week === 0) configurePlan(welcomePlan());
    else configure(week);
  }
  function open(task, week) {
    if (week === 0 || (week && week !== weekly.week)) chooseWeek(week);
    else if (current !== weekly) render(weekly);
    preview.open = task === 'rehearse';
    options.open = past.open = task === 'review';
    address(['review', 'rehearse'].includes(task) ? task : 'present');
  }
  function previewActivity(plan, title) {
    if (plan.week !== weekly.week) chooseWeek(plan.week);
    preview.open = true;
    render(plan, title);
    // Keep the selected activity, start action and way back visible together on phones.
    preview.firstChild.focus({ preventScroll: true });
    launch.scrollIntoView({ block: 'start' });
  }
  return { root, select: open, refreshResults, configurePlan, previewActivity, selected: () => current };
}
