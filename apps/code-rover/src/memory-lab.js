import {magnify,nextFrame} from './microscope.js';
import { palette } from './voyage-art.js';
import { notebookCell } from './practice-studio.js';
import { node, action, group, note, field, box, codeBlock, status } from './study-tools.js';

export const memoryLessons = [
  ['Assignment', 'n = 4\nm = n\nm += 2\nprint(n, m)', 'When m changes, does n change?'],
  [
    'List aliases',
    'fuel = [4, 6]\ncrew = fuel\nspare = fuel[:]\ncrew[0] += 5\nprint(fuel, spare)',
    'Which name refers to a separate list?',
  ],
  [
    'Function calls',
    'def top_up(tank):\n    tank.append(3)\n    tank = [0]\n    return tank\nmain = [7]\nbackup = top_up(main)\nprint(main, backup)',
    'Which change outlives the function?',
  ],
  [
    'NumPy views',
    'import numpy as np\na = np.array([1, 2, 3])\nb = a[1:]\nc = b.copy()\nb[0] = 8\nprint(a, c)',
    'Which arrays use the same underlying storage?',
  ],
  [
    'Instances',
    'class Rover:\n    def __init__(self, x):\n        self.x = x\nred = Rover(2)\nblue = Rover(2)\npilot = red\npilot.x += 3\nprint(red.x, blue.x)',
    'Are equal starting values enough to share state?',
  ],
  ['Loop visits', 'def energy(loads):\n    total = 0\n    for load in loads:\n        total += load\n    return total\nanswer = energy([3, 6, 4])\nprint(answer)', 'Which value changes on each visit to the loop body?'],
  ['Matrix slices','import numpy as np\na = np.arange(12).reshape(3, 4)\ncol = a[:, 1]\nrow = a[1, :].copy()\ncol[0] += 10\nprint(a, row)','Which coordinates change in a when col is edited?'],
  ['Nested calls','def loss(power):\n    return power // 4\n\ndef output(power):\n    used = loss(power)\n    return power - used\n\nprint(output(20))','Which variables belong to the caller and which belong to loss?'],
];
export function bindings(event) {
  const rows = [];
  for (const [key, scope] of [
    ['names', 'global'],
    ['local', 'local'],
  ]) {
    for (const [name, value] of event[key] || []) {
      const ref = value.match(/^#\d+\b/)?.[0];
      rows.push({ scope, name, value, ref });
    }
  }
  return rows;
}
function diagram(current, previous) {
  const prior = bindings(previous || {}),
    rows = bindings(current);
  const objects = new Map();
  const graph = node('canvas', '', 'nd-plot-canvas rover-plot');
  graph.width = 680;
  graph.height = Math.max(188, rows.length * 43 + 68);
  const c = graph.getContext('2d');
  const text = (x, y, str, k = 3, size = 15) => {
    c.fillStyle = palette[k];
    c.font = 'bold ' + size + 'px monospace';
    c.fillText(str, x, y);
  };
  const rect = (x, y, w, h, k) => {
    c.fillStyle = palette[k];
    c.fillRect(x, y, w, h);
  };
  rect(0, 0, 680, graph.height, 0);
  text(18, 29, 'NAMES', 2);
  text(284, 29, 'VALUES  /  OBJECTS', 2);
  const full = [];
  for (const [i, row] of rows.entries()) {
    const before = prior.find((p) => p.name === row.name && p.scope === row.scope);
    const changed = before?.value !== row.value;
    const color = changed ? 4 : 5;
    const y = i * 43 + 66;
    const name = row.scope + ' · ' + row.name;
    rect(12, y - 21, 170, 33, 1);
    text(20, y, name.slice(0, 17), color);
    if (!row.ref || !objects.has(row.ref)) {
      if (row.ref) objects.set(row.ref, y);
      rect(274, y - 21, 394, 33, 1);
      text(282, y, row.value.length > 42 ? row.value.slice(0, 41) + '…' : row.value, 3, 14);
    }
    const end = objects.get(row.ref) ?? y;
    c.beginPath();
    c.strokeStyle = palette[color];
    c.lineWidth = 2;
    c.moveTo(183, y - 5);
    c.bezierCurveTo(220, y - 5, 226, end - 5, 268, end - 5);
    c.lineTo(260, end - 10);
    c.moveTo(268, end - 5);
    c.lineTo(260, end);
    c.stroke();
    full.push(name + ' → ' + row.value + (changed ? (before ? ' · changed' : ' · new') : ''));
  }
  if (!rows.length) text(22, 92, 'No variables bound yet.', 3);
  graph.setAttribute('role', 'img');
  graph.setAttribute('aria-label', 'Python bindings. ' + full.join('. '));
  return [graph, ...full.map(note)];
}
export function memoryLab(panel, { week, player, execute, stop }) {
  let id = week >= 12 ? 4 : week >= 8 ? 3 : week >= 4 ? 1 : week === 3 ? 2 : 0;
  const output = status('memoryStatus');
  const stage = box();
  function load() {
    stop();
    output.textContent = '';
    const [title, program, prompt] = memoryLessons[id];
    const row = (player.data['memory-' + (id + 1)] ??= {});
    const view = box();
    const cell = notebookCell(
      'memoryCode',
      'Python to visualise',
      row.code ?? program,
      (s) => {
        row.code = s;
        player.save();
        view.replaceChildren();
        output.textContent = 'Code changed. Run a new trace.';
      },
      10,
    );
    const run = action('traceMemory', 'Run and inspect memory', () => trace());
    async function trace(change) {
      const source = cell.value;
      run.disabled = true;
      const result = await execute(source, output, [], { memory: true, microscope:true, ...change });
      run.disabled = false;
      if (!cell.isConnected || source !== cell.value || !result?.events?.length) return;
      const frames = result.events;
      let j = 0;
      const slide = node('input');
      slide.type = 'range';
      slide.min = 0;
      slide.max = frames.length - 1;
      slide.value = 0;
      slide.setAttribute('aria-label', 'Memory step');
      const back = action('memoryBack', 'Previous', () => show(j - 1));
      const forward = action('memoryForward', 'Next line', () => show(j + 1));
      const screen = box();
      const adjust=box();
      function show(n) {
        j = Math.max(0, Math.min(n, frames.length - 1));
        back.disabled = !j;
        forward.disabled = j === frames.length - 1;
        slide.value = j;
        const f = frames[j],
          lines = source.split('\n');
        const step =
          f.event === 'line'
            ? 'Before line ' + f.line
            : f.event === 'return'
            ? 'Return from ' + f.stack.at(-1)
            : f.event + ' · line ' + f.line;
        adjust.hidden=!f.cells?.length;
        adjust.replaceChildren();
        if(f.cells?.length){
          let selected=0;
          const value=node('input');
          value.type='number';
          value.min=-1000000;
          value.max=1000000;
          value.id='memoryValue';
          value.setAttribute('aria-label','New integer');
          value.value=f.cells[0][4];
          const options=f.cells.map(([name,k,local,kind,v],i)=>[i,(local?'Local · ':'')+name+(k==null?'':kind==='ndarray'?'.flat['+k+']':kind==='dict'?'['+JSON.stringify(k)+']':typeof k==='string'?'.'+k:'['+k+']')+' = '+v]);
          adjust.append(node('strong','What if this value changed?'),field('memoryCell','Edit a number before line '+f.line,options,0,v=>{selected=+v;value.value=f.cells[selected][4]}),value,action('applyMemory','Change and replay',()=>{
            if(!value.value||!value.validity.valid||!Number.isInteger(+value.value)){output.textContent='Use a whole number between −1000000 and 1000000.';return}
            if(!run.disabled)trace({index:j,line:f.line,cell:f.cells[selected],value:+value.value});
          }),note('Replays your original program with one change at this step. Source and marks stay the same. Up to 16 numeric targets are shown.'));
        }
        screen.replaceChildren(
          node('strong', j + 1 + ' / ' + frames.length + ' · ' + step),
          codeBlock(lines[f.line - 1] || ''),
          note(f.stack.join(' → ')),
          magnify(frames,j),
          ...diagram(f, frames[j - 1]),
          codeBlock(f.output || 'No printed output yet'),
        );
      }
      slide.oninput = () => show(+slide.value);
      view.replaceChildren(
        group(
          back,
          forward,
          action('stepOver','Step over call',()=>show(nextFrame(frames,j,false))),
          action('nextWrite','Next change',()=>show(nextFrame(frames,j,true))),
          action('memoryEnd', 'Final state', () => show(frames.length - 1)),
        ),
        slide,
        screen,adjust,
      );
      show(change?result.changed??change.index:frames.findIndex((f) => f.names.length > 0));
      if(change)output.textContent=result.changed==null?'That step changed or the value did not fit. Inspect the new trace.':'Applied before line '+change.line+' · inspect the aliases or advance to see the result.';
      forward.focus();
    }
    output.textContent = '';
    const grid = node('div', '', 'rover-grid rover-experiment');
    grid.append(
      box(
        node('strong', title),
        note(prompt),
        cell,
        group(
          run,
          action('resetMemory', 'Use example', () => {
            if (cell.value !== program && !window.confirm('Replace this draft with the original example?'))
              return;
            row.code = program;
            player.save();
            load();
          }),
        ),
        output,
      ),
      view,
    );
    stage.replaceChildren(grid);
  }
  panel.append(
    node('strong', 'Memory Playground · execution microscope', 'rover-title'),
    note('Step through a recorded run of up to 200 events. See up to six calls, four arrays and twelve cells per array. Changing a value runs the program again.'),
    field(
      'memoryTopic',
      'Explore',
      memoryLessons.map(([n], i) => [i, n]),
      id,
      (v) => {
        id = +v;
        load();
      },
    ),
    note('Matching # labels mean one object. Matching buffer numbers mean shared array storage.'),
    note('Values and named bindings are abbreviated. Object numbers reset on each run.'),
    stage,
  );
  load();
}
