import { $, node, note, status, group, action, codeBlock, box } from './study-tools.js';
import { Notebook } from './kernel.js';

const fits = text => new TextEncoder().encode(text).length <= 6144;
export function sharedCell(send) {
  const root = $('pairCell');
  const copy = $('pairCopy');
  let pair, stamp, timer, job, editor, output, round, recovering, received;
  const signal = (action, extra = {}) => send({ type: 'duo', action, token: pair?.token, ...extra });
  function discardCopy() {
    copy.replaceChildren();
    copy.hidden = true;
    copy.open = false;
  }
  function keepCopy() {
    if (!pair?.active || !editor?.value) return;
    const text = node('textarea', '', 'rover-notes');
    text.id = 'lastPairCode';
    text.readOnly = true;
    text.rows = 6;
    text.setAttribute('aria-label', 'Last paired code');
    text.value = editor.value;
    copy.replaceChildren(node('summary', 'Pair ended · Your last copy', 'nd-section-title'),
      box(note('Read only on this tab. Copy it before reloading, starting a new pair or leaving class.'), text,
        action('discardPair', 'Discard this copy', discardCopy)));
    copy.hidden = false;
  }
  function clear(keep = false) {
    if (keep) keepCopy();
    else discardCopy();
    clearTimeout(timer);
    job?.abort();
    editor = output = pair = stamp = null;
    root.replaceChildren();
    root.open = false;
    root.hidden = true;
  }
  function transmit() {
    if (pair?.driver && editor && fits(editor.value) && signal('edit', { code: editor.value })) {
      if (output.textContent.startsWith('Sharing')) output.textContent = 'Sent to your partner.';
    }
  }
  function queue() {
    clearTimeout(timer);
    timer = setTimeout(transmit, 900);
  }
  function incoming(event) {
    if (!editor || event.token !== pair?.token) return;
    if (event.recover && !pair.driver && received) {
      clearTimeout(timer);
      timer = setTimeout(() => signal('copy', { code: editor.value }), 700);
      return;
    }
    if (event.sync && pair.driver) return recovering ? signal('recover') : queue();
    if (event.restore && recovering && pair.driver && typeof event.code === 'string') {
      recovering = false;
      editor.value = event.code;
      output.textContent = 'Restored your partner’s copy. Check it before running.';
      return;
    }
    if (Boolean(pair.driver) !== Boolean(event.handover) || typeof event.code !== 'string') return;
    job?.abort();
    received = true;
    recovering = false;
    editor.value = event.code;
    output.textContent = 'Partner updated the cell. Read the code before running.';
  }
  function update(s, task, reconnect) {
    if (!s.me || s.phase !== 'code' || !task) {
      if (!root.hidden) clear(true);
      return;
    }
    const same = round === s.round;
    const next = s.me.duo;
    const signature = s.round + '/' + (next?.token || 'free');
    if (stamp === signature) {
      if (reconnect && pair?.active) {
        if (recovering) signal('recover');
        else if (pair.driver) queue();
        else signal('sync');
      }
      return;
    }
    const previous = same && pair?.active && next?.active ? editor?.value : null;
    if (next?.active) discardCopy();
    else keepCopy();
    recovering = next?.active && next.driver && !pair;
    received = previous != null;
    stamp = signature;
    round = s.round;
    pair = next;
    job?.abort();
    clearTimeout(timer);
    root.hidden = false;
    const label = node('summary', pair?.active ? 'Pair programming · ' + (pair.driver ? 'Driver' : 'Navigator') : 'Pair programming · optional', 'nd-section-title');
    const content = node('div', '', 'nd-section-content rover-stack nd-report-form');
    root.replaceChildren(label, content);
    content.append(note('A separate cell is shared only with your partner for this round. No names or private data. Both can leave. Solo drafts stay private.'));
    if (pair) root.open = true;
    if (!pair) {
      editor = output = null;
      const code = node('input');
      code.id = 'pairCode';
      code.maxLength = 8;
      code.placeholder = 'Partner’s invite';
      code.setAttribute('aria-label', 'Private pairing invite');
      content.append(group(action('offerPair', 'Create a private invite', () => signal('create')), code,
        action('requestPair', 'Request to pair', () => signal('request', { invite: code.value.trim().toUpperCase() }))));
      return;
    }
    if (pair.invite) {
      content.append(node('strong', 'Tell your partner this code · ' + pair.invite, 'rover-choice'));
    } else if (pair.waiting) {
      content.append(node('strong', 'Partner · ' + pair.peer));
      if (pair.driver) content.append(action('acceptPair', 'Accept partner and share a fresh starter', () => signal('accept')));
      else content.append(note('Waiting for your partner to confirm.'));
    } else if (pair.active) {
      editor = node('textarea', '', 'rover-notes');
      editor.id = 'sharedCode';
      editor.spellcheck = false;
      editor.rows = 8;
      editor.setAttribute('aria-label', 'Paired Python cell');
      editor.readOnly = !pair.driver;
      editor.value = previous ?? (pair.driver ? task.starter : '');
      output = status('sharedResult');
      const current = editor;
      const controls = group();
      editor.oninput = () => {
        recovering = false;
        job?.abort();
        clearTimeout(timer);
        output.textContent = fits(editor.value) ? 'Sharing after you pause typing…' : 'Over 6 KB. Shorten the cell to share.';
        if (fits(editor.value)) queue();
      };
      const pass = action('passDriver', 'Give partner the keyboard', () => {
        if (!fits(editor.value)) {
          output.textContent = 'Shorten this draft to 6 KB before passing.';
          return;
        }
        clearTimeout(timer);
        if (signal('pass', { code: editor.value })) editor.readOnly = true;
      });
      if (pair.driver) {
        controls.append(pass);
        if (recovering) {
          output.textContent = 'Requesting the last copy from your partner. Editing the starter cancels recovery.';
          signal('recover');
        } else queue();
      } else signal('sync');
      const preview = codeBlock('');
      const run = action('runShared', 'I reviewed this code · Run locally', async () => {
        if (job || !current.value.trim()) return;
        const instance = new Notebook();
        const controller = job = new AbortController();
        const display = output;
        run.disabled = true;
        display.textContent = 'Preparing a separate Python worker…';
        try {
          const result = await instance.run(task, current.value, controller.signal, () => { display.textContent = 'Running…'; });
          if (controller.signal.aborted) return;
          preview.textContent = result.text;
          display.textContent = result.error || result.checks.filter(Boolean).length + ' / ' + result.checks.length + ' checks passed · Pair practice only';
        } catch (error) {
          if (!controller.signal.aborted) display.textContent = error.message;
        } finally {
          instance.dispose();
          job = null;
          run.disabled = false;
        }
      });
      controls.append(run, action('stopShared', 'Stop', () => { job?.abort(); output.textContent = 'Stopped'; }));
      content.append(box(node('strong', (pair.driver ? 'You drive' : 'You navigate') + ' · Partner ' + pair.peer), node('span', task.goal),
        editor, note('Only run code from someone you trust. A new worker is used for every run. Copy the code before leaving.'),
        controls, output, preview));
    }
    content.append(action('leavePair', 'Leave pair', () => signal('leave')));
  }
  return { update, incoming, clear };
}
