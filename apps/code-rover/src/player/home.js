// Join a class, or pick a week and read it at your own pace.
import { weeks } from '../lectures/index.js';
import { roomCode, validRoomCode } from '../route.js';
import { el, primary } from './dom.js';
import { lectureProgress, statusOf } from './progress.js';

const weekName = week => (week ? 'Week ' + week : 'Lecture 0');

export function home(route, { page, progress }) {
  const code = el('input', { id: 'lectureCode', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', maxlength: 12, placeholder: '8 characters' });
  const join = el('form', {
    class: 'nd-field',
    onsubmit: event => {
      event.preventDefault();
      const value = roomCode(code.value);
      if (!validRoomCode(value)) return progress.setError('A class code has eight letters and numbers.');
      location.assign('?join=' + value);
    },
  }, el('label', { for: 'lectureCode' }, 'Class code'), el('div', { class: 'nd-row' }, code, primary('Join', { type: 'submit' })));
  page.replaceChildren(el('div', { class: 'nd-report-column nd-report-stack nd-prose' },
    join,
    weeks.map(week => el('section', { 'data-week': week.week },
      el('div', { class: 'nd-report-heading' }, el('h2', {}, weekName(week.week) + ' · ' + week.topic)),
      el('div', { class: 'nd-link-list' }, week.lectures.map(lecture =>
        el('a', { class: 'nd-btn nd-btn-secondary', href: '?lecture=' + lecture.id },
          el('span', {}, lecture.title),
          el('small', {}, statusOf(lectureProgress(lecture.id)))))))),
    el('p', { class: 'nd-hint' },
      el('a', { href: '?today=home' }, 'Practice and games'), ' · ',
      el('a', { href: '?lecturer' }, 'Lecturers'))));
}
