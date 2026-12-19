import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { exportProgress, importProgress, withRecall } from './journal.js';
import { $, node, note, group, status, action, box } from './study-tools.js';

export function portability(player, refresh) {
  const label = status('backupNote');
  const save = action('backupProgress', 'Download progress', () => {
    try {
      const payload = exportProgress(player.data);
      downloadFile(new File([payload], 'engg1001-progress.json', { type: 'application/json' }));
      label.textContent = 'Keep the file private. It includes drafts, notes and awards.';
    } catch {
      label.textContent = 'Could not export. Check the 2 MB limit and shorten large drafts.';
    }
  });
  const confirmation = node('div', '', 'rover-stack');
  $('backupField').append(
    save,
    note('Back up before changing devices. Use only your own file. Never run an unfamiliar draft.'),
    $('restoreLabel'),
    label,
    confirmation,
  );
  let generation = 0;
  function clear() {
    generation++;
    confirmation.replaceChildren();
    label.textContent = '';
    $('restoreProgress').value = '';
  }
  $('restoreProgress').onchange = async (e) => {
    const file = e.target.files?.[0];
    clear();
    if (!file) return;
    const ticket = generation;
    try {
      if (file.size > 2000000) throw new Error('Oversized');
      const work = importProgress(await file.text());
      if (ticket !== generation) return;
      const rows = Object.values(work).filter((x) => typeof x === 'object');
      const drafts = rows.filter((x) => x.code || x.labCode || x.fieldCode || x.tests || x.notes).length;
      label.textContent =
        rows.filter((x) => x.solved).length + ' completed activities · ' + drafts + ' records with code or notes.';
      const keep = node('input'),
        labelRecall = node('label');
      keep.type = 'checkbox';
      keep.id = 'retainRecall';
      keep.checked = true;
      labelRecall.append(
        keep,
        node('span', ' Combine seven- and 28-day checks, paper self-marks, after-class reviews, revision schedules and city links from this device and the backup.'),
      );
      labelRecall.hidden = !Object.entries(player.data).some(
        ([id, r]) => (id.startsWith('trail-') && (r.recall || r.previewed))
          || (id.startsWith('lens-') && (r.reviews?.length || r.returns?.length || r.papers?.length || r.follow?.length || r.grid || r.study || r.network))
          || (id.startsWith('flight-') && r.application?.[2]),
      );
      confirmation.append(
        note('Replace current solo work? Download a copy first. Nothing will run.'),
        labelRecall,
        group(
          action('applyRestore', 'Replace my progress', () => {
            const restored=keep.checked ? withRecall(work, player.data) : work;
            try { exportProgress(restored); }
            catch { label.textContent='The combined backup exceeds the progress limit. Export your current work first.'; return; }
            player.restore(restored);
            clear();
            refresh();
            label.textContent = 'Restored. Review your code before running.';
          }),
          action('cancelRestore', 'Cancel', clear),
        ),
      );
    } catch {
      if (ticket === generation) label.textContent = 'Choose a valid ENGG1001 progress backup up to 2 MB.';
    }
  };
  return clear;
}

export function offlineControls() {
  const root = $('offlineTools');
  const info = status('offlineInfo');
  const add = action('saveOffline', 'Download practice for offline use', () => contact('save'));
  const remove = action('removeOffline', 'Remove offline copy', () => contact('remove'));
  const reload = action('refreshOffline', 'Check offline support', () => contact('info'));
  add.hidden = remove.hidden = true;
  const extra = note(
    'Live rooms and the bonus example require a connection. Open the course homepage for offline practice.',
  );
  root.append(box(info, group(add, remove, reload), extra));
  const supported = import.meta.env.BASE_URL === '/' && 'serviceWorker' in navigator && window.isSecureContext;
  let busy = false;
  async function contact(practice) {
    if (busy) return;
    if (!supported || !navigator.serviceWorker.controller) {
      info.textContent = 'Open the course website online and reload once to prepare offline support.';
      return;
    }
    const channel = new MessageChannel();
    const finish = () => {
      busy = add.disabled = remove.disabled = reload.disabled = false;
      channel.port1.close();
      clearTimeout(timeout);
    };
    busy = add.disabled = remove.disabled = reload.disabled = true;
    const timeout = setTimeout(
      () => {
        info.textContent = 'Offline support did not respond. Reload while online and try again.';
        finish();
      },
      practice === 'save' ? 210000 : 8000,
    );
    const mb = (bytes) => (bytes / 1000000).toFixed(1) + ' MB';
    channel.port1.onmessage = ({ data }) => {
      if (!data.done) {
        info.textContent = 'Verifying ' + mb(data.bytes) + ' of ' + mb(data.size);
        return;
      }
      finish();
      if (data.error) {
        info.textContent = 'Download incomplete. Check free space and connection. ' + data.error;
        return;
      }
      add.hidden = data.ready;
      remove.hidden = !data.ready;
      info.textContent = data.ready
        ? 'Offline practice ready · ' + mb(data.size)
        : (practice === 'remove' ? 'Practice copy removed. ' : '') + 'Optional download · ' + mb(data.size);
    };
    navigator.serviceWorker.controller.postMessage({ practice }, [channel.port2]);
  }
  $('deviceTools').addEventListener('toggle', () => {
    if ($('deviceTools').open) contact('info');
  });
  if (supported)
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if ($('deviceTools').open) contact('info');
    });
}
