// A tutor has a separate socket and sees only the work queue. Never attach a
// seat or lecturer id, or derive this frame from the host snapshot.
export function tutorFeed(room, tutor, queue) {
  return {
    tutor,
    phase: room.phase,
    round: room.weeks.length,
    paused: !!room.hold,
    requests: queue.slice(0, 40).map(({ id, name, assigned }) => ({ id, name, assigned })),
    questions: (room.wall || []).map(({ id, text, approved }) => ({ id, text, approved })),
  };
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
