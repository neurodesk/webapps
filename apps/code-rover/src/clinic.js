import { $, node, codeBlock, note, action, disclose } from './study-tools.js';
import { topics, classify, infer } from './inference.js';

export function hintTutor() {
  const input = node('input');
  input.id = 'hintQuery';
  input.maxLength = 250;
  input.placeholder = 'Why do both lists change?';
  input.setAttribute('aria-label', 'Ask about a Python concept');
  const output = node('div', '', 'rover-stack');
  output.setAttribute('aria-live', 'polite');
  function ask() {
    const i = infer(input.value);
    if (i < 0) {
      output.replaceChildren(
        note('I could not match that confidently. Try the error name or one topic such as indexing or scope.'),
      );
      return;
    }
    const [title, , question, hint] = topics[i];
    output.replaceChildren(
      node('strong', 'Possible topic · ' + title),
      node('span', question),
      disclose('Another clue', node('p', hint)),
    );
  }
  input.onkeydown = (e) => {
    if (e.key === 'Enter') ask();
  };
  const details = disclose(
    'Ask the local AI tutor',
    note(
      'This small classifier chooses a hint from your question. It can be wrong. It runs on this device and never reads your code.',
    ),
    input,
    action('askHint', 'Find a hint', ask),
    output,
  );
  $('localTutor').replaceChildren(details);
  return () => {
    details.open = false;
    input.value = '';
    output.replaceChildren();
  };
}

const examples = [
  ['if ready', '    launch()', 'Block header → colon → indented body'],
  ['print(total)', 'total = 5', 'Read ✕       →       assignment happens later'],
  ['"7" + 2', '  ↓   ↓', 'text  integer   →   different types'],
  ['values = [8, 5, 2]', 'index     0  1  2   ✕ 3', 'count = 3    →    last index = 2'],
  ['x = 3', 'while x > 0: print(x)', '3 → 3 → 3 → …   What should change?'],
  ['total / count', '          ↓', '          0    →    division undefined'],
  ['a = [2]     b = a', 'a ─┐', 'b ─┴─→ [2]   One shared object'],
  ['[[1, 2, 3],', ' [4, 5, 6]]', '2 rows × 3 columns   →   shape (2, 3)'],
  ['print(7)   →   output 7', 'return 7   →   caller receives 7'],
];
export function annotated(source,n){
 const lines=source.split('\n');
 if(!n||n>lines.length)return '';
 const start=Math.max(0,n-3);
 return lines.slice(start,n+2).map((v,i)=>(start+i+1===n?'▶ ':'  ')+(start+i+1)+'  '+v).join('\n');
}

export function clinic(error, details, replay, source='') {
  const i = classify(error);
  const line = [...(details||'').matchAll(/(?:Cell In\[\d+\], line |---->\s*|<exec>.*?line )(\d+)/g)].at(-1)?.[1];
  const excerpt=annotated(source,Number(line));
  const hint=action('explainSmall','Make it simpler',()=>{
    hint.replaceWith(note(topics[i][3]),note('Try the smallest input that fails. In Replay, step up to the first unexpected value and compare the variable boxes before and after that line.'));
  });
  const lesson = disclose(
    'Explain my mistake' + (line ? ' · check line ' + line : ''),
    node('strong', error.split(':')[0] + ' · ' + topics[i][0]),
    ...(excerpt?[note('Your code · start at the arrow'),codeBlock(excerpt)]:[]),
    note('Example to compare with your cell'),
    codeBlock(examples[i].join('\n')),
    node('span', topics[i][2]),
    hint,
    action('clinicTrace', 'Replay my code', replay),
  );
  $('errorClinic').replaceChildren(lesson);
}

// Rebuild the diagram from the same bounded execution snapshots as Step/Play.
// Alias edges share one destination. Names and values also remain in the DOM.
export function memoryDiagram(step, before) {
  const names = step.names.map(([k, v]) => ['cell · ' + k, v]);
  const local = step.local.map(([k, v]) => ['local · ' + k, v]);
  const rows = [...local, ...names];
  if (!rows.length) return;
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 516;
  canvas.height = 36 + rows.length * 33;
  canvas.setAttribute('role', 'img');
  const ctx = canvas.getContext('2d');
  const ends = new Map();
  const description = [];
  const old = new Map([
    ...(before?.names || []).map(([k, v]) => ['cell · ' + k, v]),
    ...(before?.local || []).map(([k, v]) => ['local · ' + k, v]),
  ]);
  ctx.fillStyle = '#111831';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const text = (x, y, txt, c = '#fff1dc') => {
    ctx.fillStyle = c;
    ctx.font = 'bold 14px monospace';
    ctx.fillText(txt, x, y);
  };
  text(10, 19, 'NAMES');
  text(212, 19, 'MEMORY   /   SAME ARROW END = ALIAS', '#66eee3');
  rows.forEach(([name, val], i) => {
    const key = val.match(/^#\d+ /)?.[0] || 'literal-' + i;
    const y = 44 + i * 33;
    const target = ends.get(key) ?? y;
    const changed = old.get(name) !== val;
    const colour = changed ? '#ffce60' : '#75e3f4';
    text(9, y + 5, name.slice(0, 16), colour);
    ctx.strokeStyle = colour;
    ctx.beginPath();
    ctx.moveTo(148, y);
    ctx.bezierCurveTo(184, y, 174, target, 205, target);
    ctx.lineTo(198, target - 4);
    ctx.moveTo(205, target);
    ctx.lineTo(198, target + 4);
    ctx.stroke();
    if (!ends.has(key)) {
      ends.set(key, y);
      ctx.fillStyle = '#243356';
      ctx.fillRect(210, y - 12, 298, 25);
      text(216, y + 5, val.length > 33 ? val.slice(0, 32) + '…' : val);
    }
    description.push(name + ' → ' + val);
  });
  canvas.setAttribute('aria-label', description.join('. '));
  return canvas;
}
