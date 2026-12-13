import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { missions } from './missions.js';
import { activity } from './bugs.js';
import { landscape, crewIcon } from './landscape.js';
import qrcode from 'qrcode-generator';
import { roomClient, validCode } from './room-client.js';

const $ = id => document.getElementById(id);
const show = (id, visible) => { $(id).hidden = !visible; };
function announce(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}
function node(tag, text, style) {
  const el = document.createElement(tag);
  if (style) el.className = style;
  el.textContent = text;
  return el;
}
function table(headers, rows, name) {
  const el = node('table', '', 'nd-data-table');
  el.setAttribute('aria-label', name);
  const header = el.createTHead().insertRow();
  for (const text of headers) header.append(node('th', text));
  const body = el.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const cell of row) tr.insertCell().textContent = cell;
  }
  return el;
}

const paceLabels = ['Slow down', 'Following along', 'Ready for more'];
const columns = ['Rover', 'Crew', 'Online', 'Voted', 'Runs', 'Checks', 'Help', 'Rounds solved', 'Correct votes', 'Finishes', 'Points'];
const historyColumns = ['Round', 'Week', 'Votes', 'Correct', 'Solved', 'Finished', 'Activity'];
const historyRow = h => [h.round, h.week, h.votes, h.correct, h.solved, h.finishes, h.hunt ? 'Bug Hunt' : 'Mission'];
const yes = value => value ? 'Yes' : '–';
const rosterRow = (r, total) => [
  r.name, r.crew || '–', yes(r.online), yes(r.voted), r.runs, r.passed ? 'Passed' : total ? r.checks + '/' + total : '–',
  yes(r.help), r.solved, r.correct, r.finishes, r.score,
];

let page = 0;
const pageSize = 25;
function dashboard(s) {
  if (!$('desk').open) return;
  $('saveClass').disabled = !s.rows;
  if (!s.rows) {
    $('deskHands').textContent = 'Loading private dashboard…';
    return;
  }
  $('deskHands').textContent = s.hands + ' asking for help';
  $('deskTally').replaceChildren(...(s.phase === 'vote' ? s.counts.map((n, i) =>
    node('strong', 'ABC'[i] + ' · ' + n + (n === 1 ? ' vote' : ' votes'))) : []));
  const pace = s.pace;
  $('paceTotals').replaceChildren(...(pace ? paceLabels.map((label, i) => {
    const card = node('div', '', 'rover-badge');
    const bar = document.createElement('progress');
    bar.max = pace.reduce((a, b) => a + b, 0);
    bar.value = pace[i];
    bar.setAttribute('aria-label', label);
    card.append(node('span', label + ' · ' + pace[i]), bar);
    return card;
  }) : [node('span', 'Waiting for three responses to show group totals.', 'rover-meta')]));
  const checks = activity(s.week, s.hunt)?.checks || [];
  $('misses').replaceChildren(...s.misses.map((n, i) => node('span', n + ' still missing · ' + checks[i][0])));
  const search = $('findRover').value.toLowerCase().trim();
  const rows = s.rows.filter(r => (!$('showHelp').checked || r.help) && r.name.toLowerCase().includes(search))
    .sort((a, b) => Number(b.help) - Number(a.help) || a.id - b.id);
  page = Math.max(0, Math.min(page, Math.ceil(rows.length / pageSize) - 1));
  const start = page * pageSize;
  show('pageOptions', rows.length > pageSize);
  $('earlierRovers').disabled = page === 0;
  $('laterRovers').disabled = start + pageSize >= rows.length;
  $('rosterPage').textContent = (start + 1) + '–' + Math.min(rows.length, start + pageSize) + ' of ' + rows.length;
  const visible = rows.slice(start, start + pageSize).map(r => rosterRow(r, checks.length));
  $('roster').replaceChildren(rows.length ? table(columns, visible, 'Student progress')
    : node('span', search ? 'No matching rovers.' : $('showHelp').checked ? 'No open help requests.' : 'Waiting for students.'));
  $('historyTable').replaceChildren(table(historyColumns, s.history.map(historyRow), 'Round history'));
}

function exportProgress(s) {
  // All cells are controlled numeric values, fixed labels or server-assigned names.
  const rows = [columns, ...s.rows.map(r => rosterRow(r, s.misses.length)), [], historyColumns, ...s.history.map(historyRow)];
  if (s.teams?.length) rows.push([], ['Crew', 'Rank', 'Members', 'Points'], ...s.teams.map(t => [t.name, t.rank, t.size, t.score]));
  const csv = rows.map(row => row.join(',')).join('\r\n');
  downloadFile(new File([csv], 'engg1001-round-' + s.round + '.csv', { type: 'text/csv;charset=utf-8' }));
}

function crewRow(t, s) {
  const row = node('div', '', 'nd-metric-row rover-team');
  const body = node('div', '', 'rover-stack');
  const label = t.name + (s.me?.crew === t.name ? ' · You' : '');
  const bar = document.createElement('progress');
  bar.setAttribute('aria-label', t.name + ' points');
  bar.max = s.round * 60;
  bar.value = t.score;
  const winner = t.rank === 1 && t.score > 0 && s.phase === 'results';
  body.append(node('strong', (winner ? '★ ' : '#' + t.rank + ' ') + label), bar,
    node('span', t.solved + ' / ' + t.size + ' passed this round', 'rover-meta'));
  row.append(crewIcon(t.index), body, node('strong', t.score + ' pts', 'rover-reward'));
  return row;
}

function stats(s) {
  const numbers = [['Online', s.online + ' / ' + s.joined], ['Votes', s.voted], ['Code passed', s.solved], ['Finished', s.finishes]];
  $('classStats').replaceChildren(...numbers.map(([label, value]) => {
    const card = node('div', '', 'nd-stat-card');
    card.append(node('span', label, 'nd-stat-label'), node('strong', value, 'nd-stat-value'));
    return card;
  }));
  const crews = s.teams?.length;
  $('leaderTitle').textContent = crews ? 'Crew standings' : 'Live leaderboard';
  $('leaderNote').textContent = crews ? 'Round averages' : 'Top 10';
  if (crews) $('leaders').replaceChildren(...s.teams.map(t => crewRow(t, s)),
    node('span', 'Crew size is fixed for scoring at reveal. Correct votes and finishes add points. Trying a repair can only help.', 'rover-meta'));
  else $('leaders').replaceChildren(s.leaders.length
    ? table(['Rank', 'Rover', 'Points'], s.leaders.map(r => [r.rank, r.name, r.score]), 'Rally standings')
    : node('span', 'Scores appear after the vote closes.', 'rover-meta'));
  $('myRank').textContent = s.me ? s.me.name + ' · ' + s.me.score + ' pts' +
    (crews ? ' · Crew ' + s.me.crew : s.me.score ? ' · Rank ' + s.me.rank : '') : '';
}

function poll(s, send, changed) {
  const voting = s.phase === 'vote';
  $('classQuestion').textContent = s.question || (s.host ? 'Share the room code to get started.' : 'You’re in! The vote will open here.');
  if (changed) {
    $('voteList').replaceChildren(...(s.choices || []).map((option, i) => {
      const row = node('div', '', 'rover-stack');
      const label = 'ABC'[i] + ' · ' + option;
      const choice = node('button', label, 'nd-btn nd-btn-secondary');
      choice.onclick = () => {
        if (send({ type: 'vote', choice: i })) {
          for (const b of $('voteList').querySelectorAll('button')) b.disabled = true;
        }
      };
      const bar = document.createElement('progress');
      bar.setAttribute('aria-label', label);
      const tally = node('span', '', 'rover-meta');
      const line = node('div', '', 'rover-choices');
      line.append(bar, tally);
      row.append(choice, line);
      return row;
    }));
  }
  [...$('voteList').children].forEach((row, i) => {
    const [choice, line] = row.children;
    const [bar, tally] = line.children;
    choice.disabled = s.host || !voting || s.me?.voted;
    choice.setAttribute('aria-pressed', String(s.me?.choice === i));
    if (s.answer === i) choice.textContent = '✓ ' + 'ABC'[i] + ' · ' + s.choices[i];
    line.hidden = voting || !s.counts;
    if (line.hidden) return;
    bar.max = Math.max(s.voted, 1);
    bar.value = s.counts[i];
    tally.textContent = s.counts[i] + (s.counts[i] === 1 ? ' vote · ' : ' votes · ') + Math.round(100 * bar.value / bar.max) + '%';
  });
  const message = voting && s.me?.voted ? 'Vote locked. The lecturer will reveal the answer.' : '';
  announce('classReason', s.reason ? (s.me?.choice === s.answer ? 'Correct · +10 points! ' : '') + s.reason : message);
}

export function classroom({ view, select, current, notebook }) {
  let state, room, playing, pending, offset = 0, connected = false, runNumber = 0;
  let warmup, finishGuard, guarded = false;
  const hosted = import.meta.env.BASE_URL === '/' && location.protocol.startsWith('http');
  const invite = new URL(location.href).searchParams.get('room')?.trim().toUpperCase();
  const rally = landscape($('loungeArt'));
  const drive = landscape($('classRover'));
  $('classStats').after($('desk'));
  rally(10, 0.18, false, false, 2);
  $('liveWeek').replaceChildren(...missions.map(m => new Option('Week ' + m.week + ' · ' + m.topic, m.week)));
  const client = roomClient({ update, status, exit });
  const matching = () => state?.week && current() === activity(state.week, state.hunt);
  const inviteLink = () => {
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set('room', room);
    return url.href;
  };
  function project(open) {
    show('joinPanel', open);
    $('showQr').setAttribute('aria-expanded', String(open));
    $('showQr').textContent = open ? 'Hide QR' : 'Show QR';
    if (!open) {
      $('joinQr').removeAttribute('src');
      return;
    }
    $('desk').open = false;
    const qr = qrcode(0, 'M');
    qr.addData(inviteLink());
    qr.make();
    $('joinQr').src = qr.createDataURL(8, 32);
    $('qrCode').textContent = room;
    $('qrHint').textContent = 'Or open ' + location.host + ' → Live and enter';
    $('live').scrollTop = 0;
  }
  $('showQr').onclick = () => project($('joinPanel').hidden);
  $('teamCount').onchange = () => show('teamHint', $('teamCount').value !== '0');
  $('paceButtons').replaceChildren(...paceLabels.map((label, i) => {
    const choice = node('button', label, 'nd-btn nd-btn-secondary');
    choice.onclick = () => send({ type: 'pace', value: state.me.pace === i ? null : i });
    return choice;
  }));
  const busy = on => {
    $('createRoom').disabled = $('joinRoom').disabled = $('lecturerKey').disabled = on;
  };

  function preheat(s) {
    clearTimeout(warmup);
    show('pythonReady', !s.host && s.phase !== 'results');
    if (s.host || s.phase === 'results') return;
    const imports = activity(s.week, s.hunt)?.imports || [];
    announce('pythonReady', 'Preparing Python on this device…');
    // Stagger the course downloads while the class gathers and votes.
    const delay = s.phase === 'code' ? 0 : Math.random() * (s.phase === 'lobby' ? 8000 : 3500);
    const timer = warmup = setTimeout(async () => {
      const message = await notebook.prepare(imports);
      if (timer === warmup) announce('pythonReady', message);
    }, delay);
  }

  function status(text, online = false) {
    if (!online || text) runNumber = state?.me?.runs || 0;
    connected = online;
    show('connection', Boolean(text));
    announce('connection', text);
    show('disconnectRoom', !online && Boolean(text));
    $('arena').inert = !online;
    $('finishQuestion').inert = !online;
    $('askLive').disabled = !online;
    $('pace').inert = !online;
    if (!online && state) $('runLive').textContent = 'Offline · rerun after reconnecting';
  }

  function exit(message) {
    project(false);
    $('pace').open = false;
    show('missionPace', false);
    show('roomPace', false);
    room = state = playing = null;
    clearTimeout(warmup);
    clearTimeout(finishGuard);
    guarded = false;
    runNumber = 0;
    connected = false;
    busy(false);
    for (const id of ['desk', 'arena', 'endPrompt', 'liveStrip', 'finishQuestion', 'inviteText', 'disconnectRoom']) show(id, false);
    $('desk').open = $('showHelp').checked = false;
    $('findRover').value = '';
    page = 0;
    $('finishSlot').append($('finishQuestion'));
    $('finishNumber').value = $('roomCode').value = $('inviteText').value = '';
    for (const id of ['roster', 'historyTable', 'misses', 'leaders', 'classStats', 'voteList', 'deskTally', 'deskHands', 'paceTotals']) $(id).replaceChildren();
    $('classTitle').textContent = 'Rover rally';
    $('classIdentity').textContent = 'ENGG1001 · Live classroom';
    $('roomClock').textContent = '';
    show('lounge', true);
    $('connection').textContent = message;
    show('connection', Boolean(message));
    const url = new URL(location.href);
    url.searchParams.delete('room');
    window.history.replaceState(null, '', url);
  }

  function send(action) {
    if (!connected || !state) return false;
    return client.send({ round: state.round, phase: state.phase, ...action });
  }

  function clock() {
    if (!state || !connected) return;
    const secs = Math.max(0, Math.ceil((state.deadline - Date.now() - offset) / 1000));
    const when = state.deadline ? Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0') : '';
    $('roomClock').textContent = when;
    $('runLive').textContent = (playing === state.round ? 'Sharing check results' : 'Solo practice') + (when ? ' · ' + when : '');
  }
  setInterval(clock, 1000);

  function missionView() {
    const me = state?.me;
    show('liveStrip', Boolean(me));
    const competing = me && state.phase === 'code' && playing === state.round && matching();
    show('askLive', Boolean(competing));
    const inMission = !$('mission').hidden;
    const destination = $(inMission ? 'missionPace' : 'roomPace');
    if (me && $('pace').parentElement !== destination) destination.append($('pace'));
    show('missionPace', Boolean(me && inMission));
    show('roomPace', Boolean(me && !inMission));
    if (!me) return;
    if (state.phase !== 'code') playing = null;
    $('showRoom').textContent = 'Live · ' + ({ lobby: 'Lobby', vote: 'Vote now', code: 'Rally', results: 'Results' })[state.phase];
    const slot = competing && !$('mission').hidden ? 'finishMission' : 'finishSlot';
    if ($('finishQuestion').parentElement.id !== slot) $(slot).append($('finishQuestion'));
    show('finishMission', slot === 'finishMission' && !$('finishQuestion').hidden);
    clock();
  }

  function finish(s, changed) {
    const me = s.me;
    show('finishQuestion', Boolean(me?.problem));
    if (!me?.problem) return;
    $('finishProblem').textContent = me.problem;
    if (changed) $('finishNumber').value = '';
    const done = me.answer !== undefined;
    $('sendAnswer').disabled = done;
    $('finishNumber').disabled = done;
    announce('finishResult', me.won ? 'Rally finish! +50 points · ' + me.answer
      : done ? 'Answer · ' + me.answer : me.tries ? 'Try again · ' + (3 - me.tries) + ' attempts left' : 'Three attempts. Use the Python cell to check your reasoning.');
  }

  function update(s, id) {
    const reconnect = !connected;
    const changed = !state || state.phase !== s.phase || state.round !== s.round;
    const justPassed = !state?.me?.passed && s.me?.passed;
    const votes = s.phase === 'vote';
    const total = votes ? s.voted : s.finishes;
    if (changed || state.active !== s.active || total !== (votes ? state.voted : state.finishes)) {
      const complete = s.active > 0 && total === s.active;
      drive(s.week || 1, total / Math.max(1, s.active), complete, true, 1);
      $('classGoal').textContent = s.round
        ? 'Class goal · ' + total + ' of ' + s.active + (votes ? ' voted' : ' finished') : 'Rovers ready · ' + s.online;
    }
    show('codeGoal', s.phase === 'code');
    const task = activity(s.week, s.hunt);
    $('codeGoal').textContent = s.phase === 'code' ? task.goal : '';
    if (changed) {
      project(false);
      preheat(s);
      clearTimeout(finishGuard);
      // The same button advances each phase. Ignore a second tap or key repeat.
      guarded = s.host && s.phase !== 'lobby' && !(s.phase === 'results' && s.round >= 28);
      if (guarded) finishGuard = setTimeout(() => {
        guarded = false;
        $('roundControl').disabled = false;
      }, 1500);
      playing = null;
      runNumber = 0;
      $('finishNumber').value = '';
      if (s.phase === 'results') $('liveWeek').value = Math.min(missions.length, s.week + 1);
      if (state && !s.host && (s.phase === 'vote' || s.phase === 'results') && !$('live').hidden) $('live').scrollTop = 0;
    }
    state = s;
    room = id;
    offset = s.now - Date.now();
    runNumber = Math.max(runNumber, s.me?.runs || 0);
    status('', true);
    show('lounge', false);
    show('arena', true);
    show('desk', s.host);
    show('hostControls', s.host);
    show('roomTools', s.host);
    show('copyInvite', s.host);
    show('showQr', s.host);
    $('qrOnline').textContent = s.locked ? 'Joining locked · Unlock joining to admit students' : s.online + ' online';
    show('studentActions', !s.host && s.phase === 'code');
    const who = s.host ? 'Lecturer' : s.me.name + (s.me.crew ? ' · Crew ' + s.me.crew : '');
    $('classIdentity').textContent = who + ' · ' + (s.round ? 'Round ' + s.round : 'Lobby');
    $('classTitle').textContent = s.week ? 'Week ' + s.week + (s.hunt ? ' · Bug Hunt · ' : ' · ') + task.title : 'Rover rally';
    $('playRound').textContent = s.hunt ? 'Open Bug Hunt' : 'Open coding mission';
    $('classCode').textContent = 'Room ' + id;
    $('leaveRoom').textContent = s.host ? 'End class' : 'Leave rally';
    $('roundLabel').textContent = ({ lobby: 'Get ready', vote: 'Class vote', code: 'Coding challenge', results: 'Round results' })[s.phase];
    $('roundPoints').textContent = s.phase === 'vote' ? '+10 points' : s.phase === 'code' ? '+50 points' : '';
    $('roomExpiry').textContent = 'Room closes at ' + new Date(s.expires - offset).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' · Practice only';
    if (s.host) {
      if (reconnect && $('desk').open) send({ type: 'dashboard', open: true });
      $('joinLock').textContent = s.locked ? 'Unlock joining' : 'Lock joining';
      $('joinLock').setAttribute('aria-pressed', String(s.locked));
      const setup = ['lobby', 'results'].includes(s.phase);
      show('teamSetup', s.phase === 'lobby');
      show('teamHint', s.phase === 'lobby' && $('teamCount').value !== '0');
      show('roundSetup', setup && s.round < 28);
      $('roundControl').disabled = guarded || (setup && s.round >= 28);
      $('roundControl').textContent = setup && s.round === 28 ? 'Rally complete' : ({
        lobby: 'Open class vote', vote: 'Reveal answer and start coding', code: 'Finish round', results: 'Open next vote',
      })[s.phase];
      dashboard(s);
    } else {
      const signal = s.me.pace;
      const picked = Number.isInteger(signal);
      $('paceLabel').textContent = 'Class pace · ' + (picked ? paceLabels[signal] : 'How are you going?');
      announce('paceNote', picked ? 'Signal sent · ' + paceLabels[signal] : 'Optional · Choose the pace that would help you.');
      [...$('paceButtons').children].forEach((button, i) => button.setAttribute('aria-pressed', String(i === signal)));
      for (const id of ['askLive', 'raiseHand']) {
        $(id).textContent = s.me.help ? 'Hand raised · Lower' : 'Ask for help';
        $(id).setAttribute('aria-pressed', String(s.me.help));
      }
    }
    poll(s, send, changed);
    stats(s);
    finish(s, changed);
    missionView();
    if (justPassed && !$('finishMission').hidden) $('finishQuestion').scrollIntoView({ block: 'nearest' });
  }

  $('joinClass').onsubmit = e => {
    e.preventDefault();
    const code = $('roomCode').value.toUpperCase().replace(/[\s-]/g, '');
    if (!validCode(code)) {
      $('connection').textContent = 'Check the eight characters on the projector.';
      show('connection', true);
      return;
    }
    busy(true);
    client.join(code);
  };

  $('createRoom').onclick = async () => {
    busy(true);
    status('Opening a room…');
    pending = new AbortController();
    const signal = pending.signal;
    try {
      const response = await fetch('/api/class', {
        method: 'POST', headers: { 'X-Code-Rover': 'create' }, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      if (!response.ok) throw new Error(response.status === 429 ? 'Too many new rooms. Wait one minute.' : '');
      const { code, key } = await response.json();
      if (!signal.aborted) client.join(code, key, true);
    } catch (error) {
      if (!signal.aborted) exit(error.message.includes('Too many') ? error.message : 'Could not open the room. Check your connection and retry.');
    } finally {
      if (pending?.signal === signal) pending = null;
    }
  };
  $('saveKey').onclick = () => {
    if (state?.host) downloadFile(client.backup());
  };
  $('lecturerKey').onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';
    busy(true);
    try { await client.restore(file); }
    catch { exit('Choose the private lecturer key file saved when you opened your room.'); }
  };
  $('joinLock').onclick = () => send({ type: 'lock', value: !state.locked });
  $('disconnectRoom').onclick = () => {
    pending?.abort();
    client.leave('Disconnected. You can continue in solo mode.');
  };
  $('copyInvite').onclick = async () => {
    const url = inviteLink();
    try {
      await navigator.clipboard.writeText(url);
      $('copyInvite').textContent = 'Join link copied';
      setTimeout(() => { $('copyInvite').textContent = 'Copy join link'; }, 2200);
    } catch {
      $('inviteText').value = url;
      show('inviteText', true);
      $('inviteText').select();
    }
  };
  $('leaveRoom').onclick = () => {
    if (state.host) show('endPrompt', true);
    else client.leave('You left the class. This round’s scores remain until the room closes.');
  };
  $('endClass').onclick = () => send({ type: 'end' });
  $('keepClass').onclick = () => show('endPrompt', false);
  $('roundControl').onclick = () => {
    const type = ({ lobby: 'start', results: 'start', vote: 'reveal', code: 'finish' })[state.phase];
    const teams = state.phase === 'lobby' ? Number($('teamCount').value) : state.teams?.length || 0;
    if (send({ type, teams, hunt: $('roundActivity').value === 'hunt', week: Number($('liveWeek').value), minutes: Number($('liveMinutes').value) })) {
      $('roundControl').disabled = true;
    }
  };
  $('finishQuestion').onsubmit = e => {
    e.preventDefault();
    if (send({ type: 'answer', answer: $('finishNumber').valueAsNumber, attempt: state.me.tries + 1 })) {
      $('sendAnswer').disabled = true;
    }
  };
  function refreshDesk(nextPage) {
    if (!state?.host) return;
    page = nextPage;
    dashboard(state);
  }
  $('desk').ontoggle = () => {
    const open = $('desk').open;
    if (state?.host) send({ type: 'dashboard', open });
    if (open) {
      project(false);
      refreshDesk(0);
    }
    else {
      for (const id of ['roster', 'historyTable', 'misses', 'deskTally', 'deskHands', 'paceTotals']) $(id).replaceChildren();
    }
  };
  $('showHelp').onchange = $('findRover').oninput = () => refreshDesk(0);
  $('earlierRovers').onclick = () => refreshDesk(page - 1);
  $('laterRovers').onclick = () => refreshDesk(page + 1);
  $('saveClass').onclick = () => { if (state?.host && state.rows) exportProgress(state); };
  $('playRound').onclick = () => {
    playing = state.round;
    if (matching()) view('mission');
    else select(activity(state.week, state.hunt));
    $('mission').scrollTop = 0;
    missionView();
    if (matchMedia('(max-width: 780px)').matches) $('viewer').scrollIntoView({ block: 'start' });
  };
  $('askLive').onclick = $('raiseHand').onclick = () => send({ type: 'help', value: !state.me.help });
  $('goLive').onclick = $('showRoom').onclick = () => view('live');

  return {
    init() {
      show('classForms', hosted);
      show('externalLive', !hosted);
      const resume = hosted && client.resume(invite);
      if (resume) busy(true);
      if (invite) $('roomCode').value = invite;
      if (resume || invite || new URL(location.href).searchParams.has('live')) view('live');
    },
    onView(id) {
      if (!matching()) playing = null;
      if (id === 'live' && !state && current()?.week) $('liveWeek').value = current().week;
      missionView();
    },
    capture() {
      return connected && playing && state?.phase === 'code' && matching()
        ? { room, round: state.round, week: state.week, hunt: Boolean(state.hunt) } : null;
    },
    report(ticket, checks) {
      if (!ticket || !connected || state?.phase !== 'code' || ticket.round !== playing || ticket.room !== room) return;
      const mask = checks.reduce((n, passed, i) => n | (passed ? 1 << i : 0), 0);
      if (send({ type: 'run', week: ticket.week, hunt: ticket.hunt, mask, attempt: runNumber + 1 })) runNumber++;
    },

  };
}
