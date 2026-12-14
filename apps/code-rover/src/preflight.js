import { node, note, status, action, box, group } from './study-tools.js';

export function preflight(panel, { execute, stop }) {
  const link = status('preflightLink'),
    kernel = status('preflightPython');
  let check;
  async function network() {
    check?.abort();
    const job = (check = new AbortController());
    link.textContent = 'Checking the connection…';
    const times = [];
    let healthy = false;
    const timer = setTimeout(() => job.abort(), 12000);
    try {
      for (let i = 0; i < 3; i++) {
        const t = performance.now();
        const response = await fetch('/api/health', { cache: 'no-store', signal: job.signal });
        if (!response.ok) break;
        healthy = (await response.json()).ok;
        times.push(Math.round(performance.now() - t));
      }
    } catch {
      /* local practice works independently */
    } finally {
      clearTimeout(timer);
    }
    if (check !== job) return;
    if (times.length < 3)
      link.textContent =
        'Live health check unavailable. Practise locally, then check Wi-Fi or open the course site for Live.';
    else
      link.textContent =
        'Room service · ' +
        times.join(' / ') +
        ' ms. ' +
        (!healthy
          ? 'No recent healthy storage sample. Try a rehearsal room.'
          : times.filter((t) => t > 1200).length >= 2
          ? 'Slow responses. Try low bandwidth mode.'
          : 'Service reachable. Join a room to test live updates.');
  }
  const run = action('preflightRun', 'Download and test Python', async () => {
    run.disabled = true;
    const result = await execute('import numpy as np\nimport matplotlib\nprint(np.arange(4).sum())', kernel);
    if (result?.text.trim() === '6') kernel.textContent = 'Python, NumPy and Matplotlib ready on this device.';
    run.disabled = false;
  });
  panel.append(
    node('strong', 'Before class', 'rover-title'),
    box(node('strong', 'Connectivity'), link, action('repeatLink', 'Check again', network)),
    box(
      node('strong', 'JupyterLite readiness'),
      note(
        'Prepare the runtime while you have Wi-Fi. This can download about 30 MB on first use. Only the built-in test runs. Use the offline practice download if you need a full copy.',
      ),
      group(run, action('stopReady', 'Stop', stop)),
      kernel,
    ),
  );
  network();
  return () => check?.abort();
}
