// The semester at a glance: preview a lecture, start a class or return to one.
import { lectures } from '../lectures/index.js';
import { button, el } from './dom.js';
import { createRoom, heldRooms } from './room.js';

const small = 'nd-btn nd-btn-secondary nd-btn-sm';

export function lecturer(route, { page, progress }) {
  const held = Object.entries(heldRooms());
  const starts = [];
  async function begin(lecture) {
    for (const start of starts) start.disabled = true;
    progress.setText('Opening a class room…');
    try {
      location.assign('?host=' + await createRoom(lecture));
    } catch (error) {
      progress.setError(error.message);
      for (const start of starts) start.disabled = false;
    }
  }
  const row = lecture => {
    const open = held.findLast(([, room]) => room.lecture === lecture.id);
    const start = button('Start', { class: small, onclick: () => begin(lecture) });
    starts.push(start);
    return el('tr', { 'data-lecture': lecture.id },
      el('td', {}, String(lecture.week)),
      el('td', {}, lecture.topic),
      el('td', {}, lecture.title),
      el('td', { class: 'nd-numeric' }, String(lecture.blocks.length)),
      el('td', {}, el('div', { class: 'nd-row' },
        el('a', { class: small, href: '?lecture=' + lecture.id + '&notes' }, 'Preview'),
        start,
        open && el('a', { class: small, href: '?host=' + open[0] }, 'Resume'))));
  };
  page.replaceChildren(el('div', { class: 'nd-report-stack nd-prose' },
    el('a', { href: './' }, 'Student home'),
    el('div', { class: 'nd-table-scroll' }, el('table', { class: 'nd-data-table' },
      el('thead', {}, el('tr', {}, ['Week', 'Topic', 'Lecture', 'Blocks', 'Actions'].map(name => el('th', {}, name)))),
      el('tbody', {}, lectures.map(row))))));
}
