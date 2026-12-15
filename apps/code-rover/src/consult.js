import { $, action, disclose, node, box, group, note, codeBlock, status } from './study-tools.js';
export function studentShare(send) {
  let key,
    tag,
    reply,
    blocked = false,
    misses = [],
    attempt;
  const panel = node('div', '', 'rover-stack');
  $('askSupport').after(panel);
  function clear() {
    key = tag = reply = attempt = null;
    misses = [];
    panel.replaceChildren();
  }
  function update(s, task) {
    const { round, me } = s;
    const next =
      s.phase === 'code' && me?.assigned && me.help && !s.hold
        ? round + '/' + me.assignment + '/' + me.assigned + '/' + me.runs
        : null;
    if (next === key) return;
    key = next;
    panel.replaceChildren();
    tag = reply = null;
    if (!key || !me.assignment) return;
    const tutor = me.assigned;
    tag = { type: 'consult', attempt: me.runs, tutor, assignment: me.assignment };
    const body = disclose('Private help · Tutor ' + tutor);
    panel.append(body);
    reply = status('consultStatus');
    const hide = action('withdrawConsult', 'Withdraw excerpt', () => {
      if (send({ ...tag, withdraw: true })) reply.textContent = 'Requesting removal…';
    });
    if (!misses.length || attempt !== round + '/' + me.runs) {
      body.append(note('Run your solution here first to select a failed check.'), hide, reply);
      return;
    }
    if (blocked)
      body.append(
        note(
          'Python stopped before checking your work. Select the check you were trying to reach. The error message stays on your device.',
        ),
      );
    const input = node('textarea', '', 'rover-notes');
    input.id = 'consultText';
    input.setAttribute('aria-label', 'My redacted code excerpt');
    input.maxLength = 1200;
    const label = node('label'),
      check = node('select'),
      consent = node('input');
    check.id = 'consultCheck';
    check.setAttribute('aria-label', 'Failed check to share');
    check.append(...misses.map((i) => new Option('Check ' + (i + 1) + ' · ' + task.checks[i][0], i)));
    consent.type = 'checkbox';
    consent.id = 'consultConsent';
    label.append(
      consent,
      node('span', ' Send this check number and my excerpt with my rover name to Tutor ' + tutor + ' now.'),
    );
    input.oninput = check.onchange = () => {
      consent.checked = false;
    };
    body.append(
      note(
        'Paste only your own code. Remove names, IDs and secrets. The room does not save the excerpt. It disappears from the tutor view after two minutes or on resolution. A tutor could copy it.',
      ),
      input,
      check,
      label,
      group(
        action('sendConsult', 'Share once', () => {
          if (!input.value.trim() || !consent.checked || new TextEncoder().encode(input.value).length > 1200) {
            reply.textContent = 'Review up to 1,200 bytes of code and tick consent.';
            return;
          }
          const payload = { ...tag, check: +check.value, code: input.value, consent: true };
          if (send(payload)) {
            reply.textContent = 'Sending once…';
            consent.checked = false;
          }
        }),
        hide,
      ),
      reply,
    );
  }
  return {
    update,
    clear,
    report(round, runs, checks, interrupted) {
      blocked = interrupted;
      attempt = round + '/' + runs;
      misses = checks.flatMap((ok, i) => (ok ? [] : [i]));
      key = undefined;
    },
    ack(m) {
      if (m.assignment === tag?.assignment && reply) reply.textContent = m.text;
    },
  };
}
export function tutorExcerpts(root) {
  let state;
  const items = new Map();
  function drop(id) {
    const item = items.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    item.row.remove();
    items.delete(id);
  }
  function allowed(id) {
    return (
      state?.phase === 'code' &&
      !state.paused &&
      state.requests.find((r) => r.id === id && r.assigned === state.tutor)
    );
  }
  return {
    update(s) {
      state = s;
      for (const [id, item] of items) if (!allowed(id) || s.round !== item.round) drop(id);
    },
    receive({ id, code, round, check }) {
      drop(id);
      const person = allowed(id);
      if (!person || round !== state.round || !code) return;
      const row = box(
        node('strong', person.name + ' · check ' + (check + 1) + ' · private'),
        codeBlock(code),
        note('Review as text. Do not copy or execute. Expires in two minutes.'),
        action('hideConsult' + id, 'Dismiss excerpt', () => drop(id)),
      );
      row.dataset.consult = id;
      root.append(row);
      items.set(id, { row, round, timer: setTimeout(() => drop(id), 120000) });
    },
  };
}
