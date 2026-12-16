// Each Python function produces a finite decision table. Only these integers
// cross the room boundary. Both halves run the same physics with mirrored kick-offs.
export const playbook = {
  starter:
    'def move(role, zone, behind):\n    # Choose a tactic for each situation\n    if role == 0:\n        return 0\n    return 0',
  example:
    'def move(role, zone, behind):\n    if role == 0 and zone != 0:\n        return 3\n    return 2 if behind else 1',
  run: '\nsamples = [move(r, z, b) for r in range(2) for z in range(3) for b in (False, True)]',
};
export const pitchHelp = [
  'Your blue rovers attack the right goal. Role 0 is the keeper and 1 the striker.',
  'Zone is 0 in your third, 1 in midfield and 2 near the other goal. Behind is true when the rover is behind the ball, ready to shoot.',
  'Return 0 to wait, 1 to chase, 2 to line up a shot, 3 to guard your goal or 4 to lead a pass. Choose different moves for different situations.',
  'Edit move() and run it. Each of the twelve situations needs a whole number from 0 to 4. Tactics run for both halves. The second kick-off mirrors the first.',
];
export const validTactic = (a) =>
  Array.isArray(a) && a.length === 12 && a.every((x) => Number.isInteger(x) && x >= 0 && x <= 4);
export const activeTactic = (a) => validTactic(a) && a.some((x) => x !== a[0]);
export const rivals = [
  [1, 1, 3, 3, 3, 3, 1, 1, 1, 1, 1, 1],
  [3, 3, 3, 3, 3, 3, 1, 2, 1, 2, 1, 2],
  [1, 4, 3, 3, 3, 3, 1, 1, 1, 2, 1, 2],
];
const clamp = (x, min, max) => Math.max(min, Math.min(max, x));
export function football(left, right = rivals[0], seed = 0, replay = false) {
  if (!validTactic(left) || !validTactic(right)) return null;
  const teams = [left, right],
    goals = [0, 0],
    touches = [0, 0],
    frames = [];
  let pressure = 0;
  const duration = 220;
  for (let half = 0; half < 2; half++) {
    const bots = Array.from({ length: 4 }, (_, i) => ({ side: i >> 1, role: i % 2 }));
    let x, y, vx, vy, cool;
    function serve(after) {
      x = 50;
      y = 23 + (seed % 15);
      vx = (half ? -0.22 : 0.22) * (after ? -1 : 1);
      vy = ((seed % 5) - 2) * 0.095;
      cool = 0;
      for (const p of bots) {
        p.x = p.side ? 100 - (p.role ? 34 : 10) : p.role ? 34 : 10;
        p.y = p.role ? 30 + (p.side === half ? 7 : -7) : 30;
        p.dx = p.dy = 0;
      }
    }
    serve(false);
    for (let step = 0; step < duration; step++) {
      let owner,
        near = 5.3;
      // Alternate the first robot for equidistant challenges.
      for (let j = 0; j < 4; j++) {
        const p = bots[(j + ((step + half) % 2) * 2) % 4],
          s = p.side ? -1 : 1;
        const zone = clamp(Math.floor(((p.side ? 100 - x : x) * 3) / 100), 0, 2);
        const op = teams[p.side][6 * p.role + 2 * zone + Number(s * (x - p.x) >= 0)];
        let tx = x,
          ty = y;
        if (op === 0) {
          tx = p.x;
          ty = p.y;
        }
        if (op === 2) {
          tx = x - 3.5 * s;
          ty = y + (y - 30) * 0.08;
        }
        if (op === 3) {
          tx = p.side ? 93 : 7;
          ty = clamp(y, 25, 35);
        }
        if (op === 4) {
          tx = x + vx * 3;
          ty = y + vy * 3;
        }
        const d = Math.hypot(tx - p.x, ty - p.y) || 1,
          k = Math.min(1, 1.42 / d);
        p.dx = 0.58 * p.dx + 0.42 * k * (tx - p.x);
        p.dy = 0.58 * p.dy + 0.42 * k * (ty - p.y);
        p.x = clamp(p.x + p.dx, 2, 98);
        p.y = clamp(p.y + p.dy, 2, 58);
        p.op = op;
        const dist = Math.hypot(x - p.x, y - p.y);
        if (op && dist < near && (p.role || dist < 3.35)) {
          near = dist;
          owner = p;
        }
      }
      if (owner && cool <= 0) {
        const p = owner,
          s = p.side ? -1 : 1;
        const mate = bots[2 * p.side + 1 - p.role];
        const pass = p.op === 4 && (mate.x - p.x) * s > 8;
        const tx = pass ? mate.x + 2 * mate.dx : s > 0 ? 101 : -1;
        const ty = pass ? mate.y : 30 + Math.sin((step + (seed % 73)) * 1.3) * 10;
        const strength = p.op === 2 ? 4.9 : pass ? 3.5 : 3.9;
        const speed = strength / Math.max(1, Math.hypot(tx - x, ty - y));
        vx = (tx - x) * speed;
        vy = (ty - y) * speed;
        touches[p.side]++;
        cool = 4;
      }
      cool--;
      x += vx;
      y += vy;
      vx *= 0.97;
      vy *= 0.97;
      if (y < 1 || y > 59) {
        y = clamp(y, 1, 59);
        vy *= -0.84;
      }
      let scored = -1;
      if (x < 0 || x > 100) {
        if (Math.abs(y - 30) < 11) {
          scored = x > 100 ? 0 : 1;
          goals[scored]++;
        } else {
          x = clamp(x, 0, 100);
          vx *= -0.76;
        }
      }
      if (x > 66) pressure++;
      if (replay) frames.push({ x, y, bots: bots.map((p) => [p.x, p.y]), goals: [...goals], half, scored });
      if (scored >= 0) serve(true);
    }
  }
  const points = activeTactic(left)
    ? clamp(40 + 12 * (goals[0] - goals[1]) + Math.floor((40 * pressure) / (2 * duration)), 0, 100)
    : 0;
  return { frames, goals, touches, points, pressure };
}
export const petBook = {
  starter: 'def choose(energy, berry, storm):\n    # 0 rest, 1 gather, 2 eat, 3 take cover\n    return 0',
  example:
    'def choose(energy, berry, storm):\n    if storm:\n        return 3\n    if energy == 0:\n        return 2\n    return 1 if berry else 0',
  run: '\nsamples = [choose(e, b, s) for e in range(3) for b in (False, True) for s in (False, True)]',
};
export function forage(policy, w, growth = 0) {
  if (!validTactic(policy) || policy.includes(4)) return null;
  let charge = 6 + clamp(growth, 0, 3),
    food = 1,
    harvest = 0,
    safe = 0;
  const days = [];
  for (let i = 0; i < 20; i++) {
    const berry = (i * 7 + w) % 5 < 3,
      storm = (i + w) % 6 === 1,
      energy = charge <= 2 ? 0 : charge <= 5 ? 1 : 2;
    const op = policy[energy * 4 + 2 * Number(berry) + Number(storm)];
    if (storm && op !== 3) charge -= 3;
    else if (storm) safe++;
    else if (op === 1 && berry && charge) {
      food++;
      harvest++;
      charge -= 2;
    } else if (op === 2 && food) {
      food--;
      charge += 4;
    } else if (!op) charge++;
    else charge--;
    charge = clamp(charge, 0, 9);
    days.push({ op, charge, food, harvest, berry, storm, energy });
  }
  return { days, harvest, safe, charge, won: harvest >= 5 && charge > 0 && safe >= 2 };
}
