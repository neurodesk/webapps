import { problem, question, mistake } from '../src/prediction.js';
import { visibleStep } from './seminar.js';
import { activeCampaign } from './campaign.js';
import { suspend } from './expedition.js';

export function predict(room, id, seat, m, now) {
  if (
    m.round !== room.weeks.length ||
    m.phase !== room.phase ||
    m.step !== visibleStep(room) ||
    m.pauseId !== (room.pauseId || 0)
  )
    return false;
  const p = room.prediction;
  if (m.type === 'predictPause') {
    const active = activeCampaign(room);
    if (id !== 0 || room.hold || m.stage !== (active?.stage ?? null)) return false;
    const q = question(active, m);
    if (!q || (m.topic < 2 && m.week !== active.week) || !suspend(room, 'pause', now, m.week)) return false;
    room.prediction = { ...q, id: room.pauseId, week: m.week, counts: q.topic >= 3 ? [0, 0] : [0, 0, 0] };
    return true;
  }
  if (!p || !room.hold || p.id !== m.poll) return false;
  if (m.type === 'forecast') {
    if (
      !id ||
      !seat ||
      p.closed ||
      seat.forecast === p.id ||
      !Number.isInteger(m.choice) ||
      m.choice < 0 ||
      m.choice >= p.counts.length
    )
      return false;
    seat.forecast = p.id;
    p.counts[m.choice]++;
    return true;
  }
  if (id !== 0) return false;
  const q = problem(p.topic, p.x, p.y);
  if (m.type === 'closePrediction' && !p.closed) {
    p.closed = true;
    const n = p.counts.reduce((a, b) => a + b, 0);
    if (n >= 3) {
      const rows = (room.forecasts ??= []);
      rows.push([p.week, p.topic, n, p.counts[q.correct ?? 0], p.x, p.y, mistake(p)]);
      if (rows.length > 42) rows.shift();
    }
  } else if (
    m.type === 'runCorrection' &&
    p.closed &&
    !p.ran &&
    p.topic < 3 &&
    m.output === q.options[q.correct]
  )
    p.ran = true;
  else return false;
  room.pauseId++;
  return true;
}
export const ownForecast = (room, seat) =>
  room.prediction && room.prediction.id === seat?.forecast ? { forecast: seat.forecast } : {};
