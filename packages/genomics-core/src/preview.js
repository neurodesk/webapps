// Staged input preview: the dispatcher and controller. Each format previewer in
// ./preview/ loads when a file of its kind is staged.
import { renderDataTable, renderStatCards } from './report.js';
import {
  MAX_VIEWER_PREVIEW_BYTES,
  normalizeFileList,
  formatBytes,
  renderHintHtml,
  makePreviewResult,
  detectFileFormatLabel,
} from './preview/shared.js';

export { MAX_VIEWER_PREVIEW_BYTES } from './preview/shared.js';
export { previewDelimitedFile } from './preview/delimited.js';
export { renderGenbankPreviewResult } from './preview/sequence.js';
export { renderAb1PreviewResult } from './preview/ab1.js';
export { renderNewickPreviewResult, renderOversizedTreePreviewResult } from './preview/newick.js';
export { renderMsaPreviewResult } from './preview/msa.js';
export { renderTracksPreviewResult } from './preview/tracks.js';

/**
 * Synchronously render an immediate staging preview for dropped or selected files.
 */
export function renderStagedFilesPreviewHtml(files, { actionLabel = 'Run', missingNote = '', extraCards = [] } = {}) {
  const list = normalizeFileList(files);
  const totalBytes = list.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  const cards = [
    { label: 'Files staged', value: String(list.length) },
    { label: 'Total size', value: formatBytes(totalBytes) },
    ...extraCards,
  ];
  const rows = list.map((f) => [
    f.name || 'Unnamed file',
    detectFileFormatLabel(f.name),
    formatBytes(f.size),
  ]);
  const tableHtml = list.length
    ? `<h3>Staged Inputs</h3>${renderDataTable(['File', 'Format', 'Size'], rows, { numericColumns: new Set([2]) })}`
    : '';
  return `${renderStatCards(cards)}${tableHtml}${renderHintHtml(actionLabel, missingNote)}`;
}

function buildFallbackResult(allFiles, { actionLabel = 'Run', missingNote = '', extraCards = [] } = {}) {
  const list = normalizeFileList(allFiles);
  const totalBytes = list.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  const rows = list.map((f) => [
    f.name || 'Unnamed file',
    detectFileFormatLabel(f.name),
    formatBytes(f.size),
  ]);
  const bodyHtml = list.length
    ? `<h3>Staged Inputs</h3>${renderDataTable(['File', 'Format', 'Size'], rows, { numericColumns: new Set([2]) })}`
    : '';
  return makePreviewResult({
    baseCards: [
      { label: 'Files staged', value: String(list.length) },
      { label: 'Total size', value: formatBytes(totalBytes) },
    ],
    bodyHtml,
    actionLabel,
    missingNote,
    extraCards,
    primaryText: list.length === 1
      ? (list[0].name || 'Staged file')
      : `${list.length} file(s) staged`,
    secondaryText: formatBytes(totalBytes),
    format: list[0] ? detectFileFormatLabel(list[0].name) : 'staged',
    summary: { fileCount: list.length, totalBytes, fallback: true },
  });
}

function inferPreviewKind(primaryFiles, secondaryFiles) {
  const all = [...primaryFiles, ...secondaryFiles];
  if (!all.length) return 'staged';
  const names = all.map((f) => String(f.name || '').toLowerCase());
  if (names.some((n) => /\.mtx(?:\.gz)?$/.test(n))) return 'singlecell';
  if (names.some((n) => /\.(?:bw|bigwig)$/.test(n))) return 'tracks';
  if (names.some((n) => /\.bam$/.test(n))) {
    const hasOtherTracks = names.some((n) => /\.(?:bw|bigwig|vcf\.gz|vcf|gff3?|gtf|bedgraph|bg)(?:\.gz)?$/.test(n));
    return hasOtherTracks ? 'tracks' : 'bam';
  }
  const first = names[0];
  if (/\.(?:fastq|fq)(?:\.gz)?$/.test(first)) return secondaryFiles.length ? 'reads-ref' : 'fastq';
  if (/\.vcf(?:\.gz|\.bgz)?$/.test(first)) return 'vcf';
  if (/\.paf(?:\.gz)?$/.test(first)) return 'paf';
  if (/\.ab1$/.test(first)) return 'ab1';
  if (/\.(?:gb|gbk|gbff|genbank)(?:\.gz)?$/.test(first)) return 'genbank';
  if (/\.(?:nwk|newick|tre|tree)(?:\.gz)?$/.test(first)) return 'newick';
  if (/\.(?:aln|clustal|afa)(?:\.gz)?$/.test(first)) return 'msa';
  if (/\.(?:bed|gff3?|gtf|bedgraph|bg|narrowpeak|broadpeak)(?:\.gz)?$/.test(first)) return 'intervals';
  if (/\.(?:tsv|csv|txt)(?:\.gz)?$/.test(first)) return secondaryFiles.length ? 'counts-design' : 'table';
  return 'staged';
}

/**
 * Build a bounded, never-throwing HTML preview for any staged genomics input file(s).
 * Optional format-specific `parsers` can be injected by callers without creating static
 * cross-module edges in `preview.js`.
 */
export async function buildInputPreview(
  files,
  {
    kind = 'auto',
    actionLabel = 'Run',
    secondaryFiles = [],
    extraCards = [],
    missingNote = '',
    parsers = {},
    skipHashComments = true,
    signal,
  } = {},
) {
  const primary = normalizeFileList(files);
  const secondary = normalizeFileList(secondaryFiles);
  const allFiles = [...primary, ...secondary];
  if (!allFiles.length) {
    return { html: '', renderHtml: () => '', primaryText: '', secondaryText: '', format: 'empty', summary: {} };
  }

  const opts = { actionLabel, missingNote, extraCards, parsers, skipHashComments, signal };
  const resolvedKind = kind === 'auto' ? inferPreviewKind(primary, secondary) : kind;

  try {
    signal?.throwIfAborted();
    let result = null;
    if (resolvedKind === 'fastq' && primary[0]) {
      const { previewFastq } = await import('./preview/fastq.js');
      result = await previewFastq(primary[0], opts);
    } else if (resolvedKind === 'vcf' && primary[0]) {
      const { previewVcf } = await import('./preview/vcf.js');
      result = await previewVcf(primary[0], opts);
    } else if (resolvedKind === 'table' && primary[0]) {
      const { previewTable } = await import('./preview/tables.js');
      result = await previewTable(primary[0], opts);
    } else if (resolvedKind === 'counts-design') {
      const { previewCountsDesign } = await import('./preview/tables.js');
      result = await previewCountsDesign(primary, secondary, opts);
    } else if (resolvedKind === 'spatial') {
      const { previewSpatial } = await import('./preview/tables.js');
      result = await previewSpatial(primary, secondary, opts);
    } else if (resolvedKind === 'intervals') {
      const { previewIntervals } = await import('./preview/intervals.js');
      result = await previewIntervals(primary, secondary, opts);
    } else if (resolvedKind === 'tracks') {
      const { previewTracks } = await import('./preview/tracks.js');
      result = await previewTracks(allFiles, opts);
    } else if (resolvedKind === 'bam') {
      const { previewBam } = await import('./preview/bam.js');
      result = await previewBam(primary, secondary, opts);
    } else if (resolvedKind === 'singlecell') {
      const { previewSingleCell } = await import('./preview/single-cell.js');
      result = await previewSingleCell(allFiles, opts);
    } else if (resolvedKind === 'paf' && primary[0]) {
      const { previewPaf } = await import('./preview/paf.js');
      result = await previewPaf(primary[0], opts);
    } else if (resolvedKind === 'reads-ref') {
      const { previewReadsRef } = await import('./preview/sequence.js');
      result = await previewReadsRef(primary, secondary, opts);
    } else if (resolvedKind === 'genbank' && primary[0]) {
      const { previewGenbank } = await import('./preview/sequence.js');
      result = await previewGenbank(primary[0], opts);
    } else if (resolvedKind === 'ab1') {
      const { previewAb1 } = await import('./preview/ab1.js');
      result = await previewAb1(primary, secondary, opts);
    } else if (resolvedKind === 'newick') {
      const { previewNewick } = await import('./preview/newick.js');
      result = await previewNewick(primary, secondary, opts);
    } else if (resolvedKind === 'msa' && primary[0]) {
      const { previewMsa } = await import('./preview/msa.js');
      result = await previewMsa(primary[0], opts);
    }
    if (result) return result;
  } catch (error) {
    if (!signal?.aborted) {
      console.warn(`Genomics input preview (${resolvedKind}) fell back to staging summary:`, error);
    }
    // Fall back safely to staging HTML preview below.
  }

  return buildFallbackResult(allFiles, opts);
}

/**
 * Generation-guarded, cancellable controller for immediate staged & parsed input previews.
 * Supports single-pass `parseViewer` (avoiding double-parsing), zero-I/O `updateExtraCards`
 * (including in-flight preservation and optional unsuppress), and `reload()` after `cancel()`.
 */
export function createInputPreviewController({ onUpdate } = {}) {
  let activeGen = 0;
  let activeAbort = null;
  let lastLoadArgs = null;
  let lastRenderHtml = null;
  let lastReadySnapshot = null;
  let latestExtraCards = [];
  let state = {
    status: 'idle',
    html: '',
    viewerData: null,
    primaryText: '',
    secondaryText: '',
    suppressed: false,
  };

  function getState() {
    return { ...state };
  }

  function hasPreview() {
    return Boolean(!state.suppressed && (state.html || state.viewerData));
  }

  function abortInFlight() {
    if (activeAbort) {
      const controller = activeAbort;
      activeAbort = null;
      controller.abort();
    }
  }

  function load(files, options = {}) {
    const primary = normalizeFileList(files);
    const secondary = normalizeFileList(options.secondaryFiles);
    const allFiles = [...primary, ...secondary];

    activeGen += 1;
    abortInFlight();

    if (!allFiles.length) {
      lastLoadArgs = null;
      lastRenderHtml = null;
      lastReadySnapshot = null;
      latestExtraCards = [];
      state = {
        status: 'idle',
        html: '',
        viewerData: null,
        primaryText: '',
        secondaryText: '',
        suppressed: false,
      };
      onUpdate?.(getState());
      return Promise.resolve(null);
    }

    latestExtraCards = Array.isArray(options.extraCards) ? [...options.extraCards] : [];
    lastLoadArgs = {
      files: primary,
      options: { ...options, secondaryFiles: secondary, extraCards: latestExtraCards },
    };
    lastRenderHtml = null;
    lastReadySnapshot = null;

    const gen = activeGen;
    const controller = new AbortController();
    activeAbort = controller;
    const { signal } = controller;

    const stagedHtml = renderStagedFilesPreviewHtml(allFiles, lastLoadArgs.options);
    const totalBytes = allFiles.reduce((s, f) => s + (Number(f.size) || 0), 0);
    const stagedPrimary = primary.length
      ? primary.map((f) => f.name).join(', ')
      : secondary.map((f) => f.name).join(', ');
    const stagedSecondary = primary.length && secondary.length
      ? secondary.map((f) => f.name).join(', ')
      : formatBytes(totalBytes);

    state = {
      status: 'loading',
      html: stagedHtml,
      viewerData: null,
      primaryText: stagedPrimary,
      secondaryText: stagedSecondary,
      suppressed: false,
    };
    onUpdate?.(getState());

    return (async () => {
      try {
        let viewerResult = null;
        const maxPreviewBytes = options.maxDecompressedBytes ?? MAX_VIEWER_PREVIEW_BYTES;
        if (typeof options.parseViewer === 'function' && totalBytes <= maxPreviewBytes) {
          try {
            viewerResult = await options.parseViewer(allFiles, {
              signal,
              maxDecompressedBytes: maxPreviewBytes,
            });
          } catch (error) {
            if (gen !== activeGen || signal.aborted) return null;
            viewerResult = null;
          }
        }
        if (gen !== activeGen || signal.aborted) return null;

        let resolvedHtml = '';
        let resolvedPrimary = '';
        let resolvedSecondary = '';
        let resolvedViewerData = null;
        let nextRenderHtml = null;

        if (viewerResult && typeof viewerResult === 'object') {
          resolvedViewerData = 'viewerData' in viewerResult ? viewerResult.viewerData : viewerResult;
          if (typeof viewerResult.renderHtml === 'function') {
            nextRenderHtml = viewerResult.renderHtml;
            resolvedHtml = viewerResult.renderHtml(latestExtraCards);
          } else if (typeof viewerResult.html === 'string' && viewerResult.html) {
            resolvedHtml = viewerResult.html;
          }
          resolvedPrimary = viewerResult.primaryText || '';
          resolvedSecondary = viewerResult.secondaryText || '';
        }

        if (!resolvedHtml) {
          const preview = await buildInputPreview(primary, {
            ...options,
            extraCards: latestExtraCards,
            secondaryFiles: secondary,
            signal,
          });
          if (gen !== activeGen || signal.aborted) return null;
          nextRenderHtml = typeof preview?.renderHtml === 'function' ? preview.renderHtml : null;
          resolvedHtml = preview?.html || stagedHtml;
          if (!resolvedPrimary) resolvedPrimary = preview?.primaryText || '';
          if (!resolvedSecondary) resolvedSecondary = preview?.secondaryText || '';
        }

        if (activeAbort === controller) activeAbort = null;
        lastRenderHtml = nextRenderHtml;
        const finalHtml = typeof lastRenderHtml === 'function'
          ? lastRenderHtml(latestExtraCards)
          : (resolvedHtml || stagedHtml);
        const finalPrimary = resolvedPrimary || stagedPrimary;
        const finalSecondary = resolvedSecondary || stagedSecondary;
        const finalViewerData = resolvedViewerData ?? null;
        lastReadySnapshot = {
          viewerData: finalViewerData,
          primaryText: finalPrimary,
          secondaryText: finalSecondary,
        };
        state = {
          status: 'ready',
          html: finalHtml,
          viewerData: finalViewerData,
          primaryText: finalPrimary,
          secondaryText: finalSecondary,
          suppressed: false,
        };
        const snapshot = getState();
        onUpdate?.(snapshot);
        return snapshot;
      } catch {
        if (gen === activeGen && !signal.aborted) {
          if (activeAbort === controller) activeAbort = null;
          state = { ...state, status: 'ready' };
          onUpdate?.(getState());
        }
        return null;
      }
    })();
  }

  function reload() {
    if (!lastLoadArgs || state.suppressed) return Promise.resolve(null);
    if (state.status === 'ready') return Promise.resolve(getState());
    return load(lastLoadArgs.files, lastLoadArgs.options);
  }

  function updateExtraCards(nextExtraCards = [], { unsuppress = false } = {}) {
    latestExtraCards = Array.isArray(nextExtraCards) ? [...nextExtraCards] : [];
    if (lastLoadArgs) {
      lastLoadArgs = {
        ...lastLoadArgs,
        options: { ...lastLoadArgs.options, extraCards: latestExtraCards },
      };
    }
    if (state.suppressed) {
      if (!unsuppress) return;
      state = { ...state, suppressed: false };
      if (state.status === 'idle') {
        if (lastLoadArgs && typeof lastRenderHtml === 'function' && lastReadySnapshot) {
          state = {
            status: 'ready',
            html: lastRenderHtml(latestExtraCards),
            viewerData: lastReadySnapshot.viewerData,
            primaryText: lastReadySnapshot.primaryText,
            secondaryText: lastReadySnapshot.secondaryText,
            suppressed: false,
          };
          onUpdate?.(getState());
          return;
        }
        if (lastLoadArgs) {
          void load(lastLoadArgs.files, lastLoadArgs.options);
          return;
        }
        return;
      }
    }
    if (state.status === 'idle') return;
    if (state.status === 'loading' && lastLoadArgs) {
      const allFiles = [
        ...lastLoadArgs.files,
        ...normalizeFileList(lastLoadArgs.options.secondaryFiles),
      ];
      state = {
        ...state,
        html: renderStagedFilesPreviewHtml(allFiles, lastLoadArgs.options),
      };
      onUpdate?.(getState());
      return;
    }
    if (state.status === 'ready' && typeof lastRenderHtml === 'function') {
      state = {
        ...state,
        html: lastRenderHtml(latestExtraCards),
      };
      onUpdate?.(getState());
    }
  }

  function suppress() {
    activeGen += 1;
    abortInFlight();
    state = {
      status: 'idle',
      html: '',
      viewerData: null,
      primaryText: '',
      secondaryText: '',
      suppressed: true,
    };
  }

  function clear() {
    activeGen += 1;
    abortInFlight();
    lastLoadArgs = null;
    lastRenderHtml = null;
    lastReadySnapshot = null;
    latestExtraCards = [];
    state = {
      status: 'idle',
      html: '',
      viewerData: null,
      primaryText: '',
      secondaryText: '',
      suppressed: false,
    };
  }

  function cancel() {
    activeGen += 1;
    abortInFlight();
  }

  return {
    getState,
    hasPreview,
    load,
    reload,
    updateExtraCards,
    suppress,
    clear,
    cancel,
  };
}
