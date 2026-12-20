import {interventionLibrary} from './session-tools.js';
import {zones} from './live-rescue.js';
import {tutorExcerpts} from './consult.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { roomClient, validCode } from './room-client.js';
import { $, node, note, action, group, field, status, disclose, box } from './study-tools.js';

export function staffTools(send) {
  let slot = 1,
    room;
  const info = status('staffStatus'),
    staff = note('');
  const controls = disclose(
    'Tutor co-hosts · private',
    note(
      'Share each invitation file privately. Tutors can review questions, claim help requests and resolve them. A new key replaces the previous key for that slot.',
    ),
    field(
      'staffSlot',
      'Tutor number',
      Array.from({ length: 8 }, (_, i) => [i + 1, 'Tutor ' + (i + 1)]),
      1,
      (n) => (slot = +n),
    ),
    group(
      ...[true, false].map((enable) =>
        action(enable ? 'inviteTutor' : 'revokeTutor', enable ? 'Download invitation' : 'Revoke access', () => {
          if (send({ type: 'staff', slot, enable }))
            info.textContent = enable ? 'Creating key…' : 'Access revoked for tutor ' + slot + '.';
        }),
      ),
    ),
    staff,
    info,
  );
  const remoteStatus=status('remoteStatus');
  const remote=disclose('Lecturer remote · private',
    note('Use your tablet as a clicker. Keep this lecturer tab connected. Load the private file at '+location.origin+'/?remote=1 on your tablet. A new file replaces the previous key.'),
    group(action('inviteRemote','Download remote key',()=>send({type:'staff',slot:'remote',enable:true})),
          action('revokeRemote','Revoke remote',()=>send({type:'staff',slot:'remote',enable:false}))),remoteStatus);
  $('campaignDesk').before(controls,remote);
  $('openTutorDesk').onclick = () => window.open(location.pathname + '?assist=1', '_blank', 'noopener');
  return {
    update(s, code) {
      room = code;
      controls.hidden = !s.staff;
      remote.hidden=!s.staff;
      if(remoteStatus.textContent!==s.remoteStatus)remoteStatus.textContent=s.remoteStatus||'';
      const label =
        s.staff?.flatMap((v, i) => (v === 'off' ? [] : ['Tutor ' + (i + 1) + ' · ' + v])).join(' / ') ||
        'No active invitations.';
      if (label !== staff.textContent) staff.textContent = label;
    },
    file({ slot, key }) {
      if (!$('desk').open || !room) return;
      if(slot==='remote'){
        downloadFile(new File([JSON.stringify({code:room,key,slot})],'ENGG1001-remote.json',{type:'application/json'}));
        return;
      }
      downloadFile(
        new File([JSON.stringify({ code: room, key, slot })], 'ENGG1001-tutor-' + slot + '.json', {
          type: 'application/json',
        }),
      );
      info.textContent = 'Open More → Teach → Lecturer tools → Create or manage a class → Tutor desk on the other device and load this file. Keep it private.';
    },
    reset() {
      room = null;
      info.textContent = staff.textContent = '';
      controls.open = false;
      remote.open=false;
      remoteStatus.textContent='';
    },
  };
}
export function tutorPage() {
  const root = node('div', '', 'rover-lab rover-block'),
    screen = node('main', '', 'nd-viewer-report nd-report-flow');
  screen.append(root);
  document.body.replaceChildren(screen);
  document.title = 'ENGG1001 · Tutor desk';
  const info = status('assistStatus'),
    list = node('div', '', 'rover-stack'),
    file = node('input'),
    leave = action('leaveTutor', 'Disconnect', () => client.leave('Disconnected.'));
  file.type = 'file';
  file.accept = '.json';
  file.id = 'tutorKey';
  file.dataset.neurodeskInput = 'metadata';
  file.setAttribute('aria-label', 'Private tutor invitation');
  root.append(
    node('strong', 'Tutor desk · Private screen', 'rover-title'),
    note('Load the invitation file from your lecturer. Only approve questions suitable for projection.'),
    file,
    info,
    leave,
    interventionLibrary(),
    list,
  );
  let signature;
  const privateArea=node('div','','rover-stack');
  list.before(privateArea);
  const excerpts=tutorExcerpts(privateArea);
  const client = roomClient({
    consult:excerpts.receive,
    update(s, code) {
      excerpts.update(s);
      const next = JSON.stringify(s);
      list.inert = s.paused;
      const label = 'Room ' + code + ' · Tutor ' + s.tutor + (s.paused ? ' · Paused' : ' · Connected');
      if (info.textContent !== label) info.textContent = label;
      if (signature === next) return;
      signature = next;
      const focus = document.activeElement?.id;
      const send = (payload) => client.send({ phase: s.phase, round: s.round, ...payload });
      list.replaceChildren(node('strong', 'Raised hands · 40 at a time, yours first'));
      if (!s.requests.length) list.append(note('No requests waiting.'));
      for (const { name, id, assigned, zone } of s.requests) {
        const mine = s.tutor === assigned;
        const claim = action('assist' + id, mine ? 'Resolve' : 'Claim', () => {
          if (send({ type: s.rescueStep?'routeAid':'assist', id, step:s.rescueStep,stage:1,tutor: mine ? 0 : s.tutor })) {
            claim.disabled = true;
            claim.textContent = 'Confirming…';
            signature = null;
          }
        });
        claim.disabled = !!assigned && !mine;
        list.append(group(node('span', name + (zone==null?'':' · '+zones[zone]) + (assigned ? ' · Tutor ' + assigned : '')), claim));
      }
      list.append(node('strong', 'Class questions'));
      if (!s.questions.length) list.append(note('No questions yet.'));
      for (const { id, text, approved } of s.questions) {
        const buttons = group(
          action('dismiss' + id, approved ? 'Remove' : 'Decline', () =>
            send({ type: 'moderate', qid: id, accept: false }),
          ),
        );
        if (!approved)
          buttons.prepend(
            action('approve' + id, 'Approve', () => send({ type: 'moderate', qid: id, accept: true })),
          );
        list.append(box(node('p', text), buttons));
      }
      if (focus) $(focus)?.focus({ preventScroll: true });
    },
    status(text, online) {
      info.textContent = text;
      list.inert = !online;
      if(!online)excerpts.update(null);
      if (online) signature = null;
    },
    exit(text) {
      signature = null;
      list.replaceChildren();
      excerpts.update(null);
      info.textContent = text;
      file.disabled = false;
      leave.hidden = true;
    },
  });
  leave.hidden = true;
  file.onchange = async () => {
    const keyFile = file.files[0];
    file.value = '';
    try {
      if (!keyFile || keyFile.size > 1024) throw Error();
      const { code, key, slot } = JSON.parse(await keyFile.text());
      if (!validCode(code) || !Number.isInteger(slot) || slot < 1 || slot > 8 || !/^[a-f0-9-]{36}$/.test(key))
        throw Error();
      client.join(code, key, false, true);
      file.disabled = true;
      leave.hidden = false;
    } catch {
      info.textContent = 'Choose a private invitation from the lecturer.';
    }
  };
}
