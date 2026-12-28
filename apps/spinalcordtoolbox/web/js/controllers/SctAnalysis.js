import { createFileField, createResultList, renderSidebarSection } from '@neurodesk/webapp-components/ui';
import { createComputeConnection } from '@neurodesk/webapp-components/elements/compute-connection';
import { downloadFile, readNiftiHeader } from '@neurodesk/webapp-components/file-io';
import { getOrientationTransform } from '@neurodesk/webapp-components/volume';
import { createBrowserAnalysisRunner } from '../app/browser-analysis.js';
import { SCT_IMAGE, SCT_VERSION, validateSctSpec } from '../app/analysis-spec.js';

export class SctAnalysis {
    constructor({ before, progress, log, canRun = () => true, createBrowserRunner = createBrowserAnalysisRunner }) {
        this.progress = progress;
        this.log = log;
        this.canRun = canRun;
        this.createBrowserRunner = createBrowserRunner;
        this.generated = {};
        this.uploaded = {};
        this.revision = 0;
        this.job = null;
        this.outputs = {};
        this.analyzed = {};
        const section = renderSidebarSection({ id: 'sctAnalysisSection', title: 'SCT analysis', collapsed: true });
        before.before(section.root);
        this.section = section.root;
        section.content.innerHTML = `
            <div class="nd-field">
                <label for="sctAnalysisCommand">Analysis</label>
                <select id="sctAnalysisCommand">
                    <option value="process_segmentation">Cord morphometry</option>
                    <option value="analyze_lesion">Lesion analysis</option>
                </select>
            </div>
            <div class="nd-field">
                <label for="sctAnalysisExecution">Run on</label>
                <select id="sctAnalysisExecution">
                    <option value="browser">This browser</option>
                    <option value="server">Compute server</option>
                </select>
            </div>
            <p class="nd-hint">Analyze selected masks. No anatomy image is required.</p>
            <div id="sctAnalysisCord" class="nd-field">
                <label for="sctCordSource">Cord mask</label>
                <select id="sctCordSource"><option value="upload">Upload NIfTI mask</option></select>
            </div>
            <div id="sctAnalysisLesion" class="nd-field" hidden>
                <label for="sctLesionSource">Lesion mask</label>
                <select id="sctLesionSource"><option value="upload">Upload NIfTI mask</option></select>
            </div>
            <details id="sctMorphometryOptions" class="nd-sidebar-section">
                <summary class="nd-section-title">Morphometry settings</summary>
                <div class="nd-section-content">
                    <label class="nd-check"><input id="sctPerSlice" type="checkbox"> Per slice</label>
                    <label class="nd-check"><input id="sctAngleCorrection" type="checkbox" checked> Angle correction</label>
                    <div class="nd-field">
                        <label for="sctSlices">Slice indices</label>
                        <input id="sctSlices" type="text" placeholder="All slices" aria-describedby="sctSlicesHelp">
                        <p id="sctSlicesHelp" class="nd-hint">SCT superior-inferior indices, e.g. 2:12,15.</p>
                    </div>
                </div>
            </details>
            <details id="sctComputePanel" class="nd-sidebar-section" open hidden>
                <summary class="nd-section-title">Compute server</summary>
                <div id="sctComputeControl" class="nd-section-content"></div>
            </details>
            <button id="sctRunAnalysis" type="button" class="nd-btn nd-btn-secondary">Run analysis</button>
            <details id="sctPreviousJobs" class="nd-sidebar-section" hidden>
                <summary class="nd-section-title">Previous analysis jobs</summary>
                <div class="nd-section-content">
                    <div class="nd-field"><label for="sctPreviousJob">Job</label><select id="sctPreviousJob"></select></div>
                    <div class="nd-row">
                        <button id="sctRefreshJobs" type="button" class="nd-btn nd-btn-secondary">Refresh</button>
                        <button id="sctResumeJob" type="button" class="nd-btn nd-btn-secondary">Open job</button>
                        <button id="sctDeleteJob" type="button" class="nd-btn nd-btn-secondary">Delete job</button>
                    </div>
                </div>
            </details>`;
        const get = id => section.root.querySelector(`#${id}`);
        this.command = get('sctAnalysisCommand');
        this.execution = get('sctAnalysisExecution');
        this.computePanel = get('sctComputePanel');
        this.execution.onchange = () => { this.invalidate(); this.sync(); void this.refreshJobs(); };
        this.perSlice = get('sctPerSlice');
        this.angleCorrection = get('sctAngleCorrection');
        this.slices = get('sctSlices');
        this.optionsPanel = get('sctMorphometryOptions');
        this.runButton = get('sctRunAnalysis');
        this.sources = {};
        this.fields = {};
        this.rolePanels = {};
        for (const role of ['cord', 'lesion']) {
            const title = role === 'cord' ? 'Cord' : 'Lesion';
            const source = get(`sct${title}Source`);
            const field = createFileField({ id: `sct${title}Mask`, kind: 'dataset', multiple: false, accept: '.nii,.nii.gz', text: `Choose ${role} mask (NIfTI)` });
            source.parentElement.append(field);
            field.onFiles(async files => {
                try {
                    const selected = await files;
                    if (selected.length !== 1) throw new Error('Choose one NIfTI mask');
                    this.uploaded[role] = selected[0];
                    field.setText(selected[0].name);
                    field.setHasFiles(true);
                    this.invalidate();
                } catch (error) { this.progress.end(error.message, { success: false }); }
            });
            source.onchange = () => { this.invalidate(); this.sync(); };
            this.sources[role] = source;
            this.fields[role] = field;
            this.rolePanels[role] = source.parentElement;
        }
        this.connection = createComputeConnection({ id: 'sctComputeConnection', storageKey: 'sct.compute', autodetect: false, tool: 'sct' });
        get('sctComputeControl').append(this.connection);
        this.connection.addEventListener('nd-compute-change', () => { this.sync(); void this.refreshJobs(); });
        this.command.onchange = () => { this.invalidate(); this.updateSources(); };
        for (const input of [this.perSlice, this.angleCorrection, this.slices]) input.onchange = () => this.invalidate();
        this.runButton.onclick = () => void this.run();
        this.previousPanel = get('sctPreviousJobs');
        this.previous = get('sctPreviousJob');
        this.refreshButton = get('sctRefreshJobs');
        this.resumeButton = get('sctResumeJob');
        this.deleteButton = get('sctDeleteJob');
        this.refreshButton.onclick = () => void this.refreshJobs();
        this.resumeButton.onclick = () => void this.run(this.previous.value);
        this.deleteButton.onclick = async () => {
            if (this.busy || !this.previous.value) return;
            if (!window.confirm('Delete this job and its files from the compute server?')) return;
            try {
                await this.connection.client.remove(this.previous.value);
                this.progress.reset('Server job and files deleted');
                await this.refreshJobs();
            } catch (error) { this.progress.end(error.message, { success: false }); }
        };
        const results = renderSidebarSection({ id: 'sctAnalysisResults', title: 'SCT results', collapsed: true });
        section.root.after(results.root);
        this.resultSection = results.root;
        this.resultNote = document.createElement('p');
        this.resultNote.className = 'nd-hint';
        this.results = createResultList({ onDownload: (_stage, result) => downloadFile(result.file) });
        this.table = document.createElement('div');
        this.table.className = 'nd-table-scroll';
        results.content.append(this.resultNote, this.results, this.table);
        this.updateSources();
    }

    get busy() { return Boolean(this.job); }

    setGenerated(results) {
        const replaced = Object.entries(this.analyzed).some(([role, file]) => file === this.generated[role] && results[role] !== file);
        this.generated = results;
        if (replaced) this.invalidate();
        this.updateSources();
    }

    invalidate() {
        this.revision += 1;
        this.outputs = {};
        this.analyzed = {};
        this.results.render();
        this.table.replaceChildren();
        this.resultNote.textContent = '';
        this.resultSection.open = false;
        if (this.job) void this.cancel();
    }

    updateSources() {
        const lesion = this.command.value === 'analyze_lesion';
        for (const role of ['cord', 'lesion']) {
            const select = this.sources[role];
            const previous = select.value;
            const choices = [['upload', 'Upload NIfTI mask']];
            if (role === 'cord' && lesion) choices.unshift(['none', 'None (lesion mask only)']);
            if (this.generated[role]) choices.push(['generated', `Current generated ${role} mask`]);
            select.replaceChildren(...choices.map(([value, label]) => new Option(label, value)));
            if (choices.some(([value]) => value === previous)) select.value = previous;
            if (role === 'cord' && lesion && previous === 'upload' && !this.uploaded.cord) select.value = 'none';
        }
        this.rolePanels.lesion.hidden = !lesion;
        this.optionsPanel.hidden = lesion;
        this.sync();
    }

    sync() {
        for (const role of ['cord', 'lesion']) {
            this.fields[role].hidden = this.sources[role].value !== 'upload';
            this.fields[role].disabled = this.busy;
            this.sources[role].disabled = this.busy;
        }
        this.computePanel.hidden = this.execution.value !== 'server';
        this.previousPanel.hidden = this.execution.value !== 'server' || !this.connection.client;
        for (const input of [this.execution, this.command, this.perSlice, this.angleCorrection, this.slices]) input.disabled = this.busy;
        this.connection.disabled = this.busy;
        this.runButton.disabled = this.busy;
        this.resumeButton.disabled = this.busy || !this.previous.value;
        this.deleteButton.disabled = this.busy || !this.previous.value;
    }

    capture() {
        const files = {};
        const spec = { tool: 'sct', command: this.command.value, options: {} };
        const roles = spec.command === 'process_segmentation' ? ['cord'] : ['lesion', 'cord'];
        for (const role of roles) {
            const source = this.sources[role].value;
            if (source === 'none') continue;
            const file = source === 'generated' ? this.generated[role] : this.uploaded[role];
            if (!file) throw new Error(`Choose a ${role} mask`);
            files[role] = file;
            spec[role] = role;
        }
        if (spec.command === 'process_segmentation') {
            spec.options = { perSlice: this.perSlice.checked, angleCorrection: this.angleCorrection.checked };
            if (this.slices.value.trim()) spec.options.slices = this.slices.value.trim();
        }
        return { spec: validateSctSpec(spec, Object.keys(files)), files };
    }

    async run(previousId = null) {
        if (this.busy) return;
        const client = this.connection.client;
        const info = this.connection.info;
        const tool = info?.tools?.find(item => item.id === 'sct');
        try {
            if (!this.canRun()) throw new Error('Wait for local segmentation to finish');
            const backend = previousId ? 'server' : this.execution.value;
            if (backend === 'server' && !client) throw new Error('Connect to a compute server first');
            if (backend === 'server' && (!tool || tool.version !== SCT_VERSION || tool.image !== SCT_IMAGE || (!info.simulated && info.runner !== 'docker'))) {
                throw new Error(`Connect to a server with the pinned SCT ${SCT_VERSION} Docker tool`);
            }
            const request = previousId ? null : this.capture();
            this.invalidate();
            this.analyzed = request?.files ?? {};
            const job = { backend, phase: 'prepare', cancelled: false, cancelRequested: false, cancelling: false, revision: this.revision, ...(backend === 'browser'
                ? { runner: this.createBrowserRunner() }
                : { client, id: previousId, key: crypto.randomUUID() }) };
            this.job = job;
            this.sync();
            const current = () => this.job === job && job.revision === this.revision;
            try {
                if (request?.spec.command === 'process_segmentation' && request.spec.options.slices) {
                    let header = null;
                    try { header = await readNiftiHeader(request.files.cord); } catch { header = null; }
                    if (job.cancelled || !current()) return;
                    if (header) {
                        validateSlicesForMask(request.spec.options.slices, header, {
                            perSlice: Boolean(request.spec.options.perSlice),
                        });
                    }
                }
                this.progress.begin(backend === 'browser' ? 'Loading SCT in your browser…' : previousId ? 'Opening server job…' : 'Uploading masks to your compute server…');
                try {
                    const callbacks = {
                        onProgress: event => { if (current()) this.progress.setProgress(event.fraction, event.stage); },
                        onLog: event => { if (current()) this.log(typeof event === 'string' ? event : event.line); },
                    };
                    let done;
                    let outputs;
                    if (backend === 'browser') {
                        outputs = await job.runner.run({ ...request, ...callbacks });
                    } else {
                        if (!job.id) {
                            job.phase = 'upload';
                            const receipt = await client.submit(request.spec, request.files, { idempotencyKey: job.key });
                            job.id = receipt.id;
                        }
                        job.phase = 'watch';
                        if (job.cancelRequested) await this.requestServerCancel(job);
                        if (!current()) return;
                        done = await client.watch(job.id, {
                            ...callbacks,
                            onStatus: event => {
                                if (!current()) return;
                                if (event.status === 'cancelling') job.cancelling = true;
                                this.progress.setIndeterminate(`SCT analysis ${event.status}`);
                            },
                        });
                        job.phase = 'download';
                        if (!current()) return;
                        this.progress.setText('Downloading native SCT outputs…');
                        outputs = await Promise.all(done.outputs.map(async output => ({ ...output, bytes: await client.output(done.id, output.name) })));
                    }
                    const artifacts = outputs.map(output => ({
                        file: new File([output.bytes], output.name, { type: output.contentType }),
                        description: output.name,
                        viewable: false,
                    }));
                    if (job.cancelled || !current()) return;
                    this.outputs = Object.fromEntries(artifacts.map(result => [result.file.name, result]));
                    this.results.render(this.outputs);
                    this.resultNote.textContent = backend === 'browser' ? 'SCT 7.3 in your browser. WebAssembly results may differ from native SCT.' : done.simulated ? 'Simulated placeholders. No scientific analysis was performed.' : `Native SCT ${SCT_VERSION} outputs, preserved unchanged.`;
                    const csv = this.outputs['morphometry.csv'];
                    if (csv) {
                        const text = await csv.file.text();
                        if (!current() || job.cancelled) return;
                        if (!done?.simulated) {
                            const check = inspectMorphometryCsv(text);
                            if (!check.ok) throw new Error(check.error);
                        }
                        this.renderTable(text);
                    }
                    if (!current()) return;
                    this.resultSection.open = true;
                    this.progress.end(backend === 'browser' ? 'Browser SCT results ready' : done.simulated ? 'Simulated SCT results ready' : 'Native SCT results ready');
                } catch (error) {
                    if (job.revision === this.revision && !job.cancelled && error.name !== 'AbortError' && error.code !== 'cancelled') {
                        const message = backend === 'browser' ? `Analysis failed: ${error.message}` : `Analysis interrupted: ${error.message}. Check Previous analysis jobs.`;
                        this.progress.end(message, { success: false });
                        this.progress.setError?.(message);
                    }
                    if (error.code === 'cancelled' || error.name === 'AbortError') job.cancelled = true;
                    this.log(error.message);
                }
            } finally {
                if (this.job === job) {
                    if (job.cancelled && job.revision === this.revision) this.progress.end('Analysis cancelled', { success: false });
                    this.job = null;
                    this.progress.setCancellable(false);
                    this.progress.stopTimer();
                    this.sync();
                    void this.refreshJobs();
                }
            }
        } catch (error) {
            this.progress.end(error.message, { success: false });
            this.progress.setError?.(error.message);
        }
    }

    async requestServerCancel(job) {
        try {
            const result = await job.client.cancel(job.id);
            if (this.job === job && result?.status === 'cancelling') job.cancelling = true;
        } catch (error) {
            if (this.job === job && !job.cancelling && job.phase === 'watch') {
                this.progress.setText('Cancellation not confirmed; analysis may still be running.');
            }
            this.log(`Cancellation not confirmed: ${error.message}`);
        }
    }

    async cancel() {
        const job = this.job;
        if (!job) return;
        this.progress.setText('Cancelling analysis…');
        if (job.backend === 'browser') {
            job.cancelled = true;
            job.runner.cancel();
            return;
        }
        if (job.phase === 'prepare' || job.phase === 'download') {
            job.cancelled = true;
            return;
        }
        job.cancelRequested = true;
        if (job.id) await this.requestServerCancel(job);
    }

    async refreshJobs() {
        const client = this.connection.client;
        this.previousPanel.hidden = this.execution.value !== 'server' || !client;
        if (this.execution.value !== 'server' || !client) return;
        try {
            const { jobs } = await client.jobs();
            if (client !== this.connection.client) return;
            this.previous.replaceChildren(...jobs.filter(job => job.tool === 'sct').map(job => new Option(jobLabel(job), job.id)));
            this.sync();
        } catch (error) { this.log(`Could not list SCT jobs: ${error.message}`); }
    }

    renderTable(csv) {
        const table = document.createElement('table');
        table.className = 'nd-data-table';
        const rows = parseMetricTable(csv);
        rows.slice(0, 501).forEach((cells, index) => {
            const row = document.createElement('tr');
            for (const value of cells) {
                const cell = document.createElement(index === 0 ? 'th' : 'td');
                cell.textContent = value;
                row.append(cell);
            }
            table.append(row);
        });
        this.table.replaceChildren(table);
    }
}

const COMMAND_LABELS = { process_segmentation: 'Cord morphometry', analyze_lesion: 'Lesion analysis' };

export function jobLabel(job) {
    const created = new Date(job.createdAt);
    const when = Number.isNaN(created.getTime()) ? job.createdAt : created.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    return `${COMMAND_LABELS[job.command] ?? job.command} · ${job.status} · ${when}`;
}

export function parseMetricTable(csv) {
    const rows = [];
    let row = [], field = '', quoted = false;
    for (let i = 0; i < csv.length; i += 1) {
        const char = csv[i];
        if (char === '"') {
            if (quoted && csv[i + 1] === '"') { field += '"'; i += 1; }
            else quoted = !quoted;
        } else if (char === ',' && !quoted) {
            row.push(field);
            field = '';
        } else if ((char === '\n' || char === '\r') && !quoted) {
            if (char === '\r' && csv[i + 1] === '\n') i += 1;
            row.push(field);
            if (row.some(value => value !== '')) rows.push(row);
            row = [];
            field = '';
        } else field += char;
    }
    if (field || row.length) rows.push([...row, field]);
    return rows;
}

const MORPHOMETRY_META_COLUMNS = new Set([
    'Timestamp',
    'SCT Version',
    'Filename',
    'Slice (I->S)',
    'VertLevel',
    'DistancePMJ',
    'Size [vox]',
    'Warning',
]);

/** Superior-inferior slice count of a NIfTI header, falling back to the third axis when no affine is present. */
export function superiorInferiorSliceCount(header) {
    const dims = Array.isArray(header?.dims) && header.dims.length >= 4
        ? [header.dims[1], header.dims[2], header.dims[3]]
        : [header?.nx, header?.ny, header?.nz];
    const affine = header?.affine;
    const hasAffine = Array.isArray(affine)
        && affine.length >= 3
        && [0, 1, 2].every(col => Math.hypot(affine[0]?.[col] || 0, affine[1]?.[col] || 0, affine[2]?.[col] || 0) > 0);
    const siAxis = hasAffine ? getOrientationTransform(affine).perm[2] : 2;
    return dims[siAxis];
}

/** Validate SCT -z slice indices against the cord mask's superior-inferior slice count before running SCT. */
export function validateSlicesForMask(slicesSpec, header, { perSlice = false } = {}) {
    const siSlices = superiorInferiorSliceCount(header);
    if (!Number.isInteger(siSlices) || siSlices < 1) return;
    const tokens = String(slicesSpec).split(',');
    let hasValidSlice = false;
    for (const token of tokens) {
        const bounds = token.split(':').map(Number);
        if (perSlice) {
            if (bounds.length === 1) {
                if (bounds[0] >= 0 && bounds[0] < siSlices) hasValidSlice = true;
            } else {
                const lo = Math.min(bounds[0], bounds[1]);
                const hi = Math.max(bounds[0], bounds[1]);
                if (Math.max(0, lo) <= Math.min(siSlices - 1, hi)) hasValidSlice = true;
            }
            continue;
        }
        for (const index of bounds) {
            if (index < 0 || index >= siSlices) {
                throw new Error(`Slice indices "${slicesSpec}" are outside the cord mask's superior-inferior range (0–${siSlices - 1}; ${siSlices} slices).`);
            }
        }
    }
    if (perSlice && !hasValidSlice) {
        throw new Error(`Slice indices "${slicesSpec}" are outside the cord mask's superior-inferior range (0–${siSlices - 1}; ${siSlices} slices).`);
    }
}

/** Reject morphometry CSVs where every metric cell is missing or holds an SCT exception string. */
export function inspectMorphometryCsv(csv) {
    const rows = parseMetricTable(csv);
    if (rows.length < 2) {
        return { ok: false, error: 'SCT morphometry produced no data rows.' };
    }
    const header = rows[0].map(cell => cell.trim());
    let metricColumns = header
        .map((name, index) => (/^(?:MEAN|STD|SUM)\(/i.test(name) ? index : -1))
        .filter(index => index >= 0);
    if (metricColumns.length === 0) {
        metricColumns = header
            .map((name, index) => (MORPHOMETRY_META_COLUMNS.has(name) ? -1 : index))
            .filter(index => index >= 0);
    }
    if (metricColumns.length === 0) return { ok: true };
    let numericCount = 0;
    let firstError = null;
    for (const row of rows.slice(1)) {
        for (const col of metricColumns) {
            const raw = (row[col] ?? '').trim();
            if (!raw || /^(?:none|nan|n\/a)$/i.test(raw)) continue;
            if (Number.isFinite(Number(raw))) {
                numericCount += 1;
            } else if (!firstError) {
                firstError = raw;
            }
        }
    }
    if (numericCount === 0) {
        return {
            ok: false,
            error: firstError
                ? `SCT morphometry produced no numeric metrics: ${firstError}`
                : 'SCT morphometry produced no numeric metrics for the selected slices.',
        };
    }
    return { ok: true };
}
