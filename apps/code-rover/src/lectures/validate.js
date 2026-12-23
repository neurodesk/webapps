// The lecture format, checked in one place. A week file exports
//   { week, topic, lectures: [{ id, title, summary, blocks }] }
// and every block is one of three kinds:
//
//   slide     { type, title, text?, points?, code?, table?, notes }
//   question  { type, title, prompt, code?, options, answer, why, notes }
//   code      { type, title, prompt, code, output, tasks, stdin?, error?, plot?, notes }
//
// text      paragraphs shown in order. `backticks` mark inline code.
// points    a short bulleted list.
// code      on a slide or question it is displayed read-only. On a code block
//           it is the starter the class edits and runs.
// table     rows of cells. The first row is the header.
// options   two to four choices. `answer` is the index of the correct one, or
//           null for a survey with no right answer.
// predict   on a question with code, true when the options are possible
//           outputs. The option at `answer` must then be what the code prints.
// why       the explanation shown once the answer is revealed.
// output    exactly what the starter prints, without the final newline.
// error     the exception name the starter is meant to raise, for a
//           demonstration of a failure. `output` is what it prints before.
// plot      true when the starter draws a matplotlib figure.
// tasks     changes for the class to try in the cell, easiest first.
// notes     what the lecturer says or does. Never shown to students.

export const lectureId = /^w(0[0-9]|1[0-4])[ab]?$/;
const kinds = {
  slide: { need: ['title', 'notes'], may: ['text', 'points', 'code', 'table'] },
  question: { need: ['title', 'prompt', 'options', 'answer', 'why', 'notes'], may: ['code', 'predict'] },
  code: { need: ['title', 'prompt', 'code', 'output', 'tasks', 'notes'], may: ['stdin', 'error', 'plot'] },
};
const text = (value) => typeof value === 'string' && value.trim() === value && value.length > 0;
const texts = (value) => Array.isArray(value) && value.length > 0 && value.every(text);

function blockProblems(block) {
  const kind = kinds[block?.type];
  if (!kind) return ['unknown type ' + JSON.stringify(block?.type)];
  const found = [];
  const allowed = new Set(['type', ...kind.need, ...kind.may]);
  for (const key of Object.keys(block)) if (!allowed.has(key)) found.push('unexpected field ' + key);
  for (const key of kind.need) if (!(key in block)) found.push('missing ' + key);
  for (const key of ['title', 'prompt', 'why', 'notes', 'code', 'stdin', 'error'])
    if (key in block && !text(block[key])) found.push(key + ' must be trimmed, non-empty text');
  if (block.title?.length > 70) found.push('title is longer than 70 characters');
  for (const key of ['text', 'points', 'tasks']) if (key in block && !texts(block[key])) found.push(key + ' must be a list of text');
  if ('table' in block) {
    const rows = block.table;
    if (!Array.isArray(rows) || rows.length < 2 || !rows.every((row) => texts(row) && row.length === rows[0].length))
      found.push('table needs a header and rows of equal width');
  }
  if (block.type === 'slide' && !block.text && !block.points && !block.code && !block.table) found.push('slide has no content');
  if (block.type === 'question') {
    const { options, answer } = block;
    if (!texts(options) || options.length < 2 || options.length > 4) found.push('options must be two to four choices');
    else if (new Set(options).size !== options.length) found.push('options repeat');
    else if (answer !== null && !(Number.isInteger(answer) && answer >= 0 && answer < options.length)) found.push('answer is not an option index');
    if (block.predict !== undefined && block.predict !== true) found.push('predict is true or absent');
    if (block.predict && (!block.code || answer === null)) found.push('predict needs code and an answer');
  }
  if (block.type === 'code') {
    if (typeof block.output !== 'string' || block.output !== block.output.trimEnd()) found.push('output is text without trailing space');
    if (block.plot !== undefined && block.plot !== true) found.push('plot is true or absent');
    if (!block.output && !block.plot && !block.error) found.push('starter prints nothing');
  }
  return found;
}

// Returns a list of problems. An empty list means the week can be taught.
export function weekProblems(file, expectedWeek) {
  const found = [];
  if (file?.week !== expectedWeek) found.push('week is ' + file?.week + ', expected ' + expectedWeek);
  if (!text(file?.topic)) found.push('missing topic');
  const wanted = expectedWeek === 0 ? ['w00'] : ['a', 'b'].map((part) => 'w' + String(expectedWeek).padStart(2, '0') + part);
  const lectures = Array.isArray(file?.lectures) ? file.lectures : [];
  if (lectures.map((lecture) => lecture.id).join() !== wanted.join()) found.push('lectures must be ' + wanted.join(', '));
  for (const lecture of lectures) {
    const at = (lecture.id || '?') + ': ';
    if (!text(lecture.title)) found.push(at + 'missing title');
    if (!text(lecture.summary)) found.push(at + 'missing summary');
    const blocks = Array.isArray(lecture.blocks) ? lecture.blocks : [];
    if (blocks.length < 12 || blocks.length > 26) found.push(at + blocks.length + ' blocks, expected 12 to 26');
    if (blocks[0]?.type !== 'slide') found.push(at + 'must open with a slide');
    const count = (type) => blocks.filter((block) => block.type === type).length;
    if (count('question') < 3) found.push(at + 'needs at least three questions');
    if (count('code') < 3) found.push(at + 'needs at least three live code blocks');
    blocks.forEach((block, i) => {
      for (const problem of blockProblems(block)) found.push(at + 'block ' + (i + 1) + ' (' + (block?.title || block?.type) + '): ' + problem);
    });
  }
  return found;
}
