import { brief, structures } from './field-briefs.js';
import { traceCard } from './study-bank.js';
import { node, box, action, group, note, field, codeBlock, disclose, status } from './study-tools.js';
import { ballot, pollNotice, voteButtons } from './ballot.js';
import { settlement, chapterLine, guidedCard } from './weekly.js';
import { isSnippet } from './campus.js';

export function summaryLine(e) {
  if (e.kind === 'battle') return e.pairs + ' pairs · ' + e.finished + ' finished';
  if (e.kind === 'labEscape')
    return e.entries + ' locks · ' + e.escaped + (e.escaped === 1 ? ' team out' : ' teams out');
  return e.entries + ' submitted · ' + (e.stage === 2 ? 'Second vote' : 'First vote');
}
function clockText(ms) {
  let seconds = Math.max(0, Math.ceil(ms / 1000));
  return seconds
    ? Math.floor(seconds / 60) + 'm ' + String(seconds % 60).padStart(2, '0') + 's'
    : 'Time up · the lecturer can reveal the results.';
}
export function campusBoard(e) {
  const panel = box(node('strong', structures[e.week - 1]), note(chapterLine(e.week)));
  if (e.kind === 'lecture') {
    const q = e.card;
    panel.append(
      node(
        'strong',
        e.stage === 1 ? 'Explain and experiment' : e.stage === 2 ? 'Try a new input' : 'Predict before running',
      ),
      codeBlock(q.code),
      ...(e.tally
        ? [ballot(q.options, e.tally, null, null, null, 'lectureResult'),
          node('strong', 'Correct answer · ' + 'ABC'[q.key] + ' · ' + q.options[q.key])]
        : q.options.map((v, i) => note('ABC'[i] + ' · ' + v))),
    );
    if (q.why) panel.append(note(q.why));
    if (e.stage === 1) panel.append(codeBlock(traceCard(e.week, 5 + e.version).code));
  } else if (e.kind === 'labEscape') {
    panel.append(note('Take turns entering the three codes. Each solver earns a district contribution.'));
    if (!e.closed) {
      const timer = node('strong', clockText(e.deadline - Date.now()));
      timer.dataset.escapeClock = '';
      timer.dataset.until = String(e.deadline);
      const tick = setInterval(() => {
        if (!timer.isConnected) return clearInterval(tick);
        timer.textContent = clockText(+timer.dataset.until - Date.now());
      }, 1000);
      panel.append(timer);
    }
  } else {
    const t = brief(e.week);
    panel.append(
      note('First correct set of results wins each pair. Compare approaches once both finish.'),
      note(t.goal),
      codeBlock(t.prefix + t.tests),
    );
  }
  if (e.closed) {
    panel.append(
      settlement(e.levels, e.week),
      disclose(
        'Shared city · all districts',
        ...e.levels.map((v, i) => note('W' + (i + 1) + ' · ' + structures[i] + ' · ' + v + '%')),
      ),
    );
  }
  return panel;
}
export function recordCampus(player, e, me, expires) {
  if (!player || !me || (!me.built && !me.before && !me.after)) return;
  if(e.kind==='spaceport'){
    // In the finale, one seat can recover several earlier weeks. The seat
    // mask is authoritative even when a reconnect skips intermediate patches.
    let awarded=false;
    for(let i=0;i<14;i++)if(me.repairs&(1<<i)){
      const district=player.data['district-'+(i+1)]??={};
      if(!district.solved){district.solved=true;awarded=true}
    }
    if(awarded)player.save();
    return;
  }
  const row = (player.data['district-' + e.week] ??= {});
  let changed = false;
  if (me.built && !row.solved) {
    row.solved = true;
    changed = true;
  }
  if (e.kind === 'lecture' && (e.closed || e.stage === 1)) {
    const entry = [expires, e.id, e.version, me.before || 0, me.after || 0];
    if (row.lecture?.join() !== entry.join()) {
      row.lecture = entry;
      changed = true;
    }
  }
  if (changed) player.save();
}
export function radar(panel, e, r, launch) {
  const total = r.counts.reduce((a, b) => a + b, 0);
  const common = r.counts[r.trap] / total >= 0.3;
  const need = r.counts[r.key] / total < 0.7;
  const repair = traceCard(e.week, common ? 15 : need ? 11 : 19);
  panel.append(
    node('strong', 'Misconception radar · private'),
    note(r.idea + ' · ' + total + ' votes · ' + r.counts.map((n, i) => 'ABC'[i] + ' ' + n).join(' / ')),
    note(
      common
        ? 'Possible misconception · ' + r.counts[r.trap] + ' chose ' + e.card.options[r.trap] + '. ' + r.why
        : need
        ? 'Mixed predictions. Ask students to explain their steps.'
        : 'Try a different representation.',
    ),
    note(r.activity),
    node(
      'strong',
      'Suggested practice · ' + (common ? 'worked trace' : need ? 'guided prediction' : 'extension'),
    ),
    codeBlock(repair.code),
    note('Expected · ' + repair.answer),
    action('teachRadar', 'Launch this example in Code along', () => {
      if (e.closed || window.confirm('Move on from this poll and open a new example?'))
        launch('demo', e.week, undefined, { example: repair.version });
    }),
  );
}
function battlePanel({ e, workspace, area, submit, run, contribute, output }) {
  const t = brief(e.week),
    pin = node('input'),
    invite = box(),
    editor = box(),
    comparison = box();
  const code = area('campaignPython', 'My battle solution');
  code.value = t.starter;
  const share = node('input');
  share.type = 'checkbox';
  const label = node('label', 'Share this solution with my opponent after we both finish', 'nd-check');
  label.prepend(share);
  pin.type = 'text';
  pin.id = 'battlePin';
  pin.inputMode = 'numeric';
  pin.maxLength = 6;
  pin.setAttribute('aria-label', 'Opponent’s six-digit invitation');
  const buttons = group(
    action('inviteBattle', 'Challenge a classmate', () => contribute({ move: 'invite' })),
    pin,
    action('joinBattle', 'Accept challenge', () => {
      if (!/^[1-9]\d{5}$/.test(pin.value)) {
        output.textContent = 'Enter six digits supplied by your opponent.';
        return;
      }
      contribute({ move: 'join', pin: +pin.value });
    }),
  );
  let match;
  const withdraw = action('withdrawBattle', 'Leave this challenge', () => {
    if (
      match &&
      window.confirm(
        'End this pairing and discard any pending comparison? You can challenge another classmate.',
      )
    )
      contribute({ move: 'withdraw', match });
  });
  let strategy = 0,
    verified;
  const test = action('runBattle', 'Test my function', async () => {
    submit.disabled = true;
    test.disabled = true;
    verified = null;
    const source = code.value,
      current = match;
    const mutationTest =
      e.week === 5 ? '\nprint("Input intact" if inputs == [' + t.args + '] else "Input changed")' : '';
    const result = await run(t.prefix + source + t.runner + mutationTest, output);
    test.disabled = false;
    if (!result || current !== match || !code.isConnected || source !== code.value) return;
    if (
      result.samples?.length !== 4 ||
      result.samples.some((v, i) => Math.abs(v - t.answers[i]) > 1e-7) ||
      (e.week === 5 && result.samples.length === 4 && !result.text.trim().endsWith('Input intact'))
    ) {
      output.textContent += ' · Revisit the example or boundary cases.';
      return;
    }
    verified = { source, values: result.samples };
    output.textContent += ' · Ready to compete.';
    submit.disabled = false;
  });
  code.addEventListener('input', () => {
    verified = null;
    submit.disabled = true;
    share.checked = false;
    output.textContent = '';
  });
  submit.disabled = true;
  submit.textContent = 'Submit my results';
  submit.onclick = () => {
    if (!verified || verified.source !== code.value) return;
    if (share.checked && !isSnippet(code.value)) {
      output.textContent = 'Share up to 260 plain ASCII characters or uncheck sharing.';
      return;
    }
    contribute({
      move: 'submit',
      match,
      values: verified.values,
      strategy,
      share: share.checked,
      ...(share.checked ? { consent: true, code: code.value } : {}),
    });
  };
  editor.append(
    note('Define solve(x). Test on all four inputs. Results are practice only.'),
    code,
    field(
      'battleMethod',
      'My approach',
      [
        [0, 'Direct expression'],
        [1, 'Step by step'],
      ],
      0,
      (i) => (strategy = +i),
    ),
    label,
    note(
      'If selected, plain text goes to the room until the activity closes. Only your opponent receives it. Remove private information.',
    ),
    group(test, submit),
  );
  editor.hidden = true;
  workspace.append(buttons, invite, editor, output, comparison, withdraw);
  let stamp = '';
  return {
    update(latest, c) {
      const key = [c.match, c.pin, c.ready, c.sent, c.won].join('/');
      if (key === stamp) return;
      stamp = key;
      if (match !== c.match) {
        output.textContent =
          match && !c.match
            ? 'Pairing ended. Your draft is still here. Challenge a classmate to try again.'
            : '';
        match = c.match;
        verified = null;
        submit.disabled = true;
        share.checked = false;
        comparison.replaceChildren();
        pin.value = '';
      }
      withdraw.hidden = !match || !!c.other;
      buttons.hidden = !!(c.pin || c.ready);
      invite.hidden = !c.pin;
      if (c.pin) invite.textContent = 'Give this private invitation to your opponent · ' + c.pin;
      editor.hidden = !c.ready || !!c.sent;
      if (c.pin || c.ready) output.textContent = '';
      if (!c.sent) return;
      if (!c.other) {
        comparison.replaceChildren(note('Results accepted. Waiting for your opponent.'));
        return;
      }
      const grid = node('div', '', 'rover-grid');
      for (const [title, result] of [
        ['My solution', c.mine],
        ['Opponent', c.other],
      ]) {
        grid.append(
          box(
            node('strong', title + ' · ' + (result.strategy ? 'Step by step' : 'Direct expression')),
            result.text ? codeBlock(result.text) : note('Code kept private.'),
          ),
        );
      }
      comparison.replaceChildren(
        node('strong', c.won ? '🏆 You submitted first.' : 'Your opponent submitted first.'),
        grid,
        note('Discuss which approach makes the boundary clearer. Shared text is never run.'),
        disclose('Compare with two worked approaches', ...t.solutions.map(codeBlock)),
      );
    },
  };
}
function escapePanel({ e, workspace, contribute, output, submit }) {
  const card = box(),
    answer = node('input'),
    timer = note(''),
    body = box();
  answer.id = 'escapeGuess';
  answer.setAttribute('aria-label', 'Door code');
  answer.type = 'number';
  const formulas = ['A + B + C', 'previous + 2*A + B - C', 'previous + max(A,B,C) - min(A,B,C)'];
  let data,
    signature = '',
    offset = 0,
    latest = e;
  const hint = action('backupClues', 'Request missing clues', () =>
    contribute({ move: 'assist', lock: data.lock }),
  );
  submit.textContent = 'Unlock door';
  submit.onclick = () => {
    if (!Number.isSafeInteger(answer.valueAsNumber)) {
      output.textContent = 'Enter a whole number.';
      return;
    }
    contribute({ move: 'unlock', lock: data.lock, answer: answer.valueAsNumber });
  };
  body.append(card, group(answer, submit), timer, hint);
  workspace.append(body, output);
  function tick() {
    if (!data) return;
    const now = Date.now() + offset,
      expired = latest.deadline <= now;
    const wait = Math.ceil((data.assistAt - now) / 1000);
    const done = data.lock === 3;
    answer.disabled = submit.disabled = expired || done || (data.last && !data.assisted);
    hint.disabled = wait > 0 || expired;
    hint.hidden = data.assisted || done || expired;
    timer.textContent = expired
      ? 'Time up.'
      : done
      ? 'All locks open!'
      : data.assisted
      ? 'Backup clues released.'
      : wait > 0
      ? 'Backup available in ' + wait + ' s.'
      : 'Missing a teammate? Request the remaining clues.';
  }
  const clock = setInterval(tick, 1000);
  return {
    dispose: () => clearInterval(clock),
    update(next, c, state) {
      if (c.lock === undefined) return;
      if (latest.deadline !== next.deadline || !data) offset = state.now - Date.now();
      latest = next;
      data = c;
      tick();
      const stamp = [c.lock, c.assisted].join('/');
      if (signature === stamp) return;
      signature = stamp;
      answer.value = '';
      output.textContent = '';
      card.replaceChildren(
        node('strong', 'Team ' + c.team + ' · role ' + 'ABC'[c.role] + ' · ' + c.lock + ' / 3 locks'),
      );
      if (c.lock === 3) return;
      card.append(
        note('Find teammates with the same team number. Share the printed values.'),
        codeBlock(
          'Door ' + (c.lock + 1) + ' · ' + formulas[c.lock] + (c.lock ? '\nprevious = ' + c.carry : ''),
        ),
        ...c.clues.map((version, i) =>
          version
            ? box(node('strong', 'Clue ' + 'ABC'[i]), codeBlock(traceCard(e.week, version).code))
            : note('Ask player ' + 'ABC'[i] + ' for their value.'),
        ),
      );
      if (c.last && !c.assisted) card.append(note('Pass the next lock to a teammate or wait for backup.'));
    },
  };
}
export function campusEntry(ctx) {
  const { e, workspace, output, submit, host, contribute, run } = ctx;
  if (e.kind === 'lecture' && e.stage === 1) {
    workspace.append(guidedCard(e.week, 5 + e.version, run));
  } else if (!host) {
    if (e.kind === 'battle') return battlePanel(ctx);
    if (e.kind === 'labEscape') return escapePanel(ctx);
    const message = status('lectureReceipt');
    const buttons = voteButtons(e.card.options, 'lectureVote', pick => contribute({ pick }), message);
    workspace.append(box(node('strong', 'Predict the output'), buttons, message, note(pollNotice)));
    return { update: (_, c) => {
      const value = e.stage ? c.after : c.before;
      buttons.confirmVote(value ? value - 1 : null);
    } };
  }
  return {};
}
