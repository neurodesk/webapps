import {validSites} from '../src/mission-control.js';
import {
  advanceControl,
  combineAtlas,
  emptyAtlas,
  validAtlas,
  dispatch,
  eventPoints,
  branchCard,
} from '../src/mission-control.js';
const counts = () => [0, 0, 0, 0];
export function validControl(m) {
  if (m.kind === 'commons') return (m.atlas === undefined || validAtlas(m.atlas))&&(m.sites===undefined||validSites(m.sites));
  return (
    m.kind !== 'detour' ||
    ((m.track === undefined || [0, 1, 2].includes(m.track)) &&
      (m.version === undefined || (Number.isInteger(m.version) && m.version > 0 && m.version <= 20)))
  );
}
function allocate(room, e) {
  // Settlement exchange closes at a shift boundary. Donor and recipient
  // credits are computed once, without a live counterparty or pending offers.
  e.bonus = (room.cargo || counts()).map((n, i) => Math.min(8, Math.floor(n / Math.max(1, e.size[i]))));
  e.cargo = counts();
  room.cargo = counts();
}
export function beginControl(room, e, m, online) {
  e.size = counts();
  for (const id of online || []) if (id > 0) e.size[(id - 1) % 4]++;
  if (e.kind === 'commons') {
    if (m.sites) {
      e.sites = [...(room.sites || m.sites)];
      e.weather = 0;
    }
    e.base = e.atlas = combineAtlas(m.atlas, room.atlas);
    allocate(room, e);
  } else if (e.kind === 'medley') {
    e.sums = counts();
    e.entered = counts();
    e.results = [];
  } else {
    e.track = m.track ?? 1;
    e.version = m.version ?? 1 + (e.seed % 20);
    e.hits = 0;
  }
}
export function playControl(room, s, m) {
  const e = room.campaign;
  if (!s) {
    if (m.type !== 'sealCampaign') return false;
    if (e.kind === 'medley') {
      e.results.push(e.sums.map((v, i) => Math.min(100, Math.round(v / Math.max(1, e.size[i], e.entered[i])))));
      e.sums = counts();
      e.entered = counts();
    }
    if (advanceControl(e)) {
      e.entries = 0;
      e.stage++;
      if (e.kind === 'commons') {
        if(e.sites)e.weather=e.stage===2?2:1+2*(e.seed%2);
        e.base = e.atlas;
        allocate(room, e);
      }
    } else {
      e.closed = true;
      if (e.kind === 'detour' && e.entries >= 3) {
        e.summary = [e.entries, e.hits];
        if ((room.branches ??= []).length < 42) room.branches.push([e.week, e.track, ...e.summary]);
      }
    }
    return 'room';
  }
  // The room, activity and shift together identify a one-shot transaction.
  const previous = s.cadet?.id === e.id ? s.cadet : null;
  if (m.type !== 'contribute' || previous?.stage === e.stage) return false;
  const crew = (s.id - 1) % 4;
  if (e.kind === 'commons') {
    const trip = dispatch(e, crew, m.values);
    if (trip.error) return false;
    if(e.sites){
      e.sites[crew]=trip.steps.at(-1)[0];
      room.sites=[...e.sites];
    }
    room.atlas = combineAtlas(room.atlas || emptyAtlas, trip.atlas);
    e.atlas = combineAtlas(e.atlas, trip.atlas);
    e.cargo = room.cargo = e.cargo.map((n, i) => n + trip.donated[i]);
  } else if (e.kind === 'medley') {
    const points = eventPoints(e, m);
    if (points == null) return false;
    e.sums[crew] += points;
    e.entered[crew]++;
  } else {
    if (typeof m.answer !== 'string' || !m.answer.trim() || m.answer.length > 50) return false;
    if (m.answer.trim() === branchCard(e).q.answer) e.hits++;
  }
  if (!previous) e.participants++;
  e.entries++;
  s.cadet = { id: e.id, stage: e.stage };
  return 'both';
}
