import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { captured, readLecture, puzzleFields, readBank } from './lesson-bank.js';
import { action, node, box, note, group, codeBlock, status, disclose, $ } from './study-tools.js';
import { traceCard } from './study-bank.js';
const key = 'engg1001:challenge-library:1';
function saveFile(obj, name) {
  downloadFile(new File([JSON.stringify(obj)], 'ENGG1001-' + name + '.json', { type: 'application/json' }));
}
function importer(id, label, max, run, out) {
  const input = node('input');
  input.type = 'file';
  input.id = id;
  input.accept = '.json';
  input.dataset.neurodeskInput = 'metadata';
  input.setAttribute('aria-label', label);
  input.onchange = async () => {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    try {
      if (file.size > max) throw Error();
      run(await file.text());
    } catch {
      out.textContent = 'Choose a valid ' + label + ' file within ' + max / 1000 + ' kB.';
    }
  };
  return input;
}

export function library(launch) {
  const items = box(),
    msg = status('bankStatus');
  const read = () => readBank(localStorage.getItem(key) ?? '{"bank":1,"items":[]}');
  const panel = disclose(
    'Approved challenge library · private',
    note(
      'Review for accuracy and remove any personal details before approving. Saves on this device until removed. Imported challenges also need your review.',
    ),
    items,
    group(
      action('bankExport', 'Download library', () => {
        try {
          saveFile({ bank: 1, items: read() }, 'challenges');
        } catch {
          msg.textContent = 'Unable to read the local library.';
        }
      }),
      importer(
        'bankFile',
        'challenge library',
        65536,
        (text) => {
          const incoming = readBank(text);
          if (
            confirm(
              'Add ' + incoming.length + ' challenges to this private library? Check permission to reuse them.',
            )
          )
            merge(incoming);
        },
        msg,
      ),
    ),
    action('bankClear', 'Clear stored challenges', () => {
      if (confirm('Remove this device’s entire challenge library?')) {
        try {
          localStorage.removeItem(key);
          refresh();
        } catch {
          msg.textContent = 'Unable to clear this device.';
        }
      }
    }),
    msg,
  );
  function refresh() {
    items.replaceChildren();
    try {
      const list = read();
      items.append(note(list.length + ' of 32 saved. Launch between rounds.'));
      for (const [i, p] of list.entries()) {
        const text = JSON.stringify(p);
        items.append(
          disclose(
            p.title,
            ...p.options.map((v, j) => note(v + (j === p.key ? ' · correct' : ''))),
            node('p', p.explain),
            group(
              action('playBank' + i, 'Approve and launch again', () => {
                if (!launch(p)) msg.textContent = 'Reconnect and finish the current round first.';
              }),
              action('removeBank' + i, 'Remove', () => {
                try {
                  write(read().filter((v) => JSON.stringify(v) !== text));
                } catch {
                  msg.textContent = 'Unable to update the library.';
                }
              }),
            ),
          ),
        );
      }
    } catch {
      msg.textContent = 'Unable to read this library. Existing storage was left alone.';
    }
  }
  function write(list) {
    const text = JSON.stringify({ bank: 1, items: list });
    readBank(text);
    localStorage.setItem(key, text);
    refresh();
    msg.textContent = 'Library saved on this device.';
  }
  function merge(rows) {
    try {
      const next = new Map([...read(), ...rows].map((p) => [JSON.stringify(p), p]));
      if (next.size > 32) {
        msg.textContent = 'Remove challenges to stay within 32.';
        return;
      }
      write([...next.values()]);
    } catch {
      msg.textContent = 'Could not save here. Check storage and try again.';
    }
  }
  panel.ontoggle = () => {
    if (panel.open) refresh();
  };
  return {
    panel,
    save(item) {
      if (item.reuse === true && puzzleFields(item)) {
        panel.open = true;
        merge([puzzleFields(item)]);
      }
    },
  };
}
export function recorder() {
  let active = false,
    latest,
    frames = [],
    seen = new Set();
  let serial = 0;
  function retain() {
    if (!frames.length) return;
    const archive = { lecture: 1, frames };
    const id = ++serial;
    const row = box(
      node('strong', 'Lecture ' + id + ' · ' + frames.length + ' frames kept in this tab'),
      note('Download before reloading. Discard before leaving a shared computer.'),
      group(
        action('recoverTape' + id, 'Download finished lecture', () => saveFile(archive, 'lecture')),
        action('discardTape' + id, 'Discard finished lecture', () => {
          if (confirm('Discard these recorded frames?')) row.remove();
        }),
      ),
    );
    $('lounge').prepend(row);
  }
  const count = status('tapeStatus'),
    text = node('textarea', '', 'rover-notes');
  text.id = 'tapeNote';
  text.setAttribute('aria-label', 'Explanation for the lecture replay');
  text.maxLength = 1600;
  const toggle = action('tapeToggle', 'Start recording', () => {
    active = !active;
    sync();
    update(latest);
  });
  const save = action('tapeDownload', 'Download lecture', () => saveFile({ lecture: 1, frames }, 'lecture'));
  const add = action('tapeAdd', 'Add explanation', () => {
    if (append({ kind: 'note', code: text.value.trim() })) text.value = '';
  });
  const checkpoint = action('tapeCheck', 'Insert checkpoint', () =>
    append({ kind: 'checkpoint', week: +$('liveWeek').value, version: 1 + (frames.length % 20) }),
  );
  const panel = disclose(
    'Record a lecture · private',
    note(
      'Captures published Code along revisions, line reveals and an automatic practice question at the end of each completed trace, built-in polls after reveal, visual explanation text, slide checkpoints and your added notes. No audio, roster, vote counts, student work or custom rounds. Download before reloading. Finished recordings remain in this tab’s lobby.',
    ),
    group(toggle, save),
    count,
    text,
    group(
      add,
      checkpoint,
      action('tapeReset', 'Discard recording', () => {
        if (confirm('Discard the local recording?')) reset();
      }),
    ),
  );
  panel.hidden = true;
  $('campaignDesk').before(panel);
  function sync() {
    const label = active ? 'Recording' : 'Paused';
    toggle.textContent = active ? 'Pause recording' : frames.length ? 'Resume recording' : 'Start recording';
    count.textContent = label + ' · ' + frames.length + ' / 120 frames';
    save.disabled = !frames.length;
    add.disabled = checkpoint.disabled = !active;
  }
  function append(frame) {
    const raw = JSON.stringify({ lecture: 1, frames: [...frames, frame] });
    try {
      if (new TextEncoder().encode(raw).length > 200000) throw Error();
      frames = readLecture(raw);
      sync();
      return true;
    } catch {
      active = false;
      sync();
      count.textContent += ' · Capture paused. Check the text or download this part and start a new recording.';
      return false;
    }
  }
  function update(s) {
    latest = s;
    if (!s?.host) return;
    panel.hidden = false;
    if (!active) return;
    for (const [tag, frame] of captured(s,frames.findLast(f=>f.kind==='code')?.code))
      if (!seen.has(tag)) {
        if (!append(frame)) return;
        seen.add(tag);
      }
  }
  function reset() {
    active = false;
    frames = [];
    seen.clear();
    text.value = '';
    sync();
  }
  sync();
  return {
    update,
    clear() {
      retain();
      reset();
      latest = null;
      panel.hidden = true;
      panel.open = false;
    },
  };
}
export function playback(panel, {open,week}) {
  const out = status('playbackStatus'),
    card = box();
  let frames, index, passed;
  const input = importer(
    'lectureFile',
    'lecture replay',
    200000,
    (raw) => {
      frames = readLecture(raw);
      index = 0;
      passed = new Set();
      out.textContent = '';
      show();
    },
    out,
  );
  panel.append(
    node('strong', 'Lecture replay', 'rover-title'),
    note(
      'Open a lecturer’s JSON recording. Step through published code and answer each checkpoint to continue. Code is shown as text only.',
    ),
    input,
    out,
    card,
  );
  card.hidden = true;
  function show() {
    card.hidden = false;
    const f = frames[index],
      quiz = ['poll', 'checkpoint'].includes(f.kind);
    const prev = action('lecturePrev', 'Back', () => {
      index--;
      show();
    });
    prev.disabled = index === 0;
    const next = action('lectureNext', index === frames.length - 1 ? 'Finish' : 'Continue', () => {
      if (index + 1 === frames.length) {
        out.textContent = 'Lecture complete · ' + passed.size + ' checkpoints attempted.';
        next.disabled = true;
        return;
      }
      index++;
      show();
    });
    card.replaceChildren(node('strong', 'Part ' + (index + 1) + ' / ' + frames.length));
    if (quiz) {
      const answer = status('lectureResponse'),
        trace = f.kind === 'checkpoint' ? traceCard(f.week, f.version) : null;
      const correct = trace ? trace.answer : f.options[f.key],
        why = trace ? trace.steps.map((row) => row[1]).join(' ') : f.explain;
      const respond = (ok) => {
        passed.add(index);
        answer.textContent = (ok ? 'Correct. ' : 'Expected ' + correct + '. ') + why;
        next.disabled = false;
        if (!answer.querySelector('button')) answer.append(action('lectureRevision',ok?'Try a related challenge':'Revisit this idea',()=>open(ok?'assignment':'beginner',f.week||week)));
      };
      if (trace) {
        const guess = node('input');
        guess.id = 'lectureGuess';
        guess.setAttribute('aria-label', 'Predicted output');
        card.append(
          note('Predict the printed output'),
          codeBlock(trace.code),
          guess,
          action('lectureLock', 'Check answer', () => {
            if (guess.value.trim()) respond(guess.value.trim() === correct);
          }),
        );
      } else
        card.append(
          node('p', f.title),
          group(...f.options.map((v, i) => action('lecturePick' + i, v, () => respond(i === f.key)))),
        );
      next.disabled = !passed.has(index);
      card.append(answer);
    } else if (f.kind === 'note' && /^(Predict line \d+ · |Trace complete|Stopped · )/.test(f.code)){
      const source=frames.slice(0,index).findLast(row=>row.kind==='code');
      if(source)card.append(codeBlock(source.code));
      card.append(codeBlock(f.code));
    } else card.append(f.kind === 'code' ? codeBlock(f.code) : node('p', f.code));
    card.append(group(prev, next));
  }
}
