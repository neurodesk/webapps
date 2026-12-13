import { practice, drill, recommendation } from './practice.js';

const $ = id => document.getElementById(id);
function create(tag, text, style = '') {
  const node = document.createElement(tag);
  node.className = style;
  node.textContent = text;
  return node;
}

export function tutor(player, select, current) {
  function path() {
    const [mission, reason] = recommendation(player.data, current().week || 1);
    const title = create('strong', 'Your next step · Week ' + mission.week);
    const action = create('button', mission.title + ' →', 'nd-btn nd-btn-secondary');
    action.onclick = () => {
      select(mission);
      if (!$('coaching').hidden) $('coaching').scrollIntoView({ block: 'nearest' });
    };
    $('pathway').replaceChildren(title, create('span', reason), action);
  }

  function render() {
    const mission = current();
    $('tryPractice').hidden = true;
    const card = $('coaching');
    const record = player.data[mission.id];
    const level = drill(record);
    card.replaceChildren();
    card.hidden = !level;
    if (!level) return;
    const guided = level === 'guided';
    const [prompt, expected, hint] = practice[mission.week - 1][Number(!guided)];
    const form = create('form', '', 'rover-stack');
    const label = create('label', prompt);
    label.htmlFor = 'practiceNumber';
    const input = create('input', '');
    input.type = 'number';
    input.step = 'any';
    input.inputMode = 'decimal';
    input.id = 'practiceNumber';
    input.required = true;
    const field = create('div', '', 'nd-field');
    field.append(label, input);
    const check = create('button', 'Check my thinking', 'nd-btn nd-btn-secondary');
    const message = create('div', '', 'rover-meta');
    message.setAttribute('role', 'status');
    form.append(field, check, message);
    card.append(create('strong', guided ? 'Guided practice' : 'Stretch question', 'rover-reward'), form);
    form.onsubmit = e => {
      e.preventDefault();
      if (input.valueAsNumber !== expected) {
        message.textContent = hint;
        if (!guided) {
          const smaller = create('button', 'Try a smaller step', 'nd-btn nd-btn-secondary');
          smaller.type = 'button';
          smaller.onclick = () => {
            record.needsReview = true;
            player.save();
            render();
            $('practiceNumber').focus();
          };
          message.append(smaller);
        }
        input.select();
        return;
      }
      $('tryPractice').hidden = true;
      record[level] = true;
      record.needsReview = false;
      player.save();
      const next = create('button', !record.solved ? 'Return to the cell' : guided ? 'Try the stretch question' : 'See my next step', 'nd-btn nd-btn-secondary');
      next.onclick = () => {
        if (!record.solved) {
          card.hidden = true;
          document.querySelector('#editor .cm-content')?.focus();
        } else if (guided) render();
        else document.querySelector('[data-view="map"]').click();
      };
      form.replaceWith(create('span', 'Correct! ' + hint, 'rover-success'), next);
    };
  }

  function attempted(passed) {
    if (!current().week) return;
    const record = player.data[current().id];
    if (!passed && !record.solved) record.misses = (record.misses || 0) + 1;
    player.save();
    render();
    if (!$('coaching').hidden) {
      const link = $('tryPractice');
      link.hidden = false;
      link.textContent = drill(record) === 'stretched' ? 'Try a harder question' : 'Try guided practice';
      link.onclick = () => {
        $('coaching').scrollIntoView({ block: 'nearest' });
        $('practiceNumber')?.focus();
      };

    }
  }
  return { path, render, attempted };
}
