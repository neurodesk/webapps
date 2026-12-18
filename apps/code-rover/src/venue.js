import { Notebook } from './kernel.js';
import { action, box, group, note, status } from './study-tools.js';

export function trafficAdvice(s) {
  const issues = Math.max(s.slowLinks || 0, s.readiness?.failed || 0);
  if (!issues || !s.online) return '';
  const fraction = issues / s.online;
  if (fraction >= 0.25)
    return 'Switch to a paper prediction. Check that the pause reached the class and read the question aloud.';
  if (fraction >= 0.1)
    return (
      'Use a text poll or discussion next. ' +
      (s.quiet ? 'Low bandwidth is on.' : 'Consider low bandwidth before another Python activity.')
    );
  return 'Keep a paper copy available and offer help with reconnecting.';
}

async function practice(signal) {
  const sw = navigator.serviceWorker?.controller;
  if (!sw) return 'No offline worker on this tab. Reload online and check My files and device.';
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (value) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      channel.port1.close();
      resolve(value);
    };
    function cancel() {
      channel.port1.postMessage('cancel');
      finish('No reply. Reopen online and check the offline copy.');
    }
    const timer = setTimeout(cancel, 18000);
    signal.addEventListener('abort', cancel, { once: true });
    channel.port1.onmessage = ({ data }) => {
      if (data.done)
        finish(
          data.verified
            ? 'Installed files verified. Try a cold start with Wi-Fi off.'
            : data.error
              ? 'Check failed. Remove the copy and download it again.'
              : 'No verified copy. Download offline practice before class.',
        );
    };
    sw.postMessage({ practice: 'verify' }, [channel.port2]);
  });
}
async function connectivity(signal, connected) {
  const start = performance.now();
  const res = await fetch('/api/health', {
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(7500)]),
  });
  if (!res.ok || !(await res.json()).ok) return 'No recent healthy sample. Keep paper available.';
  return (
    'Room service reachable · ' +
    Math.round(performance.now() - start) +
    (connected() ? ' ms. Lecturer connected.' : ' ms. Wait for the room to reconnect.')
  );
}
async function testRuntime(signal) {
  const kernel = new Notebook();
  try {
    const result = await kernel.run(
      { checks: [] },
      'import numpy as np\nprint(np.array([[3, 8], [2, 6]])[:, 1].sum())',
      signal,
      () => {},
    );
    return result.text?.trim() === '14'
      ? 'Python and NumPy ran correctly.'
      : 'Check failed. Reopen the course online.';
  } finally {
    kernel.dispose();
  }
}

export function classroomCheck(probe, connected) {
  const run = action('testVenue', 'Check classroom', start),
    stop = action('stopVenueCheck', 'Stop check', () => clear());
  const lines = ['Projector', 'Connection', 'Offline practice', 'Python'].map((label, i) => [
    label,
    status('venueCheck' + i),
  ]);
  let job;
  stop.hidden = true;
  async function start() {
    job?.abort();
    const controller = (job = new AbortController());
    run.disabled = true;
    stop.hidden = false;
    const checks = [probe, (signal) => connectivity(signal, connected), practice, testRuntime];
    await Promise.all(
      lines.map(async ([label, out], i) => {
        out.textContent = label + ' · checking…';
        try {
          const result = await checks[i](controller.signal);
          if (controller === job) out.textContent = label + ' · ' + result;
        } catch {
          if (controller === job) out.textContent = label + ' · unavailable. Retry before teaching.';
        }
      }),
    );
    if (controller === job) {
      job = null;
      run.disabled = false;
      stop.hidden = true;
    }
  }
  const panel = box(
    group(run, stop),
    note('Opens the projector and tests NumPy. The first run can download Python.'),
    ...lines.map(([, el]) => el),
  );
  function clear() {
    if (!job) return;
    job.abort();
    job = null;
    for (const [, el] of lines) el.textContent = '';
    run.disabled = false;
    stop.hidden = true;
  }
  return { panel, clear };
}
