import { downloadFile } from '@neurodesk/webapp-components/file-io';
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
    const start = performance.now();
    const result = await execute('import numpy as np\nimport matplotlib\nprint(np.arange(4).sum())', kernel);
    if (result?.text.trim() === '6') kernel.textContent = 'Python, NumPy and Matplotlib ready on this device. Test time '+((performance.now()-start)/1000).toFixed(1)+' s, including any downloads.';
    run.disabled = false;
  });
  const checks = ['Join a rehearsal room and respond to a poll.','Read the projected example from the back row.',
    'Reach Run, Stop and Leave with the keyboard or touch.','After a dropped connection, return with the same vote.',
    'Open a downloaded exercise with Wi-Fi off.','Try a paper task with the lecturer and ask for help.'];
  const observations=checks.map(item=>{
    const label=node('label');
    const mark=node('input');
    mark.type='checkbox';
    label.append(mark,node('span',' '+item));
    return label;
  });
  const snapshot=()=>{
    const size='Window '+innerWidth+' × '+innerHeight+' CSS pixels';
    const motion=matchMedia('(prefers-reduced-motion: reduce)').matches?'reduced':'standard';
    return size+' · Motion '+motion+' · '+(navigator.onLine?'network enabled':'offline');
  };
  const device=note(snapshot());
  const exportRun=action('exportRehearsal','Download device check',()=>{
    const text=['ENGG1001 · one device only · venue readiness requires a group rehearsal',
      new Date().toLocaleDateString(),snapshot(),link.textContent,kernel.textContent||'Python test not run.',
      ...observations.map(label=>(label.firstChild.checked?'[x] ':'[ ] ')+label.textContent.trim())].join('\n');
    downloadFile(new File([text],'ENGG1001-device-check.txt',{type:'text/plain'}));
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
    box(node('strong','On this device · venue rehearsal pending'),device,
      note('Tick only what you have tried. Results stay here until you download a copy.'),
      ...observations,group(action('checkWindow','Refresh device details',()=>{device.textContent=snapshot();}),exportRun)),
  );
  network();
  return () => check?.abort();
}
