// Synthetic engineering records. Each pair is one time interval or one material trial.
// Python gets the same rows as the chart, then an independent data set and setting.
const sum = (a) => a.reduce((s, x) => s + x, 0);
const running = (rows, step) => {
  let state = 0;
  return rows.map(([x, y]) => (state = step(state, x, y)));
};
const sun = [0, 0, 0, 0, 0, 0, 1, 3, 6, 8, 10, 11, 12, 11, 10, 8, 6, 3, 1, 0, 0, 0, 0, 0];
const rain = [0, 1, 1, 2, 3, 5, 9, 15, 21, 17, 11, 6, 3, 2, 2, 1, 0, 4, 6, 2, 1, 0, 0, 0];
const arrivals = [6, 7, 10, 8, 13, 15, 19, 21, 18, 17, 14, 12, 15, 12, 9, 9, 10, 13, 14, 10, 7, 5, 8, 5];
const pulse = [42, 47, 64, 83, 71, 62, 56, 59, 52, 47, 44, 43];
const loads = [
  91, 113, 108, 83, 95, 119, 101, 98, 113, 138, 90, 99, 80, 115, 121, 98, 86, 103, 117, 104, 97, 100, 124, 86,
];
const sequence = (rows, expr) => rows.map(([x, y]) => expr(x, y));
const battery = (rows, capacity) => running(rows, (b, g, d) => Math.min(capacity, Math.max(0, b + g - d)));
function delivery(rows, levels, capacity) {
  let before = 0,
    total = 0;
  for (const [i, [g, d]] of rows.entries()) {
    const change = levels[i] - before;
    if (
      levels[i] < -1e-7 ||
      levels[i] > capacity + 1e-7 ||
      change < Math.min(0, g - d) - 1e-7 ||
      change > Math.max(0, g - d) + 1e-7
    )
      return -1;
    total += Math.max(0, -change);
    before = levels[i];
  }
  return total;
}

export const instruments = [
  {
    name: 'Solar microgrid',
    dial: 'Storage capacity (kWh)',
    range: [4, 24, 14],
    columns: ['pv_kWh', 'load_kWh'],
    unit: 'kWh',
    axis: 'Hour',
    task: 'Return the stored energy at the end of each hour. Start empty. Charge only from surplus and discharge only to meet a deficit. Stay within capacity and deliver at least 90% of the greedy reference discharge over the day.',
    assumption:
      'Lossless storage with no rate limit. Surplus can be curtailed. Compare the daily energy delivered as you change capacity.',
    row: (i, v) => [
      Math.max(0, sun[i] - (v && i >= 10 && i <= 13 ? 4 : 0)),
      3 + ((i + v) % 3) + (i >= 18 && i < 22 ? 3 : 0),
    ],
    model: battery,
    score: (r, s, p, ref) => {
      const d = delivery(r, p, s);
      return d < 0
        ? 'Check both storage bounds and the direction and size of each change.'
        : d + 1e-7 < 0.9 * delivery(r, ref, s)
          ? 'Use more of the available surplus to supply later deficits.'
          : '';
    },
    describe: (r, s, y) => 'Delivered ' + delivery(r, y, s).toFixed(1) + ' kWh',
  },
  {
    name: 'Structural monitoring',
    dial: 'Thermal drift (µm/°C)',
    range: [4, 20, 10],
    columns: ['temperature_C', 'gauge_um'],
    unit: 'µm',
    axis: 'Hour',
    task: 'Return the corrected beam deflection in micrometres at each time. Subtract the thermal drift since 20 °C from the raw gauge reading.',
    assumption:
      'The coefficient is constant. Compare residual movement before and after the load at hour 14. These illustrative readings cannot establish structural safety.',
    model: (r, s) => sequence(r, (x, y) => y - s * (x - 20)),
    row: (i, v) => {
      const t = 16 + sun[i] + v;
      return [t, 100 + 10 * (t - 20) + ((i * 3 + v) % 7) + (i >= 14 ? 45 + v * 5 : 0)];
    },
  },
  {
    name: 'Autonomous vehicle',
    dial: 'Lateral acceleration limit (m/s²)',
    range: [1, 5, 3],
    columns: ['curve_radius_m', 'posted_m_per_s'],
    unit: 'm/s',
    axis: 'Sector',
    task: 'Plan one speed per bend. Each must be non-negative, at most the posted limit and at most √(radius × setting). Achieve at least 90% of the sum of the maximum speeds.',
    assumption:
      'Each sector has a constant radius. Ignore acceleration between curves and road conditions. This simplified model is for simulation only.',
    model: (r, s) => sequence(r, (x, y) => Math.min(y, Math.sqrt(x * s))),
    row: (i, v) => [18 + ((i * 31 + 13 * v) % 146), 12 + ((i + v) % 4) * 3],
    score: (r, s, p, ref) =>
      p.some((u, i) => u < 0 || u > ref[i] + 1e-7)
        ? 'Check both speed limits at each bend.'
        : sum(p) < 0.9 * sum(ref) - 1e-7
          ? 'Increase the total speed without exceeding the local limits.'
          : '',
  },
  {
    name: 'Flood forecasting',
    dial: 'Drain capacity (mm/h)',
    range: [2, 12, 6],
    columns: ['rain_mm', 'upstream_mm'],
    unit: 'mm',
    axis: 'Hour',
    task: 'Forecast standing water at the end of each hour. Start dry. Add rain and upstream inflow, then drain up to the capacity. Depth cannot be negative.',
    assumption:
      'Depth equivalents use one flat catchment, uniform runoff and no infiltration. Move the slider to see when the forecast first exceeds 25 mm.',
    row: (i, v) => [rain[i] + (v && i % 5 === 0 ? 4 : 0), i < 3 ? 0 : Math.floor(rain[i - 3] / 3)],
    model: (r, s) => running(r, (d, x, y) => Math.max(0, d + x + y - s)),
  },
  {
    name: 'Biomedical signals',
    dial: 'Moving window (samples)',
    range: [2, 6, 3],
    columns: ['optical_mV', 'ambient_mV'],
    unit: 'mV',
    axis: 'Sample',
    task: 'Subtract ambient voltage from each optical sample. Return the trailing mean of the corrected signal, including the current sample. Use all available samples until the window is full.',
    assumption:
      'Simulated optical pulse at 12 samples per second. Compare peak height and lag across window sizes. No patient data or clinical interpretation.',
    row: (i, v) => {
      const noise = 5 + ((i * 13 + v) % 4);
      return [pulse[(i + v) % 12] + noise + (i === 7 + v ? 11 : 0), noise];
    },
    model: (r, s) => {
      const a = sequence(r, (x, y) => x - y);
      return a.map((_, i) => sum(a.slice(Math.max(0, i + 1 - s), i + 1)) / Math.min(s, i + 1));
    },
  },
  {
    name: 'Transport congestion',
    dial: 'Green time (s)',
    range: [12, 44, 24],
    columns: ['arrivals_vehicles', 'lost_seconds'],
    unit: 'vehicles',
    axis: 'Cycle',
    task: 'Predict the remaining queue after each cycle. Start with no vehicles. Add arrivals, then release one vehicle per complete two seconds of green after lost time. Never release more vehicles than are waiting.',
    assumption:
      'One approach to a signal with a 60 s cycle. No spillback. Investigate how much green time clears the peak.',
    row: (i, v) => [arrivals[i] + v * (i % 3), 2 + ((3 * i + v) % 5)],
    model: (r, s) => running(r, (q, x, y) => Math.max(0, q + x - Math.floor((s - y) / 2))),
  },
  {
    name: 'Reliability under uncertainty',
    dial: 'Nominal strength (kN)',
    range: [85, 125, 105],
    columns: ['load_kN', 'strength_shift_kN'],
    unit: '%',
    axis: 'Trial',
    task: 'Return the running percentage of trials that fail. Failure means load is strictly greater than nominal strength plus the measured strength shift. Count every trial through the current one.',
    assumption:
      '24 synthetic material trials. An equal load is a pass. The empirical frequency is sensitive to sample size and is not a certified failure probability.',
    row: (i, v) => [loads[(i + v * 5) % 24], ((i * 7 + 2 * v) % 17) - 8],
    model: (r, s) => {
      let n = 0;
      return r.map(([x, y], i) => (100 * (n += Number(x > s + y))) / (i + 1));
    },
  },
];
export function trial(id, setting, second = false) {
  const m = instruments[id];
  if (!Number.isInteger(setting) || setting < m.range[0] || setting > m.range[1])
    throw Error('Setting outside the model range.');
  const rows = Array.from({ length: 24 }, (_, i) => m.row(i, Number(second)));
  return { rows, setting, ref: m.model(rows, setting) };
}
export function scenarios(id, setting) {
  const [lo, hi] = instruments[id].range;
  return [trial(id, setting), trial(id, setting === lo ? hi : lo, true)];
}
export const starter =
  'def solve(rows, setting):\n    result = []\n    for x, y in rows:\n        # Compute the next reading\n        result.append(0)\n    return result\n';
export function labProgram(code, cases) {
  return (
    code +
    '\n\nsamples = []\nfor _rows, _setting in ' +
    JSON.stringify(cases.map((t) => [t.rows, t.setting])) +
    ':\n    _values = list(solve(_rows, _setting))\n    if len(_values) != len(_rows):\n        raise ValueError("Return exactly 24 values per scenario.")\n    samples.extend(_values)\n'
  );
}
export function assess(id, t, values) {
  if (values?.length !== 24 || !values.every(Number.isFinite)) return 'Return one finite number per record.';
  const m = instruments[id];
  if (m.score) return m.score(t.rows, t.setting, values, t.ref);
  const index = t.ref.findIndex((y, i) => Math.abs(y - values[i]) > 1e-5);
  return index < 0 ? '' : m.axis + ' ' + (index + 1) + ' differs. Check the inputs and order of operations.';
}
