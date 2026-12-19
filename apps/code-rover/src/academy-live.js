import { action, box, codeBlock, node, note, group, field, disclose } from './study-tools.js';
import { blueprint, contract, correct, incident, systems, flightPlan, capacity } from './academy-data.js';
import { freshWorld } from './outpost.js';
import { careerField } from './academy.js';
import { vista } from './academy-art.js';

const crews = ['Aurora', 'Comet', 'Pulsar', 'Eclipse'];
export function academyLine(e) {
  if (e.kind === 'makers') return e.entries + (e.stage ? ' solved' : ' awaiting review');
  if (e.kind === 'spaceport')
    return e.modules.filter(Boolean).length + '/14 systems · ' + e.entries + ' contributions';
  return (
    'Shift ' +
    (e.stage + 1) +
    '/3 · ' +
    e.entries +
    ' repairs · ' +
    crews.map((s, i) => s + ' ' + e.repairs[i] + '/' + e.targets[i]).join(' / ')
  );
}
function launchSite(levels) {
  const site = freshWorld();
  // One construction site for each module. Stack height reflects capacity.
  const plots = [8, 12, 17, 0, 16, 6, 18, 22, 29, 24, 25, 26, 31, 33];
  levels.forEach((value, i) => {
    if (value) site[4 + plots[i]] = 1 + (i % 3) + 3 * Math.floor((value - 1) / 3);
  });
  return site;
}
export function academyBoard(e) {
  const root = box();
  if (e.kind === 'makers') {
    if (!e.stage)
      root.append(
        note(
          e.closed
            ? 'Workshop closed.'
            : 'Open All activities and choose Student challenge creator to test a two-step puzzle. Your lecturer can publish one for the room.',
        ),
      );
    else {
      const t = blueprint(e);
      root.append(
        node('strong', 'Class design · solve(x)'),
        note(t.goal),
        codeBlock('inputs = ' + JSON.stringify(t.inputs)),
      );
      if (e.closed) root.append(codeBlock(t.solution), note('Expected · ' + t.answer.join(', ')));
    }
  } else if (e.kind === 'spaceport') {
    const { missing, range } = flightPlan(e.modules);
    const caption = e.launched
      ? 'Lift-off! All 14 systems online · ' + range + ' km'
      : missing.length
      ? 'Needed · weeks ' + missing.join(', ')
      : 'All systems ready · ' + range + ' km';
    root.append(
      node('strong', caption),
      note(
        e.week === 14
          ? 'Repair any missing week. The lecturer launches once every module works.'
          : 'Install ' +
              systems[e.week - 1] +
              ' for the final flight. Highest capacity per module counts across sessions.',
      ),
      vista([launchSite(e.modules)], e.modules, caption, e.launched).panel,
      disclose(
        'Flight manifest',
        ...systems.map((s, i) => note('W' + (i + 1) + ' · ' + s + ' · ' + (e.modules[i] || 'offline'))),
      ),
    );
  } else {
    const phase = incident(e.stage, 0, e.seed, 0);
    root.append(
      node('strong', phase.site),
      note(
        'Each online crew needs half its starting seats, rounded up. Missing repairs raise the next load for the entire class and add extra damage for that crew.',
      ),
      ...crews.map((s, i) => {
        const bar = node('progress');
        bar.max = e.targets[i] || 1;
        bar.value = Math.min(bar.max, e.repairs[i]);
        bar.setAttribute('aria-label', s + ' repairs');
        return group(note(s), bar, note(e.repairs[i] + ' / ' + e.targets[i] + ' · damage ' + e.damage[i]));
      }),
    );
    if (e.history.length) root.append(note('Missed targets by shift · ' + e.history.join(' → ')));
    if (e.closed)
      root.append(
        node(
          'strong',
          e.history.some(Boolean)
            ? 'Shelter running on reserves · retry to restore all services.'
            : 'All three systems restored!',
        ),
      );
  }
  return root;
}
export function designDesk(desk, e, rows, send) {
  desk.append(
    node('strong', 'Student designs · private'),
    note('Publish one tested brief. All other offers clear. No student code is included.'),
  );
  for (const { parts, n } of rows) {
    const t = blueprint({ parts });
    const choose = (accept) => send({ type: 'curate', step: e.id, stage: e.stage, n, accept });
    desk.append(
      box(
        node('strong', 'Design ' + n),
        note(t.goal),
        note(t.inputs.join(', ') + ' → ' + t.answer.join(', ')),
        group(
          action('publishDesign' + n, 'Publish to class', () => choose(true)),
          action('declineDesign' + n, 'Decline', () => choose(false)),
        ),
      ),
    );
  }
}
function offer({ e, player, workspace, output, contribute, openPractice }) {
  const consent = node('input');
  consent.type = 'checkbox';
  consent.id = 'offerConsent';
  const label = node(
    'label',
    'Let my lecturer review and publish this design. Classmates may save the numbers and operations for practice.',
  );
  label.prepend(consent);
  const preview = note(''),
    state = note('');
  const get = () => player.data['maker-' + e.week];
  const send = action('offerDesign', 'Offer my tested design', () => {
    const row = get(),
      t = blueprint(row);
    if (!row?.tested || !t || !consent.checked || t.parts.join() !== last) return;
    contribute({ parts: t.parts, values: t.answer, consent: true });
    consent.checked = false;
    send.disabled = true;
  });
  workspace.append(note('If published, classmates can keep the five design settings for practice. Your code stays on this device.'));
  const remove = action('withdrawDesign', 'Withdraw offer', () => contribute({ move: 'withdraw' }));
  let last,
    latest = e,
    me = {};
  function refresh() {
    const row = get(),
      t = blueprint(row);
    if (last !== row?.parts?.join()) {
      consent.checked = false;
      last = row?.parts?.join();
    }
    preview.textContent =
      row?.tested && t ? t.goal : 'Create and test your design first. Return to class when ready.';
    send.disabled = !row?.tested || !t || !consent.checked || me.sent || latest.entries >= 12 || me.tries >= 5;
    remove.hidden = !me.sent;
    label.hidden = !!me.sent;
    state.textContent = me.sent
      ? 'Awaiting lecturer approval.'
      : me.tries >= 5
      ? 'Five offers used.'
      : latest.entries >= 12
      ? 'Queue full. Wait for a review.'
      : me.tries
      ? 'No pending offer. You may try again.'
      : 'One pending offer each · 12 slots · five offers per activity.';
  }
  consent.onchange = refresh;
  workspace.append(
    box(
      action('openCreator', 'Open challenge creator', () => openPractice('creator', e.week)),
      preview,
      label,
      group(send, remove),
      state,
      output,
    ),
  );
  return {
    update: (current, c) => {
      latest = current;
      me = c || {};
      refresh();
      if (c?.sent) output.textContent = 'Offer received.';
      else if (c?.tries && ['Offer received.', 'Waiting for confirmation…'].includes(output.textContent))
        output.textContent = 'No offer pending.';
    },
    refresh,
  };
}
export function academyEntry(args) {
  const { e, host, player, me, workspace, area, output, run, submit, contribute, stop } = args;
  if (host) {
    if (e.kind === 'makers' && !e.stage)
      workspace.append(
        note('Open the private dashboard. Publish one design or decline pending offers before closing.'),
      );
    return {};
  }
  if (e.kind === 'makers' && !e.stage) return offer(args);
  const flight = e.kind === 'spaceport';
  const cell = area('campaignPython', 'Live solution');
  const picker = group(),
    brief = note(''),
    progress = note(''),
    tests = codeBlock('');
  let w = e.week,
    d = player.data['academy-1']?.path || 0,
    t,
    verified,
    latest = me.cadet || {};
  const crew = (me.id - 1) % 4;
  if (flight && e.week === 14) {
    const missing = flightPlan(e.modules).missing;
    w = missing[(me.id - 1) % missing.length] || 14;
  }
  const selected = () => (flight ? !!(latest.repairs & (1 << (w - 1))) : !!latest.sent);
  const draft = () => player.data['job' + d + '-' + w];
  function update() {
    submit.disabled = selected() || !verified;
    progress.textContent = selected()
      ? '✓ Recorded · ' + t.site
      : flight
      ? 'Install ' + systems[w - 1] + ' · verify four readings.'
      : e.kind === 'disaster'
      ? crews[crew] + ' · ' + t.site
      : 'Test all four inputs.';
    if (selected() && output.textContent === 'Waiting for confirmation…') output.textContent = 'Accepted.';
  }
  function load() {
    t = flight
      ? contract(w, d)
      : e.kind === 'makers'
      ? blueprint(e)
      : incident(e.stage, crew, e.seed, e.damage[crew]);
    brief.textContent = t.goal;
    tests.textContent = 'inputs = ' + JSON.stringify(t.inputs);
    cell.value = flight && draft()?.code != null ? draft().code : t.starter;
    cell.maxLength = Math.max(6000, cell.value.length);
    cell.dataset.module = w + '/' + d;
    verified = null;
    output.textContent = '';
    update();
  }
  function change(week, path) {
    w = week;
    d = path;
    load();
  }
  if (flight) {
    if (e.week === 14)
      picker.append(
        field(
          'flightSystem',
          'Module',
          systems.map((s, i) => [i + 1, 'W' + (i + 1) + ' · ' + s]),
          w,
          (v) => change(+v, d),
        ),
      );
    picker.append(careerField('livePath', d, (v) => change(w, v)));
  }
  cell.oninput = () => {
    verified = null;
    update();
    if (flight) {
      const row = (player.data['job' + d + '-' + w] ??= {});
      row.code = cell.value;
      player.save();
    }
  };
  const test = action('testAcademy', 'Test Python', async () => {
    const code = cell.value,
      task = t;
    verified = null;
    update();
    const r = await run(code + task.runner, output);
    if (!r || !cell.isConnected || task !== t || code !== cell.value) return;
    if (!correct(r.samples, t.answer)) {
      const i = t.answer.findIndex((v, i) => r.samples?.[i] !== v);
      output.textContent =
        i < 0
          ? 'Return four results.'
          : 'Try input ' + JSON.stringify(t.inputs[i]) + '. Expected ' + t.answer[i] + '.';
      return;
    }
    output.textContent = 'Four checks passed · submit to the class.';
    verified = r.samples;
    if (flight) {
      const row = (player.data['job' + d + '-' + w] ??= {});
      Object.assign(row, { code, labCode: code, capacity: capacity(verified), solved: true });
      player.save();
      args.awards?.();
    }
    update();
  });
  submit.onclick = () => {
    if (verified && !selected())
      contribute({ values: verified, ...(flight ? { system: w - 1, path: d } : {}) });
  };
  workspace.append(
    box(picker, progress, brief, tests, cell, group(test, action('stopAcademy', 'Stop', stop), submit), output),
  );
  load();
  return {
    update: (_, c) => {
      latest = c || {};
      update();
    },
  };
}
