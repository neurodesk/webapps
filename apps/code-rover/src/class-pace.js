import { el } from './player/dom.js';

export const paceLabels = ['Slow down', 'Following along', 'Ready for more'];

export function paceMeter() {
  const panel = el('div', { class: 'nd-class-pace', id: 'paceTotals', role: 'group', 'aria-label': 'Class pace' });
  const choices = paceLabels.map(label => {
    const count = el('strong');
    const bar = el('progress', { 'aria-label': label });
    const choice = el('div', {}, count, el('span', {}, label), bar);
    panel.append(choice);
    return { choice, count, bar };
  });
  function update(values) {
    const total = values?.reduce((sum, value) => sum + value, 0) || 0;
    choices.forEach(({ choice, count, bar }, i) => {
      const value = values?.[i];
      count.textContent = value == null ? '—' : String(value);
      bar.max = total || 1;
      bar.value = value || 0;
      const unit = total === 1 ? 'pace response' : 'pace responses';
      bar.setAttribute('aria-valuetext', values ? value + ' of ' + total + ' ' + unit : 'Disconnected');
      choice.classList.toggle('is-active', value > 0);
    });
  }
  return { panel, update };
}
