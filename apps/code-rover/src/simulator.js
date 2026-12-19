// All inputs are visible. A submitted program produces only a bounded numerical plan.
export const simulations = [
  ['cityGrid', 'City systems · service under pressure'],
  ['pitLane', 'Rover GP · energy and overtaking'],
];
export const simRounds = {
  cityGrid: ['Morning connections', 'Rolling brownouts', 'Emergency corridor'],
  pitLane: ['Highland circuit', 'Storm pursuit', 'Two-lap grand final'],
};
export const simKind = (k) => typeof k === 'string' && Object.hasOwn(simRounds, k);
export const sky = ['Clear', 'Dust', 'Rain'];
export const isRace = (e) => e.kind === 'pitLane';
export const stride = (e) => (isRace(e) ? 3 : 4);
export const batterySize = 76;
export function scenario(kind, stage, noise) {
  const race = kind === 'pitLane';
  let x = noise >>> 0;
  const draw = (n) => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return Math.floor((x / 4294967296) * n);
  };
  const length = race ? 12 : 8;
  const sensors = Array.from({ length }, (_, i) => {
    if (race) {
      const grade = i === 2 ? 1 : i === 8 ? -1 : draw(3) - 1;
      return [grade, i === 5 ? 1 : draw(3) - 1];
    }
    return [1 + draw(3), 1 + draw(3), 1 + draw(2)];
  });
  const demand = Array.from({ length: race && stage === 2 ? 24 : length }, (_, i) => {
    const [a, b, c] = sensors[i % length];
    if (race) {
      const weather = !stage ? 0 : i % 5 === 3 ? stage : draw(stage + 1);
      return (a + 1) * 9 + (b + 1) * 3 + weather;
    }
    // Pair a low-sun emergency with peak demand in the last two shifts.
    const peak = stage > 0 && (i === 2 || i === 5);
    return (peak ? 0 : 1 + draw(4)) * 1000 + a * 100 + b * 10 + (peak && stage === 2 ? 3 : c);
  });
  return {
    title: simRounds[kind][stage],
    demand,
    code: race
      ? 'Pit to recharge. Use an attack to pass the pace rover. Each turn lasts one second. Aim for 80% of ideal distance.'
      : 'Keep drinking water, trains and emergency calls online. Aim for 80 points while conserving fuel.',
  };
}
export function inputs(e, i) {
  const v = e.prompt.demand[i];
  return isRace(e)
    ? [i + 1, Math.floor(v / 9) - 1, (Math.floor(v / 3) % 3) - 1, v % 3]
    : [i + 1, Math.floor(v / 1000), Math.floor(v / 100) % 10, Math.floor(v / 10) % 10, v % 10];
}
export const speedLimit = (grade, bend, weather) =>
  5 - Math.max(0, grade) - Math.abs(bend) - Number(weather !== 0);
export function examplePlan(e) {
  return e.prompt.demand.flatMap((_, i) => {
    if (isRace(e)) {
      const [turn, rise, bend, rain] = inputs(e, i);
      return [speedLimit(rise, bend, rain), 1, +(turn === 13)];
    }
    const [, solar, w, t, r] = inputs(e, i);
    return [Math.max(0, Math.ceil((w + t + r - solar) / 2)), w, t, r];
  });
}
export function legalPlan(e, v) {
  if (
    !Array.isArray(v) ||
    v.length !== stride(e) * e.prompt.demand.length ||
    Object.keys(v).length !== v.length
  )
    return false;
  const caps = isRace(e) ? [5, 1, 1] : [5, 3, 3, 3];
  for (let i = 0; i < v.length; i++)
    if (!Number.isSafeInteger(v[i]) || v[i] < 0 || v[i] > caps[i % caps.length] || Object.is(v[i], -0))
      return false;
  return true;
}
export function controller(e, worked = false) {
  if (e.week < 3)
    return (
      'plan = ' +
      JSON.stringify(
        worked ? examplePlan(e) : e.prompt.demand.flatMap(() => (isRace(e) ? [2, 0, 0] : [1, 1, 1, 1])),
      )
    );
  if (isRace(e))
    return (
      'def drive(turn, rise, bend, weather):\n' +
      (worked
        ? '    pace = 5 - max(0, rise) - abs(bend) - int(weather != 0)\n    return pace, 1, int(turn == 13)'
        : '    # speed, attack, pit\n    return 2, 0, 0')
    );
  return (
    'def dispatch(hour, solar, water, trips, calls):\n' +
    (worked
      ? '    need = water + trips + calls - solar\n    return max(0, (need + 1) // 2), water, trips, calls'
      : '    # generator, pumps, trains, rescue\n    return 1, 1, 1, 1')
  );
}
export function sampleCode(e, source) {
  if (e.week < 3) return source + '\nsamples = list(plan)';
  return (
    source +
    '\nsamples = []\nfor _case in ' +
    JSON.stringify(e.prompt.demand.map((_, i) => inputs(e, i))) +
    ':\n    _values = ' +
    (isRace(e) ? 'drive' : 'dispatch') +
    '(*_case)\n    if len(_values) != ' +
    stride(e) +
    ' or any(type(_n) is not int for _n in _values):\n        raise ValueError("Return ' +
    stride(e) +
    ' integers per turn")\n    samples.extend(_values)'
  );
}
// Reserve is shared by all three services. Keeping a pump running beyond demand wastes power.
function city(e, v) {
  let charge = 2,
    backlog = 0,
    missed = 0,
    demand = 0,
    fuel = 0,
    spill = 0,
    supplied = 0;
  const frames = e.prompt.demand.map((_, i) => {
    const [, solar, water, trips, calls] = inputs(e, i);
    const [generator, pumps, trains, rescue] = v.slice(i * 4, i * 4 + 4);
    const opening = charge;
    fuel += generator;
    const available = opening + solar + 2 * generator;
    charge = available;
    const pumped = Math.min(charge, pumps);
    charge -= pumped;
    const clean = Math.min(water, pumped);
    const sent = Math.min(charge, trains, clean === water ? 3 : 1);
    charge -= sent;
    const delivered = Math.min(trips, sent);
    const waiting = calls + backlog;
    const teams = Math.min(charge, rescue, delivered === trips ? 3 : 1, waiting);
    charge -= teams;
    backlog = waiting - teams;
    const lost = Math.max(0, charge - 6) + (pumped - clean) + (sent - delivered);
    spill += lost;
    charge = Math.min(6, charge);
    const good = clean + delivered + Math.max(0, teams - (waiting - calls));
    supplied += clean + delivered + teams;
    missed += water + trips + calls - good;
    demand += water + trips + calls;
    return {
      opening,
      available,
      pumped,
      clean,
      delivered,
      teams,
      backlog,
      charge,
      spill,
      fuel,
      supplied,
      missed,
      demand,
      reliability: Math.round((100 * (demand - missed)) / demand),
      value: supplied,
    };
  });
  const points = Math.max(0, frames.at(-1).reliability - Math.ceil(fuel / 3) - spill);
  return { frames, points, ok: points >= 80 };
}
// Integer decimetres keep a dead heat exact. The pace rover starts half a metre ahead.
function circuit(e, v) {
  let distance = 0,
    pace = 5,
    energy = batterySize,
    ideal = 0;
  const frames = e.prompt.demand.map((_, i) => {
    const [, rise, bend, weather] = inputs(e, i);
    const [speed, attack, pit] = v.slice(i * 3, i * 3 + 3);
    const safe = speedLimit(rise, bend, weather);
    const before = distance - pace;
    const opening = energy;
    const cost = speed + Math.max(0, rise) + attack;
    pace += safe * 10 - 5;
    ideal += safe * 10;
    let move = 0,
      event = 'Cruise';
    if (pit) {
      energy = batterySize;
      event = 'Pit stop';
    } else if (cost > energy) {
      event = 'Empty battery';
    } else {
      energy -= cost;
      if (speed > safe) event = 'Lost grip';
      else {
        move = speed * 10;
        if (before <= 0 && distance + move > pace) {
          if (attack) event = 'Overtake';
          else {
            move = pace - distance;
            event = 'Boxed in';
          }
        }
        if (before > 0 && distance + move < pace) event = 'Passed by pace rover';
      }
    }
    distance += move;
    return { opening, energy, distance, pace, safe, move, event, ideal, value: distance };
  });
  const points = Math.round((100 * distance) / ideal);
  return { frames, points, ok: points >= 80 };
}
export function simulate(e, v) {
  if (!legalPlan(e, v)) return null;
  return isRace(e) ? circuit(e, v) : city(e, v);
}
export function comparePlans(e, a, b) {
  const left = simulate(e, a),
    right = simulate(e, b);
  if (!left || !right) return null;
  const size = stride(e);
  const input = a.findIndex((v, i) => v !== b[i]);
  const first = input < 0 ? -1 : Math.floor(input / size);
  const splits = left.frames.map((r, i) => right.frames[i].value - r.value);
  const effect = splits.findIndex((v) => v !== 0);
  return { left, right, first, effect, splits };
}
export function simExercise(k, i, w) {
  const x = 2 + ((w + i) % 3);
  const race = k === 'pitLane';
  const code = race ? 'print(' + x + ' - 1)' : 'print(' + x + ' * 2 + ' + i + ')';
  return {
    code,
    answer: String(race ? x - 1 : x * 2 + i),
    why: race
      ? 'Deduct a unit for lost grip before choosing the speed.'
      : 'Each generator unit supplies two energy. Add the solar output once.',
    follow: 'Change the first number by one. Predict the change in output.',
  };
}
