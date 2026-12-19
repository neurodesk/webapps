import { node, box, note, action, status, group, disclose } from './study-tools.js';
import { palette } from './voyage-art.js';

const contextOf = (step) => step?.stack.join('/');
function changes(step, before) {
  const sameFrame = contextOf(step) === contextOf(before);
  return ['local', 'names'].flatMap((scope) => {
    const prior = new Map(scope === 'names' || sameFrame ? before?.[scope] : []);
    return step[scope].flatMap(([name, value]) =>
      prior.get(name) === value
        ? []
        : [
            {
              name: scope === 'names' && step.local.some(([n]) => n === name) ? 'global ' + name : name,
              value,
              old: prior.get(name),
            },
          ]
    );
  });
}
// Line events are snapshots BEFORE Python executes the highlighted statement.
// Describe observed effects only. A failed test alone does not locate the faulty line.
export function stepExplanation(steps, i) {
  const step=steps[i], before=steps[i-1];
  if(!step)return '';
  const here='Line '+step.line;
  if(step.event==='exception')return here+' raised '+step.detail+'. Check the inputs just before this step. A handler may still catch the exception.';
  if(step.event==='call')return 'Enter '+step.stack.at(-1)+'. Read its local names before the function changes them.';
  const parts=[];
  if(before?.event==='line' && contextOf(step)===contextOf(before))parts.push('After line '+before.line+' ·');
  const updates=changes(step,before);
  if(updates.length)parts.push(updates.slice(0,3).map(d=>d.name+' '+(d.old===undefined?'starts at '+d.value:d.old+' → '+d.value)).join(' · ')+ (updates.length>3?' · more changes below':''));
  if(step.output && step.output!==before?.output)parts.push('Compare the new output with your prediction.');
  if(before?.event==='return')parts.push('Back from '+before.stack.at(-1)+' with '+before.detail+'.');
  if(step.event==='return')parts.push(step.stack.length>1?'Return '+step.detail+' to the caller.':'Execution has finished. Check the last values and printed result.');
  else if(before?.event==='line'&&step.line<=before.line)parts.push('Back at line '+step.line+'. Which value controls the next pass?');
  else parts.push(here+' runs next. Predict which value or path changes.');
  return parts.join(' ');
}

export function checkpoints(steps) {
  const items = [];
  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1],
      next = steps[i];
    if (prev.event !== 'line' || contextOf(next) !== contextOf(prev) || next.event === 'exception') continue;
    const changed = changes(next, prev).find((x) => /^(?:-?\d+(?:\.\d+)?|True|False|None)$/.test(x.value));
    if (changed) items.push({ ...changed, index: i, line: prev.line, stack: next.stack });
  }
  return items;
}
export function predictRun(steps, source, jump) {
  const tests = checkpoints(steps);
  if (!tests.length) return;
  const block = box();
  let index = 0;
  function show() {
    const q = tests[index],
      answer = node('input');
    answer.setAttribute('aria-label', 'Predict ' + q.name);
    answer.id = 'predictTrace';
    answer.placeholder = 'Value after line ' + q.line;
    const result = status('predictResult');
    const check = action('verifyTrace', 'Compare with Python', () => {
      if (!answer.value.trim()) return;
      const ok = answer.value.trim() === q.value;
      const where = 'Line ' + q.line + ' in ' + (q.stack.at(-1) === '<module>' ? 'the cell' : q.stack.at(-1));
      const change =
        q.name +
        ' ' +
        (q.old === undefined ? 'starts at ' + q.value : 'changes from ' + q.old + ' to ' + q.value);
      result.textContent =
        (ok ? 'Correct. ' : 'Your prediction was ' + answer.value.trim() + '. ') +
        where +
        ' · ' +
        change +
        '.';
      result.append(
        group(
          action('locateTrace', 'Show this change', () => jump(q.index)),
          ...(index + 1 < tests.length
            ? [
                action('nextPrediction', 'Predict the next change', () => {
                  index++;
                  jump(tests[index].index - 1);
                  show();
                  block.querySelector('input').focus();
                }),
              ]
            : [])
        )
      );
    });
    answer.onkeydown = (e) => {
      if (e.key === 'Enter') check.click();
    };
    block.replaceChildren(
      node('strong', 'Change ' + (index + 1) + ' of ' + tests.length + ' · What will ' + q.name + ' be?'),
      note('Line ' + q.line + ' · ' + (source[q.line - 1] || '').trim()),
      answer,
      check,
      result
    );
  }
  show();
  const view = disclose(
    'Predict each change with Pip',
    note('Use the exact Python value. Step through the recorded run to locate the first mismatch.'),
    block
  );
  view.id = 'traceTutor';
  view.ontoggle = () => {
    if (view.open) jump(tests[index].index - 1);
  };
  return view;
}

export function motion(step, before) {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 670;
  canvas.height = step.sequence ? 196 : 132;
  canvas.setAttribute('role', 'img');
  const stack = step.stack.map((fn) => (fn === '<module>' ? 'Cell' : fn));
  const changed = changes(step, before);
  const event =
    step.event === 'call'
      ? 'Calling ' + stack.at(-1)
      : step.event === 'return'
      ? 'Return ' + step.detail
      : step.event === 'exception'
      ? step.detail
      : before?.event === 'line'
      ? 'After line ' + before.line
      : 'Line ' + step.line;
  const items = changed.slice(0, 3);
  const cells = step.sequence?.[2] || [];
  const description = [
    stack.join(' → '),
    event,
    ...items.map((x) => x.name + ' → ' + x.value),
    ...(step.sequence
      ? [step.sequence[0] + ' · size or shape ' + step.sequence[1] + ' · first values ' + cells.join(', ')]
      : []),
  ].join(' · ');
  canvas.setAttribute('aria-label', description);
  const c = canvas.getContext('2d');
  const rect = (x, y, w, h, k) => {
    c.fillStyle = palette[k];
    c.fillRect(x, y, w, h);
  };
  const text = (x, y, s, k = 3, max = 165) => {
    c.fillStyle = palette[k];
    c.font = 'bold 16px monospace';
    c.fillText(s, x, y, max);
  };
  let frame;
  function draw(t) {
    rect(0, 0, 670, canvas.height, 0);
    stack.slice(-4).forEach((fn, i, list) => {
      const y = 91 - 25 * i;
      rect(12, y, 160, 22, i === list.length - 1 ? 5 : 1);
      text(20, y + 17, fn, i === list.length - 1 ? 0 : 3, 143);
    });
    text(194, 25, event, 2, 451);
    if (!items.length)
      text(
        194,
        72,
        step.event === 'call' ? 'Create a local scope' : 'No new variable value in this frame',
        3,
        452
      );
    items.forEach((item, i) => {
      const y = 53 + i * 28;
      text(193, y, item.name, 3, 105);
      text(304, y, item.old ?? 'new', 2, 110);
      rect(421, y - 7, 60 * t, 3, 4);
      text(484, y, '→ ' + item.value, 5, 170);
    });
    if (step.sequence) {
      text(14, 153, step.sequence[0], 3, 113);
      text(14, 177, step.sequence[1], 2, 111);
      cells.forEach((s, i) => {
        const diff = before?.sequence?.[0] !== step.sequence[0] || before.sequence[2][i] !== s;
        const x = 132 + i * 88;
        rect(x, 133, 82, 48, diff ? 4 : 1);
        text(x + 6, 150, '[' + i + ']', diff ? 0 : 2);
        text(x + 6, 173, s, diff ? 0 : 3, 70);
      });
    }
  }
  draw(1);
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const start = performance.now();
    function animate(now) {
      if (!canvas.isConnected || document.hidden) return;
      const progress = Math.min(1, Math.max(0, (now - start) / 320));
      draw(progress);
      if (progress < 1) frame = requestAnimationFrame(animate);
    }
    frame = requestAnimationFrame(animate);
  }
  return {
    canvas,
    stop: () => {
      cancelAnimationFrame(frame);
      draw(1);
    },
  };
}
