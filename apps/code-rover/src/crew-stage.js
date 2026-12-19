import { node, action, box, note, codeBlock, group } from './study-tools.js';
import {lectureBoard,lectureEntry} from './interactive-stage.js';
import { isSystems } from './systems-lab.js';
import {simKind} from './simulator.js';
import {simulationBoard} from './simulation-ui.js';
import {connectedGame} from './connected-games.js';
import {connectedBoard} from './connected-stage.js';
import {isWorld} from './world.js';
import {worldBoard} from './world-panel.js';
import { dispatchGame } from './dispatch.js';
import { systemsBoard, systemsEntry } from './systems-stage.js';
import {inOrbital} from './orbit-games.js';
import {orbitBoard,orbitEntry} from './orbit-stage.js';
import {inLecture} from './interactive.js';
import {inCampus} from './campus-games.js';
import {campusBoard,campusEntry} from './campus-stage.js';
import {incident,collectCode} from './incident.js';
import {incidentBoard,incidentEntry,difficulty} from './incident-view.js';
import { supply, rounds } from './constellation.js';
import { garages } from './festival.js';
import { palette } from './voyage-art.js';

function screen(e) {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 900;
  canvas.height = 225;
  canvas.setAttribute('role', 'img');
  const c = canvas.getContext('2d');
  const rect = (x, y, w, h, k) => {
    c.fillStyle = palette[k];
    c.fillRect(x, y, w, h);
  };
  const label = (value, x, y, k = 3, size = 20) => {
    c.textAlign = 'center';
    c.font = 'bold ' + size + 'px system-ui';
    c.fillStyle = palette[k];
    c.fillText(value, x, y);
  };
  const chip = (x, y, r, k) => {
    c.fillStyle = palette[k];
    c.beginPath();
    c.arc(x, y, r, 0, 2 * Math.PI);
    c.fill();
  };
  const colour = [2, 4, 5, 6];
  let description = '';
  const i = e.stage;
  const bracket = e.bracket || [0, 1, 2, 3];
  const names = bracket.map((j) => garages[j]);
  if (e.kind === 'human')
    description = e.registers
      ? 'Current registers A to D · ' + e.registers.join(', ')
      : 'Four signal paths · A to D. Substitute the value on your own device.';
  if (e.city)
    description =
      'Cumulative air, water and power blocks · ' +
      e.city.map((t, j) => garages[j] + ' ' + t.join('/')).join(' · ');
  if (e.balances)
    description = 'Energy remaining · ' + e.balances.map((v, j) => garages[j] + ' ' + v).join(' · ');
  if (e.kind === 'worldCup')
    description = e.closed
      ? (e.ending.includes('Practice') ? 'Practice bracket · ' : 'Cup order · ') + names.join(' · ')
      : !i
      ? 'Qualifying · four crews'
      : (i === 2 ? 'Gold · ' : '') +
        names[0] +
        ' v ' +
        names[1] +
        ' · ' +
        (i === 2 ? 'Bronze · ' : '') +
        names[2] +
        ' v ' +
        names[3];
  if (e.road)
    description =
      'Semester route · ' +
      [...e.road].map((v, j) => j + 1 + ' ' + ['open', 'tow', 'tow', 'orbit', 'surface'][+v]).join(' · ');
  canvas.setAttribute('aria-label', description);
  function paint(t) {
    rect(0, 0, 900, 225, 0);
    if (e.kind === 'human') {
      for (let j = 0; j < 4; j++) {
        const y = j * 50 + 35;
        label('ABCD'[j], 43, y + 6, colour[j]);
        rect(80, y - 3, 735, 6, 1);
        const cursor = 90 + t * 705;
        chip(cursor, y, 11, colour[j]);
        rect(330, y - 20, 240, 40, 1);
        label(['x × 2 + ' + e.week, e.prompt.code.includes('x + 2') ? 'x + 2' : 'odd ? +1 : halve', 'add to total'][i], 450, y + 7);
        label(e.registers?.[j] ?? '?', 840, y + 8, colour[j]);
      }
    } else if (e.city) {
      for (let j = 0; j < 4; j++) {
        const x = 114 + j * 222;
        rect(x - 97, 160, 195, 5, 2);
        e.city[j].forEach((v, k) => {
          const u = x - 50 + k * 50,
            h = 9 + Math.min(130, v * 3.1) * t;
          rect(u - 20, 160 - h, 40, h, [5, 2, 4][k]);
          rect(u - 20, 160 - h, 10, h, 7);
          for (let dy = 16; dy < h; dy += 10) rect(u - 5, 160 - dy, 18, 4, 0);
          label(v, u, 148 - h, 3, 17);
        });
        label(garages[j], x, 202, colour[j]);
      }
    } else if (e.road) {
      rect(43, 106, 814, 3, 1);
      [...e.road].forEach((v, j) => {
        const x = 47 + 62 * j,
          y = 108 + Math.sin(j * 0.96) * 31;
        rect(x - 1, Math.min(y, 107), 2, Math.abs(107 - y), 2);
        if (j + 1 === e.week) chip(x, y, 26, 3);
        chip(x, y, 22, [1, 6, 6, 5, 4][+v]);
        label(j + 1, x, y + 6, +v ? 0 : 3, 17);
      });
      chip(47 + t * (e.week - 1) * 62, 30, 7, 4);
      label('ORBIT   /   SURFACE    •    SYSTEM ' + e.week, 450, 208, 2, 17);
    } else if (e.balances) {
      e.balances.forEach((b, j) => {
        label(garages[j], 75, 47 + j * 48, colour[j]);
        rect(155, 28 + j * 48, 650, 24, 1);
        rect(155, 28 + j * 48, (650 * t * b) / 30, 24, colour[j]);
        label(b, 850, 47 + j * 48);
      });
    } else {
      names.forEach((name, j) => {
        const x = j % 2 ? 600 : 60,
          y = j < 2 ? 40 : 135;
        rect(x, y, 240, 51, 1);
        label(name, x + 120, y + 33, colour[bracket[j]]);
        if (!(j % 2))
          label(!i ? 'SEED' : i === 1 ? 'SEMI ' + (1 + j / 2) : j ? 'BRONZE' : 'GOLD', 450, y + 33, 3);
      });
    }
  }
  paint(1);
  let frame;
  function play() {
    cancelAnimationFrame(frame);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const now = performance.now();
    const run = (stamp) => {
      const t = Math.min(1, Math.max(0, (stamp - now) / 2100));
      paint(t);
      if (t < 1 && canvas.isConnected && !document.hidden) frame = requestAnimationFrame(run);
    };
    frame = requestAnimationFrame(run);
  }
  return box(
    canvas,
    note(description),
    ...(e.kind === 'worldCup' ? [] : [action('', 'Replay this step', play)]),
  );
}
export function gameBoard(e) {
  if(simKind(e.kind))return simulationBoard(e);
  if(connectedGame(e.kind))return connectedBoard(e);
  if(isWorld(e.kind))return worldBoard(e);
  if(isSystems(e.kind)||dispatchGame(e.kind))return systemsBoard(e);
  if(inOrbital(e.kind))return orbitBoard(e);
  if(inLecture(e.kind))return lectureBoard(e);
  if(inCampus(e.kind))return campusBoard(e);
  if(incident(e.kind))return incidentBoard(e);
  const q = e.prompt;
  const banner = node('div');
  banner.dataset.celebrate = '';
  const card = box(
    node('strong', (e.closed ? 'Results' : e.stage + 1 + ' / 3') + ' · ' + rounds[e.kind][e.stage]),
    banner,
  );
  if (e.reveal) card.append(node('strong', e.reveal));
  if (!e.closed) {
    card.append(node('span', q.title));
    if (q.code) card.append(codeBlock(q.code));
    if (q.demand)
      card.append(
        node('strong', 'Demand · air ' + q.demand[0] + ' · water ' + q.demand[1] + ' · power ' + q.demand[2]),
      );
    if (q.choices) card.append(note(q.choices.map((v, j) => 'ABC'[j] + ' · ' + v).join('   /   ')));
  }
  card.append(screen(e));
  if (e.board)
    card.append(node('strong', e.board.map((row) => garages[row.club] + ' ' + row.points).join(' · ')));
  if (e.closed) card.append(node('strong', e.ending, 'rover-title'));
  if (e.kind === 'energyBid')
    card.append(
      note(
        'Earn 24 × least work / chosen work, rounded. A crew vote tie goes to the first algorithm. Budget starts at 30. Each winning crew pays its bid.',
      ),
    );
  if (e.kind === 'worldCup')
    card.append(
      note(
        'Rank by percentage correct each round. Ties use prior seed, initially a rotating draw. Every crew plays through the final. A practice bracket awards no places.',
      ),
    );
  if (e.kind === 'universe')
    card.append(
      note(
        'Half correct restores one shield. A miss costs one. Pass at least one check and finish with a shield. Your best rescue carries forward. Both checks need three replies for a semester result.',
      ),
    );
  return card;
}
export function gameEntry({ e, me, entry, area, output, run, stop, submit, contribute }) {
  const q = e.prompt;
  const club = (me.id - 1) % 4;
  if(isSystems(e.kind)||dispatchGame(e.kind))return systemsEntry({e,me,entry,area,output,run,stop,submit,contribute});
  entry.append(difficulty(e));
  if(inOrbital(e.kind))return orbitEntry({e,me,entry,area,output,run,stop,submit,contribute});
  if(inLecture(e.kind))return lectureEntry({e,me,entry,area,output,run,stop,submit,contribute});
  if(inCampus(e.kind))return campusEntry({e,me,entry,area,output,run,stop,submit,contribute});
  if(incident(e.kind))return incidentEntry({e,me,entry,area,output,run,stop,submit,contribute});
  if (!['human', 'universe'].includes(e.kind))
    entry.append(
      note('Your crew · ' + garages[club] + '. Small groups play a friendly round. Only numbers are sent.'),
    );
  submit.disabled = true;
  if (e.kind === 'metropolis') {
    const cell = area('campaignPython', 'District design in Python');
    cell.value = q.starter;
    let design;
    cell.oninput = () => {
      submit.disabled = true;
      design = null;
    };
    const test = action('runCampaign', 'Simulate district', async () => {
      const code = cell.value;
      test.disabled = submit.disabled = true;
      const out = await run(collectCode(e,code), output);
      test.disabled = false;
      if (!out || cell.value !== code) return;
      const score = supply(out.samples, q.demand);
      if (score === null) {
        output.textContent = 'Use three whole numbers of at least zero. Spend at most 24.';
        return;
      }
      output.textContent = 'Your plan · ' + out.samples.join(', ') + ' · coverage ' + score + '%';
      design = out.samples;
      submit.disabled = false;
    });
    entry.append(cell, group(test, action('stopCity', 'Stop', stop)));
    submit.textContent = 'Contribute blocks';
    submit.onclick = () => {
      if (design) contribute({ values: design });
    };
    return;
  }
  if (e.kind === 'human') {
    const slot = me.cadet?.register;
    if (!slot) {
      entry.append(note('Reconnect to receive your signal.'));
      return;
    }
    entry.append(
      node(
        'strong',
        ['Variable', 'Processor', 'Accumulator'][e.stage] + ' · register ' + 'ABCD'[slot.column],
      ),
      codeBlock(e.stage === 2 ? (!q.code.includes('for ')?e.registers.map((n,i)=>'abcd'[i]+' = '+n).join('\n'):'registers = [' + e.registers.join(', ') + ']') : 'x = ' + slot.value),
    );
  }
  if (q.choices) {
    let pick = -1;
    const bid = node('input');
    const valid = () => pick >= 0 && (!e.balances || (bid.value.trim() !== '' && bid.validity.valid));
    const buttons = q.choices.map((v, j) =>
      action('chooseOption' + j, 'ABC'[j] + ' · ' + v, () => {
        pick = j;
        buttons.forEach((b, k) => b.setAttribute('aria-pressed', String(k === j)));
        output.textContent = 'Selected · ' + v;
        submit.disabled = !valid();
      }),
    );
    entry.append(group(...buttons));
    if (e.balances) {
      bid.type = 'number';
      bid.min = 0;
      bid.step = 1;
      bid.max = Math.min(12, e.balances[club]);
      bid.id = 'energyOffer';
      bid.setAttribute('aria-label', 'Energy bid');
      bid.oninput = () => {
        submit.disabled = !valid();
      };
      entry.append(note('Your bid · 0 to ' + bid.max + ' energy'), bid);
    }
    submit.textContent = e.balances ? 'Seal bid' : e.kind === 'worldCup' ? 'Send repair' : 'Choose route';
    submit.onclick = () => {
      if (valid()) contribute(e.balances ? { values: [pick, +bid.value] } : { pick });
    };
    return;
  }
  const answer = node('input', '', 'rover-notes');
  answer.type = 'number';
  answer.id = 'signalResult';
  answer.step = 1;
  answer.min = e.kind === 'human' ? 0 : -1000000;
  answer.max = 1000000;
  answer.setAttribute('aria-label', 'My calculated value');
  answer.placeholder = 'Enter your whole number';
  answer.oninput = () => {
    submit.disabled = !answer.value.trim() || !answer.validity.valid;
  };
  answer.onkeydown = (ev) => {
    if (ev.key === 'Enter') submit.click();
  };
  entry.append(answer);
  submit.textContent = 'Transmit value';
  submit.onclick = () => contribute({ x: +answer.value });
}
