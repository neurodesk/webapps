import {departure} from './hangar.js';
import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import {
  cityGoal,
  crewNames,
  crewIndex,
  task,
  golf,
  golfResult,
  multiplier,
  navigator,
  pair,
  names,
  bits,
  metrics,
  galleryLimit,
  visibleExcerpt,
  pulseLabels,
} from './fleet.js';
import { relayStations } from './relay.js';
import { palette } from './voyage-art.js';
import { explain } from './recall.js';
import { topic } from './study-bank.js';

// An orthographic view of the four buildings on each student district.
// Floors stay proportional on a log scale so even large rooms fit on the projector.
function settlement(lots) {
  const totals = names.map((_, i) => lots.reduce((n, lot) => n + lot[i], 0));
  const caption = names.map((n, i) => n + ' ' + totals[i]).join(' · ');
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 800;
  canvas.height = 400;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', caption);
  const c = canvas.getContext('2d');
  const [night, ground, frost, light, gold, mint, rust, blue] = palette;
  const fill = (points, colour, alpha = 1) => {
    c.beginPath();
    for (const [x, y] of points) c.lineTo(x, y);
    c.closePath();
    c.globalAlpha = alpha;
    c.fillStyle = colour;
    c.fill();
    c.globalAlpha = 1;
  };
  const sky = c.createLinearGradient(0, 0, 0, 400);
  sky.addColorStop(0, night);
  sky.addColorStop(1, ground);
  c.fillStyle = sky;
  c.fillRect(0, 0, 800, 400);
  c.fillStyle = frost;
  for (let i = 1; i < 122; i++) c.fillRect((i * 97) % 800, (i * i * 13) % 280, 1 + (i % 2), 1);
  c.fillStyle = gold;
  c.beginPath();
  c.arc(693, 68, 35, 0, Math.PI * 2);
  c.fill();
  for (let k = 0; k < 2; k++)
    for (let i = 0; i < 11; i++) {
      const x = i * 83,
        y = 148 + k * 56;
      fill(
        [
          [x - 93, y + 38],
          [x, y - ((i * 39) % 53)],
          [x + 132, y + 41],
          [x + 132, 400],
          [x - 93, 400],
        ],
        k ? ground : blue,
        0.55,
      );
    }
  const project = (x, z, h) => [400 + (x - z) * 75, 128 + (x + z) * 32 - h];
  const diamond = (x, z, w, h) =>
    [
      [x, z],
      [x + w, z],
      [x + w, z + w],
      [x, z + w],
    ].map(([a, b]) => project(a, b, h));
  for (let d = 0; d <= 6; d++)
    for (let x = 0; x < 4; x++) {
      const z = d - x;
      if (z < 0 || z > 3) continue;
      const lot = lots[x * 4 + z];
      fill(diamond(x, z, 1, 0), night);
      fill(diamond(x + 0.027, z + 0.027, 0.945, 0), rust, 0.72);
      fill(diamond(x + 0.061, z + 0.061, 0.88, 0), ground, 0.72);
      for (const i of [0, 1, 2, 3]) {
        const a = x + 0.095 + (i % 2) * 0.45,
          b = z + 0.095 + Math.floor(i / 2) * 0.45;
        const h = lot[i] ? Math.min(105, 9 + Math.log2(lot[i] + 1) * 9) : 0;
        const face = diamond(a, b, 0.35, h),
          floor = diamond(a, b, 0.35, 0);
        const colour = [light, mint, gold, frost][i];
        fill([face[1], face[2], floor[2], floor[1]], blue);
        fill([face[2], face[3], floor[3], floor[2]], night);
        fill(face, lot[i] ? colour : ground);
        for (let j = 5; j < h - 1; j += 7) {
          c.fillStyle = colour;
          for (let k = 0; k < 3; k++) c.fillRect(face[3][0] + 4 + k * 7, face[3][1] + j + 3 * k, 4, 3);
        }
      }
    }
  return box(canvas, note(caption + ' · Total floors. The skyline uses a logarithmic height scale.'));
}
// The arc connects all fourteen repair stations, with Earth at the far end.
function rescueMap(mask) {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 840;
  canvas.height = 224;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute(
    'aria-label',
    bits(mask) +
      ' of 14 repaired. ' +
      relayStations.map((n, i) => n + (mask & (1 << i) ? ' online' : ' waiting')).join(', '),
  );
  const c = canvas.getContext('2d');
  const [navy, slate, ice, cream, gold, mint, red, blue] = palette;
  function disc(x, y, r, fill) {
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fillStyle = fill;
    c.fill();
  }
  const gradient = c.createLinearGradient(0, 0, 840, 100);
  gradient.addColorStop(0, slate);
  gradient.addColorStop(0.48, navy);
  gradient.addColorStop(1, slate);
  c.fillStyle = gradient;
  c.fillRect(0, 0, 840, 224);
  for (let i = 0; i < 210; i++) disc((i * 139) % 840, (i * i * 53) % 223, i % 4 ? 0.8 : 1.4, ice);
  disc(24, 213, 74, red);
  disc(35, 193, 13, gold);
  disc(55, 218, 18, gold);
  disc(807, 210, 79, blue);
  disc(803, 210, 73, ice);
  disc(808, 193, 41, mint);
  disc(767, 212, 16, mint);
  c.lineWidth = 3;
  c.strokeStyle = ice;
  c.setLineDash([6, 8]);
  c.beginPath();
  const path = Array.from({ length: 14 }, (_, i) => [
    95 + 50 * i,
    142 - Math.round(86 * Math.sin((i / 13) * Math.PI)),
  ]);
  for (const [x, y] of path) c.lineTo(x, y);
  c.stroke();
  c.setLineDash([]);
  c.textAlign = 'center';
  c.font = 'bold 17px monospace';
  path.forEach(([x, y], i) => {
    const repaired = mask & (1 << i);
    disc(x, y, 20, repaired ? mint : ice);
    disc(x, y, 18, repaired ? mint : navy);
    c.fillStyle = repaired ? navy : cream;
    c.fillText(String(i + 1), x, y + 6);
    if (repaired) {
      c.fillStyle = mint;
      c.fillText('✓', x, y - 25);
    }
  });
  c.fillStyle = mask === 16383 ? mint : gold;
  c.font = 'bold 22px monospace';
  c.fillText(mask === 16383 ? 'CREW RECOVERED' : 'SIGNAL  ' + bits(mask) + ' / 14', 420, 153);
  c.fillStyle = slate;
  c.fillRect(270, 176, 300, 7);
  c.fillStyle = mint;
  c.fillRect(270, 176, (300 * bits(mask)) / 14, 7);
  return canvas;
}
export function fleetBoard(e) {
  const title = (s) => node('strong', s);
  const body = box();
  switch (e.kind) {
    case 'signal':
      body.append(
        title('Radio link ' + (e.stage + 1) + ' / 2 · ' + e.links + ' transmissions decoded'),
        note(
          'Find the person with your channel number. The navigator reads five numbers aloud. The pilot uses Python to multiply each reading by ' +
            multiplier(e) +
            ' and subtract one. Swap roles at the next signal.',
        ),
      );
      break;
    case 'orbit': {
      const q = task(e);
      body.append(
        title('Wave ' + (e.stage + 1) + ' / 3 · Every crew stays in play'),
        note('One point for each successful repair. Try again as often as needed. New inputs every wave.'),
        node('p', q.goal),
        codeBlock(q.prefix),
      );
      if (e.closed)
        body.append(
          ...e.scores
            .map((n, i) => [n, i])
            .sort((a, b) => b[0] - a[0])
            .map(([n, i]) => title(crewNames[i] + ' · ' + n + ' points')),
        );
      break;
    }
    case 'blocks':
      body.append(
        title('Aurora · 16 districts'),
        settlement(e.blocks),
        note(
          'Spend exactly ' +
            cityGoal(e).cap +
            ' floors per build. Return four whole heights from 1 to 8 in this order · ' +
            names.join(', ') +
            '. Solar must be at least as tall as habitat. All builds stack in the shared city.',
        ),
      );
      break;
    case 'rescue':
      body.append(
        title(
          e.systems === 16383
            ? 'All 14 systems online · Welcome home!'
            : 'Bring the crew home · ' + bits(e.systems) + ' / 14 systems',
        ),
        note(
          'Use Python to repair any station. The room needs one valid repair per week. If a teammate finishes first, you can still practise.',
        ),
        e.closed ? departure(e.systems,e.backups||0) : rescueMap(e.systems),
        disclose(
          'Check station status',
          ...relayStations.map((name, i) =>
            node('span', (e.systems & (1 << i) ? '✓ Online' : e.closed ? e.backups&(1<<i)?'Prior crew':'Emergency backup' : '○ Waiting') + ' · W' + (i + 1) + ' ' + name),
          ),
        ),
      );
      break;
    case 'shortest':
      body.append(
        title('Shortest correct expression'),
        node('p', golf(e).rule),
        note(
          'Use x, whole numbers up to 999, parentheses, +, − and *. Fewest arithmetic operations wins. Ties favour fewer non-space characters, then earlier entry. Discuss which version reads best.',
        ),
      );
      if (e.closed)
        body.append(
          ...e.leaders.map(({ name, operators, length }, i) =>
            title('#' + (i + 1) + ' · ' + name + ' · ' + operators + ' operations · ' + length + ' characters'),
          ),
        );
      break;
    case 'gallery':
      body.append(
        title(e.stage ? 'Choose a solution for each award' : 'Share an excerpt for private review'),
        note(
          e.stage
            ? 'Only approved examples appear. Votes stay hidden until close and need three ballots.'
            : 'The lecturer selects two to six examples before opening the vote. No shared text will run.',
        ),
      );
      for (const item of e.items)
        body.append(
          box(
            title('Example ' + item.n),
            codeBlock(item.code),
            ...(item.counts ? [note(metrics.map((l, i) => l + ' · ' + item.counts[i]).join(' / '))] : []),
          ),
        );
      break;
    case 'detective': {
      const q = e.question;
      body.append(
        title('Spot the trap · What will Python print?'),
        codeBlock(q.code),
        ...q.options.map((s, i) => note('ABC'[i] + ' · ' + s + (e.totals ? ' · ' + e.totals[i] + ' votes' : ''))),
      );
      if (e.closed)
        body.append(
          title('Answer · ' + q.options[q.key]),
          node('p', q.why),
          note(q.targeted ? 'Change one line and predict how the result changes.' : explain(e.week, 'concrete')),
        );
      break;
    }
    case 'pulse':
      body.append(
        title('How was this week?'),
        note(
          'Three quick ratings. Only the lecturer sees the group averages after close, from at least three replies. The room records participation. In small groups others may infer a choice.',
        ),
      );
      break;
  }
  return body;
}
const options = (a) => a.map((v, i) => [i, v]);
export function playFleet({ e, me, entry, area, output, run, stop, submit, contribute, transmit }) {
  const id = me.id;
  const problem = note(''),
    extra = box();
  let refresh = () => {};
  if (e.kind === 'gallery') {
    if (e.stage) {
      const picks = [-1, -1];
      const items = e.items.filter((x) => x.n !== me.cadet.offered).map((x) => [x.n, 'Example ' + x.n]);
      metrics.forEach((l, i) =>
        entry.append(field('galleryVote' + i, l, [[-1, 'Choose…'], ...items], -1, (v) => (picks[i] = +v))),
      );
      submit.onclick = () =>
        picks.includes(-1) ? (output.textContent = 'Choose both awards.') : contribute({ values: picks });
    } else {
      const text = area('galleryText', 'Private Python excerpt');
      text.maxLength = 1200;
      const confirm = node('input'),
        label = node('label');
      confirm.type = 'checkbox';
      confirm.id = 'shareConsent';
      label.append(
        confirm,
        node('span', ' I wrote this excerpt and agree the lecturer may display it to everyone in this room.'),
      );
      const remove = action('withdrawExample', 'Withdraw before voting', () =>
        transmit('curate', { accept: false, n: current }),
      );
      let current;
      entry.append(
        note(
          'Paste up to 20 lines and 1,200 bytes. Up to ' +
            galleryLimit +
            ' submissions each. Remove names, keys and personal data. Withdraw before voting. Approved excerpts can be copied. The service removes the gallery when the class moves on.',
        ),
        text,
        label,
        remove,
      );
      submit.textContent = 'Send for review';
      function changed() {
        confirm.checked = false;
      }
      text.addEventListener('input', changed);
      submit.onclick = () => {
        if (!confirm.checked || !text.value.trim())
          return (output.textContent = 'Enter your own code and confirm sharing first.');
        if (!visibleExcerpt(text.value))
          return (output.textContent = 'Remove invisible formatting characters before submitting.');
        if (text.value.split('\n').length > 20 || new TextEncoder().encode(text.value).length > 1200)
          return (output.textContent = 'Use up to 20 lines and 1,200 bytes.');
        contribute({ consent: true, code: text.value });
        changed();
      };
      refresh = (latest, m) => {
        current = m.cadet.offered;
        remove.hidden = !current;
        label.hidden = !!current;
        text.readOnly = !!current;
        submit.disabled = !!current || !latest.space || m.cadet.remaining === 0;
        const message = current
          ? m.cadet.review
            ? 'Waiting for lecturer review.'
            : 'Selected for display when the vote opens.'
          : m.cadet.remaining === 0
          ? 'Submission limit reached for this gallery. You can still vote.'
          : !latest.space
          ? 'Review queue full. Try again after a review.'
          : m.cadet.contributed
          ? 'Not in the collection. You may submit again.'
          : '';
        if (message && output.textContent !== message) output.textContent = message;
      };
    }
  } else if (e.kind === 'pulse' || e.kind === 'detective') {
    const pulse = e.kind === 'pulse';
    const labels = pulse ? pulseLabels : ['My prediction'];
    const picks = labels.map(() => -1);
    labels.forEach((label, i) =>
      entry.append(
        field(
          'quickPick' + i,
          label,
          [[-1, 'Choose…'], ...options(pulse ? ['1 · Low', '2', '3', '4', '5 · High'] : e.question.options)],
          -1,
          (v) => (picks[i] = +v),
        ),
      ),
    );
    submit.onclick = () =>
      picks.includes(-1)
        ? (output.textContent = 'Choose an answer for every item.')
        : contribute(pulse ? { values: picks } : { pick: picks[0] });
  } else if (e.kind === 'signal' && navigator(e, id)) {
    submit.hidden = true;
    entry.append(
      node('strong', 'Navigator · Channel ' + pair(id)),
      codeBlock('Read aloud · ' + me.cadet.radio.join('   ')),
      note(
        'Ask the pilot to read back the converted values. You will code the next signal if another leg remains.',
      ),
    );
  } else {
    const editor = area('campaignPython', 'Python for this challenge');
    let locked,
      packet,
      system = (id - 1) % 14,
      telemetry = me.cadet.radio;
    const drafts = new Map();
    const reset = () => {
      packet = null;
      submit.disabled = true;
      output.textContent = '';
    };
    const radio = note('');
    if (e.kind === 'signal') {
      const fallback = action('radioFallback', 'Partner unavailable · show my readings', () => transmit('radio'));
      entry.append(node('strong', 'Pilot · Channel ' + pair(id)), radio, fallback);
      refresh = (_, m) => {
        telemetry = m.cadet.radio;
        fallback.hidden = !!telemetry;
        radio.textContent = telemetry
          ? 'Solo readings · ' + telemetry.join(', ')
          : 'Ask your navigator for the five readings.';
      };
    }
    if (e.kind === 'rescue') {
      for (let i = 0; i < 14 && e.systems & (1 << system); i++) system = (system + 1) % 14;
      entry.append(
        field(
          'repairSystem',
          'Choose a system',
          options(relayStations.map((name, i) => 'W' + (i + 1) + ' · ' + name)),
          system,
          (v) => {
            drafts.set(system, editor.value);
            system = +v;
            load();
            editor.dispatchEvent(new Event('input'));
            refresh(latest, student);
          },
        ),
      );
      let latest = e,
        student = me;
      refresh = (l, m) => {
        latest = l;
        student = m;
        locked = !!(m.cadet.repairs & (1 << system));
        if (locked) submit.disabled = true;
        if (locked) output.textContent = 'Repair recorded. Choose another system.';
      };
    }
    if (e.kind === 'orbit')
      entry.append(node('strong', crewNames[crewIndex(id)] + ' crew · Wave ' + (e.stage + 1)));
    if (e.kind === 'blocks') entry.append(node('strong', 'Your district · ' + (((id - 1) % 16) + 1)));
    const challenge = () => task(e, e.kind === 'rescue' ? system + 1 : e.week);
    function load() {
      reset();
      if (e.kind === 'blocks') editor.value = 'budget = ' + cityGoal(e).cap + '\nsamples = [1, 1, 1, 1]';
      else if (e.kind === 'signal')
        editor.value = 'readings = []\ngain = ' + multiplier(e) + '\nsamples = readings';
      else if (e.kind === 'shortest') {
        problem.textContent =
          'Write the expression alone. Run checks every whole input from 0 to 12. Only your expression goes to the room for scoring.';
        editor.value = 'x';
      } else {
        const q = challenge();
        problem.textContent = q.goal;
        editor.value = drafts.get(system) ?? q.prefix + q.starter;
        extra.replaceChildren(
          disclose(
            'Recovery · work through one value',
            note(topic(e.kind === 'rescue' ? system + 1 : e.week)),
            codeBlock(q.prefix),
            note(
              'The first transformed value should be ' +
                q.target[0] +
                '. Inspect that one before rebuilding samples. You can still earn full credit.',
            ),
          ),
        );
      }
    }
    load();
    editor.addEventListener('input', reset);
    const check = async () => {
      reset();
      const source = editor.value,
        step = system;
      const short = e.kind === 'shortest',
        score = short && golfResult(e, source);
      if (short && !score) {
        output.textContent = 'Check the rule and the allowed operators. Test x = 0 and x = 2.';
        return;
      }
      const result = await run(short ? 'samples = [' + source + ' for x in range(13)]' : source, output);
      if (!result || !editor.isConnected || source !== editor.value || step !== system) return;
      const values = result.samples;
      if (
        (e.kind === 'signal' && values.length !== 5) ||
        (e.kind === 'blocks' && !cityGoal(e).valid(values)) ||
        (short && (values.length !== 13 || !golf(e).values.every((v, i) => v === values[i]))) ||
        (['orbit', 'rescue'].includes(e.kind) && !challenge().accepts(values))
      ) {
        output.textContent = 'Check samples against the goal and try again. Your crew stays in play.';
        return;
      }
      packet = short ? { expr: source } : e.kind === 'rescue' ? { system, values } : { values };
      submit.disabled = !!locked;
      output.textContent = locked
        ? 'Already repaired. Choose another station.'
        : 'Ready · ' +
          (short ? score.operators + ' operations · ' + score.length + ' characters' : values.join(', '));
      if (e.kind === 'blocks')
        extra.replaceChildren(settlement([values, ...Array.from({ length: 15 }, () => [0, 0, 0, 0])]));
    };
    entry.append(
      problem,
      editor,
      group(action('runCampaign', 'Run Python', check), action('stopCampaign', 'Stop', stop)),
      extra,
    );
    submit.onclick = () => packet && !locked && contribute(packet);
  }
  return refresh;
}
export function reviewGallery(desk, e, priv, send) {
  if (priv.pulse)
    desk.append(
      node('strong', 'Weekly averages · ' + e.entries + ' replies'),
      note(priv.pulse.map((v, i) => pulseLabels[i] + ' ' + v.toFixed(1) + '/5').join(' · ')),
    );
  if (!priv.gallery) return;
  desk.append(
    node('strong', 'Gallery · read before approving'),
    note(
      'Screen for personal details and inappropriate content. Only approved examples appear when voting opens. Select at least two. Edited solutions must be submitted again.',
    ),
  );
  for (const { n, code, approved } of priv.gallery) {
    const review = (accept) => send({ type: 'curate', step: e.id, stage: e.stage, n, accept });
    const actions = group(action('removeExcerpt' + n, approved ? 'Remove' : 'Decline', () => review(false)));
    if (!approved) actions.prepend(action('approveExcerpt' + n, 'Approve ' + n, () => review(true)));
    desk.append(box(node('strong', (approved ? 'Selected · ' : 'Pending · ') + n), codeBlock(code), actions));
  }
}
