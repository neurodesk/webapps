// Original low-resolution sprites and terrain. Coordinates are in game pixels,
// independent of the surrounding workspace and its light or dark theme.
const rover = [
  '        r              ',
  '        w              ',
  '        k  kkkkkkkkk   ',
  '        k kwWWWWWWWwk  ',
  '        k kWkkkkkkkWk  ',
  '        k kWkcckcckWk  ',
  '        k kWkcckcckWk  ',
  '        k ksWwwwwwWsk  ',
  '        k  kkkkkkkkk   ',
  '   kkkkkk    kwk       ',
  '  kccaccak   kwk       ',
  ' kkaakaakk kkkkkkkkkk  ',
  '  kkkkkkkkkwwwwwwwwwkk ',
  ' kWWWWWWWWWssWoooWWyyk ',
  ' kkssoookssssksssksskk ',
  '   kkkkkkkkkkkkkkkkk   ',
  '  kkkkk   kkkk   kkkkk ',
  ' kkswskk kkswskk kkswskk',
  ' kswkwsk kswkwsk kswkwsk',
  ' kkswskk kkswskk kkswskk',
  '  kkkkk   kkkk   kkkkk ',
];

const paint = {
  k: '#17172d', s: '#665179', w: '#bbbadd', W: '#fff5dd', o: '#ff7248',
  a: '#327cb9', c: '#72fff6', r: '#ff426b', y: '#ffda6c',
};
export const paints = [
  { name: 'Lunar white', missions: 0, body: paint.W, trim: paint.w },
  { name: 'Aurora mint', missions: 1, body: paint.c, trim: paint.a },
  { name: 'Solar gold', missions: 4, body: paint.y, trim: paint.o },
  { name: 'Comet pink', missions: 8, body: '#ffb6ed', trim: '#dc52ac' },
  { name: 'Supernova', missions: 14, body: paint.y, trim: paint.c },
];
const skies = [
  ['#131635', '#413176', '#d45e85', '#ffac6d', '#864073', '#562756', '#be534e', '#ff925c', '#723247'],
  ['#081f39', '#164d79', '#58a2b4', '#ffcd9f', '#45608b', '#313761', '#a34e52', '#ffac6d', '#633348'],
  ['#180f35', '#4b2770', '#9e5599', '#ffc28e', '#803d88', '#452656', '#894367', '#ea7b74', '#512446'],
];

export function crewIcon(index) {
  const canvas = document.createElement('canvas');
  canvas.className = 'nd-plot-canvas';
  canvas.width = 24;
  canvas.height = rover.length;
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d');
  const colour = [paint.c, paint.o, paint.y, paints[3].body, paint.W, paint.r][index];
  rover.forEach((line, y) => [...line].forEach((key, x) => {
    if (key === ' ') return;
    ctx.fillStyle = key === 'W' || key === 'c' ? colour : paint[key];
    ctx.fillRect(x, y, 1, 1);
  }));
  return canvas;
}

export function landscape(canvas) {
  const ctx = canvas.getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let fraction = 0;
  let finish = false;
  let scene = 0;
  let frame;
  let livery = paints[0];
  const box = (x, y, w, h, color) => {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), w, h);
  };
  const sparkle = (x, y, size, colour) => {
    box(x - size, y, 1 + 2 * size, 1, colour);
    box(x, y - size, 1, 1 + 2 * size, colour);
  };

  function draw(time = 0) {
    const w = canvas.width;
    const start = Math.round(w * 0.12);
    const end = Math.round(w * 0.87);
    const x = Math.round(start + (end - start) * fraction);
    const [night, blue, pink, glow, far, dark, sand, light, shade] = skies[scene % skies.length];
    const sky = ctx.createLinearGradient(0, 0, 0, 65);
    [night, blue, pink, glow].forEach((colour, i) => sky.addColorStop(i / 3, colour));
    box(0, 0, w, 94, sky);
    let seed = 93 + 112 * scene;
    const rand = n => {
      seed = (seed * 16807) % 2147483647;
      return Math.floor(n * seed / 2147483647);
    };
    for (let i = 0; i < w / 3; i++) {
      sparkle(rand(w), rand(43), i % 13 ? 0 : 1, [paint.W, paint.w, pink][i % 3]);
    }
    // A crescent with pixel bands and a thin, tilted ring.
    const moon = Math.round(w * 0.68);
    const disc = (cx, cy, radius, colour) => {
      for (let j = -radius; j <= radius; j++) {
        const dx = Math.floor(Math.sqrt(radius * radius - j * j));
        box(cx - dx, cy + j, 2 * dx + 1, 1, colour);
      }
    };
    disc(moon, 23, 13, light);
    disc(moon - 2, 21, 11, paint.y);
    disc(moon - 4, 20, 9, '#ffe8a2');
    box(moon - 2, 20, 13, 2, paint.y);
    box(moon - 9, 28, 18, 2, light);
    for (let i = -24; i <= 24; i++) {
      const v = Math.round(0.28 * i);
      const offset = Math.round(4 * Math.sqrt(1 - (i / 24) ** 2));
      if (Math.abs(i) > 12) box(moon + i, 23 - v - offset, 1, 1, paint.w);
      box(moon + i, 23 - v + offset, 1, 2, paint.W);
    }
    for (let i = 0; i < 29; i++) box(rand(w), 37 + rand(19), 4 + rand(31), 1, glow);

    // Layered mesa silhouettes, lit on one side, with vertical erosion lines.
    for (const [top, horizon, base, sun, shadow] of [
      [34, 62, far, pink, dark], [44, 67, dark, sand, night],
    ]) {
      let left = -12;
      while (left < w) {
        const span = 20 + rand(42);
        const peak = top + rand(16);
        const rim = Math.round(span / 4);
        for (let i = 0; i < span; i++) {
          const edge = Math.min(i, span - 1 - i);
          const y = 2 * Math.floor((peak + Math.max(0, rim - edge) * (horizon - peak) / rim) / 2);
          const colour = i - rim < 2 || (rand(17) === 1 && edge < rim + 5) ? sun : base;
          box(left + i, y, 1, horizon - y, colour);
          if (i > span * 0.65) box(left + i, y + 3, 1, Math.max(0, horizon - y - 3), shadow);
          if (edge >= rim) box(left + i, y, 1, 1, sun);
        }
        left += span;
      }
      box(0, horizon - 1, w, 10, base);
    }
    // The drivable shelf and the foreground rock strata.
    box(0, 67, w, 27, sand);
    for (let i = 0; i < w / 5; i++) box(rand(w), 67 + rand(24), rand(15) + 1, 1, i % 2 ? shade : light);
    box(0, 75, w, 5, light);
    box(0, 80, w, 2, shade);
    for (let i = 0; i < w; i += 3) {
      const y = 85 + rand(5);
      box(i, y, 3, 94 - y, shade);
      box(i, y + 3, 3, 8, dark);
    }
    for (let i = 0; i < w / 18; i++) {
      const left = rand(w);
      const y = i % 2 ? 72 : 87;
      const size = rand(5) + 2;
      box(left - 2, y, size + 6, 1, shade);
      box(left, y - size + 2, size + 3, size - 1, dark);
      box(left + 2, y - size, size - 1, 2, light);
      box(left, y - size + 2, 3, size - 2, sand);
    }
    for (let i = start; i < end; i += 8) box(i, 77, 4, 1, i < x ? paint.c : shade);

    box(end - 9, 76, 19, 3, paint.k);
    box(end - 7, 75, 15, 2, finish ? paint.c : paint.w);
    box(end - 1, 45, 3, 30, paint.k);
    box(end, 45, 1, 30, paint.W);
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 4; j++) {
        box(end + 2 + i * 3, 46 + j * 3 + Math.round(Math.sin(i)), 3, 3,
          (i + j) % 2 ? paint.k : finish ? paint.c : paint.W);
      }
    }
    sparkle(end, 42, 2, finish ? paint.c : paint.y);
    const scale = w < 300 ? 1.35 : 1.75;
    const radius = Math.round(12 * scale);
    box(x - radius - 2, 77, radius * 2 + 5, 2, shade);
    if (time > 0 && time < 0.75) {
      for (let i = 0; i < 12; i++) box(x - radius - rand(16), 72 + rand(6), 2, 1, paint.y);
    }
    rover.forEach((row, j) => [...row].forEach((pixel, i) => {
      if (!paint[pixel]) return;
      const colour = pixel === 'W' ? livery.body : pixel === 'w' ? livery.trim : paint[pixel];
      const x0 = Math.round((i - 12) * scale);
      const y0 = Math.round((j - rover.length) * scale);
      const dx = Math.round((i - 11) * scale) - x0;
      const dy = Math.round((j + 1 - rover.length) * scale) - y0;
      box(x + x0, 78 + y0, dx, dy, colour);
    }));
    if (finish && time > 0.55 && time < 1) {
      const radius = 90 * (time - 0.55);
      for (let i = 0; i < 22; i++) {
        sparkle(end + radius * Math.cos(i * 2.4), 51 + radius * Math.sin(i * 2.4), i % 2, [paint.y, paint.c, paint.W][i % 3]);
      }
    }
  }

  const resize = new ResizeObserver(() => {
    if (!canvas.clientHeight) return;
    canvas.height = 94;
    canvas.width = Math.max(180, Math.round(canvas.clientWidth * 94 / canvas.clientHeight));
    draw();
  });
  resize.observe(canvas);
  return (week, value, passed = false, animate = false, colour = 0) => {
    livery = paints[colour] || paints[0];
    cancelAnimationFrame(frame);
    scene = Math.floor((week - 1) / 4);
    const traversal = Math.max(0.82, 1 - 27 / (canvas.width * 0.75));
    const to = passed ? traversal : Math.min(1.07, Math.max(0, value) * traversal);
    const from = fraction;
    const started = performance.now();
    const tick = now => {
      const t = reduced.matches || !animate ? 1 : Math.min(1, (now - started) / 1250);
      const amount = Math.sin(Math.min(1, t / 0.75) * Math.PI / 2);
      fraction = from + (to - from) * amount;
      finish = passed && t >= 0.55;
      draw(t);
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    tick(started);
  };
}
