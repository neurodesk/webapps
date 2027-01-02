import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './style.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  ProgressManager,
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
} from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { APP } from './config.ts';
import examples from '../examples.json';
import { parseDicomBuffer } from './validator/dicom-parser.ts';
import { getDicomSpec } from './validator/spec-loader.ts';
import {
  buildValidationReport,
  formatFindingsCsv,
  formatReportJson,
  validateDicomBuffer,
} from './validator/iod-validator.ts';
import { renderDicomPreview } from './validator/pixel-preview.ts';
import type {
  FileValidationResult,
  ParsedDicomFile,
  ValidationFinding,
  ValidationOptions,
  ValidationReport,
} from './validator/types.ts';

interface LoadedFileEntry {
  id: string;
  file: File;
  path: string;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const spec = getDicomSpec();

// 1. Shared shell chrome
const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: `DICOM PS3.3 / PS3.4 / PS3.6 IOD conformance (${spec.meta.edition})`,
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

// 2. Viewer toolbar & collapsed technical log
type ViewId = 'report' | 'modules' | 'preview';
let activeView: ViewId = 'report';

const toolbar = createViewerToolbar({
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    { id: 'report', label: 'Compliance report', active: true, onClick: () => showView('report') },
    { id: 'modules', label: 'Modules & IOD', hidden: true, onClick: () => showView('modules') },
    { id: 'preview', label: 'Image preview', hidden: true, onClick: () => showView('preview') },
  ],
});
$('viewer').prepend(toolbar);

const log = createConsole({ id: 'technicalLog', resizable: true });
$('viewer').append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);

// 3. Information dialogs
const info = createInfoDialog();
$('aboutBtn').onclick = () => info.open(`About ${APP.title}`, $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));

// 4. Application state (files stay as lightweight handles; buffers are never kept across a batch)
let loadedFiles: LoadedFileEntry[] = [];
let currentReport: ValidationReport | null = null;
let lastOptions: Required<ValidationOptions> = {
  forceRead: false,
  suppressVrWarnings: false,
  checkAdvisories: true,
};
let lastJsonFile: File | null = null;
let lastCsvFile: File | null = null;
let selectedFileId = '';
let activeController: AbortController | null = null;
let generation = 0;
let previewToken = 0;
let previewCache: { fileId: string; buffer: ArrayBuffer; parsed: ParsedDicomFile } | null = null;

const results = createResultList({
  element: $('resultList'),
  onView: () => showView('report'),
  onDownload: (_stage, result) => {
    if (result?.file) downloadFile(result.file);
  },
});

function setStatus(message: string, error = false): void {
  progress.setText(message);
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fileDisplayPath(file: File): string {
  const f = file as File & { webkitRelativePath?: string; _webkitRelativePath?: string };
  const rel = f.webkitRelativePath || f._webkitRelativePath || '';
  return rel.length > 0 ? rel : file.name;
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function clearElement(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function createStatCard(label: string, value: string): HTMLElement {
  const card = document.createElement('div');
  card.className = 'nd-stat-card';
  const lbl = document.createElement('span');
  lbl.className = 'nd-stat-label';
  lbl.textContent = label;
  const val = document.createElement('span');
  val.className = 'nd-stat-value';
  val.textContent = value;
  card.append(lbl, val);
  return card;
}

function createStatusBadge(text: string, tone: 'pass' | 'fail' | 'warning' | 'neutral'): HTMLElement {
  const badge = document.createElement('span');
  badge.className = tone === 'neutral' ? 'dicompare-status' : `dicompare-status dicompare-status-${tone}`;
  badge.textContent = text;
  return badge;
}

function setTabsVisible(visible: boolean): void {
  const tabs = toolbar.querySelectorAll<HTMLButtonElement>('.nd-view-tab');
  for (const tab of tabs) {
    if (tab.dataset.view === 'modules' || tab.dataset.view === 'preview') {
      tab.hidden = !visible;
    }
  }
}

function showView(id: ViewId): void {
  activeView = id;
  previewToken += 1;
  if (typeof toolbar.setActive === 'function') {
    toolbar.setActive(id);
  }
  const hasReport = currentReport !== null;
  $('complianceReport').hidden = !hasReport || id !== 'report';
  $('modulesReport').hidden = !hasReport || id !== 'modules';
  $('gl1').hidden = !hasReport || id !== 'preview';
  $('emptyState').hidden = hasReport || loadedFiles.length > 0;
  if (!hasReport) {
    $('viewerNotice').hidden = true;
    $('frameControls').hidden = true;
    return;
  }
  if (id === 'preview') {
    void updatePreview(0);
  } else {
    $('viewerNotice').hidden = true;
    $('frameControls').hidden = true;
  }
}

function getSelectedOptions(): Required<ValidationOptions> {
  return {
    suppressVrWarnings: $<HTMLInputElement>('suppressVrWarnings').checked,
    forceRead: $<HTMLInputElement>('forceRead').checked,
    checkAdvisories: $<HTMLInputElement>('checkAdvisories').checked,
  };
}

function resetResults(): void {
  currentReport = null;
  lastJsonFile = null;
  lastCsvFile = null;
  selectedFileId = '';
  previewCache = null;
  previewToken += 1;
  results.render();
  $<HTMLDetailsElement>('outputSection').open = false;
  $<HTMLDetailsElement>('seriesSection').open = false;
  clearElement($('seriesList'));
  clearElement($('summaryCards'));
  clearElement($('findingsBody'));
  clearElement($('iodSummaryCards'));
  clearElement($('modulesBody'));
  $('imageLabel').textContent = '';
  $('location').textContent = '';
  setTabsVisible(false);
  $('complianceReport').hidden = true;
  $('modulesReport').hidden = true;
  $('gl1').hidden = true;
  $('viewerNotice').hidden = true;
  $('frameControls').hidden = true;
}

function syncBusyState(busy: boolean): void {
  $<HTMLInputElement>('dicomInput').disabled = busy;
  exampleControl.setDisabled(busy);
  $<HTMLButtonElement>('runButton').disabled = busy || loadedFiles.length === 0;
}

async function loadFiles(filesPromise: Promise<File[]>, signal?: AbortSignal): Promise<void> {
  if (activeController) {
    throw new Error('Another operation is still running. Wait or cancel, then retry.');
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', onAbort, { once: true });
  activeController = controller;
  const myGen = ++generation;

  syncBusyState(true);
  progress.begin('Loading DICOM files…');
  setStatus('Loading DICOM files…');

  try {
    const incoming = await filesPromise;
    controller.signal.throwIfAborted();
    const usable = incoming.filter((file) => file && file.size > 0);
    const skippedEmpty = incoming.length - usable.length;
    if (usable.length === 0) {
      throw new Error('Choose one or more nonempty DICOM files or a folder.');
    }

    const totalBytes = usable.reduce((sum, f) => sum + f.size, 0);
    const seenPaths = new Map<string, number>();
    loadedFiles = usable.map((file, idx) => {
      const basePath = fileDisplayPath(file);
      const dupCount = seenPaths.get(basePath) ?? 0;
      seenPaths.set(basePath, dupCount + 1);
      const displayPath = dupCount > 0 ? `${basePath} (#${dupCount + 1})` : basePath;
      return {
        id: `${idx}:${displayPath}`,
        file,
        path: displayPath,
      };
    });

    resetResults();
    const skippedNote = skippedEmpty > 0 ? ` · ${skippedEmpty} empty file${skippedEmpty === 1 ? '' : 's'} skipped` : '';
    $('fileInfo').hidden = false;
    $('fileInfo').textContent = `${usable.length} file${usable.length === 1 ? '' : 's'} (${formatBytes(totalBytes)})${skippedNote}`;
    $('dropZone').classList.add('has-files');
    $('emptyState').hidden = false;
    $('emptyState').textContent = `${usable.length} DICOM file${usable.length === 1 ? '' : 's'} ready. Click Validate DICOM files to inspect conformance.`;
    progress.reset('Ready');
    setStatus(`Loaded ${usable.length} file${usable.length === 1 ? '' : 's'} (${formatBytes(totalBytes)})${skippedNote}`);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (activeController === controller) activeController = null;
    if (myGen === generation) {
      syncBusyState(false);
    }
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

function populateReportControls(report: ValidationReport): void {
  const fileFilter = $<HTMLSelectElement>('fileFilter');
  const moduleFilter = $<HTMLSelectElement>('moduleFilter');
  const moduleFileSelect = $<HTMLSelectElement>('moduleFileSelect');

  clearElement(fileFilter);
  const allFilesOpt = document.createElement('option');
  allFilesOpt.value = '';
  allFilesOpt.textContent = `All files (${report.files.length})`;
  fileFilter.append(allFilesOpt);

  clearElement(moduleFileSelect);
  const modulesSet = new Set<string>();

  for (const f of report.files) {
    const opt = document.createElement('option');
    opt.value = f.fileId;
    const statusTag = f.status === 'InvalidFile' ? 'invalid' : `${f.errors} err${f.warnings ? `, ${f.warnings} warn` : ''}`;
    opt.textContent = `${f.filePath} (${statusTag})`;
    fileFilter.append(opt);

    const modOpt = document.createElement('option');
    modOpt.value = f.fileId;
    modOpt.textContent = `${f.filePath} — ${f.iodTitle}`;
    moduleFileSelect.append(modOpt);

    for (const finding of f.findings) {
      if (finding.moduleName) modulesSet.add(finding.moduleName);
    }
  }

  clearElement(moduleFilter);
  const allModOpt = document.createElement('option');
  allModOpt.value = '';
  allModOpt.textContent = 'All modules';
  moduleFilter.append(allModOpt);
  for (const modName of [...modulesSet].sort()) {
    const opt = document.createElement('option');
    opt.value = modName;
    opt.textContent = modName;
    moduleFilter.append(opt);
  }

  if (selectedFileId && report.files.some((f) => f.fileId === selectedFileId)) {
    fileFilter.value = selectedFileId;
    moduleFileSelect.value = selectedFileId;
  } else if (report.files.length > 0) {
    selectedFileId = report.files[0].fileId;
    fileFilter.value = '';
    moduleFileSelect.value = selectedFileId;
  }
}

function renderSummaryCards(report: ValidationReport): void {
  const container = $('summaryCards');
  clearElement(container);
  const s = report.summary;
  container.append(
    createStatCard('Files validated', String(s.totalFiles)),
    createStatCard('Passed / Failed', `${s.passedFiles} / ${s.failedFiles + s.invalidFiles}`),
    createStatCard('IOD errors', String(s.totalErrors)),
    createStatCard('Advisories', String(s.totalWarnings)),
    createStatCard('Series', String(s.seriesCount)),
    createStatCard('DICOM standard', report.edition),
  );
  const iodText = s.uniqueIods.length > 0 ? s.uniqueIods.join(', ') : 'No valid IOD identified';
  const invalidNote = s.invalidFiles > 0 ? ` ${s.invalidFiles} file${s.invalidFiles === 1 ? '' : 's'} could not be read as DICOM.` : '';
  $('reportSummaryNote').textContent = `Detected IODs: ${iodText}.${invalidNote} Strict IOD rules match pydicom/dicom-validator ${spec.meta.generator.replace('dicom-validator ', '')}.`;
}

function syncSeriesSelectionState(): void {
  const activeFilter = $<HTMLSelectElement>('fileFilter').value;
  const buttons = $('seriesList').querySelectorAll<HTMLButtonElement>('.dv-series-item');
  for (const btn of buttons) {
    btn.setAttribute('aria-pressed', String(btn.dataset.fileId === activeFilter));
  }
}

function renderSeriesSidebar(report: ValidationReport): void {
  const list = $('seriesList');
  clearElement(list);
  const byId = new Map(report.files.map((f) => [f.fileId, f]));

  for (const group of report.series) {
    for (const fileId of group.fileIds) {
      const file = byId.get(fileId);
      if (!file) continue;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nd-btn nd-btn-secondary nd-btn-sm dv-series-item';
      btn.dataset.fileId = file.fileId;
      btn.setAttribute('aria-pressed', String($<HTMLSelectElement>('fileFilter').value === file.fileId));

      const label = document.createElement('span');
      label.className = 'dv-series-label';
      const modPrefix = file.metadata.modality ? `${file.metadata.modality} · ` : '';
      label.textContent = `${modPrefix}${file.filePath}`;
      label.title = `${file.filePath} — ${file.iodTitle}`;

      const badgeText =
        file.status === 'InvalidFile'
          ? 'Invalid'
          : file.errors === 0
            ? 'Pass'
            : `${file.errors} err`;
      const tone =
        file.status === 'InvalidFile' || file.errors > 0
          ? 'fail'
          : file.warnings > 0
            ? 'warning'
            : 'pass';

      btn.append(label, createStatusBadge(badgeText, tone));
      btn.addEventListener('click', () => {
        selectedFileId = file.fileId;
        const fileFilter = $<HTMLSelectElement>('fileFilter');
        fileFilter.value = fileFilter.value === file.fileId ? '' : file.fileId;
        $<HTMLSelectElement>('moduleFileSelect').value = file.fileId;
        renderFindingsTable();
        renderModulesView();
        // Update aria-pressed in place so keyboard focus stays on this button (M7).
        syncSeriesSelectionState();
        if (activeView === 'preview') {
          void updatePreview(0);
        }
      });
      list.append(btn);
    }
  }
}

function renderFindingsTable(): void {
  const report = currentReport;
  const tbody = $('findingsBody');
  clearElement(tbody);
  if (!report) return;

  const fileVal = $<HTMLSelectElement>('fileFilter').value;
  const sevVal = $<HTMLSelectElement>('severityFilter').value;
  const modVal = $<HTMLSelectElement>('moduleFilter').value;
  const query = $<HTMLInputElement>('findingSearch').value.trim().toLowerCase();

  const matching: ValidationFinding[] = [];
  for (const file of report.files) {
    if (fileVal && file.fileId !== fileVal) continue;
    for (const f of file.findings) {
      if (sevVal !== 'all' && f.severity !== sevVal) continue;
      if (modVal && f.moduleName !== modVal) continue;
      if (query) {
        const hay = `${f.filePath} ${f.iodTitle} ${f.moduleName} ${f.sectionRef} ${f.tagPath} ${f.tagName} ${f.message} ${f.expected} ${f.actual}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      matching.push(f);
    }
  }

  if (matching.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    const allConforming =
      report.summary.passedFiles === report.summary.totalFiles &&
      report.summary.totalFiles > 0 &&
      report.summary.totalErrors === 0 &&
      report.summary.totalWarnings === 0;
    td.textContent = allConforming
      ? 'All validated DICOM files conform to their IOD definitions with zero findings.'
      : 'No findings match the current filters.';
    tr.append(td);
    tbody.append(tr);
    return;
  }

  const maxRows = 1500;
  const shown = matching.slice(0, maxRows);
  for (const f of shown) {
    const tr = document.createElement('tr');
    if (f.severity === 'error') tr.dataset.flag = 'error';

    const tdFile = document.createElement('td');
    tdFile.textContent = f.filePath;

    const tdSev = document.createElement('td');
    tdSev.append(createStatusBadge(f.severity === 'error' ? 'Error' : 'Warning', f.severity === 'error' ? 'fail' : 'warning'));

    const tdMod = document.createElement('td');
    tdMod.textContent = f.sectionRef ? `${f.moduleName} (${f.sectionRef})` : f.moduleName;

    const tdTag = document.createElement('td');
    tdTag.textContent = `${f.tagPath} ${f.tagName}`;

    const tdType = document.createElement('td');
    tdType.textContent = f.tagType === 'Undefined' ? '—' : f.tagType;

    const tdMsg = document.createElement('td');
    tdMsg.textContent = f.message;

    const tdDiff = document.createElement('td');
    tdDiff.textContent = f.expected || f.actual ? `Expected: ${f.expected || '—'} · Actual: ${f.actual || '—'}` : '—';

    tr.append(tdFile, tdSev, tdMod, tdTag, tdType, tdMsg, tdDiff);
    tbody.append(tr);
  }

  if (matching.length > maxRows) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.textContent = `Showing first ${maxRows} of ${matching.length} matching findings. Download JSON or CSV for the complete report.`;
    tr.append(td);
    tbody.append(tr);
  }
}

function renderModulesView(): void {
  const report = currentReport;
  const cards = $('iodSummaryCards');
  const tbody = $('modulesBody');
  clearElement(cards);
  clearElement(tbody);
  if (!report || report.files.length === 0) return;

  const chosenId = $<HTMLSelectElement>('moduleFileSelect').value || report.files[0].fileId;
  const fileRes: FileValidationResult =
    report.files.find((f) => f.fileId === chosenId) ?? report.files[0];

  const meta = fileRes.metadata;
  const dims =
    meta.rows && meta.columns
      ? `${meta.columns}×${meta.rows}${meta.numberOfFrames > 1 ? `×${meta.numberOfFrames}` : ''}`
      : 'No pixel grid';

  cards.append(
    createStatCard('IOD', fileRes.iodTitle),
    createStatCard('SOP Class UID', fileRes.sopClassUid || 'Missing'),
    createStatCard('Modality', meta.modality || '—'),
    createStatCard('Dimensions', dims),
    createStatCard('Tags (Private)', `${meta.totalTagCount} (${meta.privateTagCount})`),
    createStatCard('IOD Errors', String(fileRes.errors)),
  );

  $('iodMetaNote').textContent = meta.transferSyntaxUid
    ? `Transfer Syntax: ${meta.transferSyntaxUid}${meta.transferSyntaxName ? ` (${meta.transferSyntaxName})` : ''} · Photometric: ${meta.photometricInterpretation || '—'}`
    : `Status: ${fileRes.status}`;

  if (fileRes.modules.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.textContent = 'No IOD module breakdown available for this file.';
    tr.append(td);
    tbody.append(tr);
    return;
  }

  for (const mod of fileRes.modules) {
    const tr = document.createElement('tr');
    if (mod.errorCount > 0) tr.dataset.flag = 'error';

    const tdName = document.createElement('td');
    tdName.textContent = mod.isFunctionalGroup ? `${mod.name} (Functional Group)` : mod.name;

    const tdRef = document.createElement('td');
    tdRef.textContent = mod.sectionRef;

    const tdUse = document.createElement('td');
    tdUse.textContent = mod.usage;

    const tdStatus = document.createElement('td');
    const statusLabel =
      mod.status === 'error'
        ? 'Errors'
        : mod.status === 'present'
          ? 'Present'
          : mod.status === 'not-allowed'
            ? 'Not allowed'
            : 'Optional absent';
    const tone = mod.status === 'error' ? 'fail' : mod.status === 'present' ? 'pass' : 'neutral';
    tdStatus.append(createStatusBadge(statusLabel, tone));

    const tdCount = document.createElement('td');
    tdCount.className = 'nd-numeric';
    tdCount.textContent = String(mod.errorCount);

    tr.append(tdName, tdRef, tdUse, tdStatus, tdCount);
    tbody.append(tr);
  }
}

async function updatePreview(frameIndex: number): Promise<void> {
  const token = ++previewToken;
  const report = currentReport;
  const canvas = $<HTMLCanvasElement>('gl1');
  const notice = $('viewerNotice');
  const frameControls = $('frameControls');

  if (!report || loadedFiles.length === 0 || activeView !== 'preview') {
    notice.hidden = true;
    frameControls.hidden = true;
    return;
  }

  const chosenId = $<HTMLSelectElement>('moduleFileSelect').value || selectedFileId || loadedFiles[0].id;
  const entry = loadedFiles.find((f) => f.id === chosenId) ?? loadedFiles[0];
  if (!entry) {
    canvas.hidden = true;
    frameControls.hidden = true;
    notice.hidden = false;
    notice.textContent = 'Preview unavailable: file not found.';
    return;
  }

  // Re-read and parse only the single previewed file on demand to keep batch memory bounded (M6).
  let buffer: ArrayBuffer;
  let parsed: ParsedDicomFile;
  if (previewCache && previewCache.fileId === entry.id) {
    buffer = previewCache.buffer;
    parsed = previewCache.parsed;
  } else {
    try {
      buffer = await entry.file.arrayBuffer();
      if (token !== previewToken || activeView !== 'preview') return;
      parsed = await parseDicomBuffer(buffer, spec.dictionary, { forceRead: lastOptions.forceRead });
      if (token !== previewToken || activeView !== 'preview') return;
      previewCache = { fileId: entry.id, buffer, parsed };
    } catch {
      if (token !== previewToken || activeView !== 'preview') return;
      canvas.hidden = true;
      frameControls.hidden = true;
      notice.hidden = false;
      notice.textContent = 'Preview unavailable: file could not be parsed as DICOM.';
      $('imageLabel').textContent = entry.path;
      $('location').textContent = '';
      return;
    }
  }

  const outcome = await renderDicomPreview(
    canvas,
    buffer,
    parsed,
    frameIndex,
    () => token === previewToken && activeView === 'preview',
  );
  // Re-check race token and activeView after async bitmap decode (M4).
  if (token !== previewToken || activeView !== 'preview') return;

  if (!outcome.rendered) {
    canvas.hidden = true;
    frameControls.hidden = true;
    notice.hidden = false;
    notice.textContent = outcome.reason ?? 'Preview unavailable for this DICOM instance.';
    $('imageLabel').textContent = entry.path;
    $('location').textContent = '';
    return;
  }

  canvas.hidden = false;
  notice.hidden = true;
  $('imageLabel').textContent = entry.path;
  $('location').textContent = `${outcome.width}×${outcome.height} · frame ${outcome.frameIndex + 1}/${outcome.frameCount}`;

  if (outcome.frameCount > 1) {
    const slider = $<HTMLInputElement>('frameSlider');
    slider.max = String(outcome.frameCount - 1);
    slider.value = String(outcome.frameIndex);
    $('frameLabel').textContent = `${outcome.frameIndex + 1} / ${outcome.frameCount}`;
    frameControls.hidden = false;
  } else {
    frameControls.hidden = true;
  }
}

async function runValidation(
  overrideOptions?: ValidationOptions,
  signal?: AbortSignal,
): Promise<{
  artifacts: Array<{ role: string; file: File }>;
  provenance: Record<string, unknown>;
}> {
  if (activeController) {
    throw new Error('Validation is already running. Wait or cancel, then retry.');
  }
  if (loadedFiles.length === 0) {
    throw new Error('Load one or more DICOM files before validating.');
  }

  const options: Required<ValidationOptions> = {
    ...getSelectedOptions(),
    ...(overrideOptions ?? {}),
  };
  lastOptions = options;
  previewCache = null;

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', onAbort, { once: true });
  activeController = controller;
  const myGen = generation;

  syncBusyState(true);
  progress.begin(`Validating ${loadedFiles.length} DICOM file${loadedFiles.length === 1 ? '' : 's'}…`);
  setStatus(`Validating ${loadedFiles.length} DICOM file${loadedFiles.length === 1 ? '' : 's'}…`);

  try {
    const fileResults: FileValidationResult[] = [];
    for (let i = 0; i < loadedFiles.length; i++) {
      controller.signal.throwIfAborted();
      const entry = loadedFiles[i];
      progress.setProgress(i / loadedFiles.length, `Validating ${entry.path} (${i + 1}/${loadedFiles.length})…`);
      const buffer = await entry.file.arrayBuffer();
      controller.signal.throwIfAborted();
      const { result } = await validateDicomBuffer(buffer, entry.file.name, options, entry.path, spec, entry.id);
      fileResults.push(result);
      log.log(
        `${result.filePath}: ${result.iodTitle} (${result.sopClassUid || 'no SOP Class'}) — ${result.status === 'InvalidFile' ? 'Invalid DICOM' : `${result.errors} error${result.errors === 1 ? '' : 's'}, ${result.warnings} warning${result.warnings === 1 ? '' : 's'}`}`,
        'info',
      );
      if (i + 1 < loadedFiles.length) {
        await yieldToUi();
      }
    }

    controller.signal.throwIfAborted();
    if (myGen !== generation) {
      throw new DOMException('A new input replaced this validation run.', 'AbortError');
    }

    const report = buildValidationReport(fileResults, options, spec);
    currentReport = report;

    const jsonText = formatReportJson(report);
    const csvSafeText = formatFindingsCsv(report, { safeFormula: true });
    lastJsonFile = new File([jsonText], 'dicom-validation-report.json', { type: 'application/json' });
    lastCsvFile = new File([csvSafeText], 'dicom-validation-findings.csv', { type: 'text/csv' });

    const csvEntry: { description: string; file: File; handoffFile?: File } = {
      description: 'Validation findings table (CSV)',
      file: lastCsvFile,
    };
    if (typeof results.canOpen === 'function' && results.canOpen('CSV')) {
      const csvRawText = formatFindingsCsv(report, { safeFormula: false });
      csvEntry.handoffFile = new File([csvRawText], 'dicom-validation-findings.csv', { type: 'text/csv' });
    }

    results.render({
      report: { description: 'Conformance report (JSON)', file: lastJsonFile },
      findings: csvEntry,
    });
    results.setActive('report');

    populateReportControls(report);
    renderSummaryCards(report);
    renderFindingsTable();
    renderModulesView();
    renderSeriesSidebar(report);

    setTabsVisible(true);
    $<HTMLDetailsElement>('seriesSection').open = true;
    $<HTMLDetailsElement>('outputSection').open = true;
    showView('report');

    const s = report.summary;
    const invalidPart = s.invalidFiles > 0 ? ` (${s.invalidFiles} invalid)` : '';
    const summaryMsg = `Validated ${s.totalFiles} file${s.totalFiles === 1 ? '' : 's'}${invalidPart}: ${s.totalErrors} error${s.totalErrors === 1 ? '' : 's'}, ${s.totalWarnings} warning${s.totalWarnings === 1 ? '' : 's'}`;
    progress.end(summaryMsg, { success: s.invalidFiles === 0 });
    setStatus(summaryMsg);

    return {
      artifacts: [
        { role: 'validation-report', file: lastJsonFile },
        { role: 'findings', file: lastCsvFile },
      ],
      provenance: {
        edition: report.edition,
        generator: report.generator,
        options: report.options,
        summary: report.summary,
      },
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (activeController === controller) activeController = null;
    if (myGen === generation) {
      syncBusyState(false);
    }
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

// 5. Event bindings
function importFiles(filesPromise: Promise<File[]>): Promise<void> {
  exampleControl.cancel();
  return loadFiles(filesPromise).catch((error: unknown) => {
    const err = error instanceof Error ? error : new Error(String(error));
    const cancelled = err.name === 'AbortError';
    setStatus(cancelled ? 'Loading cancelled' : err.message, !cancelled);
  });
}

$('cancelButton').onclick = () => {
  exampleControl.cancel();
  activeController?.abort();
};

$<HTMLInputElement>('dicomInput').addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (files.length > 0) {
    void importFiles(Promise.resolve(files));
  }
});

bindFileDrop($('dropZone'), importFiles);

const exampleControl = createExampleSelector({
  examples,
  onStatus: setStatus,
  onLoad: async (
    _example: unknown,
    { fetchFiles, assertCurrent, signal }: { fetchFiles: () => Promise<File[]>; assertCurrent: () => void; signal: AbortSignal },
  ) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadFiles(Promise.resolve(files), signal);
    assertCurrent();
  },
});
$('exampleControl').append(exampleControl);

$('runButton').addEventListener('click', () => {
  if (loadedFiles.length === 0 || activeController) return;
  void runValidation().catch((error: unknown) => {
    const err = error instanceof Error ? error : new Error(String(error));
    const cancelled = err.name === 'AbortError';
    progress.end(cancelled ? 'Validation cancelled' : err.message, { success: false });
    setStatus(cancelled ? 'Validation cancelled' : err.message, !cancelled);
  });
});

$('fileFilter').addEventListener('change', () => {
  const val = $<HTMLSelectElement>('fileFilter').value;
  if (val) {
    selectedFileId = val;
    $<HTMLSelectElement>('moduleFileSelect').value = val;
    renderModulesView();
  }
  renderFindingsTable();
  syncSeriesSelectionState();
});

$('severityFilter').addEventListener('change', renderFindingsTable);
$('moduleFilter').addEventListener('change', renderFindingsTable);
$('findingSearch').addEventListener('input', renderFindingsTable);

$('moduleFileSelect').addEventListener('change', () => {
  selectedFileId = $<HTMLSelectElement>('moduleFileSelect').value;
  renderModulesView();
  if (activeView === 'preview') {
    void updatePreview(0);
  }
});

$('frameSlider').addEventListener('input', () => {
  const frame = Number.parseInt($<HTMLInputElement>('frameSlider').value, 10) || 0;
  void updatePreview(frame);
});

$('exportJsonBtn').addEventListener('click', () => {
  if (lastJsonFile) downloadFile(lastJsonFile);
});

$('exportCsvBtn').addEventListener('click', () => {
  if (lastCsvFile) downloadFile(lastCsvFile);
});

// 6. WebMCP automation
registerAppAutomation({
  app: APP.id,
  operations: {
    'validate-dicom': async ({ inputs, parameters, signal }) => {
      const dicomFiles = Array.isArray(inputs.dicom) ? inputs.dicom : [];
      const opts = (parameters ?? {}) as ValidationOptions;
      await loadFiles(Promise.resolve(dicomFiles), signal);
      if (opts.suppressVrWarnings !== undefined) {
        $<HTMLInputElement>('suppressVrWarnings').checked = Boolean(opts.suppressVrWarnings);
      }
      if (opts.forceRead !== undefined) {
        $<HTMLInputElement>('forceRead').checked = Boolean(opts.forceRead);
      }
      if (opts.checkAdvisories !== undefined) {
        $<HTMLInputElement>('checkAdvisories').checked = Boolean(opts.checkAdvisories);
      }
      return runValidation(opts, signal);
    },
  },
});

window.addEventListener('pagehide', () => {
  exampleControl.destroy();
  activeController?.abort();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
