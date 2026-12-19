import {traceChange} from './pip-working.js';
import {motion,predictRun,stepExplanation} from './trace-motion.js';
import { memoryDiagram } from './clinic.js';
const $ = id => document.getElementById(id);
function item(tag, text, cls) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

function values(title, rows, before) {
  const section = item('div', '', 'rover-stack');
  const cards = item('div', '', 'nd-stat-grid');
  const prior = new Map(before);
  for (const [name, value] of rows) {
    const changed = prior.get(name) !== value;
    const box = item('div', '', 'nd-stat-card rover-stack');
    if (changed) box.dataset.changed = 'true';
    box.append(item('strong', name, 'rover-code'), item('span', value, 'rover-code'));
    if (changed) box.append(item('small', prior.has(name) ? 'Was ' + prior.get(name) : 'New', 'rover-reward'));
    cards.append(box);
  }
  section.append(item('span', title, 'rover-meta'), cards);
  return section;
}

export function visualiser(run) {
  const panel = $('trace'), slider = $('traceSlider'), lines = $('traceLines');
  let guide,explanation;
  let steps = [], index = 0, timer, active, scene, tutor;
  function pause() {
    clearInterval(timer);
    timer = null;
    $('tracePlay').textContent = 'Play';
  }

  function seek(position) {
    index = Math.max(0, Math.min(position, steps.length - 1));
    const step = steps[index], before = steps[index - 1];
    const last = index === steps.length - 1;
    if (last) pause();
    $('tracePrev').disabled = !index;
    $('traceNext').disabled = last;
    $('tracePlay').disabled = slider.disabled = steps.length < 2;
    slider.value = index;
    $('traceCount').textContent = steps.length ? 'Step ' + (index + 1) + ' / ' + steps.length : '';
    $('traceVars').replaceChildren();
    $('traceStack').textContent = '';
    $('traceOutput').textContent = step?.output || '—';
    const choices = step?.event === 'line' ? [step.names, step.local].flatMap((list, local) =>
      list.map(([name, value]) => new Option((local ? 'Local · ' : 'Cell · ') + name + ' = ' + value,
        JSON.stringify({name, local})))) : [];
    $('traceEdit').hidden = !choices.length;
    $('changeName').replaceChildren(...choices);
    if (!step) return;
    if(explanation)explanation.textContent=stepExplanation(steps,index);
    const stack = step.stack.map(s => s === '<module>' ? 'Cell' : s);
    const what = {
      line: 'Next · line ' + step.line,
      call: 'Calling ' + stack.at(-1),
      return: stack.length === 1 ? 'Cell complete' : stack.at(-1) + ' returns ' + step.detail,
      exception: step.detail + ' · line ' + step.line,
    };
    $('traceEvent').textContent = what[step.event];
    $('traceStack').textContent = stack.join(' → ');
    scene?.stop();
    scene=motion(step,before);
    $('traceVars').append(scene.canvas);
    const diagram = memoryDiagram(step,before);
    if (diagram) $('traceVars').append(diagram);
    if (step.local.length) {
      const same = before?.stack.join('/') === step.stack.join('/');
      $('traceVars').append(values('Local names', step.local, same ? before.local : []));
    }
    if (step.names.length) $('traceVars').append(values('Cell variables', step.names, before?.names || []));
    if (!step.names.length && !step.local.length) $('traceVars').append(item('span', 'Step forward to see variables appear.', 'rover-meta'));
    if (active) {
      active.removeAttribute('aria-current');
      active.firstChild.textContent = active.dataset.line;
    }
    active = lines.children[step.line - 1];
    if (active) {
      active.setAttribute('aria-current', 'step');
      active.firstChild.textContent = '▶ ' + step.line;
      const top = active.getBoundingClientRect().top - lines.getBoundingClientRect().top;
      if (top < 0 || top + active.offsetHeight > lines.clientHeight) lines.scrollTop += top - lines.clientHeight / 3;
    }
  }

  function play() {
    if (index >= steps.length - 1) seek(0);
    $('tracePlay').textContent = 'Pause';
    timer = setInterval(() => seek(index + 1), Number($('traceSpeed').value));
  }

  function clear() {
    pause();
    scene?.stop();scene=null;tutor?.remove();tutor=null;
    guide?.remove();guide=explanation=null;
    steps = [];
    active = null;
    panel.hidden = true;
    $('landscape').hidden = false;
    for (const id of ['traceLines', 'traceOutput', 'traceVars', 'traceStack', 'traceEvent', 'traceNote']) $(id).replaceChildren();
  }

  $('tracePlay').onclick = () => timer ? pause() : play();
  $('tracePrev').onclick = () => { pause(); seek(index - 1); };
  $('traceEdit').addEventListener('focusin', pause);
  $('changeTrace').onclick = () => {
    let value;
    try { value = JSON.parse($('changeValue').value); } catch { value = undefined; }
    if (!(typeof value === 'string' || typeof value === 'boolean' || value === null || Number.isFinite(value))) {
      $('traceNote').textContent = 'Enter a number, true, false, null or text in double quotes.';
      return;
    }
    run({...JSON.parse($('changeName').value), value, index, line: steps[index].line});
  };
  $('traceNext').onclick = () => { pause(); seek(index + 1); };
  slider.oninput = () => { pause(); seek(Number(slider.value)); };
  $('traceSpeed').onchange = () => { if (timer) { pause(); play(); } };
  $('traceBack').onclick = () => {
    clear();
    $('visualise').focus();
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  return {
    clear, pause,
    show(code, result,focus) {
      clear();
      steps = result.events;
      const source = code.split('\n');
      const target=focus?.startsWith('Compare ')&&source.at(-2)==='# Pip · local checkpoint'?traceChange(steps,focus.slice(8),source.length):-1;
      if(focus) {
        guide=item('section','','rover-cell rover-block');
        guide.id='runGuide';
        explanation=item('p','Check the highlighted location and surrounding punctuation before running again.');
        guide.append(item('strong',focus),explanation);
        if(steps.length){
          const error=steps.findIndex(s=>s.event==='exception');
          const output=steps.findIndex(s=>s.output);
          const links=item('div','','rover-choices');
          const probe=source.at(-2)==='# Pip · local checkpoint'?steps.findIndex(s=>s.event==='line'&&s.line===source.length):-1;
          for(const [label,to] of [['Checkpoint',probe],['Observed change',target],['First exception',error],['First output',output],['Last recorded step',steps.length-1]]){
            if(to<0)continue;
            const b=item('button',label,'nd-btn nd-btn-secondary');
            b.type='button';
            b.onclick=()=>{pause();seek(to)};
            links.append(b);
          }
          guide.append(links);
        }else if(result.line && source[result.line-1]) guide.append(item('pre','Line '+result.line+' · '+source[result.line-1],'rover-code'));
        $('traceEvent').after(guide);
      }
      tutor=predictRun(steps,source,n=>{pause();seek(n)});
      if(tutor)$('traceVars').before(tutor);
      const max = Math.min(source.length, 1000);
      lines.replaceChildren(...source.slice(0, max).map((s, i) => {
        const row = item('div', '');
        row.dataset.line = i + 1;
        row.append(item('span', i + 1, 'rover-meta'), item('span', s));
        return row;
      }));
      panel.hidden = false;
      $('landscape').hidden = true;
      slider.max = Math.max(0, steps.length - 1);
      $('traceEvent').textContent = 'No executable lines. Add a statement and try again.';
      $('traceNote').textContent = [
        result.paused ? 'Paused before this line. Change a value here or Visualise to run the whole program.' :
          result.changed != null ? 'Value changed at step ' + (result.changed + 1) + '. Step forward to see its effect.' :
            result.requested ? 'No change made. Select an executable line and a number, Boolean or text variable.' : '',
        result.error ? (result.line ? 'Line ' + result.line + ' · ' : '') + result.error : '',
        result.clipped ? (steps.length>=200 ? 'Replay stopped after the first 200 steps. Check what changes each time through the loop.' : 'Replay stopped at the storage limit. Try fewer variables or shorter values.') : '',
        max < source.length ? 'Showing the first 1,000 lines.' : '',
        'Local replay · Up to 12 names per scope. Run the cell normally for checks and plots.',
      ].filter(Boolean).join(' ');
      seek(result.paused ? steps.length - 1 : result.changed ?? (target>=0?target:0));
      if (result.error && !steps.length) $('traceEvent').textContent = 'Python could not start this cell.';
      const control = result.paused && !$('traceEdit').hidden ? $('changeName') : steps.length > 1 ? $('traceNext') : $('traceBack');
      control.focus({ preventScroll: true });
      panel.scrollIntoView({ block: 'start' });
    },
  };
}
