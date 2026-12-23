// The projector: the lecturer's block in large type, and how to join.
import { lectureById } from '../lectures/index.js';
import { validRoomCode } from '../route.js';
import { createStage } from './blocks.js';
import { el } from './dom.js';
import { gone } from './gone.js';
import { joinCard, mirror } from './join-card.js';
import { connect } from './room.js';

export function screen({ code }, context) {
  if (!validRoomCode(code)) return gone(context, 'A class code has eight letters and numbers.');
  const { page, progress } = context;
  const desk = [];
  let view;
  let stage;
  const channel = mirror(code);
  const render = () => stage.show(view.index);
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
    page.replaceChildren(el('div', { class: 'nd-report-split nd-report-presentation' }, stage.node, joinCard(code)));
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
