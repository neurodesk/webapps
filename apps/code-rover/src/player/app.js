// The lecture pages: the shared workspace with its practice panels out of the
// way, and one view chosen by the route.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog, ProgressManager } from '@neurodesk/webapp-components/ui';
import { APP } from '../config.js';
import { desk } from './desk.js';
import { el } from './dom.js';
import { home } from './home.js';
import { lecturer } from './lecturer.js';
import { screen } from './screen.js';
import { joinClass, selfPaced } from './student.js';

// The course site is named for the course. Elsewhere this is the Code Rover app.
const siteName = import.meta.env.BASE_URL === '/' ? 'ENGG1001' : APP.title;
const views = { home, lecture: selfPaced, join: joinClass, lecturer, host: desk, screen };
const $ = id => document.getElementById(id);

export function start(route) {
  mountImagingWorkspace({
    controls: '#controls', viewer: '#viewer', status: '#status',
    title: siteName, controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
  });
  const info = createInfoDialog();
  $('aboutBtn').onclick = () => info.open('About ' + siteName, $('aboutContent'));
  $('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));
  for (const node of [$('controls'), $('emptyState'), document.querySelector('.nd-viewer-info')]) node.hidden = true;
  const progress = new ProgressManager();
  progress.reset('Ready');
  const page = el('section', { id: 'player', class: 'nd-viewer-report nd-report-flow nd-report-form', 'aria-label': 'Lecture' });
  document.querySelector('#viewer .nd-viewer-canvas-wrapper').append(page);
  const technicalLog = () => {
    const log = createConsole({ id: 'technicalLog', resizable: true });
    $('viewer').append(log);
    return log;
  };
  views[route.view](route, { page, progress, technicalLog });
}
