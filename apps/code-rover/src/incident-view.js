import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import { animation } from './voyage-art.js';
import {
  soloTrade,
  watchRace,
  incidentRounds,
  parameters,
  collectCode,
  identifiers,
  previewPlan,
  robotField,
} from './incident.js';
import { garages } from './festival.js';

const colour = [2, 4, 5, 6];
const modes = [
  ['help', 'Guided · step by step'],
  ['solo', 'Independent'],
  ['stretch', 'Stretch · extra test'],
];
import {campusHelp} from './campus-games.js';
const guide = {
  ...campusHelp,
  matrixLive:'Label the row first and the column second. Sketch a tiny array and test one position.',
  stockBots:'Consider a low price with empty storage, then a high price with full storage.',
  pitchLeague:'Try a guard near your goal and a striker who chases before shooting.',
  factoryLine:'Make a table with inputs 0 to 5. Compare the output of each rule.',
  detectiveLab:'Write the expected reading under each observed value. Look for the first difference.',
  earthLift:'Write down the value of each variable after each statement.',
  cascade: 'Compare power first. Subtract any shortage from working pumps. Repeat for water.',
  bots: 'Start with a high distance penalty for nearby targets. Raise value to chase larger crystals.',
  exchange: 'Write the three prices on paper. Try buying one before a rise and selling afterwards.',
  sabotage: 'Substitute each x into the reference. Compare it with the reading for that same x.',
  inspector: 'Cover the other lines. Use the sent value on the line immediately above.',
  decathlon: 'Trace the names on paper. Check the type of the printed result.',
  universe: 'Work through the input from left to right. Write a new row after each update.',
  human: 'Write down your current register. Do multiplication before addition.',
  metropolis: 'Start with the three demands. Add the blocks and check your budget of 24.',
  worldCup: 'Locate the broken line. Work backwards from the output and try each replacement.',
  energyBid: 'Calculate each expression using the same n. Compare the three totals before bidding.',
};
export function difficulty(e) {
  const tip = note('Same crew points on every path. Your support choice stays on this device.');
  const extra = box();
  let pref = 'solo';
  try {
    pref = sessionStorage.getItem('engg1001:challenge') || pref;
  } catch {
    /* Per-screen preference. */
  }
  function change(mode) {
    try {
      sessionStorage.setItem('engg1001:challenge', mode);
    } catch {
      /* Optional */
    }
    extra.replaceChildren();
    if (mode === 'help')
      extra.append(
        node('strong', guide[e.kind]),
        note('Try one input. Compare the next value with your prediction, then repeat.')
      );
    if (mode === 'stretch')
      extra.append(
        node(
          'strong',
          {
            cascade: 'Repair every fault using only the exact demand.',
            bots: 'Reach par or better. Try changing only the steering.',
            exchange: 'Beat holding. Then try to do it in two trades.',
            sabotage: 'Compare an adjacent reading. Does the fault persist or disappear?',
            inspector: 'Reconstruct the output of the last component if the fault were repaired.',
          }[e.kind] ||
            'Predict the effect of changing one boundary value. Explain your reasoning to a neighbour.'
        )
      );
  }
  change(pref);
  return box(field('incidentMode', 'Choose a challenge', modes, pref, change), extra, tip);
}
const describeField = (ore) => ore.map(([x, y, v]) => '(' + x + ', ' + y + ') = ' + v).join(' · ');
function arena(result) {
  const { ore, frames } = result;
  const end = frames.at(-1);
  const players = end.scores.length;
  const text = end.scores
    .map((n, i) => (players === 1 ? 'Your test' : garages[i]) + ' ' + Number(n.toFixed(2)))
    .join(' · ');
  const view = animation(
    'Energy collected · ' + text,
    ({ c, rect, circle, text, line }, t) => {
      const at = Math.min(frames.length - 1, t * (frames.length - 1));
      const j = Math.floor(at),
        a = frames[j],
        b = frames[Math.min(j + 1, frames.length - 1)];
      const fraction = at - j;
      const x = (i) => 30 + 44 * i,
        y = (i) => 25 + 30 * i;
      for (let row = 0; row < 7; row++)
        for (let col = 0; col < 9; col++) {
          rect(x(col) - 21, y(row) - 14, 42, 28, (row + col) % 2 ? 1 : 0);
        }
      ore.forEach(([u, v, n], k) => {
        if (a.mask & (1 << k)) return;
        const px = x(u),
          py = y(v);
        c.beginPath();
        c.moveTo(px, py - 12);
        c.lineTo(px + 11, py);
        c.lineTo(px, py + 12);
        c.lineTo(px - 11, py);
        c.closePath();
        c.stroke();
        circle(px, py, 10, 3);
        text(n, px - 4, py + 5, 0, 14);
      });
      text('TURN ' + j + ' / 18', 430, 34, 3, 18);
      a.positions.forEach(([u, v], k) => {
        for (let h = 1; h <= j; h++) {
          const p = frames[h - 1].positions[k],
            q = frames[h].positions[k];
          line(x(p[0]), y(p[1]), x(q[0]), y(q[1]), colour[k], 2);
        }
        const px = x(u + (b.positions[k][0] - u) * fraction),
          py = y(v + (b.positions[k][1] - v) * fraction);
        const ink = colour[k];
        rect(px - 13, py - 8, 26, 17, ink);
        rect(px - 9, py - 5, 18, 8, 0);
        circle(px - 5, py - 1, 2, 3);
        circle(px + 5, py - 1, 2, 3);
        line(px, py - 8, px + 4, py - 13, ink);
        circle(px + 4, py - 13, 2, ink);
        for (const dir of [-1, 1]) rect(px + dir * 9 - 4, py + 7, 8, 4, ink);
        text(
          (players === 1 ? 'Test rover' : garages[k]) + '  ' + Number(a.scores[k].toFixed(2)),
          430,
          70 + 40 * k,
          ink,
          18
        );
        rect(430, 78 + 40 * k, Math.min(225, a.scores[k] * 6), 4, ink);
      });
    },
    8
  );
  view.panel.append(
    disclose(
      'Read the moves',
      note(describeField(ore)),
      ...frames.map((f, i) =>
        note(i + ' · ' + f.positions.map((p, j) => garages[j] + ' (' + p.join(', ') + ')').join(' · '))
      )
    )
  );
  return view.panel;
}
function network(e) {
  const q = e.prompt;
  const levels = e.history.at(-1) || [0, 0, 0];
  const names = ['Grid', 'Cooling', 'Water'];
  const state =
    'Station stability ' + e.stability + ' / 100 · latest effective capacity ' + levels.join(' / ');
  return animation(state, ({ circle, rect, text, line }, t) => {
    text('STATION  /  ' + e.stability + '% STABILITY', 24, 33, 3, 19);
    rect(347, 20, 304, 12, 1);
    rect(347, 20, (304 * e.stability) / 100, 12, e.stability < 60 ? 6 : 5);
    names.forEach((n, i) => {
      const x = 113 + i * 224;
      const k = e.impact[i] ? 6 : 5;
      if (i < 2) {
        line(x + 46, 120, x + 176, 120, 1, 8);
        line(x + 46, 120, x + 176, 120, k, 2);
        circle(x + 46 + 130 * ((3 * t) % 1), 120, 6, k);
      }
      circle(x, 120, 48, 1);
      circle(x, 120, 40, 0);
      if (!i) {
        line(x + 8, 94, x - 12, 119, k, 6);
        line(x - 12, 119, x + 12, 119, k, 6);
        line(x + 12, 119, x - 8, 145, k, 6);
      } else if (i === 1) {
        for (let j = 0; j < 4; j++) {
          const a = t * 6 + (j * Math.PI) / 2;
          line(x, 120, x + 24 * Math.cos(a), 120 + 24 * Math.sin(a), k, 8);
        }
        circle(x, 120, 6, 3);
      } else for (let j = 0; j < 4; j++) line(x - 19, 140 - 10 * j, x + 19, 140 - 10 * j, k, 5);
      text(n, x - 38, 65, 3, 16);
      text(e.closed ? 'Supply ' + levels[i] : 'Need ' + q.demand[i], x - 48, 194, 3, 17);
      text('Gap ' + e.impact[i], x - 36, 217, k, 14);
    });
  }).panel;
}
function market(e) {
  const prices = e.history.flat().concat(e.closed ? [] : e.prompt.prices);
  return animation(
    'Price history · ' + prices.join(' → ') + (!e.closed ? ' · last three are quotes' : ''),
    ({ rect, line, circle, text }, t) => {
      text('ORE / CREDITS', 25, 32, 3, 16);
      for (let k = 0; k < 4; k++) {
        line(27, 190 - k * 40, 372, 190 - k * 40, 1);
        text(4 * k, 380, 195 - k * 40, 2, 12);
        text(garages[k], 426, 50 + k * 44, colour[k], 17);
        text(e.stock[k][0] + ' cr · ' + e.stock[k][1] + ' ore', 526, 50 + k * 44, 3, 15);
        rect(426, 60 + k * 44, Math.min(220, e.stock[k][0] * 2), 5, colour[k]);
      }
      prices.forEach((p, i) => {
        if (i > t * (prices.length - 1)) return;
        const x = 31 + (333 * i) / (prices.length - 1),
          y = 190 - p * 10;
        if (i) line(x - 333 / (prices.length - 1), 190 - prices[i - 1] * 10, x, y, 5, 3);
        circle(x, y, 6, i >= prices.length - 3 && !e.closed ? 4 : 5);
        text(p, x - 6, y - 12);
      });
    }
  ).panel;
}
export function incidentBoard(e) {
  const q = e.prompt;
  const marker = node('div');
  marker.dataset.celebrate = '';
  const panel = box(
    node(
      'strong',
      (e.closed ? 'Results' : e.stage + 1 + ' / 3') + ' · ' + incidentRounds[e.kind][e.stage],
      'rover-title'
    ),
    marker
  );
  if (e.reveal) panel.append(node('strong', e.reveal));
  if (!e.closed) {
    panel.append(node('span', q.title));
    if (q.code) panel.append(codeBlock(q.code));
    if (q.choices) panel.append(note(q.choices.map((v, i) => 'ABC'[i] + ' · ' + v).join('    /    ')));
  }
  if (e.kind === 'cascade') {
    panel.append(
      network(e),
      note(
        'The class plan uses whole units from the average, with spare units going to the largest fractions. A full repair restores 14 stability. Finish at 60 or above with no remaining faults.'
      )
    );
    if (!e.closed) panel.append(node('strong', 'Power, cooling, water · ' + q.demand.join(' / ')));
  }
  if (e.kind === 'exchange') {
    panel.append(
      market(e),
      note(
        'The most common order wins each policy slot. Ties favour the smallest magnitude then the lower value. Last tick’s orders move the next quote by up to two credits. Crew wealth carries across days.'
      )
    );
    if (!e.closed) panel.append(node('strong', 'Quoted prices · ' + q.prices.join(' → ')));
    panel.append(
      note(e.stock.map(([c, o], j) => garages[j] + ' · ' + c + ' credits, ' + o + ' ore').join(' / '))
    );
  }
  if (e.kind === 'bots') {
    if (e.replay) panel.append(node('strong', 'Last race'), arena(watchRace(e.replay)));
    if (!e.closed)
      panel.append(
        note(
          'Solo target ' +
            q.par +
            ' energy. Each crew votes per setting. Ties favour lower values. Two zero weights default to distance 1. Robots start in different corners.'
        ),
        disclose('Arena grid · (column, row) starting at zero', note(describeField(robotField(q.map))))
      );
  }
  if (e.kind === 'decathlon')
    panel.append(
      note(
        'Three heats count equally. Each needs at least three responses. The group result counts toward the semester trophy.'
      )
    );
  if (e.board) panel.append(node('strong', e.board.map((r) => garages[r.club] + ' ' + r.points).join(' · ')));
  if (e.closed) panel.append(node('strong', e.ending, 'rover-title'));
  return panel;
}
function planEntry({ e, entry, area, output, run, stop, submit, contribute }) {
  const cell = area('campaignPython', 'Your strategy in Python');
  cell.value = e.prompt.starter;
  const result = box();
  const values = parameters[e.kind].map((title, i) => {
    const input = node('input');
    input.id = 'slider' + i;
    input.type = 'range';
    input.min = e.kind === 'exchange' ? -3 : 0;
    input.max = e.kind === 'exchange' ? 3 : e.kind === 'bots' ? 8 : 24;
    input.value = e.kind === 'exchange' ? 0 : e.kind === 'bots' ? [1, 3, 4, 2, 1, 5][i] : 5;
    const label = node('label');
    label.htmlFor = input.id;
    const change = () => {
      label.textContent = title + ' · ' + input.value;
    };
    input.oninput = change;
    change();
    return { row: box(label, input), input };
  });
  const test = action('runCampaign', 'Test in Python', async () => {
    const original = cell.value;
    test.disabled = submit.disabled = true;
    const out = await run(collectCode(e, original), output);
    test.disabled = false;
    if (!out || original !== cell.value || !test.isConnected) return;
    const v = out.samples;
    const model = previewPlan(e.kind, e.prompt, v);
    if (!model) {
      output.textContent =
        'Check the whole numbers and their limits. ' +
        (e.kind === 'cascade'
          ? 'Total at most 24.'
          : e.kind === 'bots'
          ? 'Weights 0–8. Value and distance cannot both be zero.'
          : 'Orders −3 to 3.');
      return;
    }
    const extra =
      e.kind === 'cascade'
        ? v.every((n, i) => n === e.prompt.demand[i])
        : e.kind === 'bots'
        ? true
        : soloTrade(e.prompt.prices, v).fills.filter(Boolean).length <= 2;
    const stretch = model.ok && extra;
    output.textContent =
      model.text +
      (document.getElementById('incidentMode').value === 'stretch'
        ? stretch
          ? ' Extra test passed!'
          : ' Try the extra test again.'
        : '');
    result.replaceChildren(...(model.trial ? [arena(model.trial)] : []));
    submit.disabled = false;
    submit.onclick = () => {
      if (cell.value === original) contribute({ values: v });
    };
  });
  function edited() {
    submit.disabled = true;
    result.replaceChildren();
    output.textContent = '';
  }
  cell.addEventListener('input', edited);
  submit.textContent = 'Send strategy to crew';
  const copy = action('copyPlan', 'Use controls in Python', () => {
    const v = values.map((x) => Number(x.input.value));
    cell.value =
      e.week < 5
        ? identifiers[e.kind].map((n, i) => n + ' = ' + v[i]).join('\n')
        : 'samples = [' + v.join(', ') + ']';
    cell.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const builder = disclose(
    'Build a strategy with sliders · replaces editor on request',
    ...values.map((x) => x.row),
    copy
  );
  const mode = entry.querySelector('#incidentMode');
  builder.open = mode.value === 'help';
  mode.addEventListener('change', () => {
    builder.open = mode.value === 'help';
  });
  entry.append(builder, cell, group(test, action('stopStrategy', 'Stop', stop)), result);
}
export function incidentEntry(ctx) {
  const { e, me, entry, submit, contribute } = ctx;
  const q = e.prompt;
  const crew = (me.id - 1) % 4;
  entry.append(
    note(
      'Crew · ' +
        garages[crew] +
        '. Only numbers are submitted. Team standings need three replies per crew. Small groups may reveal individual choices.'
    )
  );
  submit.disabled = true;
  if (q.starter) return planEntry(ctx);
  if (q.choices) {
    const buttons = q.choices.map((label, j) =>
      action('chooseOption' + j, 'ABC'[j] + ' · ' + label, () => {
        buttons.forEach((b, k) => b.setAttribute('aria-pressed', String(k === j)));
        submit.disabled = false;
        submit.onclick = () => contribute({ pick: j });
      })
    );
    entry.append(group(...buttons));
    submit.textContent = 'Send choice';
    return;
  }
  if (e.kind === 'sabotage' && e.stage) {
    const readings = me.cadet.readings;
    if (!readings) {
      entry.append(note('Reconnect for your inspection table.'));
      return;
    }
    const read = status('sensorReading');
    entry.append(
      group(
        ...readings.map((v, x) =>
          action('probe' + x, 'x = ' + x, () => {
            read.textContent = 'Probe ' + x + ' sent ' + v;
          })
        )
      ),
      read
    );
  }
  if (e.kind === 'sabotage' && !e.stage)
    entry.append(
      field(
        'trapRule',
        'Choose your sensor algorithm',
        [
          [0, 'Spike at trigger'],
          [1, 'Clip from trigger onwards'],
          [2, 'Drift up to trigger'],
        ],
        0,
        () => {}
      )
    );
  const pair = e.kind === 'sabotage' && e.stage > 0;
  const fields = (
    pair
      ? ['Input from 0 to 8', 'Correct output']
      : e.kind === 'sabotage'
      ? ['Trigger from 0 to 8']
      : ['Predicted result']
  ).map((title, i) => {
    const input = node('input');
    input.id = i ? 'trueReading' : 'incidentNumber';
    input.type = 'number';
    input.step = 1;
    input.max = e.kind === 'sabotage' ? (i ? 100 : 8) : 1000000;
    input.min = e.kind === 'sabotage' ? (i ? -100 : 0) : -1000000;
    input.setAttribute('aria-label', title);
    input.placeholder = title;
    input.oninput = () => {
      submit.disabled = fields.some((f) => !f.value.trim() || !f.validity.valid);
    };
    entry.append(input);
    return input;
  });
  submit.textContent = pair ? 'Submit counterexample' : 'Send number';
  submit.onclick = () =>
    contribute({
      x: +fields[0].value,
      ...(e.kind === 'sabotage' && !pair ? { pick: +document.getElementById('trapRule').value } : {}),
      ...(pair ? { expected: +fields[1].value } : {}),
    });
}
