// Uniformly spaced observations keep endpoints and original indices for inspection.
export function sample(values, limit = 3000) {
  if (values.length <= limit) return values;
  return Array.from({ length: limit }, (_, i) => values[Math.round(i * (values.length - 1) / (limit - 1))]);
}

export function plotPoints(data, x, y) {
  return { type: 'scatter', points: sample(data), x, y };
}
