import {festival} from './festival.js';
// One short-lived seat per tab. No identity or credentials in shared links.
const slot = 'engg1001:rally:v1';
import { classroomEdition } from './edition.js';
export const validCode = (s) => /^[A-HJ-NP-Z2-9]{8}$/.test(s);
export const validKey = (s) => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(s);

// Hidden tabs can sleep for a minute or more. A long gap between ticks
// doesn't mean the socket is dead. Only time out an unanswered probe.
export function probe(socket, since, now) {
  if (since && now - since >= 45000) socket.close();
  else if (!since && socket.readyState === 1) {
    socket.send('ping');
    return now;
  }
  return since;
}

// Only replay bounded, idempotent contributions from the same activity.
// Never retry chat, host controls, drafts or actions from a previous room.
export function waitingForAck(action, s) {
  if (!s.me || action.round !== s.round || action.phase !== s.phase) return false;
  const p = s.me;
  if (action.type === 'forecast')
    return s.prediction?.id === action.poll && !s.prediction.closed &&
      (p.forecast !== action.poll || p.forecastChoice !== action.choice);
  if (action.type === 'vote') return !p.voted || p.choice !== action.choice;
  if (action.type === 'run') return p.runs < action.attempt;
  if (action.type === 'answer') return !p.won && p.tries < action.attempt;
  if (action.type === 'respond') return action.step === s.segment?.id && !s.segment.results &&
    (s.segment.part === 'opinion' ? p.pollChoice !== action.pick :
      !p.answered || (p.answerRevision || 0) < (action.revision || 0));
  if (action.type === 'contribute') {
    if(action.step!==s.campaign?.id || action.stage!==s.campaign.stage || s.campaign.closed)return false;
    if (s.campaign.kind === 'lecture')
      return p.cadet?.[action.stage ? 'after' : 'before'] !== action.pick + 1;
    return ['rescue','spaceport'].includes(s.campaign.kind) ? !(p.cadet?.repairs & (1<<action.system)) : !p.cadet?.sent;
  }
  if (action.type !== 'solve' || s.voyage?.id !== action.step || s.voyage.closed || !p.voyager) return false;
  if (s.voyage.kind === 'assembly') return !(p.voyager.parts & (1 << action.part));
  if (s.voyage.kind === 'return') return !(p.voyager.mask & (1 << action.part));
  if (action.pick !== undefined) return p.voyager.pick !== action.pick;
  return !p.voyager.sent;
}
// Stagger a campus-wide return. Reconnect staff promptly and back off on repeated failures.
export function retryDelay(failures,staff,busy,random=Math.random){
 const base=Math.min(15000,800*2**Math.min(failures,5));
 return base + Math.floor(random()*(staff?650:busy?6000:Math.min(9000,4400*failures)));
}
// A restored campus link should not cause another simultaneous handshake burst.
export function returnDelay(staff, hasAnswer, random = Math.random) {
  return staff ? 0 : Math.floor(random() * (hasAnswer ? 3200 : 5000));
}
export function roomClient({ update, firstCommit, status, exit, pairEvent, tutorFile, press, consult,consultAck }) {
  let session, ws, retry, heartbeat, tick;
  const pending = new Map();
  let failures = 0, canRetry = false;
  function remember() {
    try {
      if (session) sessionStorage.setItem(slot, JSON.stringify(session));
      else sessionStorage.removeItem(slot);
    } catch {
      /* Rooms still work without browser storage until reload. */
    }
  }
  function disconnect() {
    canRetry = false;
    clearInterval(heartbeat);
    clearTimeout(retry);
    tick = null;
    const old = ws;
    ws = null;
    old?.close();
  }
  function leave(message, keepForReload = false) {
    const tutor=session?.tutor;
    pending.clear();
    disconnect();
    session = null;
    if (!tutor && !keepForReload) remember();
    exit(message);
  }
  function connect() {
    disconnect();
    if (!session) return;
    const url = new URL('/api/class/' + session.code, location.origin);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    status(failures ? 'Reconnecting to the rally…' : 'Connecting to the rally…');
    const socket = new WebSocket(url, ['rover-v1', (session.tutor?'tutor-':session.host ? 'host-' : 'seat-') + session.key, classroomEdition]);
    ws = socket;
    let since = Date.now(),
      snapshot;
    let alerted=false;
    socket.onopen = () => {
      if (ws !== socket || !session) return;
      since = 0;
      if(!session.host&&!session.tutor){
        if(failures){alerted=true;socket.send(JSON.stringify({type:'link',slow:true}));}
        else tick();
      }
    };
    tick = () => {
      since = probe(socket, since, Date.now());
    };
    heartbeat = setInterval(tick, 18000);
    socket.onmessage = (event) => {
      if (ws !== socket) return;
      const probeStart=since;
      since = 0;
      if (event.data === 'pong') {
        if(probeStart&&!session.host&&!session.tutor&&!document.hidden&&socket.readyState===1){
          const slow=Date.now()-probeStart>1800;
          if(alerted!==slow){alerted=slow;socket.send(JSON.stringify({type:'link',slow}));}
        }
        return;
      }
      const state = JSON.parse(event.data);
      if(state.firstEntry){
        const e=snapshot?.campaign, first=state.firstEntry;
        if(session.host && e && e.id===first.id && e.stage===first.stage && !snapshot.hold && !e.closed && e.entries===0){
          // Update the private counter only. The normal batch publishes to the rest of the room.
          firstCommit?.(e.id,e.stage);
        }
        return;
      }
      if(state.consult){if(session.tutor)consult?.(state.consult);return}
      if(state.consultAck){consultAck?.(state.consultAck);return}
      if(state.remotePress){if(session.host&&state.tag===snapshot?.remoteTag)press?.(state.remotePress);return;}
      if(state.tutorFile){if(session.host)tutorFile?.(state.tutorFile);return;}
      if (state.error) {
        if (!state.held) pending.clear();
        status(state.error, true, state);
        return;
      }
      failures = 0;
      if (state.pairEvent) {
        if (snapshot?.round === state.round && snapshot.phase === 'code') pairEvent?.(state.pairEvent);
        return;
      }
      const firstSnapshot=!snapshot;
      const resuming = firstSnapshot || !!snapshot.hold;
      if (state.patch) {
        if (!snapshot || state.round !== snapshot.round || state.phase !== snapshot.phase) return;
        const gallery = state.gallery;
        if (gallery && snapshot.campaign?.id === gallery.id && (festival(snapshot.campaign.kind) ? snapshot.campaign.stage===gallery.stage :
            ['gallery','grandprix'].includes(snapshot.campaign.kind) && snapshot.campaign.stage === 1) && !snapshot.campaign.closed) {
          state.campaign = { ...snapshot.campaign, entries: gallery.entries, participants: gallery.participants };
        }
        snapshot = { ...snapshot, ...state, me: { ...snapshot.me, ...state.me } };
      } else snapshot = state;
      for (const [key, action] of pending) {
        if (!waitingForAck(action, snapshot)) pending.delete(key);
        else if ((action.type==='forecast'?firstSnapshot:resuming&&!snapshot.hold) && socket.readyState === 1) socket.send(JSON.stringify(action));
      }
      update(snapshot, session.code);
    };
    socket.onclose = (event) => {
      if (ws !== socket) return;
      clearInterval(heartbeat);
      tick = null;
      if (event.code >= 4400 && event.code < 4500) {
        leave(event.reason || 'The class has ended.', event.code === 4410);
        return;
      }
      ws = null;
      failures++;
      const staff=session.host||session.tutor;
      const wait=failures===1&&!staff&&pending.size&&event.code!==4013
        ? 800+returnDelay(false,true)
        :retryDelay(failures,staff,event.code===4013);
      canRetry=failures>=2&&event.code!==4013;
      status(
        event.code === 4013
          ? 'Busy classroom. Retrying automatically…'
          : 'Connection lost. Reconnecting automatically… Next attempt in '+Math.ceil(wait/1000)+' s. Keep this tab open.',
        false, {retry:canRetry},
      );
      retry = setTimeout(connect, wait);
    };
  }
  function join(code, key = crypto.randomUUID(), host = false,tutor=false) {
    pending.clear();
    session = { code, key, host, ...(tutor?{tutor}: {}) };
    failures = 0;
    if(!tutor)remember();
    connect();
  }
  function resume(code) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(slot));
      if (!saved || !validCode(saved.code) || (code && saved.code !== code) || !validKey(saved.key)) return false;
      join(saved.code, saved.key, saved.host === true);
      return true;
    } catch {
      return false;
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) tick?.();
  });
  window.addEventListener('beforeunload', (event) => {
    if (!session?.host) return;
    event.preventDefault();
    event.returnValue = true;
  });
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', (event) => {
    if (session && event.persisted) connect();
  });
  window.addEventListener('online', () => {
    if (session && !ws) {
      clearTimeout(retry);
      const wait=returnDelay(session.host||session.tutor,pending.size);
      if(wait)retry=setTimeout(connect, wait);
      else connect();
    }
  });
  return {
    resume,
    retryNow(){if(canRetry && session && !ws)connect();},
    join,
    leave,
    backup() {
      if (!session?.host) return;
      return new File([JSON.stringify(session)], 'ENGG1001-lecturer-' + session.code + '.json', {
        type: 'application/json',
      });
    },
    async restore(file) {
      if (file.size > 1024) throw new Error('Invalid key file');
      const data = JSON.parse(await file.text());
      if (data?.host !== true || !validCode(data.code) || !validKey(data.key)) throw new Error('Invalid key file');
      join(data.code, data.key, true);
    },
    deferRun(data) {
      if (!session || session.host || data.type !== 'run' || pending.size >= 10) return false;
      pending.set('run-' + data.attempt, data);
      return true;
    },
    send(data) {
      if (ws?.readyState !== 1) return false;
      ws.send(JSON.stringify(data));
      if (!session.host && !data.consent && !data.move && ['vote', 'run', 'answer', 'respond', 'solve','contribute','forecast'].includes(data.type)) {
        const key = data.type + '-' + (data.system ?? data.part ?? data.attempt ?? 0);
        if (pending.size < 10) pending.set(key, data);
      }
      return true;
    },
  };
}
