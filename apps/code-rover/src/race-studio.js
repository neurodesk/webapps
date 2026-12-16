import { animation } from './voyage-art.js';
import { action, box, group, node, note, status, codeBlock } from './study-tools.js';
import { editor } from './rescue-base.js';
import { driveLap, garages, raceStarter, raceGuide, vehicle } from './festival.js';

export function placeAt(splits, tick) {
  let sector = 0;
  while (sector + 1 < splits.length && tick >= splits[sector + 1]) sector++;
  if (sector === splits.length - 1) return sector;
  return sector + (tick - splits[sector]) / (splits[sector + 1] - splits[sector]);
}
export function raceFilm(rows) {
  if (!rows.length) return note('The grid is empty.');
  const duration = Math.max(1, ...rows.map((r) => r.ticks));
  const report = rows.map(
    (r) =>
      garages[r.club] +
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
  const cars = [2, 4, 5, 6];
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
          : garages[front.club] +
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
        text(garages[j], 10, y + 5, cars[j], 14);
        const rider = order.find((r) => r.club === j);
        if (!rider) continue;
        const x = 131 + rider.m * 50,
          k = cars[j];
        c.save();
        c.translate(x, y);
        rect(-19, -7, 29, 14, k);
        rect(-16, -10, 4, 20, k);
        rect(7, -4, 13, 8, k);
        rect(15, -9, 4, 18, k);
        circle(-3, 0, 5, 0);
        circle(-2, -1, 2, 3);
        for (const s of [-1, 1]) for (const d of [-10, 10]) rect(d - 4, s * 9 - 3, 8, 6, 0);
        c.restore();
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
  const row = (player.data['circuit-' + week] ??= {});
  const limits = Array.from({ length: 10 }, (_, j) => 2 + ((week * 3 + j * 7 + Math.floor(j / 3)) % 5));
  const film = box(),
    msg = status('lapStatus');
  const source = editor('lapEditor', 'My racing strategy', row.labCode ?? raceStarter, (code) => {
    row.labCode = code;
    player.save();
    film.replaceChildren();
    msg.textContent = '';
  });
  const demo = [3, 4, 5].map((v, club) => ({
    club: club + 1,
    ...driveLap(limits, [club, ...limits.map((x) => Math.min(x, v))]),
  }));
  const run = action('practiceLap', 'Race three pace cars', async () => {
    const code = source.value;
    run.disabled = true;
    const out = await execute('limits = ' + JSON.stringify(limits) + '\n' + code, msg);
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
    film.replaceChildren(raceFilm(races));
  });
  panel.append(
    node('strong', 'Python Grand Prix · test track', 'rover-title'),
    note('You drive Cobalt. Practise here before joining the live three-heat cup.'),
    note(raceGuide),
    codeBlock('limits = ' + JSON.stringify(limits)),
    source,
    group(
      run,
      action('stopLap', 'Stop', stop),
      action('goRace', 'Join Live', () => view('live')),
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
