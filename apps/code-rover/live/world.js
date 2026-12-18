import {
  options,
  stormProfile,
  networkForecast,
  targets,
  evaluatePlan,
  validOrder,
  united,
  bonus,
  exchange,
  simulate,
  faults,
} from '../src/world.js';

export function openWorld(room, e, m) {
  e.works = united(m.works, room.works);
  e.start = [0, 6 + (e.kind === 'marsWorks' ? Math.floor(bonus(e.works) / 3) : 0), 0];
  e.credits = [8, 8, 8, 8];
  e.history = [];
  if (e.kind === 'designStorm') e.proposals = Array(options.length).fill(0);
}
export function worldPrompt(e) {
  if (e.kind === 'designStorm' && e.stage < 2) {
    if (!e.stage)
      return {
        title: 'Choose a disruption and timing for lecturer review. Only the scenario number travels.',
      };
    e.votes = e.approved.map(() => 0);
    return {
      title: 'Vote for one approved test. A tie or fewer than three votes selects the first.',
      choices: e.approved.map((n) => options[n][1]),
    };
  }
  e.weather = networkForecast(e.week, e.stage, e.kind, e.selected);
  for (const lane of e.lanes) {
    lane.orders = Array(9).fill(0);
    lane.buyers = lane.sellers = 0;
    lane.bid = 4;
    lane.ask = 1;
  }
  return {
    title:
      'Keep water at or below 8 mm and the queue at or below 12 vehicles. Aim for six reliable hours out of eight.',
    code:
      'Hour     ' +
      e.weather.map((_, i) => i + 1).join('  ') +
      '\nWater    ' +
      e.weather.map((r) => r[0]).join('  ') +
      '\nSolar    ' +
      e.weather.map((r) => r[1]).join('  ') +
      '\nArrivals ' +
      e.weather.map((r) => r[2]).join('  '),
  };
}
export function orderWorld(e, m, lane, j) {
  const v = m.values;
  if (e.kind === 'designStorm' && e.stage < 2) {
    if (!Array.isArray(v) || v.length !== 1 || !Number.isInteger(v[0])) return null;
    const tally = e.stage ? e.votes : e.proposals;
    if (v[0] < 0 || v[0] >= tally.length || (!e.stage && m.consent !== true)) return null;
    tally[v[0]]++;
    return true;
  }
  if (!validOrder(v)) return null;
  v.slice(0, 9).forEach((x, i) => (lane.orders[i] += x));
  if (v[8] > 0) {
    lane.buyers++;
    lane.bid = Math.min(lane.bid, v[9]);
  }
  if (v[8] < 0) {
    lane.sellers++;
    lane.ask = Math.max(lane.ask, v[9]);
  }
  return evaluatePlan(v.slice(0, 8), e.weather, j).ok;
}
export function permitWorld(e, m) {
  if (e.kind === 'designStorm' && e.stage === 0) {
    const ids = m.approve;
    if (
      !Array.isArray(ids) ||
      ids.length > 4 ||
      new Set(ids).size !== ids.length ||
      !ids.every((n) => Number.isInteger(n) && e.proposals[n] > 0)
    )
      return false;
    // A host may explicitly choose the stock pair instead of publishing offers.
    e.approved = ids.length ? ids.slice() : [0, 5];
  } else if (e.kind !== 'designStorm') {
    const n = m.event ?? 0;
    if (!Number.isInteger(n) || n < 0 || n >= faults.length) return false;
    e.incident = n;
  }
  return true;
}
// Every submission counts toward quantity. Only the winning side sets
// a limit, and every supporter on that side must be able to accept it.
export function deskOrder(l) {
  const net = l.orders[8];
  const amount = Math.round(Math.abs(net) / l.n);
  if (amount && net > 0 && l.buyers >= 3) return [amount, l.bid];
  if (amount && net < 0 && l.sellers >= 3) return [-amount, l.ask];
  return [0, 1];
}
export function closeWorld(room, e) {
  if (e.kind === 'designStorm') {
    if (!e.stage) {
      delete e.proposals;
      e.reveal = 'Review complete. Vote on the shortlist.';
      return;
    }
    if (e.stage === 1) {
      e.selected = e.approved[e.entries < 3 ? 0 : e.votes.indexOf(Math.max(...e.votes))];
      e.reveal = 'Selected challenge · ' + options[e.selected][1];
      e.incident = stormProfile(e.selected).fault;
      return;
    }
  }
  const automatic = [];
  const designs = e.lanes.map((l, j) => {
    if (l.n >= 3) return [...l.orders.slice(0, 8).map((n) => Math.round(n / l.n)), ...deskOrder(l)];
    automatic.push(j);
    return [...targets(e.weather, j), 0, 1];
  });
  const market = exchange(
    designs.map((p) => p.slice(8)),
    e.credits,
    e.stage,
  );
  const state = {
    rows: e.weather,
    plans: designs.map((p) => p.slice(0, 8)),
    delta: market.delta,
    initial: e.start,
    fault: e.incident,
    peak: e.kind === 'designStorm' ? stormProfile(e.selected).peak : 2 + e.stage,
    works: e.kind === 'marsWorks' ? e.works : undefined,
    automatic,
    trades: market.trades,
  };
  e.credits = market.money;
  const result = simulate(state);
  e.history.push(state);
  e.start = result.end;
  e.reveal =
    faults[state.fault] +
    ' · ' +
    result.reliable +
    ' of 8 hours reliable. ' +
    (automatic.length
      ? 'Practice backup for desks below three replies.'
      : 'All four desks operated by the class.');
  if (e.stage === 2) {
    e.ending =
      'Network closed · ' +
      e.history.reduce((n, r) => n + simulate(r).reliable, 0) +
      ' / ' +
      8 * e.history.length +
      ' reliable hours.';
    if (e.kind === 'marsWorks') {
      const earned = e.history.filter((r) => !r.automatic.length && simulate(r).reliable >= 6).length;
      if (earned) {
        const flags = [...united(undefined, room.works)];
        flags[e.week - 1] = String(Math.max(+flags[e.week - 1], earned));
        room.works = flags.join('');
        e.works = united(e.works, room.works);
      }
      e.ending +=
        ' Week ' +
        e.week +
        ' earned ' +
        earned +
        ' battery upgrades. Semester best · ' +
        bonus(e.works) +
        ' / 42.';
    }
  }
}
