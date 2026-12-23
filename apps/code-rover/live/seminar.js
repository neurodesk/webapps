import { welcomeIndex } from '../src/welcome.js';
import { castVote } from './ballot.js';
import {predictionModel} from '../src/prediction-model.js';
import {publicSlide,readyPage,hasBoard,firstFrame} from '../src/deck.js';
import { traceCard } from '../src/study-bank.js';
import { simulate } from '../src/fieldwork.js';

const parts = ['brief','opinion','showTotals','intro', 'example', 'check', 'explain', 'retry', 'paper', 'exit', 'field', 'off'];
export const contests = [3, 4, 7, 13, 14];
const validWeek = n => Number.isInteger(n) && n >= 1 && n <= 14;
const open = r => ['lobby', 'results'].includes(r.phase);

export function prompts(segment) {
  const { week, part } = segment;
  const sets = { check: [5], retry: [8], exit: [2, 7, 11] };
  return (sets[part] || []).map(v => traceCard(week, v));
}

// A segment has its own step number and never advances the scored round.
// Store only correct/incorrect for each response. Never store free text
// in a seat, and never include identifying fields in a question.
export function teaching(room, seat, msg, roster) {
  if (msg.round !== room.weeks.length || msg.phase !== room.phase) return false;
  const step = room.segment?.id || 0;
  if (msg.type === 'revealCheck') {
    const s = room.segment;
    if (seat || !open(room) || room.hold || !s || msg.step !== step || s.results ||
        msg.pauseId !== (room.pauseId || 0) || !prompts(s).length) return false;
    const { n, correct } = responseStats(room, [...roster.values()]);
    // Record a deliberate close now, including the last step in a plan.
    snapshotCheck(room, s, roster.values());
    s.results = { n, correct: correct || [] };
    delete s.traceHits;
    return 'room';
  }
  if (msg.type === 'illustrate') {
    const last = room.segment;
    if (seat || !open(room) || room.hold || !last || msg.step !== step ||
        msg.pauseId !== (room.pauseId || 0) || !hasBoard(last) ||
        msg.from !== last.frame || !Number.isInteger(msg.to) || Math.abs(msg.to - msg.from) !== 1 ||
        !hasBoard({ ...last, frame: msg.to })) return false;
    // Keep the step identity, timer, matched-check baseline and plan cursor.
    room.segment = { ...last, frame: msg.to };
    return 'room';
  }
  if (msg.type === 'slide' && !seat) {
    if (!open(room) || msg.step !== step || !parts.includes(msg.part)) return false;
    // Lecture 0 can present only the built-in welcome pages. All ordinary
    // activities keep their existing 1–14 range and semester indexing.
    if (msg.week === 0) {
      if (msg.board !== undefined || (msg.part === 'showTotals'
        ? room.segment?.week !== 0 : welcomeIndex(msg) < 0)) return false;
    } else if (!validWeek(msg.week)) return false;
    const visual = msg.board === undefined ? {} : { board: msg.board, frame: firstFrame(msg.part) };
    if (msg.board !== undefined && !hasBoard({ part: msg.part, ...visual })) return false;
    if (msg.part === 'field' && !contests.includes(msg.week)) return false;
    const last = room.segment;
    if(msg.part==='showTotals'){
      if(last?.part!=='opinion'||msg.week!==last.week)return false;
      room.segment = {
        id: step + 1, week: last.week, part: 'showTotals', page: last.page,
        tally: last.counts, picks: last.picks,
      };
      return 'room';
    }
    if(['brief','opinion'].includes(msg.part)){
      if(!readyPage(msg.part,msg.page))return false;
      room.segment={id:step+1,week:msg.week,part:msg.part,page:msg.page,...visual,...(msg.part==='opinion'?{counts:[0,0,0]}:{})};
      return 'room';
    }
    const baseline = msg.part === 'check' ? step + 1 : last?.week === msg.week ? last.baseline : undefined;
    room.segment = { part: msg.part, week: msg.week, id: step + 1, baseline, ...visual };
    return 'room';
  }
  if (msg.type === 'field' && seat && open(room) && step && msg.step === step && room.segment.part === 'field') {
    let trial;
    try { trial = simulate(room.segment.week, msg.values); } catch { return false; }
    if (!trial.ok || !Number.isSafeInteger(trial.score) ||
      (seat.field?.step === step && seat.field.score >= trial.score)) return false;
    seat.field = { step, score: trial.score };
    return 'seat';
  }
  if (msg.type === 'respond' && seat) {
    if (!open(room) || room.hold || !step || msg.step !== step || room.segment.results) return false;
    if(room.segment.part==='opinion'){
      if (!castVote(room.segment, seat.id, msg.pick)) return false;
      seat.reply={step,correct:[]};
      return 'both';
    }
    // Each edit must replace exactly the acknowledged submission. Replayed
    // packets cannot overwrite a newer answer or count as another response.
    const revision = seat.reply?.step === step ? (seat.reply.revision || 0) + 1 : 0;
    if ((msg.revision ?? 0) !== revision) return false;
    const cards = prompts(room.segment);
    if (!cards.length || !Array.isArray(msg.values) || msg.values.length !== cards.length ||
      !msg.values.every(s => typeof s === 'string' && /^-?\d{1,8}$/.test(s))) return false;
    const correct = cards.map((q, i) => Number(msg.values[i]) === Number(q.answer));
    seat.reply = { step, correct, ...(revision ? { revision } : {}) };
    if (room.segment.part === 'check') seat.before = { step, right: correct[0] };
    if (cards.length === 1) {
      // A temporary flag lets the room retract a pattern match on edit.
      // Never store the typed number. Discard the flags on close or advance.
      const hit = !correct[0] && Number(msg.values[0]) === predictionModel(cards[0].w, cards[0].version).value;
      const segment = room.segment;
      if (hit !== !!segment.traceHits?.[seat.id]) {
        if (room.traceMatches?.step !== step) room.traceMatches = { step, count: 0 };
        if (hit) (segment.traceHits ??= {})[seat.id] = true;
        else delete segment.traceHits[seat.id];
        room.traceMatches.count += hit ? 1 : -1;
        return 'both';
      }
    }
    return 'seat';
  }
  const wall = room.wall || [];
  if (msg.type === 'ask' && seat) {
    if (seat.mutedQuestion || typeof msg.question !== 'string' || !msg.question.trim() || msg.question.length > 160 ||
        wall.length >= 32 || (seat.asked || 0) >= 3) return false;
    const question = msg.question.replace(/\s+/g, ' ').trim();
    if (wall.some(q => q.text === question)) return false;
    seat.asked = (seat.asked || 0) + 1;
    room.questionId = (room.questionId || 0) + 1;
    // At most three receipts on the temporary seat. No author data goes on
    // the wall, and only the sender can receive their moderation status.
    (seat.questionIds ??= []).push(room.questionId);
    room.wall = [...wall, { id: room.questionId, text: question, approved: false }];
    return 'both';
  }
  const q = wall.find(q => q.id === msg.qid);
  if (!q) return false;
  if (msg.type === 'moderate' && !seat && typeof msg.accept === 'boolean') {
    if (msg.accept) {
      if (q.approved || wall.filter(item => item.approved).length >= 8) return false;
      q.approved = true;
    } else room.wall = wall.filter(item => item !== q);
    return 'room';
  }
  if (msg.type === 'upvote' && seat && q.approved && !seat.stars?.includes(q.id)) {
    seat.stars ??= [];
    if (seat.stars.length >= 100) return false;
    seat.stars.push(q.id);
    return 'seat';
  }
  return false;
}

// Only the host can request this, using a current question rather than a
// student identifier. Keep the reference on the seat, never on a public item.
export function muteQuestions(room, roster, msg) {
  const { qid, muted } = msg;
  if (room.hold || msg.round !== room.weeks.length || msg.phase !== room.phase ||
      !Number.isSafeInteger(qid) || qid < 1 || typeof muted !== 'boolean') return;
  if (muted && !room.wall?.some(q => q.id === qid)) return;
  for (const seat of roster.values()) {
    if (muted) {
      if (seat.mutedQuestion || !seat.questionIds?.includes(qid)) continue;
      seat.mutedQuestion = qid;
      room.wall = room.wall.filter(q => !seat.questionIds.includes(q.id));
    } else {
      if (seat.mutedQuestion !== qid) continue;
      delete seat.mutedQuestion;
    }
    return seat;
  }
}

export function pendingQuestions(room) {
  return (room.wall || []).filter(q => !q.approved).map(({ id, text }) => ({ id, text }));
}

// Voting and coding retain the room's step counter for later slides, but the
// visible phase has no slide. Room-control messages echo that visible step.
export const visibleStep=room=>open(room)?room.segment?.id||0:0;
export function publicLesson(room, seats) {
  const segment = open(room) ? room.segment : null;
  const wall = (room.wall || []).filter(q => q.approved).map(({ id, text }) =>
    ({ id, text, votes: seats.filter(s => s.stars?.includes(id)).length }));
  const field = segment?.part === 'field' ? seats.filter(s => s.field?.step === segment.id)
    .sort((a, b) => b.field.score - a.field.score || a.id - b.id)
    .slice(0, 10).map(s => ({ name: s.name, score: s.field.score })) : undefined;
  return { segment: segment ? publicSlide(segment) : segment, wall, field };
}

// Skipping ahead or ending the room also closes an open check. An explicit
// reveal already froze and recorded the result for this step.
export function finishCheck(room,previous,seats) {
  if (!previous || previous.results || room.segment?.id===previous.id) return;
  snapshotCheck(room, previous, seats);
}
function snapshotCheck(room,previous,seats) {
  const kind=['check','retry','exit'].indexOf(previous.part);
  if(kind<0)return;
  const n=kind===2?3:1;
  let replies=0, correct=0;
  for(const seat of seats){
    const r=seat.reply;
    if(r?.step!==previous.id||r.correct?.length!==n)continue;
    replies++;
    if(r.correct.every(Boolean))correct++;
  }
  if(room.traceMatches?.step===previous.id){
    const {count}=room.traceMatches;
    delete room.traceMatches;
    if(kind<2&&count>=3&&count<=replies-correct){
      (room.patterns??=[]).push([previous.week,kind===0?5:8,count,replies]);
      if(room.patterns.length>28)room.patterns.shift();
    }
  }
  if(replies<3)return;
  (room.closedChecks??=[]).push([previous.week,kind,replies,correct]);
  if(room.closedChecks.length>42)room.closedChecks.shift();
}
export function responseStats(room, seats) {
  const step = room.segment;
  if (!step || !open(room)) return;
  if(step.part==='opinion')return {poll:true,n:step.counts.reduce((a,b)=>a+b,0)};
  const cards = prompts(step);
  if (!cards.length) return;
  const replies = seats.filter(s => s.reply?.step === step.id);
  const n = replies.length;
  if (!n) return { n };
  const correct = cards.map((_, i) => replies.filter(s => s.reply.correct[i]).length);
  const matched = step.part === 'retry' && step.baseline ? replies.filter(s => s.before?.step === step.baseline) : [];
  const comparison = matched.length >= 3 ? {
    n: matched.length, before: matched.filter(s => s.before.right).length, after: matched.filter(s => s.reply.correct[0]).length,
  } : undefined;
  return { n, correct, comparison };
}
export function ownLesson(room, seat) {
  const s = room.segment;
  const choice = open(room) && ['opinion', 'showTotals'].includes(s?.part) ? s.picks?.[seat.id] : undefined;
  return {
    answered: !!s && seat.reply?.step === s.id,
    ...(s && seat.reply?.step === s.id && seat.reply.revision ? { answerRevision: seat.reply.revision } : {}),
    ...(choice === undefined ? {} : { pollChoice: choice }),
    ...(seat.questionIds ? { questionsMuted: !!seat.mutedQuestion, myQuestions: seat.questionIds.map(id => {
      const q = room.wall?.find(item => item.id === id);
      return { id, status: !q ? 'removed' : q.approved ? 'published' : 'pending' };
    }) } : {}),
    stars: seat.stars || [], asked: seat.asked || 0,
  };
}
export function privateLesson(room, seats, responses = responseStats(room, seats)) {
  return { ...(room.patterns?.length?{patterns:room.patterns}:{}), responses, pending: pendingQuestions(room) };
}
