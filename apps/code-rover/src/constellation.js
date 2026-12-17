// Stable order used by semester 13 reports. Do not renumber.
export const crewGames = [
  ['human', 'Human Python'],
  ['metropolis', 'Mars City Builder'],
  ['energyBid', 'Code Auction · energy exchange'],
  ['worldCup', 'Debugging World Cup'],
  ['universe', 'Class vs the Universe'],
];
export const isCrewGame = (k) => crewGames.some(([id]) => id === k);
export const rounds = {
  human: ['Load the registers', 'Process the signals', 'Reduce the registers'],
  metropolis: ['Build the first district', 'Connect the water grid', 'Power the night shift'],
  energyBid: ['Choose a search', 'Buy a route', 'Secure the fastest link'],
  worldCup: ['Seed the bracket', 'Semi-finals', 'Gold and bronze finals'],
  universe: ['Choose a heading', 'Escape the gravity well', 'Rescue the expedition'],
};
export const intervention = {
  human: [
    'Write the substituted value under each name before evaluating.',
    'Trace the condition with one value on either side of the threshold.',
    'List the running total after each addition. Include the starting value.',
  ],
  metropolis: [
    'Match the budget to all three loads.',
    'Recalculate the shortfall for each service before allocating.',
    'Check what happens to the least supplied service overnight.',
  ],
  energyBid: [
    'Sum the work for each search before comparing.',
    'Work through a short route by hand, including the fixed overhead.',
    'Compare the cost of an extra pass with the saving per item.',
  ],
  worldCup: [
    'Check the endpoint excluded by range.',
    'Ask what an assignment shares. Draw the two names pointing to the same list.',
    'Move the return outside the loop and test an item after the first miss.',
  ],
  universe: [
    'Ask what the expedition needs on each path.',
    'Draw the input and trace one transformation at a time.',
    'Check one more case using the selected route.',
  ],
};
export const systemNames = ['Air', 'Water', 'Power'];
export const completeRoad = (older, newer) =>
  [...(older || '0'.repeat(14))].map((v, i) => (newer?.[i] && newer[i] !== '0' ? newer[i] : v)).join('');
export function supply(v, d) {
  if (
    !Array.isArray(v) ||
    v.length !== 3 ||
    !v.every((n) => Number.isInteger(n) && n >= 0 && n <= 24) ||
    v.reduce((a, b) => a + b, 0) > 24
  )
    return null;
  return Math.min(100, ...v.map((x, i) => Math.floor((100 * x) / d[i])));
}
export function isOffer(values, e) {
  if (!Array.isArray(values)) return false;
  const [item, price] = values;
  return (
    Array.isArray(values) &&
    values.length === 2 &&
    Number.isInteger(item) &&
    item >= 0 &&
    item < 3 &&
    Number.isInteger(price) &&
    price >= 0 &&
    price <= Math.max(...e.balances)
  );
}
// This is also called with a previously filtered frame for the projector.
export function crewView(e) {
  const {
    id,
    kind,
    week,
    stage,
    entries,
    closed,
    participants,
    goal,
    reveal,
    ending,
    road,
    bracket,
    balances,
    city,
    registers,
  } = e;
  const p = e.prompt;
  const prompt = {
    title: p.title,
    code: p.code,
    choices: p.choices?.slice(),
    demand: p.demand?.slice(),
    starter: p.starter,
  };
  return {
    id,
    kind,
    week,
    stage,
    entries,
    closed,
    participants,
    goal,
    prompt,
    reveal,
    ending: closed ? ending : undefined,
    road,
    bracket: bracket?.slice(),
    balances: balances?.slice(),
    city: city?.map((v) => v.slice()),
    registers: registers?.slice(),
    board: e.board?.map(({ club, points }) => ({ club, points })),
  };
}
