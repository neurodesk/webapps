import { randomStream } from './random.js';

// Deterministic stratified sampling keeps endpoints, order and coverage without periodic aliasing.
export function sample(values, limit = 3000) {
  if (values.length <= limit) return values;
  if (limit <= 1) return values.slice(0, Math.max(0, limit));
  const random = randomStream(0);
  const inner = values.length - 2;
  const strata = limit - 2;
  const picked = [values[0]];
  for (let i = 0; i < strata; i++) {
    const start = 1 + Math.floor(i * inner / strata);
    const end = 1 + Math.floor((i + 1) * inner / strata);
    const index = start + Math.floor(random() * (end - start));
    picked.push(values[index]);
  }
  picked.push(values[values.length - 1]);
  return picked;
}

export function plotPoints(data, x, y) {
  return { type: 'scatter', points: sample(data), x, y };
}
