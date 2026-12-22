import { action, group, node, note, status } from './study-tools.js';

const title = (i, option) => 'ABC'[i] + ' · ' + option;
export const pollNotice = 'Optional. The class sees totals after closing, even for a single vote.';

// Reuse the buttons while replies arrive. Selection is visible without colour,
// and only a response from the room can turn "Sending" into "Vote recorded".
export function voteButtons(options, prefix, send, receipt) {
  const list = node('div', '', 'nd-ballot');
  const buttons = options.map((option, i) => action(prefix + i, title(i, option), () => {
    if (buttons[i].getAttribute('aria-pressed') === 'true') return;
    if (send(i)) paint(i, true);
    else receipt.textContent = 'Vote not sent. Check your connection and try again.';
  }));
  function paint(choice, pending = false) {
    buttons.forEach((button, i) => {
      const selected = choice === i;
      button.setAttribute('aria-pressed', String(selected));
      button.textContent = (selected ? '✓ ' : '') + title(i, options[i]);
    });
    const text = choice == null ? 'Choose an option to vote.'
      : pending ? 'Sending vote ' + 'ABC'[choice] + '…'
      : 'Vote recorded · ' + 'ABC'[choice] + '. Choose another option to change it.';
    if (receipt.textContent !== text) receipt.textContent = text;
  }
  list.append(...buttons);
  list.confirmVote = paint;
  return list;
}

// Hosts and independent displays never receive a personal choice.
export function ballot(options, counts, choice, send, prefix, statusId) {
  const panel = node('div', '', 'rover-stack');
  const message = status(statusId);
  if (!counts && send) {
    const buttons = voteButtons(options, prefix, send, message);
    buttons.confirmVote(choice);
    panel.append(buttons, message, note(pollNotice));
    return panel;
  }
  const total = counts?.reduce((a, b) => a + b, 0);
  options.forEach((option, i) => {
    const label = title(i, option);
    if (!total) {
      panel.append(node('div', label, 'rover-choice'));
      return;
    }
    const bar = node('progress');
    bar.max = total;
    bar.value = counts[i];
    bar.setAttribute('aria-label', label);
    const row = group(node('span', label), bar,
      node('b', counts[i] + ' / ' + total + ' · ' + Math.round(counts[i] * 100 / total) + '%'));
    if (choice === i) row.prepend(node('strong', '✓ Your vote', 'rover-success'));
    panel.append(row);
  });
  if (counts) {
    message.textContent = total ? 'Poll closed · ' + total + (total === 1 ? ' vote' : ' votes')
      : 'Poll closed · No votes received.';
  }
  panel.append(message);
  if (!counts) panel.append(note(pollNotice));
  return panel;
}
