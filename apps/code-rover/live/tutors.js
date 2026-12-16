import {isWorking} from '../src/live-rescue.js';
// A tutor has a separate socket and sees only the work queue. Never attach a
// seat or lecturer id, or derive this frame from the host snapshot.
export function tutorFeed(room, tutor, queue) {
  return {
    tutor,
    phase: room.phase,
    round: room.weeks.length,
    paused: !!room.hold,
    ...(isWorking(room)?{rescueStep:room.campaign.id}:{}),
    requests: [...queue.filter((r) => r.assigned === tutor), ...queue.filter((r) => r.assigned !== tutor)]
      .slice(0, 40)
      .map(({ id, name, assigned, zone }) => ({ id, name, assigned, ...(zone==null?{}:{zone}) })),
    questions: (room.wall || []).map(({ id, text, approved }) => ({ id, text, approved })),
  };
}
// Relay the current failed check only to the assigned, connected tutor.
// No source or message body is attached to the socket, seat or room.
export function consult(room, seat, m) {
  if (!seat || room.hold || room.phase !== 'code' || m.phase !== 'code' || m.round !== room.weeks.length)
    return null;
  const t = seat.turns[m.round - 1];
  if (
    !t?.help ||
    !t.assigned ||
    t.assigned !== m.tutor ||
    !t.assignment ||
    t.assignment !== m.assignment ||
    !room.tutors?.[m.tutor - 1]
  )
    return null;
  const packet = { id: seat.id, round: m.round };
  if (m.withdraw === true) return packet;
  if (
    !t.runs ||
    m.attempt !== t.runs ||
    m.consent !== true ||
    !Number.isInteger(m.check) ||
    m.check < 0 ||
    !t.totalChecks ||
    m.check >= t.totalChecks ||
    t.mask & (1 << m.check)
  )
    return null;
  if (
    typeof m.code !== 'string' ||
    !m.code.trim() ||
    new TextEncoder().encode(m.code).length > 1200 ||
    /[\p{Cc}\p{Cf}]/u.test(m.code.replace(/[\n\t]/g, ''))
  )
    return null;
  return { ...packet, check: m.check, code: m.code };
}
export function tutorAction(room, tutor, msg, seats) {
  if (!tutor || room.hold || msg.round !== room.weeks.length || msg.phase !== room.phase) return null;
  if (msg.type === 'moderate' && typeof msg.accept === 'boolean' && Number.isInteger(msg.qid))
    return { type: 'moderate', accept: msg.accept, qid: msg.qid, phase: msg.phase, round: msg.round };
  if (msg.type !== 'assist' || ![tutor, 0].includes(msg.tutor) || room.phase !== 'code') return null;
  const turn = seats.get(msg.id)?.turns[msg.round - 1];
  if (!turn?.help || (turn.assigned && turn.assigned !== tutor)) return null;
  return { type: 'assist', id: msg.id, tutor: msg.tutor, phase: msg.phase, round: msg.round };
}
