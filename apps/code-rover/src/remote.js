import { roomClient, validCode, validKey } from './room-client.js';
import { action, box, node, note, status } from './study-tools.js';
export function remotePage() {
  document.title = 'ENGG1001 · Lecturer remote';
  const root = node('main', '', 'nd-viewer-report nd-report-flow'),
    panel = node('div', '', 'rover-lab rover-block');
  root.append(panel);
  document.body.replaceChildren(root);
  const file = node('input'),
    info = status('remoteConnection'),
    message = status('remoteResult');
  file.id = 'remoteKey';
  file.type = 'file';
  file.accept = '.json';
  file.dataset.neurodeskInput = 'metadata';
  file.setAttribute('aria-label', 'Private lecturer remote file');
  let state,
    waiting,
    guard,
    guarded = false;
  const next = action('remoteNext', 'Next', () => press(state.next));
  next.className = 'nd-btn nd-btn-primary';
  const pause = action('remotePause', 'Pause class', () => press('pause'));
  const leave = action('remoteLeave', 'Disconnect', () => client.leave('Disconnected.'));
  const controls = box(next, pause, message, leave);
  controls.hidden = true;
  function enable() {
    pause.disabled = guarded || !state?.connected;
    next.disabled = pause.disabled || state.paused || state.blocked;
  }
  function press(button) {
    if (!state || guarded || !client.send({ type: 'press', button, tag: state.tag })) return;
    guarded = true;
    enable();
    message.textContent = button==='next' ? 'Check the lecturer screen for a required tutorial or comparison confirmation.' : 'Waiting for lecturer screen…';
    guard = setTimeout(() => {
      guarded = false;
      enable();
    }, 1800);
    clearTimeout(waiting);
    waiting = setTimeout(() => {
      message.textContent =
        'Check the lecturer screen. The plan may need attention or the last step may be complete.';
    }, 5500);
  }
  const client = roomClient({
    status(t, online) {
      if (!online) {
        state = null;
        enable();
      }
      info.textContent = t;
    },
    update(s, code) {
      if (!s.remote) {
        client.leave('Choose the lecturer remote file.');
        return;
      }
      if (state?.tag !== s.tag) {
        clearTimeout(waiting);
        message.textContent = '';
      }
      state = s;
      controls.hidden = false;
      const label =
        'Room ' +
        code +
        ' · ' +
        (s.connected ? (s.paused ? 'Paused' : s.phase + ' · round ' + s.round) : 'Waiting for lecturer');
      if (info.textContent !== label) info.textContent = label;
      pause.textContent = s.paused ? 'Resume class' : 'Pause class';
      next.textContent = s.label;
      enable();
    },
    exit(t) {
      clearTimeout(waiting);
      clearTimeout(guard);
      guarded = false;
      state = null;
      file.disabled = false;
      controls.hidden = true;
      info.textContent = t;
    },
  });
  file.onchange = async () => {
    const f = file.files[0];
    file.value = '';
    try {
      if (!f || f.size > 1024) throw Error();
      const { slot, key, code } = JSON.parse(await f.text());
      if (slot !== 'remote' || !validKey(key) || !validCode(code)) throw Error();
      client.join(code, key, false, true);
      file.disabled = true;
    } catch {
      info.textContent = 'On the lecturer screen, open Lecturer desk → Tools → Lecturer remote to download the invitation.';
    }
  };
  panel.append(
    node('strong', 'Lecturer remote', 'rover-title'),
    note(
      'Keep the main lecturer tab open. Load your private file to control pauses, campaign reveals, rally phases and the next step of a loaded plan.',
    ),
    file,
    info,
    controls,
  );
}
