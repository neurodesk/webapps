import { workshop } from './hangar.js';
import { gate, gateProgram, verified, trainingLimits, replayOf, faster } from './telemetry.js';
import { cue } from './crew-audio.js';
import { animation } from './voyage-art.js';
import { action, box, group, node, note, status, codeBlock, disclose } from './study-tools.js';
import { editor } from './rescue-base.js';
import { driveLap, garages, startingLap,lapCode, raceGuide, vehicle } from './festival.js';

export function placeAt(splits, tick) {
  let sector = 0;
  while (sector + 1 < splits.length && tick >= splits[sector + 1]) sector++;
  if (sector === splits.length - 1) return sector;
  return sector + (tick - splits[sector]) / (splits[sector + 1] - splits[sector]);
}
export function raceFilm(rows, ghost = false, rig) {
  const names = ghost ? ['You', 'Best', '—', '—'] : garages;
  if (!rows.length) return note('The grid is empty.');
  const duration = Math.max(1, ...rows.map((r) => r.ticks));
  const report = rows.map(
    (r) =>
      names[r.club] +
      ' · ' +
      vehicle[r.gear] +
      ' · ' +
      r.sectors +
      '/10 · ' +
      (r.ticks / 10).toFixed(1) +
      ' s · ' +
      r.score +
      ' points',
  );
  const cars = [rig ? [2, 5, 4, 6][rig[0]] : 2, 4, 5, 6];
  const scene = animation(
    report.join('. '),
    ({ rect, circle, text, line, c }, t) => {
      const tick = duration * t;
      const order = rows
        .map((r) => ({ ...r, m: placeAt(r.splits, tick) }))
        .sort((a, b) => b.m - a.m || a.ticks - b.ticks);
      const front = order[0];
      const joint = order.length > 1 && front.m === order[1].m && front.ticks === order[1].ticks;
      const commentary =
        t < 0.02
          ? 'Lights out · watch the charge'
          : joint
          ? 'Level at the front'
          : names[front.club] +
            (front.m === 10
              ? ' crosses the line'
              : front.m === front.sectors
              ? ' runs out of charge'
              : ' leads through sector ' + (Math.floor(front.m) + 1));
      text(commentary, 12, 20, 3, 15);
      text((tick / 10).toFixed(1) + ' s', 596, 20, 5, 15);
      for (let j = 0; j < 4; j++) {
        const y = 50 + j * 44;
        rect(104, y - 18, 559, 37, 1);
        for (let i = 0; i < 10; i++) {
          const x = 131 + i * 50;
          line(x, y - 17, x, y - 12, 2, 1);
          line(x, y + 12, x, y + 17, 2, 1);
          rect(x + 18, y, 7, 1, 0);
        }
        for (let i = 0; i < 6; i++) rect(630 + (i % 2) * 5, y - 15 + 5 * i, 5, 5, 3);
        text(names[j], 10, y + 5, cars[j], 14);
        const rider = order.find((r) => r.club === j);
        if (!rider) continue;
        const x = 131 + rider.m * 50,
          k = cars[j];
        c.save();
        c.translate(x, y);
        if (rider.m > 0 && rider.m < 10)
          for (let k = 0; k < 5; k++) rect(-24 - 5 * k, Math.sin(15 * t + k) * 3, 4, 2, 4);
        if (j === 0 && rig?.[1]) rect(-21, -8, 4, 16, k);
        if (j === 0 && rig?.[2]) rect(-5, -12, 7, 24, 5);
        rect(-19, -7, 29, 14, k);
        rect(-16, -10, 4, 20, k);
        rect(7, -4, 13, 8, k);
        rect(15, -9, 4, 18, k);
        circle(-3, 0, 5, 0);
        circle(-2, -1, 2, 3);
        for (const s of [-1, 1]) for (const d of [-10, 10]) rect(d - 4, s * 9 - 3, 8, 6, 0);
        c.restore();
      }
      if (t > 0.85 && front.m === 10) {
        const chosen = rows.filter((r) => r.score === Math.max(...rows.map((p) => p.score)));
        for (let n = 0; n < 22; n++)
          rect(10 + n * 30, 30 + (((t - 0.85) * 700 + n * 83) % 170), 4, 6, 2 + (n % 5));
        rect(115, 89, 450, 48, 0);
        text('CHECKERED FLAG    /    ' + chosen.map((r) => names[r.club]).join(' + '), 128, 119, 5, 15);
      }
      text('START', 108, 226, 2, 11);
      text('SECTORS  1  →  10', 300, 226, 2, 11);
      text('FINISH', 607, 226, 2, 11);
    },
    9,
  );
  scene.canvas.dataset.race = 'lap';
  const scrub = node('input');
  scrub.type = 'range';
  scrub.min = '0';
  scrub.max = '100';
  scrub.value = '0';
  scrub.setAttribute('aria-label', 'Replay percentage');
  scrub.oninput = () => {
    scene.stop();
    scene.seek(+scrub.value / 100);
  };
  scene.panel.append(scrub);
  return scene.panel;
}
export function trainingGrid(panel, { player, execute, stop, view, week }) {
  const row = (player.data['lap-' + week] ??= {});
  const limits = trainingLimits(week),
    q = gate(week, limits);
  const bay = workshop(player);
  const check = status('pitStatus');
  const sensor = editor('pitEditor', 'Telemetry repair', row.notes ?? q.starter, (v) => {
    row.notes = v;
    player.save();
    check.textContent = '';
  });
  const pit = action('pitTest', 'Check telemetry', async () => {
    const fix = sensor.value;
    pit.disabled = true;
    const r = await execute(gateProgram(q, fix), check);
    pit.disabled = false;
    if (!pit.isConnected || fix !== sensor.value) return;
    if (!r) {
      check.textContent += ' ' + q.hint;
      return;
    }
    if (!verified(q, r.samples[0])) {
      check.textContent = 'Sensor mismatch. ' + q.hint;
      cue(false);
      return;
    }
    row.solved = true;
    player.save();
    cue();
    if (bay.panel.open) bay.refresh();
    check.textContent = 'Telemetry verified · ' + q.answer + ' · this repair will be ready in class.';
  });
  const film = box(),
    msg = status('lapStatus');
  const source = editor(
    'lapEditor',
    'My racing strategy',
    row.code ?? player.data['circuit-' + week]?.labCode ?? startingLap(week),
    (code) => {
      row.code = code;
      player.save();
      film.replaceChildren();
      msg.textContent = '';
    },
  );
  const demo = [3, 4, 5].map((v, club) => ({
    club: club + 1,
    ...driveLap(limits, [club, ...limits.map((x) => Math.min(x, v))]),
  }));
  const run = action('practiceLap', 'Race three pace cars', async () => {
    const code = source.value;
    run.disabled = true;
    const out = await execute('limits = ' + JSON.stringify(limits) + '\n' + lapCode(week,code), msg);
    run.disabled = false;
    if (!out || source.value !== code || !source.isConnected) return;
    const result = driveLap(limits, out.samples);
    if (!result) {
      msg.textContent = 'Use gear 0–2 followed by ten speeds of 1–6.';
      return;
    }
    const races = [{ club: 0, ...result }, ...demo];
    msg.textContent =
      'Cobalt · place ' +
      (1 + demo.filter((x) => x.score > result.score).length) +
      ' / 4 · ' +
      result.power +
      ' charge left · ' +
      result.skids +
      ' excess speed units';
    const old = replayOf(week, row.record);
    const best = faster(week, row.record, [1, ...out.samples]);
    const improved = best !== row.record;
    row.record = best;
    player.save();
    cue(improved);
    const rig = player.data['lap-1']?.rig;
    const compare = old
      ? [
          { club: 0, ...result },
          { club: 1, ...old },
        ]
      : null;
    const comparison = box(
      node('strong', improved ? 'New personal best · ' + result.score : 'Personal best · ' + old.score),
    );
    if (old) {
      const delta = result.score - old.score;
      comparison.append(
        note('Change in points · ' + (delta >= 0 ? '+' : '') + delta),
        raceFilm(compare, true, rig),
      );
    }
    let battery = [143, 129, 170][result.gear];
    const report = result.splits.slice(1).map((tick, i) => {
      const v = out.samples[i + 1],
        diff = tick - old?.splits[i + 1];
      battery -= v * v;
      return note(
        'Sector ' +
          (i + 1) +
          ' · speed ' +
          v +
          ' / ' +
          limits[i] +
          ' · ' +
          battery +
          ' charge · ' +
          (tick / 10).toFixed(1) +
          ' s' +
          (Number.isFinite(diff)
            ? ' · ' +
              (diff === 0
                ? 'level'
                : (Math.abs(diff) / 10).toFixed(1) + ' s ' + (diff < 0 ? 'ahead' : 'behind'))
            : ''),
      );
    });
    film.replaceChildren(
      comparison,
      disclose('Sector times and energy', ...report),
      ...(old
        ? [disclose('Race against the field', raceFilm(races, false, rig))]
        : [raceFilm(races, false, rig)]),
    );
  });
  panel.append(
    node('strong', 'Python Grand Prix · test track', 'rover-title'),
    note(
      'In Live, each heat needs this week’s sensor repair. You can practise the driving strategy here separately.',
    ),
    box(
      node('strong', 'Week ' + week + ' · ' + q.title),
      note(q.goal + ' Test on two more inputs and this track.'),
      codeBlock(q.setup),
      sensor,
      group(
        pit,
        action('stopPit', 'Stop', stop),
        action('pitHint', 'Ask the pit crew', () => {
          check.textContent = q.hint;
        }),
      ),
      check,
    ),
    bay.panel,
    node('strong', 'Free practice · Cobalt'),
    note(raceGuide),
    codeBlock('limits = ' + JSON.stringify(limits)),
    source,
    group(
      run,
      action('stopLap', 'Stop', stop),
      action('goRace', 'Join class', () => view('live')),
    ),
    msg,
    film,
  );
  film.replaceChildren(raceFilm(demo));
}
export function celebrate(target, n) {
  if (!target || target.childElementCount) return;
  const fire = animation(
    n + ' rovers contributed · team milestone!',
    ({ circle, text, rect }, t) => {
      for (let i = 0; i < 72; i++) {
        const p = ((i * 13) % 71) * 0.088;
        const x = 340 + Math.cos(p) * (80 + i * 4) * t;
        const y = 173 - (170 + ((i * 11) % 121)) * t + 165 * t * t;
        circle(x, y, 2 + (i % 5), 2 + (i % 5));
      }
      rect(110, 75, 460, 80, 0);
      text('TEAM MILESTONE', 238, 105, 5, 24);
      text(n + ' rovers checked in', 228, 136, 3, 18);
    },
    2,
  );
  target.append(fire.panel);
}
