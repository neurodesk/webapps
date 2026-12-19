import { action, box, codeBlock, disclose, group, node, note, $ } from './study-tools.js';
import { nextStep, predictionSource } from './student-path.js';
import { missions } from './missions.js';
import { reviewLabel } from './review-lab.js';
import { pendingMock } from './exam-lab.js';
import { landscape } from './landscape.js';

function title(text) {
  const el = node('strong', text, 'rover-title');
  el.setAttribute('role', 'heading');
  el.setAttribute('aria-level', '1');
  return el;
}
function primary(id, label, go) {
  const b = action(id, label, go);
  b.className = 'nd-btn nd-btn-primary';
  return b;
}

function instructions({ mode, w, resume, review, due, recent }, lesson, live, modes) {
  const week = 'Week ' + w;
  if (mode === 'live') return ['Live classroom', live.label, 'Return to class'];
  if (mode === 'mock') return ['Exam practice', 'Your practice paper', 'Resume practice paper'];
  if (review || recent)
    return [
      'After class',
      review ? reviewLabel(review) : week + ' · Try a new example',
      'Start class follow-up',
    ];
  if (mode === 'mix') return ['Course complete', 'Your revision session', 'Start personalised revision'];
  if (mode === 'mission' || mode === 'hunt') {
    const topic = mode === 'hunt' ? 'Bug hunt' : lesson.topic;
    return [
      week + ' · ' + topic,
      mode === 'hunt' ? 'Find the faulty line' : lesson.title,
      'Continue ' + week,
    ];
  }
  const name = modes.find(([id]) => id === mode)[1];
  return [
    due ? 'Ready to review' : 'Continue where you left off',
    week + ' · ' + name,
    resume ? 'Continue' : 'Review now',
  ];
}

// One reusable canvas. Reopening Home does not register another resize observer.
export function makeHome(modes) {
  const art = node('canvas', '', 'nd-plot-canvas rover-panorama');
  art.id = 'startLandscape';
  art.setAttribute('role', 'img');
  art.setAttribute('aria-label', 'Rover on Mars at the start of the route');
  const draw = landscape(art);
  return (panel, { player, week, room, place, view, mission, open, studyToggle }) => {
    const data = player.data;
    const live = room();
    const step = nextStep(data, week, { live, draft: pendingMock(), place: place() });
    const { mode, w, resume, index } = step;
    const lesson = missions[w - 1];
    const heading = node('div', '', 'rover-header');
    const text = node('div', '', 'rover-stack');
    const [label, name, buttonLabel] = instructions(step, lesson, live, modes);
    text.append(note(label), title(name));
    heading.append(text, studyToggle());
    panel.append(heading);
    if (mode === 'mission' || mode === 'hunt') {
      panel.append(art);
      draw(w, 0, false, false, data.paint, data.gear);
    }
    const section = node('div', '', 'rover-stack');
    section.id = 'dayChoices';
    if (mode === 'mission' && !resume) {
      const [question, options] = lesson.predict;
      const first = w === 1;
      const ask = node('strong', first ? 'What number will Python print?' : question, 'rover-goal');
      const choices = group(
        ...options.map((answer, i) => action('predictHome' + i, answer, () => mission(w, i))),
      );
      choices.setAttribute('role', 'group');
      choices.setAttribute('aria-label', ask.textContent);
      const exercise = box(ask);
      const source = predictionSource(lesson);
      if (source) exercise.append(codeBlock(source));
      exercise.append(
        choices,
        note(
          first
            ? $('viewer').classList.contains('rover-study')
              ? 'Pick a number. This is ungraded practice.'
              : 'Pick a number to see the rover move. This is ungraded practice.'
            : 'Choose a prediction, then try the code. This is ungraded practice.',
        ),
      );
      if (first) exercise.lastElementChild.id = 'startHint';
      section.append(exercise);
    } else {
      const go = () =>
        mode === 'live'
          ? view('live')
          : mode === 'mission' || mode === 'hunt'
          ? mission(w, undefined, mode === 'hunt')
          : open(mode, w, index);
      section.append(
        primary('startDay', buttonLabel, () => {
          go();
          if (step.recent) $('freshApplication')?.focus();
        }),
      );
    }
    panel.append(section);
  };
}

export function course(panel, { week: w, open, mission, learn, view, player, studyToggle }) {
  const m = missions[w - 1],
    row = player.data[m.id];
  const section = node('div', '', 'rover-header');
  section.append(title(m.title), studyToggle());
  panel.append(
    section,
    note(m.goal),
    primary(
      'startLesson',
      row?.solved
        ? 'Practise again'
        : row?.code != null || row?.predicted
        ? 'Continue coding'
        : 'Start lesson',
      () => mission(w),
    ),
    group(
      action('openChapter', 'Read the textbook', () => open('book', w)),
      action('startSmall', 'Guided examples', () => open('beginner', w)),
      action('askPipHome', 'Ask Pip', () => open('mentor', w)),
    ),
    disclose(
      'Exercises and projects',
      group(
        action('compareToday', 'Compare programs', () => open('compare', w)),
        action('fieldToday', 'Engineering field labs', () => open('fieldwork', w)),
        action('openStudio', 'Engineering notebooks', () => open('studio', w)),
        action('playground', 'Python playground', () => learn('play', w)),
      ),
      group(
        action('practiceBug', 'Find a bug', () => mission(w, undefined, true)),
        action('todayQuiz', 'Practical quizzes', () => learn('quiz', w)),
        action('learnVoyage', 'First program', () => $('beginVoyage').click()),
      ),
    ),
    disclose(
      'Class materials',
      group(
        action('classClips', 'My lecture notebook', () => open('notes', w)),
        action('classReview', 'After class', () => open('after', w)),
        action('classRecap', 'Lecture recap', () => open('recap', w)),
      ),
    ),
    action('progressMap', 'My progress and achievements', () => view('map')),
  );
}

export function revise(panel, { open, week: w, paper, learn }) {
  const draft = pendingMock();
  panel.append(
    title('Revise for your exam'),
    note(
      draft
        ? 'Your unfinished paper is available in this tab.'
        : 'Use your practice so far to choose what to review.',
    ),
    primary('prepare', draft ? 'Resume practice paper' : 'Start personalised revision', () =>
      open(draft ? 'mock' : 'mix', w),
    ),
    group(
      action('mistakeBook', 'Review mistakes', () => open('mistakes', w)),
      action('classReview', 'After class', () => open('after', w)),
      action('practicePapers', 'Practice papers', () => open('papers', w)),
    ),
    disclose(
      'More revision options',
      group(
        action('timedMock', 'Personal mock exam', () => open('mock', w)),
        action('openPaper', 'Weekly paper', () => paper(w)),
        action('pastQuestions', 'Question bank', () => learn('bank', w)),
      ),
      group(
        action('journeyNow', 'Revision plan', () => open('journey', w)),
        action('readinessNow', 'Exam readiness', () => open('evidence', w)),
        action('myRecord', 'My progress', () => open('proof', w)),
      ),
    ),
  );
}
