import {recap,transfer,latestWeek} from './pathways.js';
import {chapter,datasets,showcase} from './chapters.js';
import {fade,examples,revision} from './teaching.js';
import {planetWalk} from './red-planet.js';
import {preflight} from './preflight.js';
import { node, group, box, note, field, action, $ } from './study-tools.js';
import { topic, quizzes } from './study-bank.js';
import { names, nextWeek, weakest, atHome } from './recall.js';
import { pendingMock, clearMock, daily, readiness, marking, personalMock } from './exam-lab.js';
import { initialStores, disciplines } from './engineering.js';
import { fieldwork, sorting, matrix, outpost } from './engineering-ui.js';
import { Notebook } from './kernel.js';
import { watchRecording } from './studio.js';

const modes = [
  ['home', 'My day'],
  ['daily', 'Five-minute check-in'],
  ['readiness', 'My evidence'],
  ['marker', 'Be the marker'],
  ['mock', 'Personal mock exam'],
  ['matrix', 'NumPy playground'],
  ['race', 'Algorithm race'],
  ['robots', 'Program two robots'],
  ['projects', 'Engineering projects'],
  ['tycoon', 'Mars Tycoon'],
  ['recording', 'Coding replay'],
  ['examples','Worked examples'],['paper','Python to paper'],['revision','Revision planner'],['survey','Explore Mars in 3D'],['ready','Check my device'],
  ['book','Interactive textbook'],['transfer','Python and paper record'],['recap','My lecture recap'],['datasets','Real engineering data'],['showcase','My portfolio'],
];
const start = {
  book:chapter,transfer,recap,datasets,showcase,
  home: overview,examples,paper:fade,revision,survey:planetWalk,ready:preflight,
  daily,
  readiness,
  marker: marking,
  mock: personalMock,
  matrix,
  race: sorting,
  robots: fieldwork,
  projects: fieldwork,
  tycoon: fieldwork,
  recording: watchRecording,
};
function overview(panel, ctx) {
  const {
    week: w,
    player: { data },
    open,
    view,
    mission,
    room,
    learn,
  } = ctx;
  const live = room();
  const current = nextWeek(data),
    due = weakest(data, w, 1, undefined, w)[0],
    draft = pendingMock();
  const quiz = quizzes.findIndex((q) => q[0] === w);
  const solved = data['week-' + w]?.solved;
  const art = outpost(
    data['workshop-4']?.settlement || initialStores,
    names.filter(([k]) => data['week-' + k]?.solved).length,
  );
  const cta = action(
    'startDay',
    live
      ? 'Return to room ' + live.code
      : draft
      ? 'Resume my mock'
      : solved && current !== w
      ? 'Continue to week ' + current
      : 'Start week ' + w + ' · ' + topic(w),
    () => (live ? view('live') : draft ? open('mock') : mission(solved ? current : w)),
  );
  cta.className = 'nd-btn nd-btn-primary';
  cta.textContent='Continue today’s adventure · '+cta.textContent;
  const recent=latestWeek(data);
  const thisWeek = group(
    action('todayMission', 'Open mission', () => mission(w)),
    action('todayGuide', 'Step-by-step guide', () => learn('guide', w)),
  );
  if (quiz >= 0)
    thisWeek.append(
      action('todayQuiz', 'Quiz ' + (quiz + 1) + ' · ' + quizzes[quiz][1], () => learn('quiz', w, quiz + 1)),
    );
  if (w === 5 || w === 14) thisWeek.append(action('todayExam', 'Exam rehearsal', () => open('mock')));
  const cards = (from, to) =>
    group(...modes.slice(from, to).map(([id, label]) => action('today-' + id, label, () => open(id))));
  const layout = node('div', '', 'rover-grid');
  const lessons = node('div', '', 'rover-stack');
  lessons.append(
    box(node('strong', topic(w) + (solved ? ' · completed' : ' · your mission')), thisWeek),
    box(node('strong', 'Review · ' + topic(due.w)), note(due.state), cards(1, 5)),
  );
  layout.append(art.panel, lessons);
  panel.append(
    node('strong', 'Today · Week ' + w + ' / 14', 'rover-title'),
    note(live ? live.label : atHome(data, w)),
    group(cta, ...(!live ? [action('todayJoin', 'Join class', () => view('live'))] : [])),
    ...(recent?[action('lastLecture','My latest lecture recap · Week '+recent,()=>open('recap',recent))]:[]),
    layout,
    box(node('strong','From class to independent practice'),cards(16)),
    box(node('strong','From Python to the exam'),cards(11,14)),
    box(
      node('strong', 'Engineering workshop'),
      note('Try a robot rendezvous or run the base in Mars Tycoon. Each weekly mission lights another window.'),
      cards(5,11),cards(14,16),
    ),
  );
  return art.stop;
}

export function todayPanel(deps) {
  const host = $('launchPanel');
  let mode = 'home',
    preferred,
    index = 0,
    cleanup,
    job;
  const stop = () => job?.abort();
  function hide() {
    stop();
    cleanup?.();
    cleanup = null;
    host.replaceChildren();
  }
  async function execute(code, target, check) {
    if (job) return;
    const run = (job = new AbortController());
    // Imported recordings get a disposable interpreter. Local exercises can reuse the warm kernel.
    const isolated = mode === 'recording';
    const lab = isolated ? new Notebook() : deps.notebook;
    target.textContent = 'Preparing Python…';
    try {
      const out = await lab.run(
        { checks: check ? [['example', check]] : [], telemetry: true },
        code,
        run.signal,
        () => {
          target.textContent = 'Running Python…';
        },
      );
      if (run.signal.aborted || !target.isConnected) return;
      target.textContent = out.error || out.text || 'Python finished.';
      if (!out.error) return out;
    } catch (e) {
      target.textContent = run.signal.aborted ? 'Stopped.' : e.message;
    } finally {
      if (isolated) lab.dispose();
      if (job === run) job = null;
    }
  }
  function open(m = 'home', w, i) {
    mode = modes.some((a) => a[0] === m) ? m : 'home';
    if (w) preferred = nextWeek(deps.player.data, w);
    if (Number.isInteger(i) && disciplines[i]) index = i;
    deps.view('today');
  }
  function render() {
    hide();
    const week = nextWeek(deps.player.data, preferred || deps.room()?.week);
    const tabs = group(
      field('todayMode', 'Today', modes, mode, (m) => open(m)),
      field('todayWeek', 'Teaching week', names, week, (v) => open(mode, +v)),
    );
    if (mode !== 'home') tabs.prepend(action('dayHome', '← My day', () => open('home')));
    const panel = node('div', '', 'rover-stack');
    host.append(tabs, panel);
    cleanup = start[mode](panel, { ...deps, week, index, mode, execute, open, stop });
    $('today').scrollTop = 0;
    const url = new URL(location.href);
    for (const key of ['arcade', 'mars', 'learn', 'quiz', 'voyage', 'lab', 'hunt', 'builder', 'live', 'project'])
      url.searchParams.delete(key);
    url.searchParams.set('today', mode);
    if (preferred) url.searchParams.set('week', week);
    else url.searchParams.delete('week');
    if (mode === 'projects') url.searchParams.set('project', index + 1);
    history.replaceState(null, '', url);
  }
  return {
    open,
    render,
    hide,
    stop,
    reset(erase = false) {
      hide();
      if (erase) clearMock();
      preferred = undefined;
      index = 0;
      mode = 'home';
    },
  };
}
