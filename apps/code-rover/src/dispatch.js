// The order is part of the stored lecture signal format.
export const dispatchGames = [
  ['operations', 'Engineering control room'],
  ['proveLab', 'Class vs lecturer · build a test'],
  ['tribunal', 'Incident investigation · defend a finding'],
];
export const dispatchRounds = {
  operations: ['Bring services online', 'Contain the incident', 'Restore service'],
  proveLab: ['Find the boundary', 'Challenge the conversion', 'Test the final load'],
  tribunal: ['Which source disagrees?', 'Quantify the error', 'Defend the diagnosis'],
};
export const dispatchGame = (k) => Object.hasOwn(dispatchRounds, k);
export const plants = [
  [
    'Island power grid',
    'MW',
    'Generator',
    'Cable',
    'Load',
    'turbine outage',
    'damaged cable',
    'evening peak',
  ],
  [
    'City transport',
    'seats',
    'Depot',
    'Transfer',
    'Platform',
    'bus breakdown',
    'platform closure',
    'event crowd',
  ],
  [
    'Mars settlement',
    'L',
    'Extractor',
    'Pipeline',
    'Habitat',
    'pump failure',
    'pipe leak',
    'emergency demand',
  ],
];
export const lessonTypes = ['Off by one', 'Sign error', 'Wrong factor'];
export const drillFor = (kind, i, w) => {
  const x = 3 + (w % 6);
  const [expr, result, why] = {
    operations: [
      ['load + loss - supply', x + 3 - 2, 'Add all losses to demand before subtracting supply.'],
      ['supply + boost - loss', 2 + 4 - 3, 'A leak is subtracted once, after adding the boost.'],
      ['load + loss - boost', x + 3 - 4, 'Only the available reserve reduces the requested input.'],
    ],
    proveLab: [
      ['load - limit', 0, 'At the boundary the difference is zero. Test the exact limit.'],
      ['(load - loss) * boost', (x - 3) * 4, 'Subtract the fixed loss before scaling the remaining load.'],
      ['load * boost + loss', x * 4 + 3, 'Include the fixed allowance only once per shipment.'],
    ],
    tribunal: [
      ['meter - (load + supply)', 1, 'Compare independent measurements of the same quantity.'],
      ['(load + supply) - meter', -1, 'To correct a reading, subtract it from the reference.'],
      ['meter - load - supply', 1, 'A constant residual on a second test supports an offset fault.'],
    ],
  }[kind][i];
  return {
    code:
      'load = ' +
      x +
      '\nlimit = ' +
      x +
      '\nsupply = 2\nboost = 4\nloss = 3\nmeter = ' +
      (x + 3) +
      '\nprint(' +
      expr +
      ')',
    answer: String(result),
    why,
    follow: 'Change the meter or load by one and trace the difference.',
  };
};
export function dispatchView(e) {
  const v = e.dispatch;
  if (!v) return {};
  if (e.kind === 'operations')
    return { dispatch: { plant: v.plant, history: v.history.map((row) => row.slice()) } };
  if (e.kind === 'allSystems')
    return { dispatch: { prior: v.prior, ...(e.closed ? { repairs: v.repairs } : {}) } };
  return {};
}
