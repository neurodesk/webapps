// The projector: the lecturer's block in large type, and how to join.
import { lectureById } from '../lectures/index.js';
import { validRoomCode } from '../route.js';
import { createStage } from './blocks.js';
import { el } from './dom.js';
import { gone } from './gone.js';
import { joinCard, mirror } from './join-card.js';
import { connect } from './room.js';

// Nobody scrolls a projector, so each block takes the largest type that shows all
// of it, with the program above its explanation or output, or beside it.
// `.nd-projector` in the shared stylesheet scales everything from this one size.
const roomy = matchMedia('(min-width: 901px)');

function fits(node, size) {
  node.style.setProperty('--nd-projector-size', size + 'px');
  return node.scrollHeight <= node.clientHeight
    && [node, ...node.querySelectorAll('.nd-table-scroll')].every(box => box.scrollWidth <= box.clientWidth);
}

function largestSize(node, layout, smallest, largest) {
  node.dataset.layout = layout;
  if (fits(node, largest)) return largest;
  let low = smallest;
  let high = largest;
  while (high - low > 0.5) {
    const middle = (low + high) / 2;
    if (fits(node, middle)) low = middle;
    else high = middle;
  }
  return low;
}

function fit(node) {
  node.removeAttribute('data-scroll');
  if (!roomy.matches) {
    node.removeAttribute('data-layout');
    node.style.removeProperty('--nd-projector-size');
    return;
  }
  if (!node.clientHeight) return;
  const smallest = innerWidth * 0.009;
  const largest = innerWidth * 0.0225;
  const stacked = largestSize(node, 'stacked', smallest, largest);
  const beside = stacked === largest ? 0 : largestSize(node, 'beside', smallest, largest);
  // Reading straight down is easier, so the columns have to earn their place.
  const columns = beside > stacked * 1.05;
  node.dataset.layout = columns ? 'beside' : 'stacked';
  // Only a very long printout misses at the smallest size. It scrolls, not clips.
  node.toggleAttribute('data-scroll', !fits(node, columns ? beside : stacked));
}

export function screen({ code }, context) {
  if (!validRoomCode(code)) return gone(context, 'A class code has eight letters and numbers.');
  const { page, progress } = context;
  const desk = [];
  let view;
  let stage;
  const channel = mirror(code);
  const render = () => {
    if (stage.show(view.index)) stage.node.scrollTop = 0;
    fit(stage.node);
  };
  channel.onmessage = ({ data }) => {
    desk[data.index] = data;
    if (stage) render();
  };

  function build(lecture) {
    stage = createStage(lecture, block => ({
      mode: 'screen',
      revealed: view.revealed.includes(block),
      totals: view.totals[block],
      code: desk[block]?.code,
      result: desk[block]?.result,
    }), () => ({}));
    stage.node.classList.add('nd-projector-stage');
    page.replaceChildren(el('div', { class: 'nd-projector' }, stage.node, joinCard(code)));
    const refit = () => fit(stage.node);
    // The grid sets the size of the stage, so fitting its text cannot resize it again.
    new ResizeObserver(refit).observe(stage.node);
    // A plot has no size until it loads, and load events do not bubble.
    stage.node.addEventListener('load', refit, true);
    document.fonts.ready.then(refit);
    channel.postMessage('hello');
  }

  progress.setText('Connecting to class ' + code + '…');
  connect(code, { screen: '' }, {
    view(next) {
      view = next;
      if (!stage) {
        const lecture = lectureById(view.lecture);
        if (!lecture) return progress.setError('Reload this page to get the lecture of this class.');
        progress.setText('Class ' + code);
        build(lecture);
      }
      render();
    },
    status: message => progress.setText(message),
    closed: reason => gone(context, reason),
  });
}
