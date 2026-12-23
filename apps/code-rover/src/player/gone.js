import { el } from './dom.js';

// Nothing can be shown here: say why and offer the way back.
export function gone({ page, progress }, message, back = { href: './', label: 'All lectures' }) {
  progress.setText(message);
  page.replaceChildren(el('div', { class: 'nd-report-column nd-report-stack nd-prose' },
    el('p', { class: 'nd-message' }, message),
    el('a', { class: 'nd-btn nd-btn-secondary', href: back.href }, back.label)));
}
