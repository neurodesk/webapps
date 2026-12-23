import { rounds } from './rounds.js';
import { activity } from '../src/bugs.js';
import { brief, validateLesson } from '../src/lesson.js';

export const duration = 3 * 60 * 60 * 1000;
export const capacity = 1200;
const validWeek = n => Number.isInteger(n) && n > 0 && n <= rounds.length;
const mode = room => room.modes?.[room.weeks.length - 1] || {};
const maskFor = room => (1 << (mode(room).lesson?.cases.length || activity(weekOf(room), room.hunts?.at(-1)).checks.length)) - 1;
const count = mask => mask.toString(2).replaceAll('0', '').length;
const names = ['Nova', 'Comet', 'Luna', 'Orbit', 'Ridge', 'Solar', 'Dust', 'Vega', 'Aster', 'Halo'];
const crews = ['Aurora', 'Phobos', 'Zenith', 'Eclipse', 'Solstice', 'Pioneer'];

export function newRoom(host, now) {
  return { host, expires: now + duration, phase: 'lobby', weeks: [], hunts: [], teams: 0, deadline: 0, locked: false };
}

export function newSeat(id) {
  return { id, name: names[(id - 1) % names.length] + ' ' + String(id).padStart(2, '0'), turns: [] };
}

const fresh = () => ({ vote: null, runs: 0, mask: 0, passed: false, help: false, tries: 0, won: false });
const weekOf = room => room.weeks.at(-1);
const inputFor = (room, seat) => 4 + ((seat.id * 13 + room.weeks.length * 7) % 23);
function challenge(room, seat) {
  const custom = mode(room).lesson;
  return custom ? [custom.finish, custom.answer] : rounds[weekOf(room) - 1][4](inputFor(room, seat));
}
const firstBallot = room => mode(room).pair && ['vote', 'pair'].includes(room.phase);
const choiceOf = (room, turn) => firstBallot(room) ? turn.first ?? null : turn.vote;

export function expireTurn(room, now) {
  if (!room.deadline || now < room.deadline) return false;
  room.deadline = 0;
  room.phase = 'results';
  return true;
}

// The caller supplies the authenticated seat. A null seat belongs to the host.
// Reject stale messages even when the same week is played again.
export function change(room, seat, msg, now, present = []) {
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
      const teams = msg.teams ?? room.teams ?? 0;
      if (![0, 2, 3, 4, 5, 6].includes(teams) || (phase !== 'lobby' && teams !== (room.teams || 0))) return false;
      if (msg.hunt !== undefined && typeof msg.hunt !== 'boolean') return false;
      if ([msg.pair, msg.boss].some(v => v !== undefined && typeof v !== 'boolean')) return false;
      const settings = { pair: Boolean(msg.pair), boss: Boolean(msg.boss) };
      if (msg.lesson !== undefined) {
        if (msg.hunt) return false;
        try { settings.lesson = validateLesson(msg.lesson); }
        catch { return false; }
      }
      room.modes ??= [];
      room.modes[room.weeks.length] = settings;
      room.teams = teams;
      room.hunts ??= [];
      room.hunts[room.weeks.length] = Boolean(msg.hunt);
      room.weeks.push(msg.week);
      room.minutes = msg.minutes;
      room.phase = 'vote';
      return true;
    }
    if (mode(room).pair && phase === 'vote' && msg.type === 'discuss') {
      room.phase = 'pair';
      return true;
    }
    if (phase === 'pair' && msg.type === 'revote') {
      room.phase = 'revote';
      return true;
    }
    if (msg.type === 'reveal' && phase === (mode(room).pair ? 'revote' : 'vote')) {
      if (mode(room).boss) mode(room).hp = Math.max(1, Math.ceil([...present].length * 0.6));
      if (room.teams) {
        // Count online seats and disconnected voters once. A first attempt,
        // a late arrival or a disconnect during coding cannot lower a score.
        const sizes = Array(room.teams).fill(0);
        for (const id of present) sizes[(id - 1) % room.teams]++;
        room.crewSizes ??= [];
        room.crewSizes[room.weeks.length - 1] = sizes;
      }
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
  if (['vote', 'revote'].includes(phase) && msg.type === 'vote' &&
      choiceOf(room, turn) !== msg.choice && [0, 1, 2].includes(msg.choice)) {
    if (firstBallot(room)) turn.first = msg.choice;
    else turn.vote = msg.choice;
  } else if (phase === 'code' && msg.type === 'help' && typeof msg.value === 'boolean' && turn.help !== msg.value) {
    turn.help = msg.value;
    turn.order = now;
    turn.assigned = 0;
  } else if (phase === 'code' && msg.type === 'run' && msg.week === weekOf(room)
      && (msg.hunt ?? false) === Boolean(room.hunts?.[i])
      && (msg.custom ?? false) === Boolean(mode(room).lesson)
      && Number.isInteger(msg.mask) && msg.mask >= 0 && msg.mask <= maskFor(room) && msg.attempt === turn.runs + 1) {
    turn.runs++;
    turn.totalChecks=count(maskFor(room));
    turn.issue = Number.isInteger(msg.issue) && msg.issue >= 0 && msg.issue <= 8 ? msg.issue : undefined;
    turn.mask = msg.mask;
    turn.passed ||= msg.mask === maskFor(room);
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
  const choice = choiceOf(room, turn);
  const me = {
    choice, voted: choice !== null, runs: turn.runs, checks: count(turn.mask),
    both: turn.first != null && turn.vote !== null,
    passed: turn.passed, won: turn.won, help: turn.help, tries: turn.tries,
    ...(turn.help&&turn.assignment?{assignment:turn.assignment}:{}),
    assigned: turn.help ? turn.assigned || 0 : 0,
  };
  if (turn.passed && (room.phase === 'code' || room.phase === 'results')) {
    const [problem, answer] = challenge(room, seat);
    me.problem = problem;
    if (room.phase === 'results' || turn.tries === 3 || turn.won) me.answer = answer;
  }
  return me;
}

// A pace signal exists only on the open socket. Never attach it to a roster row.
export function paceOf(auth, round) {
  return auth.id && auth.signal?.round === round ? auth.signal.value : null;
}

export function setPace(room, auth, msg) {
  if (!auth.id || msg.round !== room.weeks.length || msg.phase !== room.phase
      || ![null, 0, 1, 2].includes(msg.value)) return false;
  auth.signal = msg.value === null ? null : { round: msg.round, value: msg.value };
  return true;
}

export function paceTotals(clients, round) {
  const tally = [0, 0, 0];
  const counted = new Set();
  for (const auth of clients) {
    const value = paceOf(auth, round);
    if (value === null || counted.has(auth.id)) continue;
    counted.add(auth.id);
    tally[value]++;
  }
  return tally;
}

// Freeze the denominator at reveal. A late finish can help fill a crew's
// target, up to the same 50 points per round as every other crew.
function standings(teams) {
  const board = teams.map(({ name, size, solved, rounds }, index) => {
    const points = rounds.reduce((sum, r) => {
      const target = Math.max(1, r.size, r.votes);
      return sum + (10 * r.correct + 50 * Math.min(target, r.finishes)) / target;
    }, 0);
    return { index, name, size, solved, score: Math.round(points * 10) / 10 };
  });
  board.sort((a, b) => b.score - a.score);
  board.forEach((t, i) => {
    t.rank = i && board[i - 1].score === t.score ? board[i - 1].rank : i + 1;
  });
  return board;
}

export function summary(room, seats, online, now) {
  const round = room.weeks.length;
  const week = weekOf(room);
  const { lesson, pair, boss, hp } = mode(room);
  const poll = lesson ? [lesson.question, lesson.choices, lesson.correct, lesson.reason] : rounds[week - 1];
  const revealed = room.phase === 'code' || room.phase === 'results';
  const counts = [0, 0, 0];
  const hunt = Boolean(room.hunts?.[round - 1]);
  const misses = lesson ? lesson.cases.map(() => 0) : week ? activity(week, hunt).checks.map(() => 0) : [];
  const difficulty=misses.map(()=>[0,0,0]);
  const history = room.weeks.map((w, i) => ({
    round: i + 1, week: w, hunt: Boolean(room.hunts?.[i]), custom: Boolean(room.modes?.[i]?.lesson),
    votes: 0, correct: 0, solved: 0, finishes: 0, boss: room.modes?.[i]?.hp || 0,
    comparison: room.modes?.[i]?.pair && (i < round - 1 || revealed) ? { n: 0, before: 0, after: 0 } : null,
  }));
  const teams = crews.slice(0, room.teams || 0).map((name, index) => ({
    name, size: 0, solved: 0, rounds: room.weeks.map((_, i) => ({
      size: room.crewSizes?.[i]?.[index] || 0, votes: 0, correct: 0, finishes: 0,
    })),
  }));
  const rows = seats.map(seat => {
    const turn = seat.turns[round - 1] || fresh();
    const team = teams.length ? teams[(seat.id - 1) % teams.length] : null;
    if (team) {
      team.size++;
      if (turn.passed) team.solved++;
    }
    const choice = choiceOf(room, turn);
    if (choice !== null) counts[choice]++;
    if (turn.runs && !turn.passed) misses.forEach((_, i) => {
      if (!(turn.mask & (1 << i))) {
        misses[i]++;
        difficulty[i][Math.min(turn.runs,3)-1]++;
      }
    });
    let correct = 0, solved = 0, finishes = 0;
    seat.turns.forEach((item, i) => {
      if (!item) return;
      const entry = history[i];
      if (item.vote !== null) entry.votes++;
      const key = room.modes?.[i]?.lesson?.correct ?? rounds[entry.week-1][2];
      const right = (revealed || i < round - 1) && item.vote === key;
      // Compare the same seats, excluding people who joined or left mid-vote.
      if (entry.comparison && item.first != null && item.vote !== null) {
        entry.comparison.n++;
        if (item.first === key) entry.comparison.before++;
        if (right) entry.comparison.after++;
      }
      if (team) {
        const stats = team.rounds[i];
        if (item.vote !== null) stats.votes++;
        if (right) stats.correct++;
        if (item.won) stats.finishes++;
      }
      if (right) {
        correct++;
        entry.correct++;
      }
      if (item.passed) { solved++; entry.solved++; }
      if (item.won) { finishes++; entry.finishes++; }
    });
    return {
      id: seat.id, name: seat.name, crew: team?.name, online: online.has(seat.id), voted: choice !== null,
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
    active: rows.filter(r => r.online || (!revealed ? r.voted : r.runs > 0)).length,
    voted: rows.filter(r => r.voted).length, solved: rows.filter(r => r.passed).length,
    finishes: rows.filter(r => r.won).length,
  };
  const comparison = history.at(-1)?.comparison;
  const shared = {
    ...totals, now, expires: room.expires, phase: room.phase, week, round, deadline: room.deadline, minutes: room.minutes,
    hunt, teams: standings(teams),
    pair: Boolean(pair), boss: Boolean(boss), hp, custom: Boolean(lesson),
    ...(lesson ? { title: lesson.title } : {}),
    ...(lesson && revealed ? { assignment: brief(lesson) } : {}),
    // The dashboard keeps the exact, matched cohort in its private history.
    ...(comparison ? { comparison: comparison.n >= 3 ? comparison : { limited: true } } : {}),
    question: poll?.[0], choices: poll?.[1],
    ...(revealed ? { counts, answer: poll[2], reason: poll[3] } : {}),
    leaders: teams.length ? [] : rows.filter(r => r.score > 0).slice(0, 10).map(({ name, rank, score }) => ({ name, rank, score })),
  };
  const roster = new Map(rows.map(r => [r.id, r]));
  const stage = { ...shared, host: true, locked: room.locked };
  return {
    totals, stage,
    host: { ...stage, counts, rows, history, misses, difficulty, hands: rows.filter(r => r.help).length },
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
