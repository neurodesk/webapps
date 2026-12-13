// A repeatable sample without separated groups. Its assignments still change at iteration 100.
export function iterationLimitTable() {
  let state = 4;
  const sample = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const features = ['x', 'y', 'z', 't', 'u'];
  const values = Array.from({ length: 3500 }, () => features.map(sample));
  return { features, values, csv: [features, ...values].join('\n') };
}
