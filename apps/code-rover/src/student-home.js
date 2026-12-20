import { action, disclose, group, node, note } from './study-tools.js';
import { welcomeMaterials } from './welcome-view.js';
import { nextStep } from './student-path.js';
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

// Keep the week's lesson in place even when a paper or a review becomes due.
function continuation(step, modes, open, mission) {
  const { mode, w, index, review, recent, due } = step;
  if (mode === 'live' || mode === 'mission' || mode === 'mix') return;
  const label = review ? reviewLabel(review)
    : recent ? 'After class · Try a new example'
    : mode === 'mock' ? 'Resume practice paper'
    : mode === 'hunt' ? 'Continue bug hunt'
    : (due ? 'Review · ' : 'Continue · ') + modes.find(([id]) => id === mode)[1];
  return action('startDay', label + (mode === 'mock' ? '' : ' · Week ' + w),
    () => {
      if (mode === 'hunt') return mission(w, undefined, true);
      open(mode, w, index);
      if (recent) document.getElementById('freshApplication')?.focus();
    });
}

export function makeHome(modes) {
  const art = node('canvas', '', 'nd-plot-canvas rover-panorama');
  art.id = 'startLandscape';
  art.setAttribute('role', 'img');
  art.setAttribute('aria-label', 'Rover on Mars');
  const draw = landscape(art);
  return (panel, { player, week, room, place, mission, open, studyToggle }) => {
    const data = player.data;
    const step = nextStep(data, week, { live: room(), draft: pendingMock(), place: place() });
    const lesson = missions[week - 1];
    const row = data[lesson.id];
    const begun = row?.code != null || row?.predicted || row?.misread;
    const verb = row?.solved ? 'Practise again' : (begun ? 'Continue' : 'Start') + ' Week ' + week;
    const section = node('div', '', 'rover-stack');
    section.id = 'dayChoices';
    section.append(title(lesson.title), node('div', lesson.goal), primary('startLesson', verb, () => mission(week)));
    const resume = continuation(step, modes, open, mission);
    if (resume) section.append(resume);
    panel.append(art, section,
      disclose('Lesson materials',
        group(
          action('openExamples', 'Illustrated examples', () => open('slides', week)),
          action('startSmall', 'Guided examples', () => open('beginner', week)),
          action('openChapter', 'Read the textbook', () => open('book', week)),
        ),
        group(
          action('classClips', 'My lecture notebook', () => open('notes', week)),
          action('classRecap', 'Lecture recap', () => open('recap', week)),
          action('classReview', 'After class', () => open('after', week)),
          studyToggle(),
        ),
        ...(week === 1 ? [disclose('Lecture 0 · Programming in the age of AI', welcomeMaterials())] : [])));
    draw(week, row?.solved ? 1 : 0, !!row?.solved, false, data.paint, data.gear);
  };
}

export function libraryShortcuts({ week, open, learn, mission, view }) {
  return group(
    action('libraryGames', 'Games and simulations', () => open('play', week)),
    action('openStudio', 'Engineering notebooks', () => open('studio', week)),
    action('fieldToday', 'Field labs', () => open('fieldwork', week)),
    action('playground', 'Python playground', () => learn('play', week)),
    action('practiceBug', 'Find a bug', () => mission(week, undefined, true)),
    action('todayQuiz', 'Quizzes', () => learn('quiz', week)),
    action('compareToday', 'Compare programs', () => open('compare', week)),
    action('learnVoyage', 'First program', () => document.getElementById('beginVoyage').click()),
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
      action('practicePapers', 'Practice papers', () => open('papers', w)),
    ),
    disclose(
      'More revision options',
      action('classReview', 'After class', () => open('after', w)),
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
