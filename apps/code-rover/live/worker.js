import {festival} from '../src/festival.js';
import {isCrewGame} from '../src/constellation.js';
import {manageAid} from './studio.js';
import { campusPeers } from './campus.js';
import {remoteFrame,remotePress} from './remote.js';
import {tutorFeed,tutorAction,consult} from './tutors.js';
import {campaignAction, campaignReport, campaignTerm, ownCampaign} from './campaign.js';
import { capacity, change, expireTurn, newRoom, newSeat, paceOf, paceTotals, personal, setPace, summary } from './engine.js';
import {predict,ownForecast} from './prediction.js';
import {publicPrediction} from '../src/prediction.js';
import { finishCheck, teaching, visibleStep, publicLesson, privateLesson, ownLesson, responseStats, pendingQuestions, muteQuestions } from './seminar.js';
import { pairInfo, pairAction } from './pairing.js';
import { monitor, healthStorage } from './monitor.js';
import { suspend, expeditionAction, voyageReport, myVoyage, termExtras, readiness } from './expedition.js';
import { epoch, support, board, dispatch, launch, contribute, myEvent, termReport, foundation, season, closeRace } from './colony.js';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const json = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const code = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => alphabet[b % 32]).join('');

// Cloudflare supplies a single address. Group IPv6 privacy addresses by /64.
export function networkGroup(ip) {
  if (!ip) return 'local';
  if (!ip.includes(':')) return ip;
  const [left, right = ''] = ip.toLowerCase().split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const parts = [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return parts.slice(0, 4).map(n => parseInt(n, 16).toString(16)).join(':');
}

// Accommodate lecture halls behind a single NAT. Returning seats bypass this.
export function admit(buckets, network, now) {
  const burst = 400;
  const last = buckets.get(network) || { at: now, tokens: burst };
  const tokens = Math.min(burst, last.tokens + (now - last.at) / 50);
  if (tokens < 1) return false;
  if (buckets.size >= capacity && !buckets.has(network)) buckets.delete(buckets.keys().next().value);
  buckets.set(network, { at: now, tokens: tokens - 1 });
  return true;
}

import { classroomEdition, outdated } from '../src/edition.js';
export default {
  async scheduled(event,env) {
    await monitor(env);
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    // Old course bookmarks should open Teach without carrying any query parameters.
    if (url.pathname.toLowerCase() === '/engg1001.pptx') return Response.redirect(new URL('/?teach=present', url), 302);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (url.pathname === '/api/edition' && request.method === 'GET' && !url.search) return json({edition:classroomEdition});
    if (url.pathname === '/api/health' && request.method === 'GET' && !url.search)
      return env.CLASSROOMS.get(env.CLASSROOMS.idFromName('service:health')).fetch('https://internal/health');
    if (request.headers.get('Origin') !== url.origin || url.search) return new Response(null, { status: 403 });
    const room = name => env.CLASSROOMS.get(env.CLASSROOMS.idFromName(name));
    if (url.pathname === '/api/class' && request.method === 'POST' && request.headers.get('X-Code-Rover') === 'create') {
      if (request.headers.get('X-Classroom-Edition') !== classroomEdition) return json({ error: outdated }, 409);
      const bucket = room('hosts:' + networkGroup(request.headers.get('CF-Connecting-IP')));
      const allowed = await bucket.fetch('https://internal/limit');
      if (!allowed.ok) return json({ error: 'Please wait a minute before opening another class.' }, 429);
      for (let i = 0; i < 3; i++) {
        const id = code();
        const result = await room(id).fetch('https://internal/create', {headers:{'X-Course-Rehearsal':request.headers.get('X-Course-Rehearsal')==='1'?'1':'0'}});
        if (result.ok) return json({ code: id, key: await result.text() });
      }
      return json({ error: 'Please try creating a room again.' }, 503);
    }
    const match = /^\/api\/class\/([A-HJ-NP-Z2-9]{8})$/.exec(url.pathname);
    if (!match || request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response(null, { status: 404 });
    }
    return room(match[1]).fetch(request);
  },
};

function send(socket, data) {
  try { socket.send(JSON.stringify(data)); } catch { /* A seat can reconnect. */ }
}

// A single SQLite-backed Durable Object serialises a class. Persist a row per
// seat so a vote does not rewrite everyone else's work. Hibernating sockets
// retain a seat number and delivery state. Keys stay out of URLs and broadcasts.
export class Classroom {
  constructor(ctx) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.seats = new Map();
    this.keys = new Map();
    this.joins = new Map();
    this.changedPeers = new Set();
    if (this.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='rover'").toArray().length) {
      for (const { key, value } of this.sql.exec('SELECT key, value FROM rover')) {
        const data = JSON.parse(value);
        if (key === 'room') this.room = data;
        else if (key === 'limit') this.limit = data;
        else this.add(key, data);
      }
    }
  }

  add(key, seat) {
    this.seats.set(seat.id, seat);
    this.keys.set(key, seat.id);
    seat.key = key;
  }

  save(key, data) {
    if (key === 'room' && (festival(data.campaign?.kind)||['gallery','battle','makers','grandprix','lifeline'].includes(data.campaign?.kind)) && (data.campaign.id !== data.segment?.id || !['lobby','results'].includes(data.phase))) {
      delete data.campaign;
    }
    const { key: privateKey, ...value } = data;
    this.sql.exec('INSERT OR REPLACE INTO rover (key, value) VALUES (?, ?)', key, JSON.stringify(value));
  }

  schedule() {
    this.ctx.waitUntil(this.ctx.storage.setAlarm(this.room.deadline || this.room.expires));
  }

  reject(reason, status = 4404) {
    // Use the same close handshake as admitted seats, without attaching a seat.
    const [client, socket] = Object.values(new globalThis.WebSocketPair());
    this.ctx.acceptWebSocket(socket);
    socket.close(status, reason);
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'rover-v1' } });
  }

  reclaim(now) {
    for (const [id, seat] of this.seats) {
      if (!seat.offline || now - seat.offline < 60000 || seat.turns.length || seat.forecast || seat.reply || seat.duo || seat.asked || seat.stars || seat.field || seat.flight || seat.submission || seat.proposals || seat.cadet || seat.cipherHelp || this.room?.campaign?.teams?.[seat.id] || this.room?.campaign?.aid?.[seat.id]) continue;
      if (this.ctx.getWebSockets('seat-' + id).some(s => s.readyState === 1)) continue;
      this.keys.delete(seat.key);
      this.seats.delete(id);
      this.sql.exec('DELETE FROM rover WHERE key = ?', seat.key);
    }
  }

  fetch(req) {
    const now = Date.now();
    const path = new URL(req.url).pathname;
    if (path === '/health') return healthStorage(this.sql,req);
    if (path === '/limit' || path === '/create') {
      this.sql.exec('CREATE TABLE IF NOT EXISTS rover (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      if (path === '/limit') {
        if (!this.limit || now >= this.limit.until) {
          this.limit = { count: 0, until: now + 60000 };
          this.ctx.waitUntil(this.ctx.storage.setAlarm(this.limit.until));
        }
        if (++this.limit.count > 12) return new Response(null, { status: 429 });
        this.save('limit', this.limit);
        return new Response(null);
      }
      if (this.room || this.closed) return new Response(null, { status: 409 });
      this.room = newRoom(crypto.randomUUID(), now);
      if(req.headers.get('X-Course-Rehearsal')==='1') this.room.practiceRoom=true;
      this.save('room', this.room);
      this.schedule();
      return new Response(this.room.host);
    }
    if (!this.room || this.closed || now >= this.room.expires) return this.reject('Room closed or code not found.');
    const protocols = req.headers.get('Sec-WebSocket-Protocol') || '';
    const [, role, key, edition] = /^rover-v1,\s*(seat|host|tutor)-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:,\s*(course-\d+))?$/.exec(protocols) || [];
    if (!key) return this.reject('Invalid session.');
    // Check every role, including a resumed seat, before replacing a working connection.
    if (edition !== classroomEdition) return this.reject(outdated, 4410);
    if ((role === 'host') !== (key === this.room.host)) return this.reject('Invalid lecturer key.');
    if(role==='tutor'){
      const tutor=this.room.remote===key?'remote':this.room.tutors?.indexOf(key)+1;
      if(!tutor)return this.reject('Tutor access unavailable.');
      const label='tutor-'+tutor;
      this.closeTutor(label);
      const [client,socket]=Object.values(new globalThis.WebSocketPair());
      this.ctx.acceptWebSocket(socket,[label]);
      socket.serializeAttachment({tutor,key,since:now,messages:0});
      this.queue();
      return new Response(null,{status:101,webSocket:client,headers:{'Sec-WebSocket-Protocol':'rover-v1'}});
    }
    let id = role === 'host' ? 0 : this.keys.get(key);
    const firstJoin=id===undefined&&!this.seats.size;
    const away=this.seats.get(id)?.offline;
    if (id === undefined) {
      if (this.room.locked) return this.reject('Joining is locked. Ask your lecturer to unlock the room.');
      if (!admit(this.joins, networkGroup(req.headers.get('CF-Connecting-IP')), now)) {
        return this.reject('Many students are joining. Retrying shortly.', 4013);
      }
      this.reclaim(now);
      if (this.seats.size >= capacity) return this.reject('This room is full.');
      id = 1;
      while (this.seats.has(id)) id++;
      this.add(key, newSeat(id));
      this.save(key, this.seats.get(id));
    } else if (this.seats.get(id)?.offline) {
      const seat = this.seats.get(id);
      delete seat.offline;
      this.save(key, seat);
    }
    const label = 'seat-' + id;
    for (const old of this.ctx.getWebSockets(label)) {
      old.serializeAttachment(null);
      try { old.close(4409, 'Session opened in another tab.'); } catch { /* Already disconnected. */ }
    }
    const [client, socket] = Object.values(new globalThis.WebSocketPair());
    this.ctx.acceptWebSocket(socket, [label]);
    socket.serializeAttachment({ id, since: now, joinedAt:now, ...(away?{rejoined:Math.max(1,Math.ceil((now-away)/1000))}:{}), messages: 0, fresh: true });
    // Give the very first seat and an empty lectern a short shared batch.
    // A lecture burst and reconnects still use the normal coalescing window.
    if(firstJoin||(id===0&&!this.seats.size)){
      clearTimeout(this.pending);
      this.pending=setTimeout(()=>this.broadcast(),100);
    }else this.queue();
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'rover-v1' } });
  }

  closeTutor(label){
    for(const old of this.ctx.getWebSockets(label)){
      old.serializeAttachment(null);
      try{old.close(4409,'Tutor access ended.');}catch{/* offline */}
    }
  }
  queue() {
    if (this.pending || this.closed || !this.room) return;
    this.pending = setTimeout(() => this.broadcast(), this.room.quiet ? 5000 : 1500);
  }

  // Send full questions on join or phase change. During play, batch only
  // changing totals and rankings. Private actions need no class-wide message.
  broadcast(ending = false) {
    clearTimeout(this.pending);
    this.pending = null;
    if (this.closed || !this.room) return;
    const now = Date.now();
    if (ending) {
      if (this.room.phase === 'code') {
        this.room.phase = 'results';
        this.room.deadline = 0;
      } else if (visibleStep(this.room) && this.room.segment.part !== 'off') {
        // The final slide may be an exit ticket with no subsequent transition.
        const previous = this.room.segment;
        this.room.segment = { id: previous.id + 1, week: previous.week, part: 'off' };
        finishCheck(this.room, previous, this.seats.values());
      }
    } else {
      if (now >= this.room.expires) return this.end();
      this.advance(now);
    }
    const sockets = this.ctx.getWebSockets().filter(s => s.readyState === 1)
      .map(s => [s, s.deserializeAttachment()]).filter(([, auth]) => auth);
    const clients=sockets.filter(([,auth])=>!auth.tutor);
    const seats = [...this.seats.values()];
    if(!ending&&sockets.length>clients.length){
      const {queue}=support(this.room,seats,[]);
      for(const [ws,a] of sockets){
        if(a.tutor==='remote'){
          if(a.key===this.room.remote)send(ws,remoteFrame(this.room,clients.some(([,auth])=>auth.id===0)));
        }else if(a.tutor&&this.room.tutors?.[a.tutor-1]===a.key)send(ws,tutorFeed(this.room,a.tutor,queue));
      }
    }
    const online = new Set(clients.map(([, a]) => a.id));
    const report = summary(this.room, seats, online, now);
    const lesson = publicLesson(this.room, seats);
    if(this.room.practiceRoom) lesson.practiceRoom=true;
    lesson.colony = board(this.room,seats);
    lesson.season = season(this.room);
    const voyage = voyageReport(this.room,seats);
    lesson.voyage = voyage.public;
    const campaign=campaignReport(this.room,seats,online);
    lesson.campaign=campaign.public;
    Object.assign(lesson,publicPrediction(this.room.prediction));
    lesson.hold = this.room.hold || null;
    lesson.pauseId = this.room.pauseId || 0;
    lesson.quiet = !!this.room.quiet;
    // Older classroom tabs recognise a closed slide while the separate game runs.
    if (lesson.colony) lesson.segment = { id: lesson.segment.id, part: 'off', week: lesson.segment.week };
    const wall = JSON.stringify([lesson.wall, lesson.field, lesson.colony, lesson.season,lesson.voyage,lesson.campaign]);
    Object.assign(report.stage, lesson);
    Object.assign(report.host, lesson);
    const { round, phase, leaders, teams } = report.stage;
    const turn = [round,phase,lesson.segment?.id||0,!!lesson.segment?.results,lesson.pauseId,lesson.quiet,!!lesson.voyage?.closed,lesson.campaign?.stage,lesson.campaign?.closed].join('-');
    const totals = JSON.stringify(report.totals);
    const scores = JSON.stringify([leaders, teams]);
    const patch = { patch: true, round, phase, now, ...report.totals };
    const frameChanged = lesson.segment?.frame !== this.lastFrame;
    if (frameChanged) patch.segment = lesson.segment;
    if (wall !== this.lastWall) Object.assign(patch, { wall: lesson.wall, field: lesson.field, colony: lesson.colony, season: lesson.season,voyage:lesson.voyage,campaign:lesson.campaign });
    // Approved excerpts are immutable during voting. New seats and transitions
    // get the full snapshot. Existing seats only need the two changing totals.
    if ((festival(patch.campaign?.kind)||(['gallery','grandprix'].includes(patch.campaign?.kind) && patch.campaign.stage === 1)) && !patch.campaign.closed) {
      const { id, entries, participants } = patch.campaign;
      patch.gallery = { id, stage:patch.campaign.stage, entries, participants };
      delete patch.campaign;
    }
    if (scores !== this.lastScores && !lesson.quiet) Object.assign(patch, { leaders, teams });
    for (const [ws, auth] of clients) {
      const { id, fresh } = auth;
      if (ending && id !== 0) continue;
      if (fresh) {
        auth.fresh = false;
        ws.serializeAttachment(auth);
      }
      if (id === 0) {
        const term = {...termReport(this.room,report.host.history),...termExtras(this.room),...campaignTerm(this.room)};
        report.host.term = report.stage.term = term;
        if(['football','decathlon','fieldMeet','orbitalBuild','districts'].includes(lesson.campaign?.kind)||(lesson.campaign?.kind==='roverConvoy'&&this.room.campaign.group!==undefined)){
          // Only the authenticated host can confirm this tutorial, including after tab recovery.
          report.host.cupGroup=report.stage.cupGroup=this.room.campaign.group;
        }
        report.host.slowLinks=report.stage.slowLinks=clients.filter(([,a])=>a.id&&a.slow).length;
        report.host.readiness=report.stage.readiness=readiness(clients.map(([,a])=>a));
        if(this.room.remote)report.stage.remoteTag=report.host.remoteTag=remoteFrame(this.room,true).tag;
        if(this.room.prediction)report.stage.predictCount=report.host.predictCount=this.room.prediction.counts.reduce((a,b)=>a+b,0);
        // Requests and participation stay on the host even with the desk shut.
        const connected = clients.map(([, a]) => a);
        const help = support(this.room, auth.dashboard ? seats : [], connected);
        report.host.explainCount = report.stage.explainCount = help.signals;
        report.host.pace = report.stage.pace = paceTotals(connected, round);
        // The lecturer can handle questions without fetching the full roster.
        report.stage.pending = pendingQuestions(this.room);
        report.host.mutedQuestions = report.stage.mutedQuestions =
          seats.filter(seat => seat.mutedQuestion).map(seat => seat.mutedQuestion);
        report.host.questionCount = report.stage.questionCount = report.stage.pending.length;
        const responses = responseStats(this.room, seats);
        if (responses) report.host.replyCount = report.stage.replyCount = responses.n;
        if (auth.dashboard) {
          report.host.remoteStatus=!this.room.remote?'off':sockets.some(([,a])=>a.tutor==='remote')?'connected':'invited';
          report.host.staff=(this.room.tutors||[]).map((key,i)=>!key?'off':sockets.some(([,a])=>a.tutor===i+1)?'online':'invited');
          report.host.campaignDesk=campaign.desk;
          report.host.puzzles=this.room.puzzles||[];
          report.host.insight=voyage.insight;
          report.host.support = help;
          Object.assign(report.host, privateLesson(this.room, seats, responses));
        }
        send(ws, auth.dashboard ? report.host : report.stage);
      } else if (fresh || turn !== this.lastTurn) {
        const seat = this.seats.get(id);
        if (!seat) continue;
        const data = report.student(seat);
        Object.assign(data, lesson);
        Object.assign(data.me,ownForecast(this.room,seat), ownLesson(this.room, seat), { duo: pairInfo(this.room, seat, this.seats) });
        data.me.pace = paceOf(auth, round);
        Object.assign(data.me,myEvent(this.room,seat,online),myVoyage(this.room,seat),ownCampaign(this.room,seat),{confused:auth.lost===epoch(this.room)});
        send(ws, data);
      } else if (frameChanged || totals !== this.lastTotals || scores !== this.lastScores || wall !== this.lastWall || this.changedPeers.has(id)) {
        const seat=this.seats.get(id);
        send(ws, { ...patch, me: { ...report.standing(id), ...ownForecast(this.room, seat),
          ...(seat.asked ? ownLesson(this.room, seat) : {}), ...myEvent(this.room,seat,online),
          ...(lesson.voyage?myVoyage(this.room,seat):{}),...(lesson.campaign?ownCampaign(this.room,seat):{}) } });
      }
    }
    this.changedPeers.clear();
    this.lastWall = wall;
    this.lastTurn = turn;
    this.lastFrame = lesson.segment?.frame;
    this.lastTotals = totals;
    this.lastScores = scores;
  }

  advance(now) {
    if (!expireTurn(this.room, now)) return;
    this.save('room', this.room);
    this.schedule();
    return true;
  }

  webSocketMessage(ws, text) {
    const auth = ws.deserializeAttachment();
    if (!auth || this.closed || !this.room) return;
    const now = Date.now();
    if (now >= this.room.expires) return this.end();
    if (now - auth.since >= 1000) {
      auth.since = now;
      auth.messages = 0;
    }
    if (typeof text !== 'string' || ++auth.messages > 15) {
      ws.close(4400, 'Too many messages or invalid data.');
      return;
    }
    ws.serializeAttachment(auth);
    if (text.length > 14000) return send(ws, { error: 'Shorten your message and retry.' });
    if (text === 'ping') {
      try { ws.send('pong'); } catch { /* The page may have closed while the probe was in flight. */ }
      return;
    }
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    const excerpt = ['gallery','battle'].includes(this.room.campaign?.kind) && msg?.type==='contribute';
    if (!msg || typeof msg !== 'object' || (msg.type !== 'duo' && text.length > (auth.id === 0 ? 8192 : excerpt || msg.type==='consult' ? 4096 : 512))) {
      return send(ws, { error: 'Check the length of your message.' });
    }
    if (this.advance(now)) this.broadcast();
    if(msg.type==='consult'&&auth.id>0){
      const packet=consult(this.room,this.seats.get(auth.id),msg);
      const recipients=packet?this.ctx.getWebSockets('tutor-'+msg.tutor).filter(s=>{
        const a=s.deserializeAttachment();
        return s.readyState===1&&a?.tutor===msg.tutor&&a.key===this.room.tutors[msg.tutor-1];
      }):[];
      if(recipients.length){
        // A claim reaches the student before the batched queue update. Send
        // the authorised queue first on this same socket so the tutor can
        // associate the first excerpt with the right rover even on a fast reply.
        const {queue}=support(this.room,[...this.seats.values()],[]);
        const feed=tutorFeed(this.room,msg.tutor,queue);
        if(!feed.requests.some(row=>row.id===packet.id))recipients.length=0;
        for(const recipient of recipients){
          send(recipient,feed);
          send(recipient,{consult:packet});
        }
      }
      return send(ws,{consultAck:{assignment:msg.assignment,text:!recipients.length?'Unavailable. Check assignment, connection and excerpt.':packet.code?'Sent once to Tutor '+msg.tutor+'.':'Removal sent.'}});
    }
    if(auth.tutor==='remote'){
      if(!this.room.remote||this.room.remote!==auth.key)return;
      const command=remotePress(this.room,msg);
      if(!command||now-(auth.lastPress||0)<1250)return;
      auth.lastPress=now;ws.serializeAttachment(auth);
      for(const target of this.ctx.getWebSockets('seat-0')){
        if(target.readyState===1&&target.deserializeAttachment()?.id===0)send(target,command);
      }
      return;
    }
    if(msg.type==='raiseAid'||msg.type==='routeAid'){
      const student=this.seats.get(msg.type==='raiseAid'?auth.id:msg.id);
      if(!manageAid(this.room,auth,student,msg))return send(ws,{error:'Help request changed. Check the current activity.'});
      this.save('room',this.room);
      this.changedPeers.add(student.id);
      return this.queue();
    }
    if(auth.tutor){
      if(this.room.tutors?.[auth.tutor-1]!==auth.key)return;
      msg=tutorAction(this.room,auth.tutor,msg,this.seats);
      if(!msg)return send(ws,{error:'Request unavailable or outside tutor permissions.'});
    }
    if(auth.id===0&&auth.dashboard&&msg.type==='staff'){
      if(msg.slot==='remote'&&typeof msg.enable==='boolean'){
        this.closeTutor('tutor-remote');
        this.room.remote=msg.enable?crypto.randomUUID():null;
        this.save('room',this.room);
        if(this.room.remote)send(ws,{tutorFile:{slot:'remote',key:this.room.remote}});
        return this.broadcast();
      }
      const i=msg.slot-1;
      if(!Number.isInteger(msg.slot)||i<0||i>=8||typeof msg.enable!=='boolean')return;
      this.closeTutor('tutor-'+msg.slot);
      for(const [id,item] of Object.entries(this.room.campaign?.aid||{})){
        if(item.assigned===msg.slot){item.assigned=0;this.changedPeers.add(+id)}
      }
      for(const s of this.seats.values()){
        const t=s.turns[this.room.weeks.length-1];
        if(!t?.help||t.assigned!==msg.slot)continue;
        t.assigned=0;delete t.assignment;this.save(s.key,s);
        for(const socket of this.ctx.getWebSockets('seat-'+s.id)){
          if(socket.deserializeAttachment()?.id===s.id)send(socket,{patch:true,phase:this.room.phase,round:this.room.weeks.length,now,me:personal(this.room,s)});
        }
      }
      const keys=this.room.tutors??=Array(8).fill(null);
      keys[i]=msg.enable?crypto.randomUUID():null;
      this.save('room',this.room);
      if(keys[i])send(ws,{tutorFile:{slot:msg.slot,key:keys[i]}});
      return this.broadcast();
    }
    if (auth.id === 0 && msg?.type === 'end') return this.end();
    if(auth.id && msg.type==='link'&&typeof msg.slow==='boolean'){
       if(!!auth.slow!==msg.slow){auth.slow=msg.slow;ws.serializeAttachment(auth);this.queue();}
       return;
    }
    if(auth.id && msg.type==='ready' && ['ready','waiting','paper','failed'].includes(msg.value)) {
      if(auth.ready!==msg.value) {
        if(auth.joinedAt&&!auth.admission)auth.admission=Math.max(1,Math.ceil((now-auth.joinedAt)/1000));
        if(msg.value==='waiting'&&!auth.preparing)auth.preparing=now;
        if(msg.value==='ready'&&auth.preparing&&!auth.startup)
          auth.startup=Math.max(1,Math.ceil((now-auth.preparing)/1000));
        if(msg.value!=='waiting')delete auth.preparing;
        auth.ready=msg.value;
        ws.serializeAttachment(auth);
        this.queue();
      }
      return;
    }
    if(['predictPause','forecast','closePrediction','runCorrection'].includes(msg.type)){
      const voter=this.seats.get(auth.id);
      if(!predict(this.room,auth.id,voter,msg,now))return send(ws,{error:'Prediction unavailable. Check the current slide.'});
      this.save('room',this.room);
      if(msg.type==='forecast'){
        this.save(voter.key,voter);
        send(ws, { patch: true, round: msg.round, phase: msg.phase, now, me: ownForecast(this.room, voter) });
        return this.queue();
      }
      this.schedule();
      return this.broadcast();
    }
    if (!auth.id && (msg.type==='hold' || msg.type==='quiet')) {
      if(msg.round!==this.room.weeks.length || msg.phase!==this.room.phase ||
         msg.pauseId!==(this.room.pauseId||0) || msg.step!==visibleStep(this.room))return;
      if(msg.type==='quiet' && typeof msg.value==='boolean') this.room.quiet=msg.value;
      else if(msg.type!=='hold'||!suspend(this.room,msg.mode,now,msg.week))return;
      this.save('room',this.room);
      this.schedule();
      return this.broadcast();
    }
    if(this.room.hold && msg.type!=='dashboard') return send(ws,{held:true,error:'Class paused. Keep your draft until the lecturer resumes.'});
    if (msg?.type === 'pace') {
      if (!setPace(this.room, auth, msg)) return;
      ws.serializeAttachment(auth);
      send(ws, { patch: true, round: msg.round, phase: msg.phase, now, me: { pace: msg.value } });
      this.queue();
      return;
    }
    if (auth.id === 0 && msg?.type === 'dashboard' && typeof msg.open === 'boolean') {
      auth.dashboard = msg.open;
      ws.serializeAttachment(auth);
      this.queue();
      return;
    }
    const seat = auth.id === 0 || auth.tutor ? null : this.seats.get(auth.id);
    if (seat === undefined) return;
    if(auth.tutor&&!['moderate','assist'].includes(msg.type))return;
    const previous = auth.id===0 ? this.room.segment : null;
    if(['react','campaign','contribute','sealCampaign','moderateTool','publishDemo','curate','radio'].includes(msg.type)) {
      const close=msg.type==='sealCampaign' && !seat;
      const contribution=seat && msg.type==='contribute';
      // A simultaneous offer and rejection can leave the public count unchanged.
      const declined=!seat && msg.type==='curate' && msg.publish===false && this.room.campaign?.kind==='grandprix'
        ? [...this.seats.values()].find(s=>s.cadet&&s.cadet.id===msg.step&&s.cadet.n===msg.n)?.id : null;
      const priorPeers=contribution && msg.move==='withdraw' ? campusPeers(this.room,seat) : null;
      const online=close||msg.type==='campaign'?new Set(this.ctx.getWebSockets().filter(s=>s.readyState===1).map(s=>s.deserializeAttachment()?.id).filter(id=>id>0)):null;
      if(!campaignAction(this.room,seat,msg,close?[...this.seats.values()]:[],online,()=>crypto.getRandomValues(new Uint32Array(1))[0],now)){
        return send(ws,{error:'Activity changed, invalid submission or already recorded. Check the latest instructions.',
          ...(msg.type==='contribute'?{rejectedStep:msg.step,rejectedStage:msg.stage}:{})});
      }
      if(previous)finishCheck(this.room,previous,this.seats.values());
      if(declined)this.changedPeers.add(declined);
      this.save('room',this.room);
      if(seat){
        // Totals can remain unchanged across several private actions in a batch.
        if(contribution) for(const id of priorPeers ?? campusPeers(this.room,seat)){
          if(id!==seat.id)this.changedPeers.add(id);
        }
        this.save(seat.key,seat);
        send(ws,{patch:true,round:msg.round,phase:msg.phase,now,me:ownCampaign(this.room,seat)});
        // The first committed entry should reach the host in the same turn as
        // the receipt. Batch the roster and all later totals as usual.
        const e=this.room.campaign;
        if(contribution && e?.entries===1 && isCrewGame(e.kind)){
          for(const owner of this.ctx.getWebSockets('seat-0')){
            const a=owner.deserializeAttachment();
            if(owner.readyState===1 && a?.id===0 && !a.fresh)
              send(owner,{firstEntry:{id:e.id,stage:e.stage,participants:e.participants},now});
          }
        }
        this.queue();
        return;
      }
      return this.broadcast();
    }
    if(['expedition','dismissPuzzle','propose','solve','rate','seal'].includes(msg.type)) {
      const result=expeditionAction(this.room,seat,msg,msg.type==='seal'?[...this.seats.values()]:[],
        ()=>crypto.getRandomValues(new Uint32Array(1))[0]);
      if(!result)return send(ws,{error:'Check your answer and the current activity. A contribution only counts once.'});
      if(previous)finishCheck(this.room,previous,this.seats.values());
      if(result!=='seat') this.save('room',this.room);
      if(seat) {
        this.save(seat.key,seat);
        send(ws,{patch:true,round:msg.round,phase:msg.phase,now,me:myVoyage(this.room,seat)});
        this.queue();
        return;
      }
      return this.broadcast();
    }
    if (['launch','flight','assist','confused','carry','closeRace'].includes(msg.type)) {
      const reject = () => send(ws,{error:'Activity changed or score already recorded. Check Live and try again.'});
      if (msg.round!==this.room.weeks.length || msg.phase!==this.room.phase) return reject();
      const delta = {patch:true,round:msg.round,phase:msg.phase,now};
      if (!seat && msg.type === 'carry') {
        if (this.room.base || !foundation(this.room,msg)) return;
        this.save('room',this.room);
        return this.broadcast();
      }
      if (!seat && msg.type === 'closeRace') {
        if (!closeRace(this.room, [...this.seats.values()],msg.step)) return reject();
        this.save('room',this.room);
        return this.broadcast();
      }
      if (msg.type==='launch' && !seat) {
        if (!launch(this.room,msg,crypto.getRandomValues(new Uint32Array(1))[0]%100000000+1)) return reject();
        finishCheck(this.room,previous,this.seats.values());
        this.save('room',this.room);
        return this.broadcast();
      }
      if (msg.type==='flight' && seat) {
        const online = { has: id => this.ctx.getWebSockets('seat-' + id).some(socket => socket.readyState === 1) };
        if (!contribute(this.room,seat,msg,online)) {
          if (myEvent(this.room,seat,online).relay)
            return send(ws,{error:'A squadmate has the next turn. Try again after 75 seconds.'});
          return reject();
        }
        this.save(seat.key,seat);
        this.save('room',this.room);
        send(ws,{...delta,me:myEvent(this.room,seat,online)});
      } else if (msg.type==='assist' && !seat) {
        const target=this.seats.get(msg.id);
        if(!dispatch(this.room,target,msg))return reject();
        target.turns[msg.round-1].assignment=crypto.randomUUID();
        this.save(target.key,target);
        for (const socket of this.ctx.getWebSockets('seat-'+target.id)) {
          if (socket.deserializeAttachment()?.id===target.id) send(socket,{...delta,me:personal(this.room,target)});
        }
      } else if(msg.type==='confused' && seat && typeof msg.value==='boolean' &&
        msg.step===visibleStep(this.room)){
        auth.lost=msg.value?epoch(this.room):null;
        ws.serializeAttachment(auth);
        send(ws,{...delta,me:{confused:msg.value}});
      } else return reject();
      this.queue();
      return;
    }
    if (msg.type === 'duo') {
      const delta = pairAction(this.room, seat, msg, this.seats, () => crypto.randomUUID(), now);
      if (!delta) return send(ws, { error: 'Pair action expired or unavailable. Check your invite, role and draft size.' });
      const direct = (who, message) => {
        for (const target of this.ctx.getWebSockets('seat-' + who.id)) {
          if (target.readyState === 1 && target.deserializeAttachment()?.id === who.id) {
            send(target, { patch: true, round: msg.round, phase: 'code', now, ...message });
          }
        }
      };
      for (const changed of delta.save || []) {
        this.save(changed.key, changed);
        direct(changed, { me: { duo: pairInfo(this.room, changed, this.seats) } });
      }
      if (delta.target) direct(delta.target, { pairEvent: delta.event });
      return;
    }
    if (msg.type === 'muteQuestions') {
      if (auth.id !== 0 || auth.tutor) return;
      const author = muteQuestions(this.room, this.seats, msg);
      if (!author) return send(ws, { error: 'This question has changed. Check the queue and try again.' });
      this.save(author.key, author);
      this.save('room', this.room);
      this.changedPeers.add(author.id);
      this.queue();
      return;
    }
    if (['slide', 'illustrate', 'revealCheck', 'respond', 'ask', 'moderate', 'upvote', 'field'].includes(msg.type)) {
      const changed = teaching(this.room, seat, msg, this.seats);
      if (!changed) return send(ws, { error: 'Activity changed or limit reached. Check your response and try again.' });
      if(previous)finishCheck(this.room,previous,this.seats.values());
      if (changed !== 'room') {
        this.save(seat.key, seat);
        send(ws, { patch: true, round: msg.round, phase: msg.phase, now, me: ownLesson(this.room, seat) });
      }
      if (changed !== 'seat') this.save('room', this.room);
      if (msg.type === 'moderate') {
        // Dismissals change no public wall entry. Still acknowledge the sender.
        for (const author of this.seats.values()) {
          if (author.questionIds?.includes(msg.qid)) this.changedPeers.add(author.id);
        }
      }
      if (msg.type === 'illustrate' || msg.type === 'revealCheck' || msg.part === 'showTotals') return this.broadcast();
      this.queue();
      return;
    }
    let present;
    if (auth.id === 0 && msg?.type === 'reveal' && ['vote', 'revote'].includes(this.room.phase)) {
      present = new Set();
      for (const socket of this.ctx.getWebSockets()) {
        const id = socket.readyState === 1 && socket.deserializeAttachment()?.id;
        if (id) present.add(id);
      }
      const i = this.room.weeks.length - 1;
      for (const s of this.seats.values()) if (s.turns[i]?.vote != null) present.add(s.id);
    }
    if (seat === undefined || !change(this.room, seat, msg, now, present)) {
      send(ws, { error: 'That action could not be applied. Check the current round.' });
      return;
    }
    if (seat) {
      if(msg.type==='run'&&msg.executed===true&&auth.joinedAt&&!auth.firstRun){
        auth.firstRun=Math.max(1,Math.ceil((now-auth.joinedAt)/1000));ws.serializeAttachment(auth);
      }
      this.save(seat.key, seat);
      send(ws, { patch: true, round: msg.round, phase: msg.phase, now, me: personal(this.room, seat) });
      this.queue();
    } else {
      if (msg.type === 'start' && this.room.segment) {
        this.room.segment = { week: this.room.segment.week, part: 'off', id: this.room.segment.id + 1 };
      }
      if(previous)finishCheck(this.room,previous,this.seats.values());
      this.save('room', this.room);
      this.schedule();
      this.broadcast();
    }
  }

  webSocketClose(ws) {
    try { ws.close(); } catch { /* Already disconnected. */ }
    if (!this.room || this.closed) return;
    const auth = ws.deserializeAttachment();
    if (!auth) return;
    const seat = this.seats.get(auth.id);
    if (seat && !seat.offline) {
      seat.offline = Date.now();
      this.save(seat.key, seat);
    }
    this.queue();
  }

  webSocketError(ws) { this.webSocketClose(ws); }

  async end() {
    // Flush the lecturer's final aggregate before close, even during the batching window.
    if (this.room && !this.closed) this.broadcast(true);
    this.closed = true;
    clearTimeout(this.pending);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(4404, 'The class has ended.'); } catch { /* Already disconnected. */ }
    }
    this.seats.clear();
    this.keys.clear();
    this.room = null;
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.deleteAlarm();
  }

  async alarm() {
    const now = Date.now();
    if (this.limit) {
      if (this.limit.until <= now) {
        this.limit = null;
        this.sql.exec("DELETE FROM rover WHERE key = 'limit'");
      } else await this.ctx.storage.setAlarm(this.limit.until);
    } else if (!this.room || now >= this.room.expires) await this.end();
    else {
      this.advance(now);
      this.schedule();
      this.broadcast();
    }
  }
}
