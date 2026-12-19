import { action, group, node, note, box, field, status, disclose } from './study-tools.js';
import { topic } from './study-bank.js';
import { weeklyGoals } from './contests.js';

// Small software 3-D renderer. Coordinates are metres in a right-handed
// world. Rotate the camera, perspective divide and paint the far faces first.
const tau = 2 * Math.PI;
const paint = ['#ff974d', '#35e9d0', '#cec2ff', '#f4e757'];
const dark = '#19263c',
  white = '#fff3da',
  steel = '#557695',
  light = '#a7eaff';
const sin = Math.sin,
  cos = Math.cos;
const beacon = (i) => [13 * sin((tau * i) / 14), 13 * cos((tau * i) / 14)];
const robots = ['Solo', 'Kite', 'Hex', 'Orion'];
const ranks = [0, 1, 4, 8];
const clamp = (x) => Math.max(-16, Math.min(16, x));
export function collection(data) {
  return weeklyGoals.map((name, i) => {
    const w = i + 1,
      quest = !!data['supply-' + w],
      paper = !!data['flight-' + w]?.practised;
    return { name, w, quest, paper, earned: quest || paper || !!data['week-' + w]?.solved };
  });
}
export function renderer(canvas) {
  const c = canvas.getContext('2d'),
    width = canvas.width,
    height = canvas.height;
  const sky = c.createLinearGradient(0, 0, 0, height * 0.53);
  sky.addColorStop(0, '#131b3d');
  sky.addColorStop(0.57, '#995979');
  sky.addColorStop(1, '#ffbd73');
  return function draw(time, card, parts, position, angle, film, city) {
    const [colour, body, roof, style, pet] = parts;
    const accent = paint[colour],
      [x, z] = position;
    const finish = film != null;
    const lift = finish ? 28 * Math.pow(Math.max(0, film - 0.45), 2) : 0;
    const yaw = angle + (finish ? film * tau : 0);
    const pitch = city?.camera===2?1.49:city?.camera===1?.34:city?.circuit ? 0.68 : city ? city.close ? 0.42 : 0.54 : finish ? 0.27 + 0.33 * film : 0.235,
      distance = city?.camera===1?(city.close?10:15):city?.circuit ? city.close ? 23 : 31 : city ? city.close ? 16 : city.wide ? 35 : 30 : finish ? 12 + 12 * film : 11;
    const [cx, cz] = city && !city.close && city.camera!==1 ? [0,0] : finish ? [0, 0] : position;
    const cy = finish ? 1 + lift : 1.32;
    const focal = 660;
    const view = ([u, v, w]) => {
      const a = u - cx,
        b = v - cy,
        d = w - cz;
      const depth = d * cos(yaw) + a * sin(yaw);
      const h = distance + depth * cos(pitch) - b * sin(pitch);
      return [
        width / 2 + (focal * (a * cos(yaw) - d * sin(yaw))) / h,
        height * 0.56 - (focal * (b * cos(pitch) + depth * sin(pitch))) / h,
        h,
      ];
    };
    const faces = [];
    function face(pts, fill, shade = 0) {
      const vertices = pts.map(view);
      if (vertices.some((p) => p[2] < 0.45)) return;
      faces.push({ vertices, fill, shade, depth: vertices.reduce((a, p) => a + p[2], 0) / vertices.length });
    }
    function prism(x, y, z, a, b, h, fill, n = 4, top = 1, rot = Math.PI / 4) {
      const bottom = [],
        cap = [];
      for (let i = 0; i < n; i++) {
        const u = a * cos(rot + (i * tau) / n),
          v = b * sin(rot + (i * tau) / n);
        bottom.push([x + u, y, z + v]);
        cap.push([x + u * top, y + h, z + v * top]);
      }
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        if ((cap[j][0] - cap[i][0]) * cos(yaw) - (cap[j][2] - cap[i][2]) * sin(yaw) < 0 && top === 1) continue;
        face([bottom[i], bottom[j], cap[j], cap[i]], fill, 0.24 + 0.21 * cos(rot + ((i + 0.5) * tau) / n - 0.35));
      }
      face(cap, fill);
    }
    const ground = city ? height * .245 : height * 0.56 - focal * Math.tan(pitch);
    const night=city?.weather===2, dust=city?.weather===1;
    c.fillStyle = night?dark:dust?paint[0]:sky;
    c.fillRect(0, 0, width, height);
    c.fillStyle = '#ffedb5';
    c.beginPath();
    c.arc(width * (night?.28:.74), ground - 23, night?17:34, 0, tau);
    c.fill();
    for (let i = 0; i < 95; i++) c.fillRect((i * 433) % width, (i * i * 17) % 130, i % 8 ? 1 : 2, 1);
    for (let band = 0; band < 3; band++) {
      c.fillStyle = ['#b96965', '#a34e4d', '#cc704b'][band];
      c.beginPath();
      c.moveTo(0, height);
      for (let i = 0; i <= width + 20; i += 20)
        c.lineTo(i, ground + band * 25 - 16 + 18 * sin(i / 68 + yaw * 4 + band * 3) + 7 * sin(i / 22 + band));
      c.lineTo(width, height);
      c.fill();
    }
    for (let i = 0; i < 85; i++) {
      const u = 29 * sin(5.74 * i),
        v = 25 * cos(1.9 * i);
      const p = view([u, 0, v]);
      if (p[2] > 1 && p[1] < height + 10 && (!city || p[1] > ground + 44)) {
        c.fillStyle = i % 2 ? '#be5c46' : '#e08b5a';
        c.beginPath();
        c.ellipse(p[0], p[1], 380 / p[2], 60 / p[2], 0, 0, tau);
        c.fill();
      }
    }
    function shadow(u, v, w, d) {
      const [a, b, depth] = view([u, 0, v]);
      if (depth < 1) return;
      c.fillStyle = 'rgba(73,27,50,.39)';
      c.beginPath();
      c.ellipse(a, b, (w * focal) / depth, (d * focal) / depth, 0.05, 0, tau);
      c.fill();
    }
    // Project coplanar lane paint before the raised geometry. Depth sorting the
    // centre of a full-length strip can otherwise hide vehicles near its ends.
    function groundStrip(x, z, span, width, fill) {
      const corners = [[-1,-1],[1,-1],[1,1],[-1,1]].map(([i,j]) =>
        view([x + i * span / 2, 0, z + j * width / 2]));
      if (corners.some(p => p[2] < 0.45)) return;
      c.fillStyle = fill;
      c.beginPath();
      for (const [u,v] of corners) c.lineTo(u,v);
      c.closePath();
      c.fill();
    }
    if (!city?.hideRover) shadow(x - 0.3, z, 1.83, 0.61);
    if (!city) shadow(0, 4, 6, 1.12);
    if (!city?.hideRover) {
      for (let i = 0; i < 8; i++) {
        for (const sign of [-1, 1]) {
          const u = x + sign * 0.86 * cos(angle) - (2 + 0.48 * i) * sin(angle),
            v = z - sign * 0.86 * sin(angle) - (2 + 0.48 * i) * cos(angle);
          const [a, b, d] = view([u, 0, v]);
          if (d > 1) {
            c.fillStyle = 'rgba(107,46,39,.33)';
            c.fillRect(a - 110 / d, b, 220 / d, 43 / d);
          }
        }
      }
    }
    for (let i = 0; i < 43; i++) {
      const [u, v] = [17 * cos(i * 9.1), 16 * sin(i * 2.3)];
      const r = 0.14 + (i % 6) * 0.08;
      if (city?.circuit && Math.abs(u) < 11 && Math.abs(v) < 6.5) continue;
      if (Math.hypot(u - x, v - z) > 2) prism(u, 0, v, r, r, r * 0.7, i % 2 ? '#994441' : '#b2553e', 5, 0.45);
    }
    if (city) city.paint(prism,shadow,groundStrip,face);
    else {
    // The central spaceport and two modular habitats.
    for (const dir of [-1, 1]) {
      const a = dir * 3;
      prism(a, 0, 4, 1.95, 1.95, 1.7, white, 8);
      prism(a, 1.25, 4, 2.02, 2.02, 0.33, style === 1 ? light : steel, 8);
      prism(a, 1.7, 4, 2, 2, [0.3, 1.3, 0.7][roof], style === 2 ? accent : white, 8, [1, 0.1, 0.65][roof]);
      prism(a, 0, 2.2, 0.62, 0.32, 1.25, dark);
      for (let j = 0; j < style + 1; j++)
        prism(a + dir * (2 + j * 0.8), 0, 4, 0.46, 1.3, 0.77, style === 1 ? '#78e5b2' : steel);
    }
    prism(0, 0, 4, 1.6, 1.6, 0.18, steel, 10);
    prism(0, lift + 0.18, 4, 0.59, 0.59, 2.9, white, 8);
    prism(0, lift + 3.08, 4, 0.59, 0.59, 1.2, accent, 8, 0.01);
    if (lift > 0.01) prism(0, lift - 1.2, 4, 0.13, 0.13, 1.45, '#ffd575', 6, 3);
    for (const r of card) {
      const [u, v] = beacon(r.w - 1);
      prism(u, 0, v, 0.42, 0.42, 1.1, dark, 6, 0.6);
      prism(u, 1.1, v, 0.46, 0.46, 0.53, r.earned ? accent : steel, 6);
      if (r.quest) prism(u, 1.65, v, 0.38, 0.38, 0.55, light, 5, 0.01);
    }
    }
    if(!city?.hideRover){
    // Six independently positioned wheels, chassis, sensor and articulated mast.
    for (const dir of [-1, 1])
      for (let i = -1; i <= 1; i++) {
        prism(x + dir * 0.89, 0.03, z + 0.76 * i, 0.45, 0.47, 0.57, dark, 6);
        prism(x + dir * 0.89, 0.6, z + 0.76 * i, 0.25, 0.25, 0.07, steel, 6);
      }
    prism(x, 0.43, z, 1.07, 1.74, 0.6, accent);
    prism(x, 0.53, z - 1.25, 0.98, 0.1, 0.32, dark);
    for (const dir of [-1, 1]) prism(x + dir * 0.5, 0.65, z - 1.32, 0.14, 0.09, 0.12, light);
    for (const dir of [-1, 1]) prism(x + dir * 0.445, 1.98, z - 0.25, 0.12, 0.08, 0.16, dark);
    prism(x + 0.61, 1.11, z + 0.66, 0.055, 0.055, 1.18, dark);
    prism(x + 0.61, 2.29, z + 0.66, 0.085, 0.085, 0.11, accent, 6);
    prism(x, 1.03, z, 1, 1.46, [0.28, 0.54, 0.2][body], white, body === 1 ? 8 : 4, 0.76);
    if (body === 2) for (const dir of [-1, 1]) prism(x + dir * 1.19, 1.06, z, 1, 0.95, 0.08, steel);
    prism(x, 1.12, z, 0.12, 0.12, 0.89, dark);
    prism(x, 1.93, z, 0.55, 0.32, 0.36, white);
    prism(x, 2, z - 0.23, 0.42, 0.09, 0.19, light);
    if (pet) {
      const u = x + 1.9,
        v = z + 0.6 * sin(time),
        y = 1.6 + 0.14 * cos(3 * time);
      prism(u, y, v, 0.5, 0.45, 0.53, paint[pet], pet === 1 ? 4 : pet === 2 ? 6 : 8, 0.81);
      prism(u, y + 0.16, v - 0.33, 0.33, 0.09, 0.22, dark);
      for (const dir of [-1, 1]) prism(u + dir * 0.44, y + 0.22, v, 0.32, 0.25, 0.08, white);
    }
    }
    faces.sort((a, b) => b.depth - a.depth);
    for (const { vertices, fill, shade } of faces) {
      c.beginPath();
      for (const [a, b] of vertices) c.lineTo(a, b);
      c.closePath();
      c.fillStyle = fill;
      c.fill();
      if (shade) {
        c.fillStyle = 'rgba(26,17,47,' + shade + ')';
        c.fill();
      }
    }
    if(city?.weather!=null){
      if(night||dust){
       c.save();c.globalAlpha=night?.36:.15;
       c.fillStyle=night?dark:paint[0];c.fillRect(0,0,width,height);c.restore();
      }
      if(dust||city.weather===3){
       c.save();c.globalAlpha=.65;
       c.fillStyle=dust?white:paint[3];
       for(let i=0;i<89;i++){
        const u=(i*271+time*91)%(width+120)-60,v=(i*i*373)%height;
        c.fillRect(u,v,dust?15+i%39:3,1+i%2);
       }
       c.restore();
      }
    }
    if (city) return;
    const heading = finish
      ? film < 0.35
        ? '01   /   THE SETTLEMENT'
        : film < 0.7
        ? '02   /   LIFT-OFF'
        : 'ENGG1001   /   GRADUATE'
      : 'ARES   /   SURVEY   ' + String(card.filter((r) => r.earned).length).padStart(2, '0') + ' • 14';
    c.fillStyle = 'rgba(12,18,40,.8)';
    c.fillRect(0, 0, width, 47);
    c.fillStyle = white;
    c.font = 'bold 19px monospace';
    c.fillText(heading, 20, 31);
    c.fillStyle = accent;
    c.fillText(
      finish ? 'MISSION COMPLETE' : robots[pet].toUpperCase() + '   ' + x.toFixed(1) + ' / ' + z.toFixed(1),
      width - 229,
      31,
    );
    if (finish && film > 0.75) {
      c.fillStyle = 'rgba(14,25,49,.86)';
      c.fillRect(0, height - 105, width, 105);
      c.fillStyle = white;
      c.font = 'bold 26px system-ui';
      c.fillText('Fourteen systems online. Welcome home.', 28, height - 49, width-56);
      c.font = '17px monospace';
      c.fillText('CODE ROVER   /   ENGINEERING CREW', 28, height - 18);
    }
  };
}
export function planetWalk(panel, { player, week, open, mission }) {
  const cards = collection(player.data),
    count = cards.filter((c) => c.earned).length;
  const data = (player.data['flight-1'] ??= {});
  const parts = [...(data.base || [0, 0, 0, 0, 0])];
  if (count < ranks[parts[4]]) parts[4] = 0;
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.id = 'survey';
  canvas.width = 960;
  canvas.height = 470;
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'img');
  const draw = renderer(canvas),
    info = status('surveyText');
  let intro = true,
    angle = -0.49,
    pos = [0, -2],
    frame,
    start,
    flight,
    graduating = false,
    elapsed = 0,
    playing = false;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  function describe() {
    const msg = graduating
      ? 'Graduation · Your spacecraft rises above two habitats and launches home. All 14 cards collected.'
      : 'Rover at ' +
        pos.map((v) => v.toFixed(1)).join(', ') +
        ' m · ' +
        robots[parts[4]] +
        ' · ' +
        count +
        ' cards. Use arrows to drive and turn. Select a weekly site to travel there.';
    canvas.setAttribute('aria-label', msg);
    info.textContent = msg;
  }
  function pause() {
    cancelAnimationFrame(frame);
    playing = false;
  }
  function tick(now) {
    if (!playing || !canvas.isConnected) return;
    elapsed += (now - start) / 1000;
    start = now;
    if (flight) {
      const k = Math.min(1, elapsed / 3),
        s = k * k * (3 - 2 * k);
      pos = flight.from.map((a, i) => a + (flight.to[i] - a) * s);
      if (k === 1) {
        flight = null;
        describe();
      }
    }
    draw(
      elapsed,
      cards,
      parts,
      pos,
      angle + (intro ? 0.45 * (1 - Math.min(1, elapsed / 3)) ** 2 : 0),
      graduating ? Math.min(1, elapsed / 12) : null,
    );
    if (elapsed >= 3) intro = false;
    if (gradAndDone() || reduced || (!intro && !graduating && !flight && !parts[4])) pause();
    else frame = requestAnimationFrame(tick);
  }
  const gradAndDone = () => graduating && elapsed >= 12;
  function play() {
    pause();
    playing = true;
    start = performance.now();
    if (reduced) elapsed = graduating ? 12 : 4;
    tick(start);
  }
  function drive(turn, step) {
    intro = false;
    flight = null;
    graduating = false;
    angle += (turn * Math.PI) / 8;
    pos = [clamp(pos[0] + step * sin(angle)), clamp(pos[1] + step * cos(angle))];
    describe();
    draw(elapsed, cards, parts, pos, angle, null);
  }
  const controls = [
    ['Left', -1, 0],
    ['Up', 0, 1],
    ['Down', 0, -1],
    ['Right', 1, 0],
  ];
  canvas.onkeydown = (e) => {
    const control = controls.find(([name]) => e.key === 'Arrow' + name);
    if (control) {
      e.preventDefault();
      drive(control[1], control[2]);
    }
  };
  function setting(i, name, options) {
    return field(
      'build' + i,
      name,
      options.map((v, j) => [j, v]),
      parts[i],
      (v) => {
        parts[i] = +v;
        data.base = [...parts];
        player.save();
        drive(0, 0);
        if (parts[4]) play();
      },
    );
  }
  const bay = disclose(
    'Build your rover and settlement',
    group(
      setting(0, 'Finish', ['Solar', 'Lagoon', 'Iris', 'Citrine']),
      setting(1, 'Body', ['Trail', 'Cabin', 'Solar wings']),
      setting(2, 'Habitat', ['Lookout', 'Spire', 'Dome']),
      setting(3, 'Annex', ['Lab', 'Greenhouse', 'Depot']),
      setting(
        4,
        'Companion',
        robots.filter((_, i) => ranks[i] <= count),
      ),
    ),
    note('Kite joins at 1 card, Hex at 4 and Orion at 8. Each live supply drop adds a beacon light.'),
  );
  const album = node('div', '', 'rover-grid');
  for (const r of cards) {
    const card = box(
      node('strong', (r.earned ? '★ ' : '◇ ') + String(r.w).padStart(2, '0') + ' · ' + r.name),
      note(topic(r.w) + (r.quest ? ' · Supply drop' : '') + (r.paper ? ' · Paper checked' : '')),
      group(
        action('visit' + r.w, 'Drive there', () => {
          intro = false;
          graduating = false;
          flight = { from: pos, to: beacon(r.w - 1).map((v) => v * 1.19) };
          angle = Math.atan2(-flight.to[0], -flight.to[1]);
          elapsed = 0;
          info.textContent = 'Travelling to the ' + r.name + '.';
          play();
        }),
        action('cardMission' + r.w, 'Mission', () => mission(r.w)),
        action('cardPaper' + r.w, 'Paper', () => open('paper', r.w)),
      ),
    );
    album.append(card);
  }
  const grad = action('graduate', 'Launch graduation', () => {
    flight = null;
    graduating = true;
    elapsed = 0;
    describe();
    play();
  });
  grad.disabled = count < 14;
  panel.append(
    node('strong', 'Mars survey · Week ' + week, 'rover-title'),
    canvas,
    group(
      ...controls.map(([name, turn, step]) =>
        action('drive' + name, { Up: 'Forward', Down: 'Back' }[name] || name, () => drive(turn, step)),
      ),
      action('toggleDrive', 'Pause / resume', () => (playing ? pause() : play())),
      grad,
    ),
    info,
    bay,
    node('strong', 'Engineering cards · ' + count + ' / 14'),
    note(
      'Complete a mission, check your paper or contribute to a successful weekly quest. Collect every card to launch the graduation flight. You can explore every site now.',
    ),
    album,
  );
  describe();
  play();
  return pause;
}
