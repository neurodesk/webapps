import { rounds } from './rounds.js';
import { missions } from '../src/missions.js';

export const duration = 3 * 60 * 60 * 1000;
export const capacity = 1200;
const validWeek = n => Number.isInteger(n) && n > 0 && n <= rounds.length;
const maskFor = week => (1 << missions[week - 1].checks.length) - 1;
const count = mask => mask.toString(2).replaceAll('0', '').length;
const names = ['Nova', 'Comet', 'Luna', 'Orbit', 'Ridge', 'Solar', 'Dust', 'Vega', 'Aster', 'Halo'];

export function newRoom(host, now) {
  return { host, expires: now + duration, phase: 'lobby', weeks: [], deadline: 0, locked: false };
}

export function newSeat(id) {
  return { id, name: names[(id - 1) % names.length] + ' ' + String(id).padStart(2, '0'), turns: [] };
}

const fresh = () => ({ vote: null, runs: 0, mask: 0, passed: false, help: false, tries: 0, won: false });
const weekOf = room => room.weeks.at(-1);
const inputFor = (room, seat) => 4 + ((seat.id * 13 + room.weeks.length * 7) % 23);
const challenge = (room, seat) => rounds[weekOf(room) - 1][4](inputFor(room, seat));

export function expireTurn(room, now) {
  if (!room.deadline || now < room.deadline) return false;
  room.deadline = 0;
  room.phase = 'results';
  return true;
}

// The caller supplies the authenticated seat. A null seat belongs to the host.
// Reject stale messages even when the same week is played again.
export function change(room, seat, msg, now) {
  if (now >= room.expires || msg?.round !== room.weeks.length || msg.phase !== room.phase) return false;
  if (room.deadline && now >= room.deadline) return false;
  const { phase } = room;
  if (!seat) {
    if (msg.type === 'lock' && typeof msg.value === 'boolean' && msg.value !== room.locked) {
      room.locked = msg.value;
      return true;
    }
    if (msg.type === 'start' && ['lobby', 'results'].includes(phase) && room.weeks.length < 28
        && validWeek(msg.week) && [0, 2, 5, 10, 15].includes(msg.minutes)) {
      room.weeks.push(msg.week);
      room.minutes = msg.minutes;
      room.phase = 'vote';
      return true;
    }
    if (msg.type === 'reveal' && phase === 'vote') {
      room.phase = 'code';
      room.deadline = room.minutes ? Math.min(room.expires, now + room.minutes * 60000) : 0;
      return true;
    }
    if (msg.type === 'finish' && phase === 'code') {
      room.phase = 'results';
      room.deadline = 0;
      return true;
    }
    return false;
  }
  const i = msg.round - 1;
  const turn = seat.turns[i] || fresh();
  if (phase === 'vote' && msg.type === 'vote' && turn.vote === null && [0, 1, 2].includes(msg.choice)) {
    turn.vote = msg.choice;
  } else if (phase === 'code' && msg.type === 'help' && typeof msg.value === 'boolean' && turn.help !== msg.value) {
    turn.help = msg.value;
  } else if (phase === 'code' && msg.type === 'run' && msg.week === weekOf(room)
      && Number.isInteger(msg.mask) && msg.mask >= 0 && msg.mask <= maskFor(msg.week) && msg.attempt === turn.runs + 1) {
    turn.runs++;
    turn.mask = msg.mask;
    turn.passed ||= msg.mask === maskFor(msg.week);
    if (turn.passed) turn.help = false;
  } else if (phase === 'code' && msg.type === 'answer' && turn.passed && !turn.won && turn.tries < 3
      && msg.attempt === turn.tries + 1 && Number.isSafeInteger(msg.answer)) {
    turn.tries++;
    turn.won = msg.answer === challenge(room, seat)[1];
  } else return false;
  seat.turns[i] = turn;
  return true;
}

// Acknowledge the player's own action straight away without walking the roster.
export function personal(room, seat) {
  const turn = seat.turns[room.weeks.length - 1] || fresh();
  const me = {
    choice: turn.vote, voted: turn.vote !== null, runs: turn.runs, checks: count(turn.mask),
    passed: turn.passed, won: turn.won, help: turn.help, tries: turn.tries,
  };
  if (turn.passed && (room.phase === 'code' || room.phase === 'results')) {
    const [problem, answer] = challenge(room, seat);
    me.problem = problem;
    if (room.phase === 'results' || turn.tries === 3 || turn.won) me.answer = answer;
  }
  return me;
}

export function summary(room, seats, online, now) {
  const round = room.weeks.length;
  const week = weekOf(room);
  const poll = rounds[week - 1];
  const revealed = room.phase === 'code' || room.phase === 'results';
  const counts = [0, 0, 0];
  const misses = week ? missions[week-1].checks.map(() => 0) : [];
  const history = room.weeks.map((w, i) => ({ round: i + 1, week: w, votes: 0, correct: 0, solved: 0, finishes: 0 }));
  const rows = seats.map(seat => {
    const turn = seat.turns[round - 1] || fresh();
    if (turn.vote !== null) counts[turn.vote]++;
    if (turn.runs && !turn.passed) misses.forEach((_, i) => { if (!(turn.mask & (1 << i))) misses[i]++; });
    let correct = 0, solved = 0, finishes = 0;
    seat.turns.forEach((item, i) => {
      if (!item) return;
      const entry = history[i];
      if (item.vote !== null) entry.votes++;
      if ((revealed || i < round - 1) && item.vote === rounds[entry.week-1][2]) {
        correct++;
        entry.correct++;
      }
      if (item.passed) { solved++; entry.solved++; }
      if (item.won) { finishes++; entry.finishes++; }
    });
    return {
      id: seat.id, name: seat.name, online: online.has(seat.id), voted: turn.vote !== null,
      runs: turn.runs, checks: count(turn.mask), passed: turn.passed, won: turn.won, help: turn.help,
      solved, correct, finishes, score: correct * 10 + finishes * 50,
    };
  });
  rows.sort((a, b) => b.score - a.score || a.id - b.id);
  const ranks = new Map();
  rows.forEach((row, i) => {
    if (!ranks.has(row.score)) ranks.set(row.score, i + 1);
    row.rank = ranks.get(row.score);
  });
  const totals = {
    joined: seats.length, online: rows.filter(r => r.online).length,
    active: rows.filter(r => r.online || (room.phase === 'vote' ? r.voted : r.runs > 0)).length,
    voted: rows.filter(r => r.voted).length, solved: rows.filter(r => r.passed).length,
    finishes: rows.filter(r => r.won).length,
  };
  const shared = {
    ...totals, now, expires: room.expires, phase: room.phase, week, round, deadline: room.deadline, minutes: room.minutes,
    question: poll?.[0], choices: poll?.[1],
    ...(revealed ? { counts, answer: poll[2], reason: poll[3] } : {}),
    leaders: rows.filter(r => r.score > 0).slice(0, 10).map(({ name, rank, score }) => ({ name, rank, score })),
  };
  const roster = new Map(rows.map(r => [r.id, r]));
  const stage = { ...shared, host: true, locked: room.locked };
  return {
    totals, stage,
    host: { ...stage, counts, rows, history, misses, hands: rows.filter(r => r.help).length },
    standing(id) {
      const { rank, score } = roster.get(id);
      return { rank, score };
    },
    student(seat) {
      const me = { ...roster.get(seat.id), ...personal(room, seat) };
      return { ...shared, host: false, me };
    },
  };
}
