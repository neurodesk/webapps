import { node, box, note, codeBlock } from './study-tools.js';

export function changeList(before, after) {
  const out = [];
  for (const key of ['names', 'local']) {
    const previous = new Map(before?.[key] || []);
    const next = new Map(after[key] || []);
    for (const name of new Set([...previous.keys(), ...next.keys()])) {
      const a = previous.get(name),
        b = next.get(name);
      if (a !== b)
        out.push(
          (key === 'local' ? 'Local ' : 'Global ') +
            name +
            ' · ' +
            (a ?? 'unbound') +
            ' → ' +
            (b ?? 'out of scope'),
        );
    }
  }
  return out;
}

export function magnify(frames, j) {
  const f = frames[j],
    prior = frames[j - 1];
  const visits = frames
    .slice(0, j + 1)
    .filter((v) => v.line === f.line && v.event === 'line' && v.stack.join() === f.stack.join()).length;
  const changes = changeList(prior, f);
  const p = box(
    node('strong', f.event === 'line' ? 'Line ' + f.line + ' · visit ' + visits : 'Frame · ' + f.event),
  );
  p.id = 'executionDetail';
  if (f.detail) p.append(note((f.event === 'return' ? 'Return value · ' : '') + f.detail));
  p.append(note('Changes since the previous snapshot'), ...changes.map((s) => codeBlock(s)));
  if (!changes.length) p.append(note('No displayed value changed.'));
  for (const [name, ln, values] of f.calls || []) {
    p.append(
      node('strong', name + ' · line ' + ln),
      note(values.map(([key, v]) => key + ' = ' + v).join(' · ') || 'No local values yet'),
    );
  }
  for (const [name, shape, strides, buffer, values] of f.arrays || []) {
    p.append(
      node('strong', name + ' · shape ' + shape + ' · buffer ' + (buffer || 'unlabelled')),
      note('Byte strides ' + strides + '. Matching buffers can share data. A copy has separate storage.'),
      codeBlock(values.map(([index, value]) => index + ' = ' + value).join('\n') || 'Empty array'),
    );
  }
  return p;
}

export function nextFrame(events, j, change) {
  for (let n = j + 1; n < events.length; n++) {
    if (
      change ? changeList(events[n - 1], events[n]).length : events[n].stack.length <= events[j].stack.length
    )
      return n;
  }
  return events.length - 1;
}
