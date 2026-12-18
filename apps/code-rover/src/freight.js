import { node, note, action, group, box, status, field, disclose } from './study-tools.js';
import { today } from './study-bank.js';
import { emptyAtlas, validAtlas, combineAtlas, terrain } from './mission-control.js';
import { renderer } from './red-planet.js';
import { palette } from './voyage-art.js';
import {dispatchMap} from './systems-stage.js';
import { subsystem } from './orbit-games.js';
export function rememberColony(player, e) {
  const prior = player.data['lens-1'] || {};
  const atlas = validAtlas(e.atlas) ? combineAtlas(prior.atlas, e.atlas) : prior.atlas;
  const stars = (prior.stars || 0) | (e.stars || 0),
    systems = (prior.systems || 0) | (e.bits || 0);
  if (atlas === prior.atlas && stars === (prior.stars || 0) && systems === (prior.systems || 0)) return;
  const row = (player.data['lens-1'] ??= {});
  if (atlas) row.atlas = atlas;
  Object.assign(row, { stars, systems });
  player.save();
}
const parts = ['Scout', 'Amber tracks', 'Polar lights', 'Comet pack', 'Twin antenna', 'Crater drone'];
export function incident(w, day) {
  const weather = (w + day) % 3,
    stop = 1 + ((w * 7 + day * 5) % 4);
  // Each side travels four tiles. An incident takes one tick on the way in.
  return {
    weather,
    stop,
    power: [12, 11, 10][weather],
    label: ['Clear sky', 'Dust squall', 'Night shift'][weather],
    failure: ['Damaged rail', 'Filter jam', 'Frozen valve'][(day + w * 2) % 3],
  };
}
export function dispatchPair(plan, event) {
  if (
    !Array.isArray(plan) ||
    !plan.length ||
    plan.length > 12 ||
    !plan.every((v) => Number.isInteger(v) && v >= 0 && v <= 3)
  )
    return null;
  let x = 0,
    y = 8,
    battery = event.power,
    parcel = 0,
    message = 'Waiting at the factory';
  const frames = [[x, y, battery, parcel, message]];
  for (const [i, move] of plan.entries()) {
    if (i === event.stop && move !== 0) {
      message = event.failure + ' · hold both robots on tick ' + (i + 1);
      frames.push([x, y, battery, parcel, message]);
      break;
    } else if (move === 3) {
      if (x === y && x >= 4 && x <= 6 && parcel === 0) {
        parcel = 1;
        message = 'Cargo passed to the courier';
      } else message = 'Handoff needs both robots at the same stop between 4 and 6';
    } else if (move === 1 || move === 2) {
      if (!battery) {
        message = 'No energy left';
        frames.push([x, y, battery, parcel, message]);
        break;
      }
      if (move === 1 && x < 8 && !parcel) {
        x++;
        battery--;
        message = 'Loader east';
      } else if (move === 2 && (parcel ? y < 8 : y > 0)) {
        y += parcel ? 1 : -1;
        battery--;
        message = parcel ? 'Courier returning' : 'Courier west';
      } else message = 'Travel blocked';
    } else message = i === event.stop ? 'Fault cleared' : 'Hold position';
    if (parcel && y === 8) {
      parcel = 2;
      message = 'Delivered to the habitat';
    }
    frames.push([x, y, battery, parcel, message]);
    if (parcel === 2) break;
  }
  return { frames, won: parcel === 2 };
}
export function freight(panel, { week: w, player, execute, stop }) {
  const shared = player.data['lens-1'] || {},
    atlas = terrain(shared.atlas || emptyAtlas).slice(4);
  if(shared.grid)panel.append(disclose('Our four cities · weekly connections',
      note('A successful tutorial project adds a supply link for its week. Each city receives crates from the previous city. This is your last combined classroom map on this device.'),
      dispatchMap(shared.grid)));
  const sky = incident(w, today()),
    saved = () => (player.data['lens-' + w] ??= {});
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 960;
  canvas.height = 448;
  canvas.setAttribute('role', 'img');
  const draw = renderer(canvas),
    reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const state = note(''),
    result = status('cargoResult'),
    timeline = node('ol'),
    gear = node('div');
  const source = node('textarea', '', 'rover-notes');
  source.id = 'cargoCode';
  source.spellcheck = false;
  source.rows = 6;
  source.maxLength = 3200;
  source.setAttribute('aria-label', 'Python dispatch orders');
  source.value =
    player.data['lens-' + w]?.robots ?? '# 0 hold, 1 loader, 2 courier, 3 pass\norders = [1, 2, 3]';
  const unlocked = () =>
    Array.from({ length: 14 }, (_, i) => (player.data['lens-' + (i + 1)]?.badges & 1 ? 1 + (i % 5) : 0));
  let part = shared.part || 0;
  function inventory() {
    const available = [...new Set([0, ...unlocked()])];
    if (!available.includes(part)) part = 0;
    gear.replaceChildren(
      field(
        'cargoPart',
        'Collected equipment · appearance only',
        available.map((j) => [j, parts[j]]),
        part,
        (v) => {
          part = +v;
          (player.data['lens-1'] ??= {}).part = part;
          player.save();
          paint();
        },
      ),
    );
  }
  inventory();
  let angle = -0.14,
    frame,
    frames = [[0, 8, sky.power, 0, 'Ready']],
    time = 0,
    paused = reduced.matches;
  const star = (i) => shared.stars & (1 << i);
  let built = unlocked();
  function paint() {
    const index = Math.min(Math.floor(time), frames.length - 1);
    const here = frames[index],
      next = frames[Math.min(index + 1, frames.length - 1)];
    const mix = (k) => here[k] + (next[k] - here[k]) * Math.min(1, time - index);
    const label =
      'Tick ' +
      index +
      ' · ' +
      here[4] +
      ' · ' +
      here[2] +
      ' energy · loader ' +
      here[0] +
      ' / courier ' +
      here[1];
    if (state.textContent !== label) {
      state.textContent = label;
      canvas.setAttribute('aria-label', label);
    }
    const city = (prism, shadow) => {
      const block = (x, y, z, a, b, h, c, n = 4, top = 1) => prism(x, y, z, a, b, h, palette[c], n, top);
      // Permanent depot, photovoltaic wings and the landing pad behind the class plots.
      const dome = (x, z, r) => {
        shadow(x - 0.4, z, r * 1.1, r * 0.56);
        block(x, 0, z, r, r, 0.6, 1, 10);
        block(x, 0.6, z, r, r, 0.28, 4, 10);
        block(x, 0.88, z, r, r, 0.55, 2, 10, 0.86);
        block(x, 1.43, z, r * 0.86, r * 0.86, 0.8, 5, 10, 0.36);
        block(x, 2.23, z, r * 0.36, r * 0.36, 0.05, 3, 10);
        block(x, 0.08, z - r, 0.52, 0.35, 1, 0);
      };
      for (const side of [-1, 1]) {
        dome(side * 12, 2, 1.8);
        dome(side * 12, 6.4, 1.5);
        block(side * 12, 0.12, 4.2, 0.6, 3.2, 0.65, 3);
        for (let k = 0; k < 3; k++) {
          const u = side * (4.6 + k * 2.1);
          for (let j = 0; j < 2; j++) {
            const v = 12.5 + 1.7 * j;
            block(u, 0, v, 0.15, 0.15, 0.93, 1);
            block(u, 0.93, v, 1.39, 0.99, 0.12, 7);
            block(u, 1.05, v, 0.05, 0.92, 0.02, 2);
            block(u, 1.06, v, 1.35, 0.034, 0.02, 2);
          }
        }
        for (let i = 0; i < 4; i++)
          block(
            side * 9.5 + 0.72 * i - 0.99,
            1.2,
            -4.08,
            0.2,
            0.18,
            0.41,
            i === Math.floor(time * 3) % 4 ? 4 : 0,
          );
      }
      shadow(0, 13, 3, 1);
      block(0, 0, 13, 3.4, 3.4, 0.26, 1, 10);
      block(0, 0.26, 13, 3, 3, 0.13, 4, 10);
      block(0, 0.39, 13, 0.96, 0.96, 0.75, 0, 8, 0.65);
      block(0, 1.14, 13, 0.89, 0.89, 3.7, 3, 8);
      block(0, 3.4, 13, 0.9, 0.9, 0.55, 1, 8);
      block(0, 4.84, 13, 0.89, 0.89, 1.8, 6, 8, 0.04);
      for (const d of [-1, 1]) {
        block(d * 0.99, 0.4, 13, 0.49, 0.49, 2.1, 6, 6, 0.85);
        block(d * 0.99, 2.5, 13, 0.42, 0.42, 0.65, 3, 6, 0.04);
      }
      for (let i = 0; i < 35; i++) {
        const x = ((i % 7) - 3) * 3,
          z = 1.3 + Math.floor(i / 7) * 2.25;
        const value = atlas[i] || 0,
          level = value ? Math.ceil(value / 3) : i < 14 && (star(i) || built[i]) ? 1 : 0;
        if (!level) {
          block(x, 0, z, 1.56, 1.14, 0.04, 1, 6);
          block(x, 0.04, z, 1.45, 1.03, 0.03, 7, 6);
          continue;
        }
        const h = level * 0.65;
        shadow(x, z, 1.1, 0.55);
        block(x, 0, z, 1, 1, h, 2, 6);
        block(x, h, z, 1.03, 1.03, 0.25, i < 14 && star(i) ? 5 : 4, 6);
        block(x, h + 0.25, z, 1, 1, 0.45, 3, 6, 0.4);
      }
      // A conveyor, freight tram and animated piston run behind the loading platforms.
      block(0, 0.02, -1, 16, 0.35, 0.1, 1);
      const tram = 9.5 * Math.sin(time * 0.5);
      for (let i = 0; i < 3; i++) block(tram - i * 1.35, 0.22, -1, 0.82, 0.6, 0.58, i ? 2 : 4);
      for (const side of [-1, 1]) {
        block(side * 9.5, 0.02, -3, 1.45, 1.4, 2.25, 3, 6);
        block(side * 9.5, 2.27, -3, 0.94, 0.94, 0.35, 5, 6);
        block(side * 9.5, 2.62, -3, 0.41, 0.41, 1.25 + 0.54 * Math.sin(time * 4 + side), 1, 6);
      }
      for (let i = 0; i < 9; i++) {
        const u = (i - 4) * 2;
        block(u, 0.02, -5.2, 1.25, 2.25, 0.13, 1);
        block(u, 0.16, -5.2, 1.18, 0.06, 0.01, i >= 4 && i <= 6 ? 5 : 2);
        block(u, 0.16, -6.65, 1.14, 0.14, 0.09, i >= 4 && i <= 6 ? 5 : 2);
      }
      for (const k of [0, 1]) {
        const x = (mix(k) - 4) * 2,
          z = -4.45 - k * 1.48;
        shadow(x, z, 0.97, 0.5);
        const colour = k ? 5 : [4, 6, 2, 7, 3, 4][part];
        for (const dir of [-1, 1])
          for (const a of [-1, 1]) block(x + dir * 0.51, 0.1, z + a * 0.4, 0.27, 0.27, 0.38, 0, 6);
        block(x, 0.44, z, 0.93, 0.7, 0.48, colour);
        block(x - 0.48, 0.92, z, 0.29, 0.55, 0.34, 2);
        if (!k && part > 0)
          for (let j = 0; j < 1 + (part % 3); j++)
            block(x - 0.61, 0.98, z - 0.27 + j * 0.28, 0.052, 0.052, 0.8, colour);
        if (k === Number(here[3] > 0)) block(x + 0.24, 0.93, z, 0.45, 0.45, 0.57, 4);
      }
    };
    draw(time, [], [0, 1, 1, 0, 0], [0, 0], angle, null, {
      paint: city,
      weather: sky.weather,
      hideRover: true,
    });
    const c = canvas.getContext('2d');
    c.fillStyle = palette[0];
    c.fillRect(15, 13, 237, 37);
    c.fillRect(652, 13, 292, 37);
    c.fillStyle = palette[5];
    c.font = 'bold 19px monospace';
    c.fillText('SOL ' + String(w).padStart(2, '0') + '  /  ' + sky.label.toUpperCase(), 26, 38);
    c.fillStyle = palette[3];
    c.fillText('TICK ' + String(index).padStart(2, '0'), 664, 38);
    for (let j = 0; j < sky.power; j++) {
      c.fillStyle = palette[j < here[2] ? 4 : 1];
      c.fillRect(763 + j * 14, 23, 10, 17);
    }
    c.fillStyle = palette[0];
    c.fillRect(15, 397, 230, 37);
    c.fillStyle = palette[4];
    c.fillText('LOADER ' + here[0], 26, 422);
    c.fillStyle = palette[5];
    c.fillText('COURIER ' + here[1], 132, 422);
  }
  let last = 0;
  function loop(now) {
    if (!canvas.isConnected || paused || document.hidden) return;
    if (now - last >= 60) {
      time += Math.min(110, now - last) / 660;
      last = now;
      paint();
    }
    frame = requestAnimationFrame(loop);
  }
  function play() {
    cancelAnimationFrame(frame);
    paint();
    if (!paused) {
      last = performance.now();
      frame = requestAnimationFrame(loop);
    }
  }
  const toggle = action('cargoPause', paused ? 'Play motion' : 'Pause motion', () => {
    paused = !paused;
    toggle.textContent = paused ? 'Play motion' : 'Pause motion';
    play();
  });
  const run = action('cargoRun', 'Dispatch robots', async () => {
    const text = source.value;
    run.disabled = true;
    const out = await execute(text + '\nsamples = orders', result);
    run.disabled = false;
    if (!out || !source.isConnected || text !== source.value) return;
    const trip = dispatchPair(out.samples, sky);
    if (!trip) {
      result.textContent = 'Set orders to a list of 1–12 whole numbers from 0 to 3.';
      return;
    }
    frames = trip.frames;
    time = paused ? frames.length - 1 : 0;
    play();
    timeline.replaceChildren(
      ...frames.map(([x, y, b, , m], i) =>
        node('li', 'Tick ' + i + ' · ' + m + ' · ' + x + ' / ' + y + ' · ' + b + ' energy'),
      ),
    );
    result.textContent = trip.won
      ? 'Supply restored · ' + parts[1 + ((w - 1) % 5)] + ' collected.'
      : 'Delivery incomplete. Check the first blocked tick below.';
    if (trip.won) {
      saved().badges = (saved().badges || 0) | 1;
      player.save();
      built = unlocked();
      inventory();
      paint();
    }
  });
  source.oninput = () => {
    stop();
    saved().robots = source.value;
    player.save();
  };
  const controls = group(
    toggle,
    action('cargoReplay', 'Replay', () => {
      time = 0;
      paused = false;
      toggle.textContent = 'Pause motion';
      play();
    }),
    ...[-1, 1].map((d) =>
      action('', d < 0 ? 'Rotate left' : 'Rotate right', () => {
        angle += 0.3 * d;
        paint();
      }),
    ),
  );
  panel.append(
    node('h2', 'Mars · the supply line'),
    note(
      'Week ' +
        w +
        ' · ' +
        sky.label +
        ' · ' +
        sky.power +
        ' energy. ' +
        sky.failure +
        ' on tick ' +
        (sky.stop + 1) +
        '. Hold both robots on that tick.',
    ),
    canvas,
    state,
    controls,
    box(
      node('strong', 'Deliver one cargo pod in at most 12 ticks'),
      note(
        'The loader starts at 0 and moves east (1). The courier starts at 8 and moves west (2). Pass the pod at a shared stop from 4 to 6 (3). The courier then moves east (2) to 8. Each move costs one energy. Use 0 to wait.',
      ),
      source,
      group(run, action('cargoStop', 'Stop Python', stop)),
      result,
      timeline,
      gear,
    ),
    disclose(
      'Our semester colony',
      note(
        'The lecturer carries the shared map between classes. This view combines public buildings seen on this device with your deliveries. Mint lights mark the weeks the class powered up.',
      ),
      note(
        'Class beacons · ' + Array.from({ length: 14 }, (_, i) => i + 1 + (star(i) ? ' ✓' : ' –')).join('  '),
      ),
      note(subsystem.map((n, j) => n + (shared.systems & (1 << j) ? ' ✓' : ' –')).join(' · ')),
      note(
        'Class plots built · ' +
          atlas.filter(Boolean).length +
          ' / 35. Solo supply routes completed · ' +
          unlocked().filter(Boolean).length +
          ' / 14.',
      ),
    ),
  );
  play();
  document.addEventListener('visibilitychange', play);
  return () => {
    cancelAnimationFrame(frame);
    document.removeEventListener('visibilitychange', play);
  };
}
