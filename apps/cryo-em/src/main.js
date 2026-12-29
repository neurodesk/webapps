// Cryo-EM webapp entry. RELION runs on the user's own neurodesk-compute server
// (ADR-0004); this page builds each step from @neurodesk/cryo-em, follows the
// job and shows what it wrote. The interface is the shared workspace vocabulary.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './cryoem.css';
import NiiVue, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
  ProgressManager,
  renderInfoIcon,
} from '@neurodesk/webapp-components/ui';
import { createComputeConnection } from '@neurodesk/webapp-components/elements/compute-connection';
import { createNiftiFromData, createNiftiHeaderFromVolume, downloadFile } from '@neurodesk/webapp-components/file-io';
import { ComputeError, isTransientError } from '@neurodesk/webapp-components/compute';
import { createNiivueAdapter, registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { validateRelionSpec } from '@neurodesk/cryo-em';
import { APP } from './config.js';
import { ENUM_TEXT, STEPS, chooseClassesFor, classSelectionInputs, classesFor, finalResultFirst, forgetProjectFiles, globMatches, inputChoices, isClassAverages, parseOption, progressText, shownInput, stepForm, stepLabel, typeLabel } from './steps.js';
import { displayRange, imagePixels, localMrcFeedback, mrcImage, pickMrcFile, readMrc } from './mrc.js';
import { parseChecksums, postprocessFsc } from './star.js';
import { fscChartSvg } from './fsc-chart.js';
import { EXAMPLE_ROOT, EXAMPLE_SETTINGS, exampleMovies, tutorialPreviewData } from './example.js';
import examples from '../examples.json';
import { idleGuidance } from './guidance.js';

const $ = id => document.getElementById(id);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const ACTIVE = new Set(['queued', 'running', 'cancelling']);
const PICKERS = { gain: 'gainPicker', mask: 'maskPicker' };

// 1. Shell: shared app bar, sidebar, viewer and status regions.
const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'RELION on your own cluster',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

// 2. Viewer chrome: the image, class and FSC views above, the job log below.
const VIEWS = [
  { id: 'image', label: 'Image', active: true },
  { id: 'classes', label: 'Classes' },
  { id: 'fsc', label: 'FSC' },
];
const toolbar = createViewerToolbar({
  views: VIEWS,
  contrast: true, overlay: false, colormap: false, download: false, screenshot: false,
});
$('viewer').prepend(toolbar);
const log = createConsole({ id: 'technicalLog', title: 'Job log', resizable: true });
$('viewer').append(log);
const progress = new ProgressManager();
const info = createInfoDialog();
const confirmDialog = createInfoDialog({ id: 'confirmDialog' });
$('aboutBtn').onclick = () => info.open(`About ${APP.title}`, $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));
bindInfoTooltips(document);

// 3. State. `values[command]` holds what the user chose; defaults fill the rest.
const state = {
  connectionState: 'initial',
  tutorial: null,
  exampleActivity: null,
  notice: null,
  noticeSelection: null,
  formMessage: null,
  client: null,
  info: null,
  project: null,
  projectSelection: null,
  projectLoading: false,
  jobs: new Map(),
  command: 'import',
  values: Object.fromEntries(STEPS.map(step => [step.command, { inputs: {}, options: {}, profile: '' }])),
  // The project whose files `values` names.
  valuesProject: null,
  // What the step form shows: its inputs, which a run submits exactly, and the file its class numbers belong to.
  shown: { inputs: {}, file: {} },
  uploads: {},
  selectedJob: null,
  jobSelection: null,
  following: null,
  // Set when contact with the server is lost mid-run so Run stays disabled until rechecked.
  jobStateUnknown: false,
  // Jobs a follower saw end: a project read from before that end still lists them as active.
  ended: new Set(),
  // Active jobs whose event stream hit a permanent error; cleared on reconnect or project reopen.
  unfollowed: new Set(),
  submitting: null,
  runSelection: null,
  settingsOpen: false,
  views: { image: null, classes: null, fsc: null },
};

// All footer and form-message writes pass through state and these renderers.
// Notifications belong to the current context; changing prerequisites clears them.
let renderedActivity = null;
function stepMessage(text, kind, command = state.command) {
  return { command, client: state.client, projectSelection: state.projectSelection, text, kind };
}

function updateState(patch, { preserveNotice = false } = {}) {
  if (!preserveNotice) {
    state.notice = null;
    state.noticeSelection = {};
  }
  Object.assign(state, patch);
  syncControls();
}

function renderFormMessage() {
  const message = state.formMessage;
  if (message && (message.command !== state.command || message.client !== state.client || message.projectSelection !== state.projectSelection)) {
    state.formMessage = null;
  }
  const text = state.formMessage?.text ?? '';
  $('formMessage').textContent = text;
  $('formMessage').hidden = !text;
}

function footerText(message) {
  return message.length > 90 ? `${message.slice(0, 89)}…` : message;
}

// A response owns both its state dependencies and, where needed, its request slot.
// Every async writer uses this guard, including failures and post-await cleanup.
const requests = new Map();
let pageActive = true;
function currentContext({ keys = ['client', 'projectSelection'], channel } = {}) {
  const snapshot = keys.map(key => state[key]);
  const request = {};
  if (channel) requests.set(channel, request);
  return () => pageActive && keys.every((key, index) => state[key] === snapshot[index])
    && (!channel || requests.get(channel) === request);
}

function renderStatus() {
  const activity = state.following || state.submitting;
  if (activity) {
    if (renderedActivity !== activity) progress.begin(footerText(activity.message), { cancellable: activity.cancellable });
    progress.setCancellable(activity.cancellable);
    if (activity.fraction === undefined) progress.setText(footerText(activity.message));
    else progress.setProgress(activity.fraction, footerText(activity.message));
  } else {
    const notice = state.notice || state.exampleActivity;
    const message = footerText(notice?.message || idleGuidance(state));
    if (notice?.success !== undefined) progress.end(message, { success: notice.success });
    else progress.reset(message);
  }
  renderedActivity = activity;
  $('statusText').classList.toggle('error', !activity && (state.notice || state.exampleActivity)?.level === 'error');
}

function status(message, level = 'info', success) {
  updateState({ notice: { message, level, success } });
  log.log(message, level);
}

function settingsChanged(patch = {}) {
  exampleControl.cancel();
  updateState({ exampleActivity: null, ...patch });
}

function remember(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // A private window keeps no per-viewer conveniences.
  }
}

function recall(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function confirmAction(title, message, action) {
  return new Promise(resolve => {
    const text = document.createElement('p');
    text.textContent = message;
    const row = document.createElement('div');
    row.className = 'nd-row';
    const proceed = document.createElement('button');
    proceed.type = 'button';
    proceed.className = 'nd-btn nd-btn-danger';
    proceed.textContent = action;
    const keep = document.createElement('button');
    keep.type = 'button';
    keep.className = 'nd-btn nd-btn-secondary';
    keep.textContent = 'Keep';
    row.append(proceed, keep);
    let answer = false;
    proceed.onclick = () => { answer = true; confirmDialog.close(); };
    keep.onclick = () => confirmDialog.close();
    confirmDialog.root.addEventListener('close', () => resolve(answer), { once: true });
    confirmDialog.open(title, [text, row]);
    keep.focus();
  });
}

// 4. Viewer: NiiVue for micrographs and maps, canvases for stacks, SVG for the FSC.
const viewer = new NiiVue({ isDragDropEnabled: false });
toolbar.contrast?.attach(viewer);
let attached = null;
let imageLoading = Promise.resolve();
// The image on display, as { image, label }: what loadVolumes needs to show it again, and its name.
let displayed = null;
// The address NiiVue gives the image the app itself loads; any other image is an agent's.
let ownAddress = null;
let activeView = 'image';
// The stack in the Classes view; `source` names the job of class averages.
let shownStack = null;

function currentView(context) {
  const current = currentContext({ keys: [], channel: 'view' });
  return () => current() && context();
}

function viewerReady() {
  attached ??= viewer.attachTo('gl1').then(() => {
    if (!pageActive) return;
    viewer.isLegendVisible = false;
    // Cryo-EM micrographs and macromolecular maps have no radiological patient axes.
    viewer.isOrientationTextVisible = false;
    viewer.isOrientCubeVisible = false;
    const events = viewer.createExtensionContext();
    events.on('locationChange', event => { if (pageActive) $('location').textContent = event.detail.string; });
    events.on('volumeLoaded', ({ detail: { volume } }) => {
      if (volume === viewer.volumes[0] && volume.url !== ownAddress) showAgentImage(volume);
    });
    automation.registerViewer('main', createNiivueAdapter(viewer, {
      tabs: {
        list: () => VIEWS.filter(({ id }) => state.views[id]).map(({ id, label }) => ({ id, label, active: id === activeView })),
        select: id => {
          requests.delete('view');
          showView(id, state.views[id]);
        },
      },
    }));
  }).catch(error => {
    // The next image opened tries again.
    attached = null;
    throw error;
  });
  return attached;
}

/** Shows a view that needs no image, and registers the viewer for agents all the same. */
function showReport(view, label) {
  showView(view, label);
  viewerReady().catch(error => log.log(`Image viewer unavailable: ${error.message}`, 'warning'));
}

function showView(view, label) {
  state.views[view] = label;
  setView(view);
}

/** An image a browser agent loaded into NiiVue (viewers_niivue) replaces the app's own. */
function showAgentImage(volume) {
  requests.delete('view');
  // NiiVue empties a volume it replaces, so keep a copy that still holds the pixels.
  const { dims } = volume.hdr;
  displayed = { image: { ...volume }, label: `${volume.name} · ${dims.slice(1, dims[3] > 1 ? 4 : 3).join(' × ')}` };
  showView('image', displayed.label);
}

function loadImage(shown) {
  ownAddress = shown && (shown.image.url.name ?? shown.image.url);
  return viewer.loadVolumes(shown ? [shown.image] : []);
}

function renderTutorialPreview(preview) {
  const container = $('tutorialPreview');
  if (!preview) {
    container.replaceChildren();
    return;
  }
  const lead = document.createElement('p');
  lead.className = 'nd-report-lead';
  lead.textContent = preview.lead;

  const note = document.createElement('p');
  note.className = 'nd-report-notes';
  note.textContent = 'No neurodesk-compute server is connected, so RELION steps cannot run in this browser. Start neurodesk-compute on your cluster (see Standalone in the top bar), fetch the tutorial movies with the command below, connect, and create a project to run all 11 steps.';

  const command = document.createElement('pre');
  command.className = 'nd-command';
  command.textContent = preview.command;

  const buildTable = (captionText, headers, rows) => {
    const scroll = document.createElement('div');
    scroll.className = 'nd-table-scroll';
    const table = document.createElement('table');
    table.className = 'nd-data-table';
    const caption = document.createElement('caption');
    caption.textContent = captionText;
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const text of headers) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = text;
      headRow.append(th);
    }
    thead.append(headRow);
    const tbody = document.createElement('tbody');
    for (const cells of rows) {
      const tr = document.createElement('tr');
      for (const value of cells) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(caption, thead, tbody);
    scroll.append(table);
    return scroll;
  };

  const stepsTable = buildTable(
    'Pre-filled RELION tutorial parameters',
    ['Step', 'Settings'],
    preview.steps.map(({ step, settings }) => [step, settings]),
  );

  const manifestRows = [
    [preview.gain.path, preview.gain.sha256.slice(0, 16)],
    ...preview.movies.map(movie => [movie.path, movie.sha256.slice(0, 16)]),
  ];
  const manifestTable = buildTable(
    `Server dataset manifest (SHA256SUMS · ${preview.fileCount} files)`,
    ['Path in examples root', 'SHA-256 (prefix)'],
    manifestRows,
  );

  container.replaceChildren(lead, note, command, stepsTable, manifestTable);
}

function setView(view) {
  activeView = view;
  $('viewerError').hidden = true;
  toolbar.setActive(view);
  const offlineTutorial = view === 'image' && !state.views.image && Boolean(state.tutorial?.preview) && !state.client;
  $('classView').hidden = view !== 'classes';
  $('fscView').hidden = view !== 'fsc';
  $('tutorialPreview').hidden = !offlineTutorial;
  $('gl1').hidden = view !== 'image' || offlineTutorial;
  toolbar.contrast?.setAvailable(view === 'image' && !offlineTutorial);
  $('emptyState').hidden = view !== 'image' || Boolean(state.views.image) || offlineTutorial;
  $('imageLabel').textContent = offlineTutorial
    ? 'RELION tutorial (EMPIAR-10204) · offline manifest preview'
    : (state.views[view] ?? '');
}

toolbar.addEventListener('nd-view-change', ({ detail }) => {
  requests.delete('view');
  if (!state.views[detail.value]) {
    if (detail.value === 'image' && state.tutorial?.preview && !state.client) {
      setView('image');
      return;
    }
    const messages = state.client
      ? { image: 'Open a micrograph or map from a job first', classes: 'Open class averages or particles from a job first', fsc: 'Open postprocess.star from a Post-processing job first' }
      : { image: 'Connect a server and run a step to view micrographs or maps.', classes: 'Connect a server and run 2D classification to view class averages.', fsc: 'Connect a server and run Post-processing to view the FSC curve.' };
    status(messages[detail.value]);
    setView(Object.keys(state.views).find(view => view === 'image' || state.views[view]) ?? 'image');
    return;
  }
  showView(detail.value, state.views[detail.value]);
});

/** An MRC image or map as a NIfTI that only feeds NiiVue; spacing is the pixel size. */
function displayFile(mrc, name) {
  const planes = mrc.stack ? 1 : mrc.nz;
  const data = mrc.stack ? mrcImage(mrc) : mrc.data;
  const spacing = [mrc.angpix, mrc.angpix, mrc.angpix];
  const header = createNiftiHeaderFromVolume({ hdr: { dims: [3, mrc.nx, mrc.ny, planes, 1, 1, 1, 1], pixDims: [1, ...spacing, 1, 1, 1, 1], affine: [[mrc.angpix, 0, 0, 0], [0, mrc.angpix, 0, 0], [0, 0, mrc.angpix, 0], [0, 0, 0, 1]] } });
  const [calMin, calMax] = displayRange(data);
  const buffer = createNiftiFromData(data, header, { dims: [mrc.nx, mrc.ny, planes], preserveScaling: true, calMin, calMax, clampCalMax: false });
  return new File([buffer], `${name}.nii`, { type: 'application/octet-stream' });
}

function showMrc(mrc, label, current) {
  // NiiVue mutates one viewer: a newer load must finish after any older load.
  imageLoading = imageLoading.catch(() => {}).then(async () => {
    await viewerReady();
    if (!current()) return;
    const file = displayFile(mrc, label.replace(/[^\w.-]+/g, '_'));
    const volume = !mrc.stack && mrc.nz > 1;
    const next = {
      image: { url: file, name: file.name, colormap: 'gray' },
      label: `${label} · ${mrc.nx} × ${mrc.ny}${volume ? ` × ${mrc.nz}` : ''} · ${mrc.angpix.toFixed(3)} Å/px`,
    };
    try {
      await loadImage(next);
    } finally {
      // loadVolumes commits inside NiiVue after its own async decode. Restore the
      // last committed image if this request lost ownership during that decode.
      if (!current() && pageActive) {
        const restored = displayed;
        await loadImage(restored);
        // An agent's image may have landed before the restored one: name what NiiVue shows.
        if (displayed !== restored && (viewer.volumes[0]?.url ?? null) === ownAddress) {
          displayed = restored;
          state.views.image = restored?.label ?? null;
          setView(activeView);
        }
      }
    }
    if (!current()) return;
    displayed = next;
    viewer.sliceType = volume ? SLICE_TYPE.MULTIPLANAR : SLICE_TYPE.AXIAL;
    if (volume) {
      viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
      viewer.showRender = SHOW_RENDER.ALWAYS;
    }
    showView('image', next.label);
  });
  return imageLoading;
}

/** Shows the images of a stack; the class averages of `job` are for choosing classes. */
function showStack(mrc, label, job = null) {
  const count = Math.min(mrc.nz, 400);
  const images = `${mrc.nz} image${mrc.nz === 1 ? '' : 's'}`;
  const canvas = document.createElement('canvas');
  canvas.width = mrc.nx;
  canvas.height = mrc.ny;
  const pictures = [];
  for (let index = 0; index < count; index += 1) {
    const image = mrcImage(mrc, index);
    // An <img>, because the shared stylesheet stretches every canvas in the viewer.
    canvas.getContext('2d').putImageData(new ImageData(imagePixels(image, mrc.nx, mrc.ny), mrc.nx, mrc.ny), 0, 0);
    const picture = document.createElement('img');
    picture.src = canvas.toDataURL();
    picture.alt = '';
    pictures.push(picture);
  }
  shownStack = {
    pictures,
    summary: `${images}${mrc.nz > count ? `, the first ${count} shown` : ''}`,
    source: job && isClassAverages(label) ? { job, name: label, owner: currentContext() } : null,
    file: null,
  };
  renderStack();
  showReport('classes', `${label} · ${images} of ${mrc.nx} × ${mrc.ny}`);
}

/** Why class averages cannot choose classes, or '' when they can. */
function selectionProblem({ job, name, owner }) {
  if (!owner()) return 'View only: the project or connection changed since these were opened.';
  const written = state.jobs.get(job);
  if (!written) return 'View only: the job that wrote these averages was deleted.';
  if (written.status !== 'succeeded') return 'View only: this 2D classification has not finished successfully.';
  if (!classSelectionInputs(name, written.outputs ?? []).particles) return 'View only: the job has no particle file for this iteration.';
  return '';
}

/** Marks the chosen classes, or makes the grid view only once its project, connection or job is gone. */
function syncStack() {
  if (!shownStack?.file) return;
  if (selectionProblem(shownStack.source)) return renderStack();
  const chosen = classesFor(state.values.select, shownStack.file) ?? [];
  for (const cell of $('classGrid').children) cell.setAttribute('aria-pressed', String(chosen.includes(Number(cell.dataset.class))));
}

function renderStack() {
  const { pictures, summary, source } = shownStack;
  const problem = source ? selectionProblem(source) : '';
  const file = source && !problem ? { project: state.project.id, ...classSelectionInputs(source.name, state.jobs.get(source.job).outputs) } : null;
  shownStack.file = file;
  const cells = pictures.map((picture, index) => {
    const number = index + 1;
    const cell = document.createElement(file ? 'button' : 'div');
    cell.className = 'cryoem-class';
    const caption = document.createElement('span');
    caption.textContent = String(number);
    cell.append(picture, caption);
    if (file) {
      cell.type = 'button';
      cell.dataset.class = String(number);
      cell.setAttribute('aria-label', `Class ${number}`);
      cell.onclick = () => {
        const chosen = new Set(classesFor(state.values.select, file));
        if (!chosen.delete(number)) chosen.add(number);
        chooseClasses(file, [...chosen].sort((a, b) => a - b));
      };
    }
    return cell;
  });
  $('classGrid').replaceChildren(...cells);
  $('classSummary').textContent = file ? 'Click the classes to keep; they fill Class selection.' : problem || summary;
  if (file) syncStack();
}

/** Fills Class selection from the classes clicked in one iteration's averages. */
function chooseClasses(file, classes) {
  settingsChanged({ formMessage: null });
  state.values.select.options.mode = 'classes';
  chooseClassesFor(state.values.select, file, classes);
  status(classes.length ? `Classes ${classes.join(', ')} chosen for Class selection` : 'No classes chosen');
  if (state.command === 'select') renderForm();
}

function showFsc(fsc, label) {
  $('fscLead').textContent = `Final resolution ${fsc.finalResolution.toFixed(2)} Å · B-factor ${fsc.bfactor} Å²`;
  $('fscChart').innerHTML = fscChartSvg(fsc);
  showReport('fsc', `${label} · ${fsc.finalResolution.toFixed(2)} Å`);
}

// 5. Compute server connection; the app needs the HPC features (protocol "HPC features").
// The server archive marks its copy of the page (scripts/package-compute-server.mjs),
// and the browser tests serve a build at the origin root; on a catalogue host
// probing /api/v1/info would only 404.
const servedByComputeServer = document.querySelector('meta[name="neurodesk-compute"]') !== null
  || new URL('.', location.href).pathname === '/';
const connection = createComputeConnection({ id: 'computeConnection', storageKey: 'cryo-em.compute', tool: 'relion', autodetect: servedByComputeServer });
$('computeControl').append(connection);

function serverFits(serverInfo) {
  const features = serverInfo?.features ?? [];
  return serverInfo?.ownership === 'single'
    && features.includes('projects')
    && features.includes('dataRoots')
    && Boolean(serverInfo.tools?.some(tool => tool.id === 'relion'));
}

function stopFollowing() {
  state.following?.controller.abort();
  updateState({ following: null, submitting: null, runSelection: null, jobStateUnknown: false });
}

connection.addEventListener('nd-compute-change', ({ detail }) => {
  const ready = detail.state === 'connected' || detail.state === 'simulated';
  const fits = ready && serverFits(detail.info);
  state.unfollowed.clear();
  stopFollowing();

  $('serverNeeds').hidden = !ready || fits;
  updateState({
    connectionState: detail.state,
    client: fits ? detail.client : null,
    info: fits ? detail.info : null,
    project: null,
    projectSelection: null,
    projectLoading: false,
    exampleActivity: null,
  });
  if (fits) {
    log.log(`Compute server ready: ${connection.message.textContent}`, detail.state === 'simulated' ? 'warning' : 'success');
    void loadProjects(recall('cryo-em.project'));
  } else {
    state.jobs.clear();
    renderProjects([]);
    renderJobs();
  }
  if (activeView === 'image' && !state.views.image) setView('image');
  syncControls();
});

// 6. Projects.
function renderProjects(projects) {
  const select = $('projectSelect');
  const options = [new Option(state.client ? (projects.length ? 'Choose a project…' : 'No projects yet') : 'Connect to a server first', '')];
  for (const project of projects) options.push(new Option(project.name, project.id));
  select.replaceChildren(...options);
  select.value = state.project?.id ?? '';
}

async function loadProjects(preferred = state.project?.id) {
  const client = state.client;
  const current = currentContext({ channel: 'projects' });
  try {
    const { projects } = await client.projects();
    if (!current()) return;
    if (preferred && projects.some(project => project.id === preferred)) {
      updateState({ project: { id: preferred } });
      renderProjects(projects);
      await openProject(preferred);
    } else {
      updateState({ project: null });
      renderProjects(projects);
      renderJobs();
      renderForm();
    }
  } catch (error) {
    if (current()) status(`Projects unavailable: ${error.message}`, 'error');
  }
}

async function openProject(id) {
  state.unfollowed.clear();
  stopFollowing();
  updateState({ projectSelection: {}, projectLoading: Boolean(id), project: id ? { id } : null, selectedJob: null, jobSelection: {} });
  const current = currentContext();
  state.jobs.clear();
  remember('cryo-em.project', id);
  syncControls();
  try {
    if (id) await refreshProject();
    else {
      renderJobs();
      renderForm();
    }
  } catch (error) {
    if (!current()) return;
    updateState({ project: null });
    renderJobs();
    renderForm();
    status(`Project unavailable: ${error.message}`, 'error');
  } finally {
    if (current()) {
      updateState({ projectLoading: false }, { preserveNotice: true });
    }
  }
  if (!current()) return;
  $('jobsSection').open = Boolean(id);
  syncControls();
}

function followActiveJob() {
  if (state.following || state.submitting) return;
  const active = [...(state.project?.jobs ?? [])].reverse().find(
    job => ACTIVE.has(job.status) && !state.ended.has(job.id) && !state.unfollowed.has(job.id),
  );
  if (active) {
    void follow(active.id, `${stepLabel(active.command)} (${active.directory})`);
  }
}

let latestRefresh = null;

/** Re-read the project and the details (outputs) of jobs that changed. */
function refreshProject({ beforeFollow } = {}) {
  const client = state.client;
  const current = currentContext({ keys: ['client', 'projectSelection', 'runSelection'], channel: 'project' });
  const run = (async () => {
    try {
      const project = await client.project(state.project.id);
      if (!current()) return false;
      const details = await Promise.all(project.jobs.map(async job => {
        const known = state.jobs.get(job.id);
        if (TERMINAL.has(known?.status)) return known;
        const detail = await client.job(job.id);
        if (!current()) return;
        return { ...job, ...detail };
      }));
      if (!current()) return false;
      confirmTyping();
      // Commit the snapshot only after its job details are ready and still current.
      for (const detail of details) {
        // A follower may have recorded completion during this read.
        if (!TERMINAL.has(state.jobs.get(detail.id)?.status)) state.jobs.set(detail.id, detail);
      }
      for (const job of project.jobs) job.status = state.jobs.get(job.id).status;
      for (const id of state.jobs.keys()) if (!project.jobs.some(job => job.id === id)) state.jobs.delete(id);
      for (const id of state.unfollowed) if (!ACTIVE.has(state.jobs.get(id)?.status)) state.unfollowed.delete(id);
      if (project.id !== state.valuesProject) forgetProjectFiles(state.values);
      updateState({ project, valuesProject: project.id, jobStateUnknown: false }, { preserveNotice: true });
      renderJobs();
      renderForm();
      beforeFollow?.();
      followActiveJob();
      return true;
    } catch (error) {
      if (current()) throw error;
      return false;
    }
  })();
  latestRefresh = run;
  return run;
}

$('projectSelect').addEventListener('change', event => {
  void openProject(event.target.value);
});

$('createProject').addEventListener('click', async () => {
  const name = $('projectName').value.trim();
  if (!name) {
    status('Name the new project first', 'error');
    $('projectName').focus();
    return;
  }
  const current = currentContext({ keys: ['client', 'projectSelection', 'runSelection'], channel: 'projectMutation' });
  // A previous catalogue read must not select a project while this one is created.
  requests.delete('projects');
  try {
    const client = state.client;
    const project = await client.createProject(name);
    if (!current()) return;
    $('projectName').value = '';
    status(`Project ${project.name} created`);
    await loadProjects(project.id);
  } catch (error) {
    if (!current()) return;
    status(`Could not create the project: ${error.message}`, 'error');
  }
});

$('deleteProject').addEventListener('click', async () => {
  const current = currentContext({ keys: ['client', 'projectSelection', 'runSelection'], channel: 'projectMutation' });
  const client = state.client;
  const project = state.project;
  if (!project || !await confirmAction('Delete project', `Delete ${project.name} and every file its ${project.jobs?.length ?? 0} jobs wrote on the server? This cannot be undone.`, 'Delete project')) return;
  if (!current()) return;
  try {
    await client.removeProject(project.id);
    if (!current()) return;
    // openProject is synchronous when clearing; do not yield before owning the list read.
    void openProject('');
    await loadProjects(null);
  } catch (error) {
    if (!current()) return;
    status(error instanceof ComputeError && error.status === 409 ? 'Wait for the running job to end before deleting the project' : `Could not delete the project: ${error.message}`, 'error');
  }
});

// 7. Jobs and their outputs.
const results = createResultList({
  element: $('resultList'),
  onView: (name) => void viewOutput(state.selectedJob, name),
  onDownload: (name) => void downloadOutput(state.selectedJob, name),
});

function jobLabel(job) {
  return `${job.directory} · ${job.status}`;
}

function renderJobs() {
  const jobs = state.project?.jobs ?? [];
  const rows = jobs.map(job => {
    const row = document.createElement('div');
    row.className = 'nd-volume-toggle';
    row.dataset.job = job.id;
    const view = document.createElement('button');
    view.type = 'button';
    view.className = `nd-view-btn${job.id === state.selectedJob ? ' active' : ''}`;
    view.textContent = 'View';
    view.setAttribute('aria-label', `View ${job.directory}`);
    view.onclick = () => selectJob(job.id);
    const label = document.createElement('span');
    label.className = 'nd-stage-label';
    label.textContent = jobLabel(job);
    row.append(view, label);
    return row;
  });
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'nd-empty-state';
    empty.textContent = state.project ? 'No jobs yet' : 'Choose a project';
    rows.push(empty);
  }
  $('jobList').replaceChildren(...rows);
  renderOutputs();
}

function viewable(name) {
  return /\.(mrc|mrcs|ctf)$/.test(name) || name.endsWith('/postprocess.star');
}

function renderOutputs() {
  const job = state.jobs.get(state.selectedJob);
  $('deleteJob').hidden = !job;
  $('jobSummary').hidden = !job;
  if (!job) {
    results.render({});
    return;
  }
  const outputs = job.outputs ?? [];
  const kept = outputs.filter(output => output.download === false).length;
  $('jobSummary').textContent = [
    jobLabel(job),
    job.error?.message,
    kept ? `${kept} larger file${kept === 1 ? '' : 's'} stay on the cluster` : '',
  ].filter(Boolean).join(' · ');
  const listed = outputs
    .filter(output => output.download !== false)
    .sort((a, b) => (a.name.split('/').length - b.name.split('/').length) || a.name.localeCompare(b.name));
  results.render(
    Object.fromEntries(listed.map(output => [output.name, { description: output.name.slice(job.directory.length + 1), viewable: viewable(output.name) }])),
    listed.map(output => output.name),
  );
}

/** The output a finished step shows first. */
function primaryOutput(job) {
  const outputs = job.outputs ?? [];
  const names = outputs.filter(output => output.download !== false).map(output => output.name).sort(finalResultFirst);
  const pick = pattern => names.find(name => pattern.test(name));
  const written = new Set(outputs.map(output => output.name));
  return {
    // RELION repeats the movie's own path under the job. Only a micrograph has a .star of its name, not its _noDW and _PS images or the gain.
    motioncorr: names.find(name => name.endsWith('.mrc') && written.has(name.replace(/mrc$/, 'star'))),
    ctffind: pick(/\.ctf$/),
    extract: pick(/\.mrcs$/),
    class2d: pick(/_classes\.mrcs$/),
    initialmodel: pick(/\/initial_model\.mrc$/),
    refine3d: pick(/\/run_class001\.mrc$/),
    maskcreate: pick(/\/mask\.mrc$/),
    postprocess: pick(/\/postprocess\.star$/),
  }[job.command];
}

function selectJob(id, { show = false } = {}) {
  updateState({ selectedJob: id, jobSelection: {} }, { preserveNotice: true });
  const job = state.jobs.get(id);
  renderJobs();
  $('outputSection').open = Boolean(job);
  const first = job && primaryOutput(job);
  if (show && first) void viewOutput(id, first);
}

async function fetchOutput(id, name) {
  const blob = await state.client.output(id, name);
  return new File([blob], name.split('/').pop(), { type: blob.type });
}

async function viewOutput(id, name) {
  const job = state.jobs.get(id);
  if (!job) return;
  const current = currentView(currentContext({ keys: ['client', 'projectSelection', 'runSelection', 'jobSelection'] }));
  const footerCurrent = currentContext({ keys: ['noticeSelection'] });
  try {
    const file = await fetchOutput(id, name);
    if (!current()) return;
    if (name.endsWith('.star')) {
      const text = await file.text();
      if (!current()) return;
      showFsc(postprocessFsc(text), name);
    }
    else {
      const buffer = await file.arrayBuffer();
      if (!current()) return;
      const mrc = readMrc(buffer, name);
      if (mrc.stack || isClassAverages(name)) showStack(mrc, name, id);
      else await showMrc(mrc, name, current);
    }
  } catch (error) {
    if (!current()) return;
    $('viewerError').hidden = false;
    $('viewerError').textContent = `Cannot show ${name}: ${error.message}`;
    if (footerCurrent()) status(`Cannot show ${name}: ${error.message}`, 'error');
  }
}

async function downloadOutput(id, name) {
  const current = currentContext({ keys: ['client', 'projectSelection', 'runSelection', 'jobSelection'], channel: 'download' });
  const footerCurrent = currentContext({ keys: ['noticeSelection'] });
  try {
    const file = await fetchOutput(id, name);
    if (!current()) return;
    downloadFile(file);
    if (footerCurrent()) status(`${name} downloaded`);
  } catch (error) {
    if (!current()) return;
    if (footerCurrent()) status(`Download failed: ${error.message}`, 'error');
  }
}

$('deleteJob').addEventListener('click', async () => {
  const projectCurrent = currentContext();
  const current = currentContext({ keys: ['client', 'projectSelection', 'runSelection'], channel: 'jobMutation' });
  const selected = currentContext({ keys: ['jobSelection'] });
  const client = state.client;
  const job = state.jobs.get(state.selectedJob);
  if (!job || !await confirmAction('Delete job', `Delete ${job.directory} and its files on the server? This cannot be undone.`, 'Delete job')) return;
  if (!current() || !selected()) return;
  try {
    await client.remove(job.id);
    // Successful deletions change this project even if another mutation or run started.
    if (!projectCurrent()) return;
    state.jobs.delete(job.id);
    renderForm();
    if (state.selectedJob === job.id) {
      if (current()) status(`${job.directory} deleted`);
      selectJob(null);
    }
    const refreshCurrent = currentContext({ keys: ['client', 'projectSelection', 'runSelection', 'jobSelection'] });
    await refreshProject().catch(error => {
      if (refreshCurrent()) status(`Project refresh failed: ${error.message}`, 'error');
    });
  } catch (error) {
    if (!current() || !selected()) return;
    status(error instanceof ComputeError && error.status === 409 ? `${job.directory} cannot be deleted: ${error.message}` : `Could not delete ${job.directory}: ${error.message}`, 'error');
  }
});

// 8. The step form, generated from commands.json.
const stepSelect = $('stepSelect');
stepSelect.replaceChildren(...STEPS.map(step => new Option(step.label, step.command)));
stepSelect.addEventListener('change', () => {
  settingsChanged({ command: stepSelect.value });
  renderForm();
});

function fieldElement(id, label, unit, help, control) {
  const wrapper = document.createElement('div');
  wrapper.className = 'nd-field';
  const text = document.createElement('label');
  text.htmlFor = id;
  text.textContent = label;
  if (unit) {
    const small = document.createElement('small');
    small.textContent = unit;
    text.append(' ', small);
  }
  if (help) text.append(' ', renderInfoIcon(help, { label: `About ${label.toLowerCase()}` }));
  wrapper.append(text, control);
  return wrapper;
}

function optionControl(command, option) {
  const id = `option-${option.name}`;
  const values = state.values[command].options;
  const current = values[option.name] ?? option.default;
  const onChange = event => {
    const target = event.currentTarget;
    values[option.name] = parseOption(option, option.type === 'bool' ? target.checked : target.value);
    if (option.name === 'classes') chooseClassesFor(state.values.select, state.shown.file, values.classes);
    settingsChanged({ formMessage: null });
    if (stepForm(command, state.values[command]).controlling.has(option.name)) renderForm();
  };
  if (option.type === 'bool') {
    const label = document.createElement('label');
    label.className = 'nd-check';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    input.checked = Boolean(current);
    input.addEventListener('change', onChange);
    label.append(input, ` ${option.label}`);
    if (option.help) label.append(' ', renderInfoIcon(option.help, { label: `About ${option.label.toLowerCase()}` }));
    return label;
  }
  let control;
  if (option.type === 'enum') {
    control = document.createElement('select');
    control.append(...option.enum.map(value => new Option(ENUM_TEXT[option.name]?.[value] ?? value, value)));
    if (option.required && current === undefined) control.prepend(new Option('Choose…', ''));
    control.value = current ?? '';
  } else {
    control = document.createElement('input');
    if (option.type === 'int' || option.type === 'number') {
      control.type = 'number';
      if (option.min !== undefined) control.min = String(option.min);
      if (option.max !== undefined) control.max = String(option.max);
      control.step = option.type === 'int' ? String(option.multipleOf ?? 1) : 'any';
    } else control.type = 'text';
    control.value = Array.isArray(current) ? current.join(', ') : (current ?? '');
    if (option.type === 'int-list') control.placeholder = '1, 3, 5';
  }
  control.id = id;
  control.addEventListener('change', onChange);
  return fieldElement(id, option.label, option.unit, option.help, control);
}

function projectJobs() {
  return state.project?.jobs?.map(job => state.jobs.get(job.id) ?? job) ?? [];
}

function inputControl(command, input) {
  const id = `input-${input.name}`;
  const values = state.values[command].inputs;
  const shown = state.shown.inputs;
  const value = shown[input.name];
  const browsed = next => { values[input.name] = shown[input.name] = next; };
  const wrapper = document.createElement('div');
  if (input.accept.includes('dataRoot')) {
    wrapper.append(rootBrowser(id, input, value, browsed));
    return wrapper;
  }
  const existing = $(id);
  const select = existing?.tagName === 'SELECT' && existing.dataset.inputSelect === command && $('stepForm').contains(existing)
    ? existing
    : document.createElement('select');
  select.id = id;
  select.dataset.inputSelect = command;
  select.removeAttribute('aria-label');
  const options = [];
  const choices = inputChoices(input, projectJobs());
  if (input.optional) options.push(new Option('None', ''));
  else if (!choices.length) options.push(new Option(`Run ${input.from.map(typeLabel).join(' or ')} first`, ''));
  for (const choice of choices) options.push(new Option(choice.path, choice.path));
  if (input.accept.includes('dataFile')) options.push(new Option('File in a data root…', '@dataFile'));
  if (input.accept.includes('part')) options.push(new Option('Upload an MRC file…', '@part'));
  select.replaceChildren(...options);
  const kind = value === null || value === undefined ? '' : typeof value === 'string' ? value : value.part ? '@part' : '@dataFile';
  select.value = kind;
  select.onchange = () => {
    const choice = select.value;
    values[input.name] = choice === '' ? null
      : choice === '@part' ? { part: input.name }
        : choice === '@dataFile' ? { root: state.info?.dataRoots?.[0]?.id ?? '', path: '' }
          : choice;
    settingsChanged({ formMessage: null });
    renderForm();
  };
  wrapper.append(fieldElement(id, input.label, '', input.help, select));
  if (kind === '@dataFile') wrapper.append(rootBrowser(`${id}-file`, input, value, browsed));
  if (kind === '@part') {
    const picker = $(PICKERS[input.name]);
    const file = state.uploads[input.name];
    picker.querySelector('span').textContent = file ? `${file.name} · ${(file.size / 1e6).toFixed(1)} MB` : `Choose an MRC ${input.label.toLowerCase()}`;
    picker.classList.toggle('has-files', Boolean(file));
    wrapper.append(picker);
  }
  return wrapper;
}

/** Browse a data root: folders for movies (with a file pattern), files for one file. */
function rootBrowser(id, input, value, onChange) {
  const pickFile = !input.accept.includes('dataRoot');
  const roots = state.info?.dataRoots ?? [];
  const current = { root: value?.root || roots[0]?.id || '', path: value?.path ?? '', pattern: value?.pattern ?? '*.tiff' };
  const directory = () => (pickFile ? current.path.split('/').slice(0, -1).join('/') : current.path);
  let folder = pickFile && value?.path ? directory() : current.path;
  let loadedFiles = null;
  let listError = '';
  const box = document.createElement('div');
  const rootSelect = document.createElement('select');
  rootSelect.id = `${id}-root`;
  rootSelect.append(...roots.map(root => new Option(root.label, root.id)));
  if (current.root && !roots.some(root => root.id === current.root)) rootSelect.append(new Option(current.root, current.root));
  if (!rootSelect.options.length) {
    rootSelect.append(new Option(state.client ? 'No data roots on server' : 'Connect to a server first', ''));
    rootSelect.disabled = true;
  }
  rootSelect.value = current.root;
  const where = document.createElement('p');
  where.className = pickFile ? 'nd-file-info' : 'nd-file-info nd-file-info-lines';
  const locationLine = document.createElement('span');
  const countLine = document.createElement('span');
  if (!pickFile) where.append(locationLine, countLine);
  const list = document.createElement('div');
  list.className = 'nd-scroll-list';
  list.setAttribute('role', 'list');
  const pattern = document.createElement('input');
  pattern.type = 'text';
  pattern.id = `${id}-pattern`;
  pattern.value = current.pattern;
  const emit = (changed = true) => {
    onChange(pickFile ? { root: current.root, path: current.path } : { root: current.root, path: folder, pattern: current.pattern });
    if (changed) settingsChanged({ formMessage: null });
  };
  const matchCount = (text = current.pattern) => {
    if (pickFile || !loadedFiles) return '';
    return `${loadedFiles.filter(entry => globMatches(text, entry.name)).length} of ${loadedFiles.length} files match`;
  };
  const renderWhere = ({ error = listError, patternText = current.pattern } = {}) => {
    if (!state.client && !current.root) {
      if (pickFile) where.textContent = 'Connect to a compute server to browse data roots.';
      else {
        locationLine.textContent = 'Connect to a compute server to browse data roots.';
        countLine.hidden = true;
      }
      return;
    }
    const base = `${current.root || 'No data root'} / ${folder || '(top)'}${pickFile && current.path ? ` · chosen: ${current.path}` : ''}`;
    if (pickFile) {
      where.textContent = !state.client ? `${base} · connect to list its files` : error ? `${base} · ${error}` : base;
      return;
    }
    locationLine.textContent = !state.client ? `${base} · connect to list its files` : base;
    countLine.hidden = !state.client;
    countLine.textContent = error || matchCount(patternText) || '\u00a0';
  };
  let token = 0;
  const load = async () => {
    const currentContextMatches = currentContext();
    const client = state.client;
    const mine = ++token;
    const currentListing = () => mine === token && currentContextMatches() && box.isConnected;
    loadedFiles = null;
    listError = '';
    list.hidden = !state.client || !current.root;
    // The chosen file is submitted from whatever folder is open, so its name always shows.
    renderWhere({ patternText: pattern.value.trim() });
    list.replaceChildren();
    if (!state.client || !current.root) return;
    let entries = [];
    try {
      let cursor = null;
      do {
        const page = await client.entries(current.root, folder, cursor);
        if (!currentListing()) return;
        entries = entries.concat(page.entries);
        cursor = page.next;
      } while (cursor && entries.length < 5000);
    } catch (error) {
      if (currentListing()) {
        listError = error.message;
        renderWhere();
      }
      return;
    }
    if (!currentListing()) return;
    const button = (text, onClick, pressed) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'nd-btn nd-btn-secondary nd-btn-sm';
      item.textContent = text;
      item.setAttribute('role', 'listitem');
      if (pressed !== undefined) item.setAttribute('aria-pressed', String(pressed));
      item.onclick = onClick;
      return item;
    };
    const items = [];
    if (folder) items.push(button('.. (up)', () => { folder = folder.split('/').slice(0, -1).join('/'); if (!pickFile) emit(); void load(); }));
    for (const entry of entries.filter(item => item.kind === 'directory')) {
      items.push(button(`${entry.name}/`, () => { folder = folder ? `${folder}/${entry.name}` : entry.name; if (!pickFile) emit(); void load(); }));
    }
    const files = entries.filter(item => item.kind === 'file');
    loadedFiles = files;
    if (pickFile) {
      for (const entry of files) {
        const path = folder ? `${folder}/${entry.name}` : entry.name;
        items.push(button(entry.name, () => { current.path = path; emit(); void load(); }, path === current.path));
      }
    } else {
      renderWhere({ patternText: pattern.value.trim() });
    }
    list.replaceChildren(...items);
  };
  rootSelect.addEventListener('change', () => {
    current.root = rootSelect.value;
    folder = '';
    current.path = '';
    emit();
    void load();
  });
  // Update the match count while typing without side effects so blur on Run does not shift layout.
  pattern.addEventListener('input', () => {
    renderWhere({ patternText: pattern.value.trim() });
  });
  pattern.addEventListener('change', () => {
    const next = pattern.value.trim();
    if (next === current.pattern) return;
    current.pattern = next;
    emit();
    renderWhere();
  });
  box.append(fieldElement(rootSelect.id, `${input.label} from`, '', '', rootSelect), where, list);
  if (!pickFile) box.append(fieldElement(pattern.id, 'File pattern', '', 'Matches names in this folder: * is any run of characters, ? one character.', pattern));
  if (value === undefined || (!pickFile && value.path === undefined) || (current.root && value.root !== current.root)) emit(false);
  void load();
  return box;
}

function profileControl(command) {
  const select = document.createElement('select');
  select.id = 'profileSelect';
  select.append(new Option('Server default', ''), ...(state.info?.profiles ?? []).map(profile => new Option(`${profile.name} · ${profile.summary}`, profile.name)));
  select.value = state.values[command].profile;
  select.addEventListener('change', () => {
    state.values[command].profile = select.value;
    settingsChanged(state.formMessage?.kind === 'refusal' ? { formMessage: null } : {});
  });
  return fieldElement(select.id, 'Resources', '', 'A resource profile the server operator configured; each step has its own default.', select);
}

/** Confirms text still being typed, before a change of project, jobs or settings replaces the form. */
function confirmTyping() {
  if ($('stepForm').contains(document.activeElement)) document.activeElement.blur();
}

// Hidden while typing: hiding it once the field loses focus would move the Run button away from the click.
$('stepForm').addEventListener('input', event => {
  if (event.target?.id === 'profileSelect' && state.formMessage?.kind !== 'refusal') return;
  if (state.formMessage) updateState({ formMessage: null }, { preserveNotice: true });
});

function renderForm() {
  const active = document.activeElement;
  const focusedSelect = active?.dataset?.inputSelect && $('stepForm').contains(active) ? active : null;
  if (!focusedSelect) confirmTyping();
  const command = state.command;
  stepSelect.value = command;
  const form = stepForm(command, state.values[command]);
  const jobs = projectJobs();
  const chosen = state.values[command].inputs;
  const inputs = Object.fromEntries(form.inputs.map(input => [input.name, shownInput(input, chosen[input.name], jobs)]));
  const file = { project: state.project?.id, ...classSelectionInputs(inputs.particles ?? '', jobs.flatMap(job => job.outputs ?? [])) };
  state.shown = { inputs, file };
  if (state.project?.jobs && command === 'select' && 'particles' in inputs && !classesFor(state.values.select, file)) {
    delete state.values.select.options.classes;
    delete state.values.select.classesFrom;
    delete chosen.optimiser;
    state.formMessage = stepMessage('Classes cleared: they were chosen for another particle file.', 'cleared', command);
  }
  // Pickers go back to their holder before the form is rebuilt.
  for (const id of Object.values(PICKERS)) $('pickers').append($(id));
  const nodes = [
    ...form.inputs.map(input => inputControl(command, input)),
    ...form.required.map(option => optionControl(command, option)),
  ];
  const settings = document.createElement('details');
  settings.className = 'nd-sidebar-section';
  settings.id = 'stepSettings';
  settings.open = state.settingsOpen;
  settings.addEventListener('toggle', () => { state.settingsOpen = settings.open; });
  const summary = document.createElement('summary');
  summary.className = 'nd-section-title';
  summary.textContent = 'Settings';
  const content = document.createElement('div');
  content.className = 'nd-section-content';
  content.append(...form.settings.map(option => optionControl(command, option)), profileControl(command));
  settings.append(summary, content);
  $('stepForm').replaceChildren(...nodes, settings);
  bindInfoTooltips($('stepForm'));
  $('runButton').textContent = `Run ${stepLabel(command).toLowerCase()}`;
  syncControls();
  if (focusedSelect && $('stepForm').contains(focusedSelect)) focusedSelect.focus({ preventScroll: true });
}

function unfollowedActiveJob() {
  return (state.project?.jobs ?? []).some(
    job => ACTIVE.has(job.status) && state.unfollowed.has(job.id),
  );
}

function syncControls() {
  const connected = Boolean(state.client);
  const unfollowedActive = unfollowedActiveJob();
  const busy = Boolean(state.following || state.submitting || state.projectLoading || state.jobStateUnknown || unfollowedActive);
  $('projectSelect').disabled = !connected;
  $('projectName').disabled = !connected;
  $('createProject').disabled = !connected;
  $('deleteProject').disabled = !connected || !state.project || busy;
  $('deleteJob').disabled = busy;
  $('runButton').disabled = !connected || !state.project || busy;
  $('runButton').title = !connected ? 'Connect to a compute server first'
    : !state.project ? 'Choose or create a project first'
      : state.jobStateUnknown ? 'Reconnect or reopen the project to check the running job'
        : unfollowedActive ? 'A job is still running; reopen the project to follow it again'
          : busy ? 'Wait for the running job to end' : '';
  document.querySelector('nd-example-selector')?.setDisabled(busy);
  syncStack();
  renderFormMessage();
  renderStatus();
}

/** The spec of the current step, checked by the same validation the servers apply. */
function buildSpec() {
  const command = state.command;
  const form = stepForm(command, state.values[command]);
  const inputs = {};
  const files = {};
  for (const input of form.inputs) {
    const value = state.shown.inputs[input.name];
    if (value === null || value === undefined || value === '') continue;
    if (value.part) {
      if (!state.uploads[input.name]) throw new Error(`Choose an MRC file for ${input.label.toLowerCase()}`);
      files[input.name] = state.uploads[input.name];
    }
    inputs[input.name] = value;
  }
  const options = {};
  for (const option of [...form.required, ...form.settings]) {
    const value = state.values[command].options[option.name];
    if (value !== undefined) options[option.name] = value;
  }
  if (options.classes && !classesFor(state.values.select, state.shown.file)) throw new Error('Choose the classes again: they do not belong to the particle file shown');
  const spec = { tool: 'relion', command, project: state.project.id, inputs, options };
  if (state.values[command].profile) spec.profile = state.values[command].profile;
  validateRelionSpec(spec, { parts: Object.keys(files) });
  return { spec, files };
}

$('runButton').addEventListener('click', async () => {
  // A second click while the spec or an MRC part uploads would submit another cluster job.
  if (state.submitting || state.following || state.jobStateUnknown || unfollowedActiveJob()) return;
  let request;
  try {
    request = buildSpec();
  } catch (error) {
    const message = `Check the step: ${error.message}`;
    updateState({
      notice: { message, level: 'error' },
      formMessage: stepMessage(error.message, 'validation'),
    });
    log.log(message, 'error');
    return;
  }
  const command = state.command;
  const label = stepLabel(command);
  // Only this submission clears its own guard: an earlier step's handler can
  // still be finishing its project refresh after this one starts.
  const submission = { message: `Submitting ${label}…`, cancellable: false };
  const runSelection = {};
  const client = state.client;
  exampleControl.cancel();
  updateState({ submitting: submission, runSelection, exampleActivity: null, formMessage: null });
  const current = currentContext({ keys: ['client', 'projectSelection', 'runSelection'] });
  let accepted = false;
  try {
    const receipt = await client.submit(request.spec, request.files);
    if (!current() || state.submitting !== submission) return;
    accepted = true;
    log.log(`Submitted ${label}: ${JSON.stringify(request.spec)}`);
    const following = follow(receipt.id, label, runSelection);
    await Promise.all([refreshProject(), following]);
  } catch (error) {
    if (!current()) return;
    if (accepted) {
      status(`Project refresh failed: ${error.message}`, 'error');
      return;
    }
    // Confirm typed text before recording the refusal so blurring does not clear it.
    confirmTyping();
    if (error instanceof ComputeError) {
      const message = `${label} was not accepted: ${error.message}`;
      updateState({
        ...(state.submitting === submission && { submitting: null }),
        notice: { message, level: 'error', success: false },
        ...(state.command === command && { formMessage: stepMessage(error.message, 'refusal', command) }),
      });
      log.log(message, 'error');
      return;
    }
    const noticeMessage = `${label}: no answer arrived. Check the job list before running again.`;
    submission.message = `${label}: no answer arrived; checking the job list…`;
    updateState({
      notice: { message: noticeMessage, level: 'error', success: false },
      ...(state.command === command && { formMessage: stepMessage('No answer arrived. Check the job list before running this step again.', 'refusal', command) }),
    });
    log.log(`${label}: no answer arrived (${error.message}). Check the job list before running again.`, 'error');
    void refreshProject().catch(() => false);
    let refreshed = false;
    while (current()) {
      const pending = latestRefresh;
      refreshed = await pending.catch(() => false);
      if (!current()) return;
      if (latestRefresh === pending) break;
    }
    if (!current()) return;
    if (refreshed) {
      if (state.submitting === submission) updateState({ submitting: null }, { preserveNotice: true });
      followActiveJob();
    } else {
      const outdatedNotice = `${label}: no answer arrived; the job list may be outdated. Reconnect first.`;
      updateState({
        ...(state.submitting === submission && { submitting: null }),
        notice: { message: outdatedNotice, level: 'error', success: false },
        ...(state.command === command && { formMessage: stepMessage('No answer arrived and the job list may be outdated. Reconnect before running again.', 'refusal', command) }),
      });
      log.log(outdatedNotice, 'error');
    }
  } finally {
    if (state.submitting === submission) updateState({ submitting: null }, { preserveNotice: true });
    syncControls();
  }
});

// 9. Following a job: the footer is the only live status.
function queuedText(label, event, job) {
  if (job?.scheduler?.state) return `${label}: ${job.message || `Slurm ${job.scheduler.state}`}`;
  return event.position > 0 ? `${label}: queued behind ${event.position}` : `${label}: queued`;
}

async function follow(id, label, runSelection = {}) {
  const client = state.client;
  const controller = new AbortController();
  const following = { id, controller, message: `${label}: queued`, cancellable: true, confirmedCancelling: false };
  updateState({ following, submitting: null, runSelection, exampleActivity: null, jobStateUnknown: false });
  const current = currentContext({ keys: ['client', 'projectSelection', 'runSelection'] });
  const watching = () => current() && state.following === following && !controller.signal.aborted;
  const selected = currentContext({ keys: ['jobSelection'] });
  exampleControl.cancel();
  syncControls();
  let skipRefresh = false;
  let permanentError = null;
  try {
    const done = await client.watch(id, {
      onStatus: event => {
        if (!watching()) return;
        if (event.status === 'cancelling') {
          following.cancellable = false;
          following.confirmedCancelling = true;
          following.message = `${label}: cancelling…`;
        } else if (event.status === 'queued') following.message = queuedText(label, event);
        else if (event.status === 'running') following.message = `${label}: running`;
        updateState({}, { preserveNotice: true });
      },
      onProgress: event => {
        if (!watching()) return;
        following.fraction = event.fraction;
        if (following.cancellable) following.message = progressText(label, event.stage);
        updateState({}, { preserveNotice: true });
      },
      onLog: event => { if (watching()) log.log(event.line, event.level); },
    }, { signal: controller.signal });
    if (!watching()) return;
    // Before the notice: the refresh below confirms typed text, which clears notices as any edit does.
    confirmTyping();
    state.jobs.set(id, done);
    state.ended.add(id);
    updateState({ following: null, notice: { message: `${label} finished${done.simulated ? ' (simulated)' : ''}`, success: true } });
    log.log(`${label} finished in ${done.directory}`, 'success');
  } catch (error) {
    if (!watching()) return;
    confirmTyping();
    if (error instanceof ComputeError && error.job) {
      state.jobs.set(id, error.job);
      state.ended.add(id);
      const cancelled = error.code === 'cancelled';
      updateState({ following: null, notice: { message: cancelled ? `${label} cancelled` : `${label} failed: ${error.message}`, success: false, level: cancelled ? 'warning' : 'error' } });
      log.log(cancelled ? `${label} cancelled` : `${label} failed: ${error.message}`, cancelled ? 'warning' : 'error');
    } else if (error instanceof ComputeError && error.status === 401) {
      skipRefresh = true;
      const pairingMessage = 'Server pairing is no longer valid. Pair again to continue.';
      updateState({ following: null, jobStateUnknown: true, notice: { message: pairingMessage, success: false, level: 'error' } });
      log.log(`Pairing is no longer valid while following ${label} (${error.message}). Pair again to reconnect.`, 'error');
    } else if (isTransientError(error)) {
      skipRefresh = true;
      const lostMessage = 'Lost contact with server; job may still be running. Reconnect or reopen the project.';
      updateState({ following: null, jobStateUnknown: true, notice: { message: lostMessage, success: false, level: 'error' } });
      log.log(`Lost contact while following ${label} (${error.message}). The job may still be running; reconnect or reopen the project to check its status.`, 'error');
    } else {
      permanentError = error;
      state.unfollowed.add(id);
      updateState({ following: null, jobStateUnknown: true }, { preserveNotice: true });
    }
  } finally {
    if (state.following === following) updateState({ following: null }, { preserveNotice: true });
    syncControls();
  }
  if (!current() || !state.project || skipRefresh) return;
  const recordPermanentError = () => {
    if (!permanentError) return;
    if (!state.jobs.has(id)) {
      updateState({ notice: { message: `${label} was removed on the server`, success: false, level: 'warning' } });
      log.log(`${label} is no longer on the server (${permanentError.message}).`, 'warning');
    } else {
      updateState({ notice: { message: `${label}: ${permanentError.message}`, success: false, level: 'error' } });
      log.log(`Stopped following ${label}: ${permanentError.message}`, 'error');
    }
  };
  const refreshed = await refreshProject({ beforeFollow: recordPermanentError }).catch(error => {
    if (current()) {
      if (permanentError) log.log(`Stopped following ${label}: ${permanentError.message}`, 'error');
      status(`Project refresh failed: ${error.message}`, 'error');
    }
    return false;
  });
  if (!current() || !selected() || !refreshed || !state.jobs.has(id)) return;
  selectJob(id, { show: state.jobs.get(id)?.status === 'succeeded' });
}

$('cancelButton').addEventListener('click', async () => {
  const running = state.following;
  if (!running) return;
  const current = currentContext({ keys: ['client', 'projectSelection', 'runSelection', 'following'], channel: 'cancel' });
  running.cancellable = false;
  running.message = 'Cancelling…';
  updateState({}, { preserveNotice: true });
  try {
    const job = await state.client.cancel(running.id);
    if (current() && job?.status === 'cancelling') running.confirmedCancelling = true;
  } catch (error) {
    if (!current() || running.confirmedCancelling) return;
    const message = error?.name === 'TimeoutError'
      ? 'Server did not confirm cancellation'
      : `Cancel failed: ${error.message}`;
    running.message = message;
    running.cancellable = true;
    updateState({}, { preserveNotice: true });
    log.log(`${message} (${error.message})`, 'warning');
  }
});

async function openLocalMrc(file, footerCurrent = currentContext({ keys: ['noticeSelection'] })) {
  const current = currentView(() => true);
  try {
    const mrc = readMrc(await file.arrayBuffer(), file.name);
    if (!current()) return;
    if (mrc.stack) showStack(mrc, file.name);
    else await showMrc(mrc, file.name, current);
    if (!current()) return;
    const feedback = localMrcFeedback({
      name: file.name,
      mrc,
      connected: Boolean(state.client),
      busy: Boolean(state.following || state.submitting),
      stale: !footerCurrent(),
    });
    if (feedback.target === 'status') status(feedback.message, feedback.level);
    else log.log(feedback.message, feedback.level);
  } catch (error) {
    if (!current()) return;
    const feedback = localMrcFeedback({
      name: file.name,
      error,
      connected: Boolean(state.client),
      busy: Boolean(state.following || state.submitting),
      stale: !footerCurrent(),
    });
    if (feedback.target === 'status') status(feedback.message, feedback.level);
    else log.log(feedback.message, feedback.level);
  }
}

// 10. Uploaded MRC inputs: their pickers, and a page drop onto the gain picker.
for (const [name, picker] of Object.entries(PICKERS)) {
  const input = $(picker).querySelector('input');
  input.addEventListener('change', () => {
    const file = pickMrcFile(input.files);
    input.value = '';
    if (!file) return;
    state.uploads[name] = file;
    const owner = name === 'gain' ? 'motioncorr' : state.command;
    if (state.values[owner]?.inputs) state.values[owner].inputs[name] = { part: name };
    settingsChanged({ command: name === 'gain' ? 'motioncorr' : state.command, formMessage: null });
    renderForm();
    void openLocalMrc(file, currentContext({ keys: ['noticeSelection'] }));
  });
}

// 11. The RELION tutorial: settings here, movies already on the server.
const exampleControl = createExampleSelector({
  examples,
  fileActions: false,
  scope: $('controls'),
  onLoad: async (example, { fetchFiles, assertCurrent, setMessage, signal }) => {
    const files = await fetchFiles();
    signal?.throwIfAborted();
    assertCurrent();
    if (example.files.some(entry => entry.role === 'map' || entry.role === 'micrograph' || entry.role === 'fsc' || entry.role === 'classes')) {
      const current = currentView(() => !signal?.aborted);
      const byName = new Map(files.map(file => [file.name, file]));
      const pick = role => {
        const spec = example.files.find(entry => entry.role === role);
        return spec ? byName.get(spec.name) : null;
      };
      const fscFile = pick('fsc');
      const classesFile = pick('classes');
      const mapFile = pick('map') || pick('micrograph');
      // Parse all preview assets before mutating any viewer panel so partial errors or
      // cancellations never leave stale FSC/classes behind.
      const parsedFsc = fscFile ? postprocessFsc(await fscFile.text()) : null;
      signal?.throwIfAborted();
      assertCurrent();
      const parsedClasses = classesFile ? readMrc(await classesFile.arrayBuffer(), classesFile.name) : null;
      signal?.throwIfAborted();
      assertCurrent();
      const parsedMap = mapFile ? readMrc(await mapFile.arrayBuffer(), mapFile.name) : null;
      signal?.throwIfAborted();
      assertCurrent();
      if (!current()) return;
      if (parsedMap) {
        await showMrc(parsedMap, mapFile.name, current);
        signal?.throwIfAborted();
        assertCurrent();
        if (!current()) return;
      }
      if (parsedFsc) showFsc(parsedFsc, fscFile.name);
      if (parsedClasses) showStack(parsedClasses, classesFile.name);
      if (parsedMap) setView('image');
      signal?.throwIfAborted();
      assertCurrent();
      setMessage('', { inline: false });
      updateState({ exampleActivity: null });
      return;
    }
    const [checksums] = files;
    const parsedChecksums = parseChecksums(await checksums.text());
    const movies = exampleMovies(parsedChecksums);
    const preview = tutorialPreviewData(parsedChecksums);
    assertCurrent();
    const client = state.client;
    let checkedClient = null;
    if (client && state.info.dataRoots?.some(root => root.id === EXAMPLE_ROOT)) {
      const listing = await client.entries(EXAMPLE_ROOT, EXAMPLE_SETTINGS.import.inputs.movies.path).catch(() => ({ entries: [] }));
      assertCurrent();
      if (client === state.client) {
        const present = new Set(listing.entries.map(entry => entry.name));
        const missing = movies.filter(name => !present.has(name));
        if (missing.length) throw new Error(`Server lacks ${missing.length} tutorial movies. Run neurodesk-compute fetch-example relion-tutorial`);
        checkedClient = client;
      }
    }
    // Like any edit, text still being typed supersedes the tutorial.
    confirmTyping();
    assertCurrent();
    for (const [command, settings] of Object.entries(EXAMPLE_SETTINGS)) {
      Object.assign(state.values[command].inputs, structuredClone(settings.inputs ?? {}));
      Object.assign(state.values[command].options, structuredClone(settings.options ?? {}));
    }
    updateState({ command: 'import', tutorial: { movies, client: checkedClient, preview }, exampleActivity: null, formMessage: null });
    renderTutorialPreview(preview);
    if (!state.client && !state.views.image) setView('image');
    renderForm();
    // Completion only signals a state change; the footer derives its own help.
    setMessage('', { inline: false });
  },
});
exampleControl.addEventListener('nd-example-status', ({ detail }) => {
  updateState({ exampleActivity: detail.state === 'loading' || detail.error
    ? { message: detail.message, level: detail.error ? 'error' : 'info' } : null });
});
$('exampleControl').append(exampleControl);

// 12. Automation: open an MRC map or image in the viewer.
const automation = registerAppAutomation({
  app: APP.id,
  operations: {
    'open-map': async ({ inputs, signal }) => {
      const current = currentView(() => !signal.aborted);
      const [file] = inputs.map;
      const mrc = readMrc(await file.arrayBuffer(), file.name);
      // Attaching registers the viewer, which a run must have even when it shows a stack as a grid.
      await viewerReady();
      signal.throwIfAborted();
      if (!current()) throw new DOMException('A newer view superseded this map', 'AbortError');
      if (mrc.stack) showStack(mrc, file.name);
      else await showMrc(mrc, file.name, current);
      if (!current()) throw new DOMException('A newer view superseded this map', 'AbortError');
      return { artifacts: [], summary: { nx: mrc.nx, ny: mrc.ny, nz: mrc.nz, angpix: mrc.angpix, stack: mrc.stack } };
    },
  },
});

renderForm();
renderJobs();
window.addEventListener('pagehide', () => {
  pageActive = false;
  exampleControl.destroy();
  state.following?.controller.abort();
});

export default Object.freeze({ workspace, toolbar, log, info, results, connection });
