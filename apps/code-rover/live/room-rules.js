// What a live lecture room holds and who may see which part of it. Pure, so the
// rules run in tests without a Worker.
//
// Room = {
//   lecture,            // 'w03a'
//   shape,              // options per block, 0 when the block is not a question
//   index,              // the block the lecturer is on
//   revealed,           // question indexes whose answer is shown
//   answers,            // seat -> (question index -> choice)
//   ran,                // code block index -> seats that ran it
//   lost,               // seats asking for the explanation again
//   asked,              // [{ id, seat, text, done }] questions for the lecturer
//   muted,              // question ids identifying muted seats only inside this room
//   ended,
// }
//
// The lecture itself never reaches the room. Every client already has it, and
// reads the correct option of a revealed question from its own copy.

export const limits = { blocks: 60, question: 200, open: 3, asked: 500 };

export function newRoom(lecture, shape) {
  return { lecture, shape, index: 0, revealed: [], answers: {}, ran: {}, lost: [], asked: [], ended: false };
}

const isBlock = (room, index) => Number.isInteger(index) && index >= 0 && index < room.shape.length;
const isQuestion = (room, index) => isBlock(room, index) && room.shape[index] > 0;
const openQuestions = (room, seat) => room.asked.filter(entry => entry.seat === seat && !entry.done).length;

const hostRules = {
  goto(room, { index }) {
    if (!isBlock(room, index) || index === room.index) return room;
    return { ...room, index, lost: [] };
  },
  reveal(room, { index }) {
    if (!isQuestion(room, index) || room.revealed.includes(index)) return room;
    return { ...room, revealed: [...room.revealed, index] };
  },
  settle(room, { id }) {
    if (!room.asked.some(entry => entry.id === id && !entry.done)) return room;
    return { ...room, asked: room.asked.map(entry => (entry.id === id ? { ...entry, done: true } : entry)) };
  },
  mute(room, { id, on }) {
    const question = room.asked.find(entry => entry.id === id);
    const muted = room.muted || [];
    if (!question || typeof on !== 'boolean') return room;
    if (!on) return muted.includes(id) ? { ...room, muted: muted.filter(key => key !== id) } : room;
    if (question.done) return room;
    return {
      ...room,
      muted: [...muted, id],
      asked: room.asked.map(entry => entry.seat === question.seat ? { ...entry, done: true } : entry),
    };
  },
  end(room) {
    return { ...room, ended: true };
  },
};

const seatRules = {
  answer(room, { index, choice }, seat) {
    if (!isQuestion(room, index) || room.revealed.includes(index)) return room;
    if (!Number.isInteger(choice) || choice < 0 || choice >= room.shape[index]) return room;
    if (room.answers[seat]?.[index] === choice) return room;
    return { ...room, answers: { ...room.answers, [seat]: { ...room.answers[seat], [index]: choice } } };
  },
  ran(room, { index }, seat) {
    if (!isBlock(room, index) || room.shape[index] > 0 || room.ran[index]?.includes(seat)) return room;
    return { ...room, ran: { ...room.ran, [index]: [...(room.ran[index] || []), seat] } };
  },
  lost(room, { on }, seat) {
    if (typeof on !== 'boolean' || on === room.lost.includes(seat)) return room;
    return { ...room, lost: on ? [...room.lost, seat] : room.lost.filter(other => other !== seat) };
  },
  ask(room, { text }, seat) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed || trimmed.length > limits.question || mutedSeat(room, seat)) return room;
    if (openQuestions(room, seat) >= limits.open || room.asked.length >= limits.asked) return room;
    return { ...room, asked: [...room.asked, { id: room.asked.length + 1, seat, text: trimmed, done: false }] };
  },
};

// actor is 'host' or a seat id. An invalid message returns the same room.
export function apply(room, actor, message) {
  if (room.ended || !message || typeof message !== 'object') return room;
  const rules = actor === 'host' ? hostRules : seatRules;
  return Object.hasOwn(rules, message.type) ? rules[message.type](room, message, actor) : room;
}

function tally(room, index) {
  const counts = Array(room.shape[index]).fill(0);
  for (const chosen of Object.values(room.answers)) if (chosen[index] !== undefined) counts[chosen[index]] += 1;
  return counts;
}

const totalsFor = (room, indexes) => Object.fromEntries(indexes.map(index => [index, tally(room, index)]));
// Questions are append-only and numbered from 1. The host never receives seat identifiers.
const mutedSeat = (room, seat) => room.muted?.some(id => room.asked[id - 1].seat === seat) ?? false;

// actor is 'host', 'screen' or a seat id. The host sees counts, never who chose what.
export function view(room, actor) {
  const common = { lecture: room.lecture, index: room.index, revealed: [...room.revealed] };
  if (actor === 'host') {
    return {
      ...common,
      totals: totalsFor(room, room.shape.map((options, index) => index).filter(index => room.shape[index])),
      ran: Object.fromEntries(Object.entries(room.ran).map(([index, seats]) => [index, seats.length])),
      lost: room.lost.length,
      muted: room.muted || [],
      asked: room.asked.map(({ id, text, done }) => ({ id, text, done })),
    };
  }
  const shared = { ...common, totals: totalsFor(room, room.revealed) };
  if (actor === 'screen') return shared;
  return {
    ...shared,
    answers: { ...room.answers[actor] },
    lost: room.lost.includes(actor),
    muted: mutedSeat(room, actor),
    open: openQuestions(room, actor),
  };
}
