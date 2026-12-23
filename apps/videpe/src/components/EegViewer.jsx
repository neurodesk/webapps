import {
  memo,
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  useCallback,
  useImperativeHandle,
} from 'react';
import { createPortal } from 'react-dom';
import UplotReact from 'uplot-react';
import { cn } from '../utils/utils';
import { LoadingSpinner } from '@/components/LoadingSpinner';
import toast from 'react-hot-toast';
import 'uplot/dist/uPlot.min.css';
import { useTheme } from '@/hooks/useTheme';
import {
  ZoomIn,
  ZoomOut,
  ChevronRight,
  ChevronLeft,
  ChevronLast,
  ChevronFirst,
  Plus,
  Minus,
  ListChevronsUpDown,
  ListChevronsDownUp,
  Keyboard,
  Map,
  Box,
  LocateFixed,
  Layers,
  LayersArrowDown,
  Funnel,
  TableColumnsSplit,
} from 'lucide-react';
import { minMaxDownsample } from '@/utils/downsample';
import { computeVirtualRowWindow } from '@/utils/eegVirtualization';
import {
  buildMontageDisplayRows,
  computeReferenceSeriesByType,
  getNeededReferenceSeries,
  getRowCrosshairPosition,
  filterMontageRows,
  computeAutoYScale,
  remapMontageToRecording,
  buildRecordingMontageTemplates,
  formatTimelineTime,
  clampTooltipCenter,
  EEG_LOADING_TOAST_ID,
  SPECIAL_REFERENCES,
} from '@/utils/eegViewerUtils';
import { MIN_MESH_ELECTRODES } from '@/utils/eegTopographyUtils';
import {
  hasActiveFilters,
  extractGlobalFilters,
  clearGlobalRowFilters,
  toGlobalFilters,
  getSavedGlobalFilters,
} from '@/utils/eegFilters';
import { getSavedMontage } from '@/utils/savedMontage';
import { useEegBuffer } from '@/loaders/eegBuffer';
import { useContainerResize } from '@/hooks/useContainerResize';
import { useEegPlotControls } from '@/hooks/useEegPlotControls';
import { useScrubberDrag } from '@/hooks/useScrubberDrag';
import { useElectrodeMatching } from '@/hooks/useElectrodeMatching';
import { useChannelSettings } from '@/hooks/useChannelSettings';
import { useMontageChannels } from '@/hooks/useMontage';
import { useMontageTemplates } from '@/hooks/useMontageTemplates';
import { useTimepointSnapshot } from '@/hooks/useTimepointSnapshot';
import { useRowResize } from '@/hooks/useRowResize';
import { useSceneChannelScroll } from '@/hooks/useSceneChannelScroll';
import { DEFAULT_GLOBAL_FILTERS, countChannelsByType } from '@/utils/channelTypes';
import { setStatus } from '@/utils/technicalLog';

import { EegTopoViewer } from '@/components/EegTopoViewer';
import { FileDropZone } from '@/components/FileDropZone';
import { StatusLed } from '@/components/StatusLed';
import { EegGlobalFiltersEditor } from './EegGlobalFiltersEditor';
import { EegMontageEditor } from './EegMontageEditor';

const Y_AXIS_WIDTH = 80; // px for the y-axis area (channel name + tick space) — must match x-axis strip left padding
const PLOT_RIGHT_PAD = 20; // px right padding — must match in both channel plots and x-axis strip so ticks align
const TIMELINE_TOOLTIP_GAP = 4; // px between the timeline tooltip's bottom and the scrubber's top edge
const OVERDRAW = 2; // canvas height multiplier — peaks bleed ±50% into adjacent lanes instead of clipping
const STACKED_OPACITY_START_PCT = 80; // opacity at the minimum stacked count (2 channels) — already translucent rather than fully opaque
const STACKED_OPACITY_FLOOR_PCT = 10; // minimum per-trace opacity in the stacked overlay
const STACKED_OPACITY_HALF_LIFE = 5; // channels (beyond the minimum stacked count of 2) needed to decay halfway from STACKED_OPACITY_START_PCT to the floor — higher = slower initial drop
const X_AXIS_GRID_SPACE = 60; // Min px between vertical gridlines — shared by the channel plots and the x-axis =>uPlot uses it to pick an increment (1,2,5,10,etc)
const MIN_CHANNEL_AREA_HEIGHT = 120; // px floor for the channel-plot scroll area. Below this the whole viewer overflows and the pane's scroll container takes over (mirrors NiiViewer's MIN_CANVAS_HEIGHT) instead of letting the x-axis/scrubber/controls/dropzone overlap
const MIN_PLOT_ROW_HEIGHT = 350; // px floor for the uPlot area
const ICON_SIZE = 22; // default size for lucide icons in the controls, used to compute input widths
const INPUT_MIN_CH = 3; // minimum input width in ch units
const INPUT_EXTRA_CH = 3; // extra ch of breathing room beyond the value's character length
const INPUT_PAD = '0.5rem'; // offsets px-1 padding (box-sizing: border-box shrinks the content area by this amount)
const ROW_DIVIDER_COLOR_DARK = 'rgba(255,255,255,0.05)'; // channel row bottom border in dark mode
const ROW_DIVIDER_COLOR_LIGHT = 'rgba(0,0,0,0.05)'; // channel row bottom border in light mode
const ZERO_LINE_COLOR_DARK = 'rgba(255,255,255,0.25)'; // y=0 reference line in dark mode
const ZERO_LINE_COLOR_LIGHT = 'rgba(0,0,0,0.25)'; // y=0 reference line in light mode
// Computes the width for the numeric inputs based on their current value, so they expand to fit large and small numbers
const inputWidth = (str) =>
  `calc(${Math.max(INPUT_MIN_CH, str.length + INPUT_EXTRA_CH)}ch + ${INPUT_PAD})`;

// Disables uPlot's built-in drag-to-zoom and its capture-phase click suppression on .u-wrap.
// VIDEPE uses dedicated time/window controls instead, and leaving drag enabled with dist: 0
// causes any 1px pointer jitter or fractional OVERDRAW edge snap to swallow click events.
const NO_DRAG_CURSOR = { setScale: false, x: false, y: false, click: () => {} };
const HIDDEN_LEGEND = { show: false };
const CHANNEL_PADDING = [0, PLOT_RIGHT_PAD, 0, Y_AXIS_WIDTH];
const EMPTY_TICK_VALUES = () => [];
const EMPTY_ROW_DATA = [[], []];
const EMPTY_TIMESTAMPS = [];
const X_AXIS_SERIES = [{}];
const NOOP = () => {};

// Memoized unstacked uPlot wrapper for a single channel lane. Sub-objects (`cursor`, `scales`,
// `axes`, `series`) are memoized independently of `plotWidth`/`plotHeight` so uplot-react's
// `optionsUpdateState` takes the in-place `setSize` path on resize instead of destroying and
// recreating uPlot, and unrelated EegViewer renders (e.g. toggling ESI, moving the snapshot
// marker, hovering the scrubber) skip rendering this component entirely.
const MemoChannelPlot = memo(function MemoChannelPlot({
  rowId,
  rowColor,
  plotWidth,
  plotHeight,
  windowSize,
  startTime,
  yScale,
  isDarkMode,
  syncKey,
  filteredRows,
  onPlotOverlayClick,
}) {
  const clickCleanupRef = useRef(null);

  const cursor = useMemo(
    () => ({
      y: false,
      sync: { key: syncKey },
      focus: undefined,
      drag: NO_DRAG_CURSOR,
    }),
    [syncKey]
  );

  const scales = useMemo(
    () => ({
      x: { time: false, range: [startTime, startTime + windowSize] },
      y: { range: [-yScale * OVERDRAW, yScale * OVERDRAW] },
    }),
    [startTime, windowSize, yScale]
  );

  const axes = useMemo(() => {
    const gridColor = isDarkMode ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.05)';
    return [
      {
        show: true,
        size: 0,
        ticks: { show: false },
        border: { show: false },
        values: EMPTY_TICK_VALUES,
        space: X_AXIS_GRID_SPACE,
        grid: { show: true, stroke: gridColor, width: 1 },
      },
      { show: false },
    ];
  }, [isDarkMode]);

  const series = useMemo(() => {
    const defaultStroke = isDarkMode ? 'rgba(255, 255, 255, 0.8)' : 'rgba(0, 0, 0, 0.8)';
    return [
      {},
      {
        stroke: rowColor ?? defaultStroke,
        width: 1,
      },
    ];
  }, [isDarkMode, rowColor]);

  const options = useMemo(
    () => ({
      width: plotWidth,
      height: plotHeight * OVERDRAW,
      background: 'rgba(0,0,0,0)',
      cursor,
      hooks: undefined,
      scales,
      axes,
      series,
      legend: HIDDEN_LEGEND,
      padding: CHANNEL_PADDING,
    }),
    [plotWidth, plotHeight, cursor, scales, axes, series]
  );

  const data = useMemo(() => {
    if (plotWidth === 0 || !filteredRows || filteredRows.timestamps.length === 0) {
      return EMPTY_ROW_DATA;
    }
    const samples = filteredRows.samplesByRowId.get(rowId);
    return samples
      ? minMaxDownsample(
          filteredRows.timestamps,
          samples,
          startTime,
          startTime + windowSize,
          plotWidth
        )
      : EMPTY_ROW_DATA;
  }, [filteredRows, rowId, startTime, windowSize, plotWidth]);

  const handleCreate = useCallback(
    (u) => {
      clickCleanupRef.current?.();
      const handler = (event) => onPlotOverlayClick(u, event);
      u.over.addEventListener('click', handler);
      clickCleanupRef.current = () => {
        u.over?.removeEventListener?.('click', handler);
      };
    },
    [onPlotOverlayClick]
  );

  const handleDelete = useCallback(() => {
    clickCleanupRef.current?.();
    clickCleanupRef.current = null;
  }, []);

  return (
    <UplotReact
      options={options}
      data={data}
      onCreate={handleCreate}
      onDelete={handleDelete}
    />
  );
});

// Memoized virtualized channel row: label, zero-line, and overdrawn uPlot lane positioned at
// its absolute offset inside the full-height virtual scroll track.
const UnstackedChannelRow = memo(function UnstackedChannelRow({
  rowId,
  rowName,
  rowColor,
  top,
  plotWidth,
  plotHeight,
  windowSize,
  startTime,
  yScale,
  isDarkMode,
  syncKey,
  filteredRows,
  crosshairPos,
  onPlotOverlayClick,
  onLabelClick,
}) {
  return (
    <div
      style={{
        position: 'absolute',
        top,
        left: 0,
        right: 0,
        height: plotHeight,
        overflow: 'visible',
        borderBottom: `1px solid ${isDarkMode ? ROW_DIVIDER_COLOR_DARK : ROW_DIVIDER_COLOR_LIGHT}`,
      }}
    >
      {/* Channel/Montage Row name label */}
      <span
        className={`absolute left-0 top-1/2 -translate-y-1/2 text-xs text-center select-none z-10 px-0.5 truncate ${crosshairPos ? 'cursor-pointer' : 'cursor-not-allowed'}`}
        style={{ width: Y_AXIS_WIDTH }}
        title={
          crosshairPos
            ? `${rowName} — click to move the 3D cursor to this electrode's position`
            : `${rowName} — click to move the 3D cursor to this electrode's position (unavailable: load an electrode positions file first)`
        }
        onClick={() => crosshairPos && onLabelClick(crosshairPos)}
      >
        {rowName}
      </span>
      {/* Zero-line at y=0, aligned with the plot area (not drawn by uPlot to avoid grid issues) */}
      <div
        className="absolute pointer-events-none"
        style={{
          top: '50%',
          left: Y_AXIS_WIDTH,
          right: PLOT_RIGHT_PAD,
          height: 1,
          backgroundColor: isDarkMode ? ZERO_LINE_COLOR_DARK : ZERO_LINE_COLOR_LIGHT,
        }}
      />
      {/* Canvas wrapper — absolutely positioned to center the taller canvas in the lane */}
      <div
        style={{
          position: 'absolute',
          top: -((plotHeight * (OVERDRAW - 1)) / 2),
          left: 0,
        }}
      >
        <MemoChannelPlot
          rowId={rowId}
          rowColor={rowColor}
          plotWidth={plotWidth}
          plotHeight={plotHeight}
          windowSize={windowSize}
          startTime={startTime}
          yScale={yScale}
          isDarkMode={isDarkMode}
          syncKey={syncKey}
          filteredRows={filteredRows}
          onPlotOverlayClick={onPlotOverlayClick}
        />
      </div>
    </div>
  );
});

// Memoized fixed x-axis strip below the channel scroll container. Avoids tearing down and
// recreating its synced uPlot instance on yScale, ESI, snapshot, or electrode-match updates.
const MemoXAxisStrip = memo(function MemoXAxisStrip({
  plotWidth,
  height,
  axisColor,
  syncKey,
  startTime,
  windowSize,
  timestamps,
}) {
  const cursor = useMemo(
    () => ({ sync: { key: syncKey }, drag: NO_DRAG_CURSOR }),
    [syncKey]
  );

  const scales = useMemo(
    () => ({ x: { time: false, range: [startTime, startTime + windowSize] } }),
    [startTime, windowSize]
  );

  const axes = useMemo(
    () => [
      {
        stroke: axisColor,
        size: 40,
        space: X_AXIS_GRID_SPACE,
        grid: { show: false },
      },
      { show: false },
    ],
    [axisColor]
  );

  const options = useMemo(
    () => ({
      width: plotWidth,
      height,
      cursor,
      scales,
      axes,
      series: X_AXIS_SERIES,
      legend: HIDDEN_LEGEND,
      padding: CHANNEL_PADDING,
    }),
    [plotWidth, height, cursor, scales, axes]
  );

  const data = useMemo(() => [timestamps ?? EMPTY_TIMESTAMPS], [timestamps]);

  return <UplotReact options={options} data={data} onCreate={NOOP} onDelete={NOOP} />;
});

// Builds uPlot options for a channel plot — either a single unstacked lane (one series) or
// the stacked overlay (one series per channel, sharing one uPlot instance). Called once per
// render for however many uPlot instances are showing (one per row when unstacked, one total
// when stacked).
const buildChannelOptions = ({
  isDarkMode,
  syncKey,
  width,
  height,
  windowSize,
  startTime,
  yScale,
  color, // unstacked: single trace color ('red'|'blue'|...) or null/undefined for the theme default. stacked: array of those, one per channel
  stacked = false, // true: one series per channel, no OVERDRAW — the plot already fills the whole channel area, so there's no adjacent lane for a peak to bleed into. false (default): single series, y-range extended by OVERDRAW so peaks bleed into adjacent lanes instead of clipping
  onSeriesFocus, // stacked only: (colorIdx: number | null) => void — fires when the cursor's nearest series changes, already converted from uPlot's 1-based seriesIdx to a plain index into the `color` array passed in
}) => {
  const defaultStroke = isDarkMode ? 'rgba(255, 255, 255, 0.8)' : 'rgba(0, 0, 0, 0.8)';
  const gridColor = isDarkMode ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.05)';
  const colors = stacked ? color : [color];
  // Asymptotic decay from STACKED_OPACITY_START_PCT at the minimum stacked count (2 channels)
  // toward the floor — STACKED_OPACITY_HALF_LIFE is how many channels beyond 2 it takes to
  // fall halfway there.
  //              min |  buffer | asympt. fraction
  // opacity(n) =  c  + (s - c) * b / (b + n - 2)
  // where s = start, c = floor, b = half-life, n = channel count
  const stackedStrokeOpacityPct =
    STACKED_OPACITY_FLOOR_PCT +
    ((STACKED_OPACITY_START_PCT - STACKED_OPACITY_FLOOR_PCT) * STACKED_OPACITY_HALF_LIFE) /
      (STACKED_OPACITY_HALF_LIFE + colors.length - 2);
  // uPlot's cursor.focus only dims the OTHER series — it never brightens the focused one, so
  // once every stroke is already this faint, hovering doesn't produce a visible highlight at
  // all. The setSeries hook below manually swaps the focused series to fullStroke instead.
  const fadedStroke = (c) =>
    stacked
      ? `color-mix(in srgb, ${c ?? defaultStroke} ${stackedStrokeOpacityPct}%, transparent)`
      : (c ?? defaultStroke);
  const fullStroke = (c) => c ?? defaultStroke;
  // Read by each series' stroke() below on every uPlot-driven redraw — setSeries just
  // reassigns this, no manual u.redraw() needed (see fadedStroke's comment above)
  let focusedSeriesIdx = null;

  return {
    width,
    height,
    background: 'rgba(0,0,0,0)', // transparent so peaks from adjacent channels show through
    // cursor y: disables horizontal crosshair (only want vertical (x) one to mark snapshot timepoint)
    //        sync: links panning/zooming one plot to every other uPlot instance with the same key
    //        focus: (stacked only) marks the series nearest the cursor within prox pixels as focussed, dimming the other
    cursor: {
      y: false,
      sync: { key: syncKey },
      focus: stacked ? { prox: 15 } : undefined,
      drag: NO_DRAG_CURSOR,
    },
    // hooks holds an array of callback uplos calls at specific moments (setData, draw, setCursor, setSeries, etc)
    // in our case: cursor.focus is the detector and hooks.setSeries is the notifier
    // when setSeries gets triggered (by cursor focus) it takes the uPlot instance and the index,
    // converts uPlot's 1-based seriesIdx (0 is the x-series) to a plain colors-array index
    // right here, and calls onSeriesFocus with that. It also records the raw seriesIdx into
    // focusedSeriesIdx, which each series' stroke() function (below) reads on its own — see
    // focusedSeriesIdx's comment above for why nothing here calls u.redraw() itself
    hooks: stacked
      ? {
          setSeries: [
            (u, seriesIdx) => {
              const colorIdx = seriesIdx != null ? seriesIdx - 1 : null;
              focusedSeriesIdx = colorIdx;
              onSeriesFocus?.(colorIdx);
            },
          ],
        }
      : undefined,
    scales: {
      x: { time: false, range: [startTime, startTime + windowSize] },
      // y-range is extended by OVERDRAW so the center plotHeight pixels show ±yScale,
      // while the overdraw areas above/below render values beyond ±yScale
      y: { range: stacked ? [-yScale, yScale] : [-yScale * OVERDRAW, yScale * OVERDRAW] },
    },
    axes: [
      {
        show: true, // must be true for uPlot to draw the grid at all; everything but the grid itself is hidden below
        size: 0, // no reserved vertical space below plot for the tick marks/labels — labels live in the fixed x-axis strip instead
        ticks: { show: false }, // no little perpendicular tick mark poking out the axis baseline
        border: { show: false }, // no solid baseline along axis
        values: () => [], // no tick labels (an empty array skips uPlot's label-draw loop entirely)
        space: X_AXIS_GRID_SPACE, // keeps the same min tick spacing as the x-axis strip so gridlines line up with its labels
        grid: { show: true, stroke: gridColor, width: 1 },
      },
      { show: false }, // y-axis hidden; left padding below takes its place
    ],
    // Stacked strokes go through color-mix (same technique EegMontageEditor uses for its row tint) so overlapping traces darken instead of hiding each other.
    // stroke is a function (stacked only) so uPlot re-evaluates it on every redraw it already
    // does for focus changes, picking fullStroke for whichever series focusedSeriesIdx names
    series: [
      {},
      ...colors.map((c, i) => ({
        stroke: stacked
          ? () => (focusedSeriesIdx === i ? fullStroke(c) : fadedStroke(c))
          : fadedStroke(c),
        width: 1,
      })),
    ],
    legend: { show: false },
    padding: [0, PLOT_RIGHT_PAD, 0, Y_AXIS_WIDTH], // left padding replaces the hidden y-axis size; 0 top/bottom so overdraw areas aren't consumed by padding
  };
};

export const EegViewer = ({
  nvRef_eegtopo,
  provider,
  channelNames,
  onViewReady,
  onTopoNvReady,
  customElectrodes = [], // [{label,x,y,z, metrics?}] — owned by PatientView, loaded from a user-supplied .elc/.tsv file
  customElecPosFileName = null,
  inverseSolutionFileName = null, // filename (no extension) of the loaded inverse-solution file — owned by PatientView, passed down
  esiChannelMatchCount, // how many of the inverse solution's own channels have a same-named match in this recording — owned by PatientView, passed down
  esiChannelTotalCount, // paired with esiChannelMatchCount for the Inverse Solution status LED
  isEsiChannelMatchGoodForLed = false, // true only for a *full* match — a partial match means ESI can't compute at all
  esiNonEegChannelNames = [], // which of the model's own channels are matched by name but not themselves typed EEG — explains an amber/disabled state a bare match count can't
  droppedMontage = null, // {fileName, rows, channelTypes} — owned by PatientView (useEegFileIntake), the last .mtg file dropped, or {templateId} for a scene's montage template; applied once per new drop
  recordingView = null, // how a scene shows this recording, e.g. {startTime, windowSize, range, ...} (see getRecordingView); starting values, so only read on mount
  onElecPosFile,
  onElectrodeSnapshotChange,
  onChannelSnapshotChange,
  onChannelTypesChange, // channelSettings type per channelNames index, independent of any plot click — lets the Inverse Solution LED/ESI toggle react to a montage-editor type edit without waiting for a topo click
  onTopoHasContentChange, // whether the topography NiiVue canvas currently has a mesh, so PatientView can enable/disable the cross-panel rotation link accordingly
  electrodeRenderEnabled, // boolean — owned by PatientView => whether electrode 3D render is enabled
  onElectrodeRenderChange, // handle for electrodeRender changes
  esiEnabled, // boolean — owned by PatientView => whether the Electrical Source Imaging layer is shown
  onEsiEnabledChange, // handle for esiEnabled changes
  onChannelPositionClick, // handle for clicking the channel label to move the NiiVue cursor to that electrode's location
  getEegSceneRef, // hands PatientView a function that gives what a scene saves of this panel
  onFiles, // the shared intake (useFileIntake): routes this zone's drops to the EEG or imaging panel
}) => {
  // ─── Theme + recording ──────────────────────────────────────────────────────
  const { isDarkMode } = useTheme();
  const syncKey = 'eeg-sync'; // shared across all channels to link their interactions

  const tMax = provider.tMax; // total time span of the recording, in seconds
  const [scrubberHover, setScrubberHover] = useState(null);

  // ─── Layout + plot controls ─────────────────────────────────────────────────
  // Container measurement — plotWidth feeds uPlot options, channelAreaHeight drives plotHeight below
  const { containerRef, width: plotWidth, height: channelAreaHeight } = useContainerResize();

  // Drag-to-resize for the canvas row's min-height.
  const {
    rowRef,
    handleResizeStart,
    isDragging: isRowResizing,
    handleResetSize,
  } = useRowResize(MIN_PLOT_ROW_HEIGHT);

  // Channel count / x-range / time-step / y-range controls, plus their input handlers
  const {
    visibleChannelCount,
    visibleChannelCountStr,
    windowSize,
    windowSizeStr,
    startTime,
    setStartTime,
    setWindowSize,
    setWindowSizeStr,
    shiftTimeStepSize,
    shiftTimeStepSizeStr,
    yScale,
    yScaleStr,
    updateVisibleChannelCount,
    updateYScale,
    onVisibleChannelCountChange,
    onVisibleChannelCountBlur,
    onWindowSizeChange,
    onWindowSizeBlur,
    onShiftTimeStepChange,
    onShiftTimeStepBlur,
    onYScaleChange,
    onYScaleBlur,
    increaseWindowSize,
    decreaseWindowSize,
    forwardshiftStartTime,
    backwardshiftStartTime,
  } = useEegPlotControls({
    tMax,
    channelCount: channelNames.length,
    channelAreaHeight,
    initialStartTime: recordingView?.startTime,
    initialWindowSize: recordingView?.windowSize,
    initialShiftTimeStepSize: recordingView?.timeStep,
    initialVisibleChannelCount: recordingView?.visibleChannelCount,
    initialYScale: recordingView?.range,
  });

  const X_AXIS_HEIGHT = 45; // px reserved for the fixed x-axis strip below the scroll area
  const plotHeight =
    channelAreaHeight > 0 ? Math.floor(channelAreaHeight / visibleChannelCount) : 0;
  const axisColor = isDarkMode ? 'rgba(255, 255, 255, 0.8)' : 'rgba(0, 0, 0, 0.8)';

  // Timeline scrubber drag (pan/resize the visible window)
  const { scrubberRef, isDragging, startDrag } = useScrubberDrag({
    tMax,
    startTime,
    windowSize,
    setStartTime,
    setWindowSize,
    setWindowSizeStr,
  });

  // Signal onViewReady once the first measurement lands and charts have rendered
  const onViewReadyCalledRef = useRef(false);
  useEffect(() => {
    if (plotWidth > 0 && !onViewReadyCalledRef.current) {
      onViewReadyCalledRef.current = true;
      onViewReady?.();
    }
  }, [plotWidth, onViewReady]);

  // ─── EEG data buffer ────────────────────────────────────────────────────────
  // Buffer of EEG data around the visible window — reloads on big jumps, otherwise
  // keeps the previous buffer's data on screen until the new one arrives (no flash).
  const { timestamps, channels, bufferStart, bufferEnd, isLoading } = useEegBuffer(
    provider,
    startTime,
    windowSize
  );

  // Show a loading toast while the initial buffer loads, then update it to a success
  // message — self-contained so EegViewer reports its own status regardless of where
  // it's embedded. Later reloads keep showing the previous buffer's data, so no toast
  // is needed for those (isLoading is only true before the first buffer arrives).
  useEffect(() => {
    if (isLoading) {
      toast.loading('Loading EEG data…', { id: EEG_LOADING_TOAST_ID });
    } else {
      toast.success('EEG data loaded!', { id: EEG_LOADING_TOAST_ID });
    }
  }, [isLoading]);

  // Dismiss the toast if the viewer unmounts mid-load (e.g. resetting the EEG panel)
  useEffect(() => {
    return () => toast.dismiss(EEG_LOADING_TOAST_ID);
  }, []);

  // ─── View state: toggles, floating windows, snapshot timepoint ──────────────
  // Topography toggle, and the timepoint of the voltage snapshot (set by clicking the EEG plot)
  // shared by the topography, connectome, ESI and 3D-render views
  const [topoEnabled, setTopoEnabled] = useState(recordingView?.topographyEnabled ?? false);
  const [topoTimepoint, setTopoTimepoint] = useState(() => {
    // A scene's snapshot can lie outside the window it opens with, but not after the recording
    const time = recordingView?.snapshotTime ?? null;
    return time !== null && time <= provider.tMax ? time : null;
  });

  // hoveredLedHighlight indicates which StatusLED should light up when the disabled toggle
  // toggle (Topo/3D render/ESI) is hovered over => gives additional cue to user why it's disabled.
  // Set on the toggle's wrapper div rather than the <button> itself (disabled buttons don't reliably fire mouse events)
  const [hoveredLedHighlight, setHoveredLedHighlight] = useState(null); // 'electrodePosition' | 'inverseSolution' | 'stackEeg' | null
  // Topograph window only opens when the toggle is on (topoEnabled) AND once a EEGplot
  // click has produced a timepoint to show (topoTimepoint)
  const topoVisible = topoEnabled && topoTimepoint !== null;

  useEffect(() => {
    if (!esiEnabled || topoTimepoint === null) return;
    setStatus({
      message: `Electrical Source Imaging at ${topoTimepoint.toFixed(2)} s`,
      progress: 1,
      running: false,
      error: false,
    });
  }, [esiEnabled, topoTimepoint]);

  // EEG Global Filters window only opens when the button is pressed
  const [globalFiltersVisible, setGlobalFiltersVisible] = useState(false);

  // EEG Montage window only opens when the button is pressed
  const [montageVisible, setMontageVisible] = useState(false);

  // Toggle stacked vs unStacked EEG plot
  const [eegIsStacked, setEegIsStacked] = useState(recordingView?.stacked ?? false);

  // Index into displayRows the cursor is nearest to in the stacked overlay — null when
  // nothing's focused. Converted from uPlot's 1-based onSeriesFocus index right where it's
  // wired up below, so nowhere else needs to know about that offset.
  const [hoveredStackedChannelIdx, setHoveredStackedChannelIdx] = useState(null);

  // ─── Channel types + electrode positions ────────────────────────────────────
  // Electrode-position matching + recording-type (EEG/SEEG) auto-detection — feeds
  // channelSettings' initial seed below (see useChannelSettings) now that the manual
  // EEGTypeToggle is gone.
  const {
    detectedIsSeeg,
    electrodes,
    matched,
    isStandardElectrodes,
    standardTemplateId,
    standardTemplateName,
    electrodePositionMatchCount,
    electrodePositionTotalCount,
    isElectrodePositionMatchGoodForLed,
  } = useElectrodeMatching({
    channelNames,
    customElectrodes,
    customElecPosFileName,
  });

  // Per-channel type/bad-channel state, edited via the EegMontageEditor window — new
  // channels are seeded from the whole-recording auto-detection above; from then on the
  // per-channel value (and the majorityIsSeeg aggregate derived from it, below) is what
  // the rest of this component reads — detectedIsSeeg itself is never read again below.
  const defaultChannelType = detectedIsSeeg ? 'seeg' : 'eeg';
  const { channelSettings, applyChannelSettings } = useChannelSettings(
    channelNames,
    defaultChannelType,
    recordingView?.badChannels,
    recordingView?.channelTypes
  );

  // Channels per type — the per-type aggregates below are derived from it, and the Global
  // Filters window dims types without channels, since their filter currently affects nothing
  const channelCountByType = useMemo(
    () => countChannelsByType(channelNames, channelSettings),
    [channelNames, channelSettings]
  );

  const majorityIsSeeg = channelCountByType.seeg > channelCountByType.eeg;

  // Whether any channel is currently typed EEG — gates EegTopoViewer's 3D mesh tab, since
  // the scalp mesh has nothing to render without at least one EEG-typed channel.
  const hasEegChannels = channelCountByType.eeg > 0;

  // How many channels are typed EEG — the denominator for the mesh's "X / Y channels mapped"
  // footer. Using the whole recording's channel count there would read as if a mixed
  // EEG+SEEG recording with every EEG channel matched still had unmatched channels (the SEEG
  // ones, which were never eligible to match a scalp position template in the first place).
  const eegChannelCount = channelCountByType.eeg;

  // One channelSettings type per channelNames index — the snapshot (see useTimepointSnapshot
  // below) filters each channel with its type's global filters, and ESI rejects a channel it
  // needs that isn't itself typed EEG, even if its name happens to match.
  const channelTypes = useMemo(
    () => channelNames.map((name) => channelSettings[name]?.type),
    [channelNames, channelSettings]
  );
  // Reported upward if the channel types have changed (mirrors onTopoHasContentChange below) so
  // the Inverse Solution LED/ESI toggle can react to a montage-editor type edit immediately
  useEffect(() => {
    onChannelTypesChange?.(channelTypes);
  }, [channelTypes, onChannelTypesChange]);

  // One bad flag per channelNames index — the snapshot (see useTimepointSnapshot below) leaves
  // bad channels out of its common average. Memoized, like channelTypes: a new array on every
  // render would re-fire the ESI snapshot on every render.
  const badChannelFlags = useMemo(
    () => channelNames.map((name) => !!channelSettings[name]?.bad),
    [channelNames, channelSettings]
  );

  // ─── Montage + filters ──────────────────────────────────────────────────────
  // Bundled montage templates that fit this recording (see useMontageTemplates), listed in
  // the sidebar quick-select alongside the None/CAR/Custom presets below — looked up here
  // (rather than where it's applied, further down) so useMontageChannels can recognize a
  // live montage that exactly matches one of them.
  const montageTemplates = useMontageTemplates({
    channelNames,
    standardTemplateId,
    detectedIsSeeg,
  });
  // Montages saved in the recording itself (only TRC files have them), listed in the dropdown
  // under "From recording". None is applied on load: they're often general montages that name
  // channels this recording doesn't have, so there's no telling which one (if any) fits.
  const recordingMontages = useMemo(
    () => buildRecordingMontageTemplates(provider.montages, channelNames),
    [provider.montages, channelNames]
  );
  // Every file-backed montage the dropdown offers: the recording's own and the bundled ones
  const fileMontages = useMemo(
    () => [...recordingMontages, ...montageTemplates],
    [recordingMontages, montageTemplates]
  );

  // Montage row list (reference/color per displayed trace), edited via the same window's
  // montage-settings pane — kept separate from channelSettings since it's an array (can
  // later support arbitrary derived rows), not a per-channel record.
  const {
    montageChannels,
    applyMontageChannels,
    montageTemplate,
    customMontageChannels,
    applyMontageTemplate,
  } = useMontageChannels(channelNames, fileMontages);

  // Global frequency filters per channel type, edited via the Filter window. A montage row's own
  // filter value overrides these per field (see buildMontageDisplayRows / resolveRowFilters).
  const [globalFilters, setGlobalFilters] = useState(() =>
    recordingView?.globalFilters
      ? toGlobalFilters(recordingView.globalFilters, provider.fs)
      : DEFAULT_GLOBAL_FILTERS
  );

  // While a bundled 10-20 template is selected, its channels' 10-20 names are shown in brackets
  // after the recording's names (the other montages have no channelToTenTwenty)
  const channelToTenTwenty = useMemo(
    () => fileMontages.find(({ id }) => id === montageTemplate)?.channelToTenTwenty,
    [fileMontages, montageTemplate]
  );

  // Rows to render in the channel-plot area: one per non-bad channel (in channelNames
  // order) when no montage rows are configured, or the configured montage rows once any
  // exist — each named "channel - reference" (or just "channel" when unreferenced) and
  // filtered to drop rows whose channel/reference is bad. See buildMontageDisplayRows.
  const displayRows = useMemo(
    () =>
      buildMontageDisplayRows(
        channelNames,
        channelSettings,
        montageChannels,
        globalFilters,
        channelToTenTwenty
      ),
    [channelNames, channelSettings, montageChannels, globalFilters, channelToTenTwenty]
  );

  // Flags whether are there is currently a global filter or montage active
  const filtersActive = useMemo(() => hasActiveFilters(displayRows), [displayRows]);
  const montageActive = montageChannels.length > 0;
  // Whether any montage row has its own filters — those only change the traces, so the
  // topography window notes that they're not applied to it (raw rows: null = follows global)
  const hasMontageRowFilters = useMemo(() => hasActiveFilters(montageChannels), [montageChannels]);

  // visibleChannelCount is clamped inside useEegPlotControls against channelNames.length, which
  // doesn't account for bad channels or montage rows — reclamp against displayRows here too
  useEffect(() => {
    if (visibleChannelCount > displayRows.length && displayRows.length > 0) {
      updateVisibleChannelCount(displayRows.length);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- updateVisibleChannelCount isn't memoized
  }, [visibleChannelCount, displayRows.length]);

  // Keep raw scrollTop in a ref and commit scrollTop state only when the virtualized row-window
  // indices change, computing virtualWindow synchronously via useMemo so plotHeight /
  // channelAreaHeight / row-count changes take effect in the same render.
  const scrollTopRef = useRef(0);
  const [committedScrollTop, setCommittedScrollTop] = useState(0);
  const virtualWindow = useMemo(
    () =>
      computeVirtualRowWindow({
        scrollTop: committedScrollTop,
        viewportHeight: channelAreaHeight,
        rowHeight: plotHeight,
        rowCount: displayRows.length,
      }),
    [committedScrollTop, channelAreaHeight, plotHeight, displayRows.length]
  );

  const commitScrollTop = useCallback((nextScrollTop) => {
    scrollTopRef.current = nextScrollTop;
    setCommittedScrollTop((prev) => (prev === nextScrollTop ? prev : nextScrollTop));
  }, []);

  // Opens the channel list scrolled to where a scene has it
  useSceneChannelScroll({
    containerRef,
    firstVisibleChannel: recordingView?.firstVisibleChannel ?? null,
    rowHeight: eegIsStacked ? 0 : plotHeight,
    rowCount: displayRows.length,
    onScrollApplied: commitScrollTop,
  });

  // Re-sync live container scrollTop after stack/unstack toggles (which reset browser scrollTop
  // to 0) or row/viewport geometry changes so visible rows are never left unmounted/blank.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || eegIsStacked) return;
    const liveTop = el.scrollTop;
    scrollTopRef.current = liveTop;
    setCommittedScrollTop((prev) => (prev === liveTop ? prev : liveTop));
  }, [containerRef, eegIsStacked, plotHeight, channelAreaHeight, displayRows.length]);

  // What a scene saves of this panel (see videpeScene.js for the names). Read when the user saves,
  // so nothing has to be reported on every change
  const getTopographySceneRef = useRef(null); // the topography window's part, while it's open
  useImperativeHandle(getEegSceneRef, () => () => {
    const { montage, channelTypes: savedChannelTypes } = getSavedMontage({
      rows: montageChannels,
      channelNames,
      channelSettings,
      globalFilters,
      defaultType: defaultChannelType,
      templates: montageTemplates,
    });
    return {
      montage,
      recording: {
        startTime,
        windowSize,
        timeStep: shiftTimeStepSize,
        snapshotTime: topoTimepoint ?? undefined, // undefined values are left out of the file
        range: yScale,
        visibleChannelCount,
        // Stacked channels don't scroll. Rounded to less than a pixel
        firstVisibleChannel:
          eegIsStacked || plotHeight === 0
            ? undefined
            : Math.round((containerRef.current.scrollTop / plotHeight + 1) * 100) / 100,
        stacked: eegIsStacked,
        badChannels: channelNames.filter((name) => channelSettings[name]?.bad),
        channelTypes: savedChannelTypes,
        globalFilters: getSavedGlobalFilters(globalFilters),
      },
      topography: { enabled: topoEnabled, ...getTopographySceneRef.current?.() },
    };
  });

  // Applies a parsed montage file: a bundled template picked in the dropdown, or a file dropped
  // in a dropzone or passed on launch. `montage` is { name, rows, channelTypes }, already in the
  // recording's spelling. With keepGlobalFilters (a scene with its own global filters), filters in
  // the montage don't replace the global ones. keepChannelTypes (a scene's channel types, by
  // channel name) go before the montage's.
  const applyMontageFile = (montage, { keepGlobalFilters = false, keepChannelTypes } = {}) => {
    // Warn about any channel/reference the montage names that this recording doesn't
    // have — those rows still get applied to montageChannels state below (so the dropdown
    // keeps reflecting "this is the montage, as loaded"), but buildMontageDisplayRows
    // silently drops them from the waveform, which otherwise looks like a mystery
    // empty/partial montage.
    // 'average' and 'median' are references too, but not channels, so they can't be missing.
    const knownReferences = [...channelNames, ...SPECIAL_REFERENCES];
    const missingNames = new Set();
    for (const row of montage.rows) {
      if (!channelNames.includes(row.channel)) missingNames.add(row.channel);
      if (row.reference && !knownReferences.includes(row.reference))
        missingNames.add(row.reference);
    }
    if (missingNames.size > 0) {
      if (missingNames.size < 20) {
        toast(
          `"${montage.name}" applied.\nRecording is missing ${missingNames.size} ${missingNames.size > 1 ? 'channels' : 'channel'}.\nIt references: (${[...missingNames].join(', ')}) — these rows won't be shown.`,
          {
            icon: '⚠️',
          }
        );
      } else {
        toast(
          `"${montage.name}" applied.\nRecording is missing ${missingNames.size} channels.\nThese rows won't be shown.`,
          {
            icon: '⚠️',
          }
        );
      }
    }
    // Patch the type of every channel the montage names. A name not in this recording
    // still gets added (harmless — nothing reads channelSettings by iterating its keys).
    const nextChannelSettings = { ...channelSettings };
    const types = { ...montage.channelTypes, ...keepChannelTypes };
    for (const [name, type] of Object.entries(types)) {
      nextChannelSettings[name] = { ...nextChannelSettings[name], type };
    }
    applyChannelSettings(nextChannelSettings);

    // Extract the Global Filters from the montage
    const { clearedRows, extractedGlobalFilters } = keepGlobalFilters
      ? {
          clearedRows: clearGlobalRowFilters(montage.rows, nextChannelSettings, globalFilters),
          extractedGlobalFilters: {},
        }
      : extractGlobalFilters(montage.rows, nextChannelSettings);

    // Overwrite the current montage rows with the ones from the montage
    applyMontageChannels(
      clearedRows.map((row) => ({
        id: crypto.randomUUID(),
        ...row, // this preserves whatever channel, reference and color the file has per row
      }))
    );

    // Merge the global filters extracted from the montage into the current ones, per type
    const nextGlobalFilters = { ...globalFilters };
    for (const [type, typeFilters] of Object.entries(extractedGlobalFilters)) {
      nextGlobalFilters[type] = { ...globalFilters[type], ...typeFilters };
    }
    setGlobalFilters(nextGlobalFilters);
  };

  // Applies the droppedMontage prop: a parsed file, or the template a scene names by id
  const applyDroppedMontage = ({ fileName, templateId, ...montage }, options) => {
    if (!templateId) {
      applyMontageFile(
        { name: fileName, ...remapMontageToRecording(montage, channelNames) },
        options
      );
      return;
    }
    // Common Average Reference has no file: its rows are made from the recording's channels
    if (templateId === 'average') {
      applyMontageTemplate(templateId);
      return;
    }
    const template = montageTemplates.find(({ id }) => id === templateId);
    if (template)
      applyMontageFile(template, options); // already in the recording's spelling
    else
      toast(`Montage template "${templateId}" isn't available for this recording.`, {
        icon: '⚠️',
      });
  };

  // Applies a montage file dropped in either dropzone, through the same path as a bundled template:
  // converted to the recording's spelling first (like the montage editor's Load button), so a
  // file written with Fp1 works on a recording with FP1. Runs on mount too, for a file dropped
  // before this viewer existed. The ref makes sure each drop is applied only once — React's
  // StrictMode re-runs effects in development, which would otherwise repeat the toasts.
  const appliedDroppedMontageRef = useRef(null);
  const [openingMontage] = useState(droppedMontage); // a scene's montage is there from the start
  useEffect(() => {
    if (!droppedMontage || appliedDroppedMontageRef.current === droppedMontage) return;
    appliedDroppedMontageRef.current = droppedMontage;
    const isOpeningMontage = droppedMontage === openingMontage;
    applyDroppedMontage(droppedMontage, {
      keepGlobalFilters: isOpeningMontage && Boolean(recordingView?.globalFilters),
      keepChannelTypes: isOpeningMontage ? recordingView?.channelTypes : undefined,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- apply once per new drop only, not on every channelNames/channelSettings change
  }, [droppedMontage]);

  // Routes the sidebar template <select>'s value to the right apply function — a template id
  // (looked up in fileMontages) or one of the built-in preset strings.
  const applyTemplateSelection = (value) => {
    const template = fileMontages.find((t) => t.id === value);
    if (template) applyMontageFile(template);
    else applyMontageTemplate(value);
  };

  // ─── Signal pipeline: reference → filter → downsample ───────────────────────
  // Average/median reference series (see the diagram atop eegViewerUtils.js), computed once
  // per channel type from its good channels, for the montage rows — the topography/connectome/ESI snapshot
  // takes its own average of the filtered channels (see useTimepointSnapshot). Only the series
  // in use are computed: median for Med rows, average for Avg rows. Booleans as memo
  // dependencies, so montage edits that don't change which references are used don't recompute.
  const { needsAverage, needsMedian } = getNeededReferenceSeries(displayRows);
  const referenceSeries = useMemo(() => {
    if (!channels) return null;
    return computeReferenceSeriesByType(channels, channelTypes, badChannelFlags, {
      needsAverage,
      needsMedian,
    });
  }, [channels, channelTypes, badChannelFlags, needsAverage, needsMedian]);

  // Stage 1: derive (== subtract ref) + filter each buffered signal
  // - only re-runs on data/montage/filter-setting changes, not on pan/zoom/resize.
  // Filtering a big montage takes seconds, so it runs in pauseable steps (filterMontageRows)
  // and a newer run cancels the previous one. Until a run finishes, the previous result stays
  // on screen. The samples are stored together with the timestamps they were computed from,
  // so a new buffer's timestamps are never paired with the old buffer's samples. The buffer's
  // time range and the displayRows are stored too, so the spinner below can tell the drawn
  // traces are out of date.
  const [filteredRows, setFilteredRows] = useState(null); // { timestamps, bufferStart, bufferEnd, displayRows, samplesByRowId }
  useEffect(() => {
    if (!channels) return undefined;
    const controller = new AbortController();
    filterMontageRows(channels, displayRows, referenceSeries, provider.fs, {
      signal: controller.signal,
    })
      .then((samplesByRowId) =>
        setFilteredRows({ timestamps, bufferStart, bufferEnd, displayRows, samplesByRowId })
      )
      .catch((error) => {
        // a cancelled run ends in an AbortError on purpose, so ignore it; re-throw real errors
        if (error.name !== 'AbortError') throw error;
      });
    // inputs changed (or the viewer closed): cancel this run, a newer one takes over
    return () => controller.abort();
  }, [channels, timestamps, bufferStart, bufferEnd, provider.fs, displayRows, referenceSeries]);

  // Auto-fit the y-range once, when the first filtered buffer arrives — gain differs a lot
  // between recordings, so a fixed default range is too flat or too clipped for most files.
  // Only once per mount (i.e. per loaded file): after that the range is the user's to set,
  // so later re-filters (pan to a new buffer, montage/filter edits) never touch it again.
  // A scene's own range is kept, so nothing is fitted then.
  const hasAutoFittedYScaleRef = useRef(Boolean(recordingView?.range));
  useEffect(() => {
    if (hasAutoFittedYScaleRef.current || !filteredRows) return;
    hasAutoFittedYScaleRef.current = true; // set flag so this runs only once
    const autoYScale = computeAutoYScale([...filteredRows.samplesByRowId.values()]);
    if (autoYScale !== null) updateYScale(autoYScale);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- updateYScale isn't memoized
  }, [filteredRows]);

  // Stage 2 (stacked mode only): downsample all filtered rows for the overlaid butterfly plot.
  // Unstacked mode downsamples only the virtualized visible rows inside MemoChannelPlot.
  const stackedDisplayData = useMemo(() => {
    if (!eegIsStacked || plotWidth === 0 || !filteredRows || filteredRows.timestamps.length === 0) {
      return [];
    }
    const endTime = startTime + windowSize;
    const perRow = displayRows.map((row) => {
      const samples = filteredRows.samplesByRowId.get(row.id);
      return samples
        ? minMaxDownsample(filteredRows.timestamps, samples, startTime, endTime, plotWidth)
        : EMPTY_ROW_DATA;
    });
    if (perRow.length === 0 || perRow[0][0].length === 0) {
      return [];
    }
    return [perRow[0][0], ...perRow.map(([, ys]) => ys)];
  }, [eegIsStacked, filteredRows, displayRows, startTime, windowSize, plotWidth]);

  // Show the loading spinner while the drawn traces don't match the current view yet
  const isTracesPending =
    // first load: nothing filtered yet
    !filteredRows ||
    // montage/filter changed: traces are from the old settings, re-filter still running
    filteredRows.displayRows !== displayRows ||
    // window starts before the buffered data: new buffer still loading
    filteredRows.bufferStart > startTime ||
    // window ends after the buffered data; capped at tMax, since (tMax - windowSize) + windowSize can round above it
    filteredRows.bufferEnd < Math.min(startTime + windowSize, provider.tMax);

  // ─── Snapshot: topography / connectome / ESI ────────────────────────────────
  // Bad channels are hidden from topography/connectome/ESI entirely, not just excluded from
  // the reference calc — a bad electrode's position never appears as a node to plot, and
  // its own voltage never contributes to ESI's source-power computation (voltage set to 0).
  // `matched` (from useElectrodeMatching) is kept raw for EegMontageEditor's Pos-match indicator below,
  // which cares about position-file coverage independent of the current bad-channel flags.
  // visibleMatched 'type' for each match => buildElectrodeLayer in eegTopographyUtils.js uses it
  // to reconstruct proper connectome
  const visibleMatched = useMemo(
    () =>
      matched
        .filter((m) => !channelSettings[m.name]?.bad)
        .map((m) => ({ ...m, type: channelSettings[m.name]?.type })),
    [matched, channelSettings]
  );

  // Zeroes a bad channel's entry in an all-channel voltage array (channelNames-aligned) —
  // used for the ESI/matrix snapshot below, where entries can't simply be dropped (their
  // positions must stay aligned with channelNames/the inverse-solution model), only zeroed
  // out so they stop contributing real-looking data. Memoized so the onChannelSnapshotChange
  // wrapper below keeps a stable identity across renders — useTimepointSnapshot's effect
  // deliberately fires only when the snapshot changes, not on every re-render.
  const zeroBadChannelVoltages = useCallback(
    (voltages) => voltages.map((v, index) => (channelSettings[channelNames[index]]?.bad ? 0 : v)),
    [channelSettings, channelNames]
  );

  // Electrode/channel voltage snapshots at the clicked topography timepoint, lifted up to
  // PatientView for the intracranial connectome and ESI — always common-average-referenced
  // (see useTimepointSnapshot), independent of the montage row waveform above.
  const handleChannelSnapshotChange = useCallback(
    (snapshot) =>
      onChannelSnapshotChange?.({
        ...snapshot,
        voltages: zeroBadChannelVoltages(snapshot.voltages),
      }),
    [onChannelSnapshotChange, zeroBadChannelVoltages]
  );
  const { topoVoltages, topoVoltagesByChannel: rawTopoVoltagesByChannel } = useTimepointSnapshot({
    channels,
    badChannelFlags,
    globalFilters,
    topoTimepoint,
    timestamps,
    bufferStart,
    bufferEnd,
    provider,
    matched: visibleMatched,
    channelNames,
    channelTypes,
    isIntracranial: majorityIsSeeg,
    onElectrodeSnapshotChange,
    onChannelSnapshotChange: handleChannelSnapshotChange,
  });
  const topoVoltagesByChannel = useMemo(
    () => zeroBadChannelVoltages(rawTopoVoltagesByChannel),
    [rawTopoVoltagesByChannel, zeroBadChannelVoltages]
  );

  // The 3D mesh is a scalp surface — only EEG-typed matches belong on it, even if a channel
  // marked SEEG happens to share a name with a template position label. topoVoltages is
  // index-aligned with visibleMatched (see useTimepointSnapshot), so both are filtered by the
  // same predicate/order here to stay aligned.
  const eegMesh = useMemo(() => {
    const matched = [];
    const voltages = [];
    visibleMatched.forEach((m, i) => {
      if (m.type === 'eeg') {
        matched.push(m);
        voltages.push(topoVoltages[i]);
      }
    });
    return { matched, voltages };
  }, [visibleMatched, topoVoltages]);

  // Reports whether EegTopoViewer's NiiVue canvas currently has a mesh loaded — mirrors
  // the guard in EegTopoViewer's mesh-loading effect (no EEG channels, too few electrodes for a
  // surface, or no voltages skips the load) so PatientView can tell when the 3D scene it's
  // synced to is genuinely empty and disable the cross-panel rotation link accordingly. The
  // mesh stays loaded even while the matrix tab is the one showing (see EegTopoViewer), so
  // this doesn't need to track which of the two tabs is currently active.
  const topoHasContent =
    topoEnabled &&
    hasEegChannels &&
    electrodes?.length >= MIN_MESH_ELECTRODES &&
    eegMesh.voltages.length > 0;
  useEffect(() => {
    onTopoHasContentChange?.(topoHasContent);
  }, [topoHasContent, onTopoHasContentChange]);

  // ─── Keyboard + focus ───────────────────────────────────────────────────────

  const getScrubberWindowAtPosition = (clientX) => {
    const bar = scrubberRef.current?.getBoundingClientRect();
    if (!bar || bar.width <= 0 || tMax <= 0) return null;
    const ratio = (clientX - bar.left) / bar.width;
    const start = Math.max(0, Math.min(tMax - windowSize, ratio * tMax - windowSize / 2));
    return {
      start,
      midpoint: start + windowSize / 2,
    };
  };

  const updateScrubberHover = (clientX) => {
    const bar = scrubberRef.current?.getBoundingClientRect();
    if (!bar || bar.width <= 0 || tMax <= 0) {
      setScrubberHover(null);
      return;
    }
    const hoveredTime = ((clientX - bar.left) / bar.width) * tMax;
    if (hoveredTime >= startTime && hoveredTime <= startTime + windowSize) {
      setScrubberHover(null);
      return;
    }
    // The tooltip is fixed-positioned (see its render), so it's placed in viewport coordinates —
    // the cursor plus the scrubber's own edges to keep it within.
    setScrubberHover({
      ...getScrubberWindowAtPosition(clientX),
      clientX,
      barLeft: bar.left,
      barRight: bar.right,
      barTop: bar.top,
    });
  };

  // Centers the timeline tooltip on the cursor, but stops it at either end of the scrubber.
  // Its width is only known once it's rendered, so this runs as a layout effect — after React
  // writes the DOM but before the browser paints, so the unclamped position is never shown.
  const timelineTooltipRef = useRef(null);
  useLayoutEffect(() => {
    const tooltip = timelineTooltipRef.current;
    if (!tooltip || !scrubberHover) return;
    const { clientX, barLeft, barRight } = scrubberHover;
    const center = clampTooltipCenter(clientX, tooltip.offsetWidth, barLeft, barRight);
    tooltip.style.left = `${center}px`;
  }, [scrubberHover]);
  const timelineTooltipTime = scrubberHover ? formatTimelineTime(scrubberHover.midpoint) : null;

  // Clicking anywhere in the viewer (other than a button/input) moves keyboard focus to the
  // container so the shortcuts above become active, without stealing focus from form controls
  const viewerRef = useRef(null);
  const focusViewer = (e) => {
    // If the click originated from a button or input, don't move focus to the container
    // this allows users to click the controls and then use the keyboard without interruption, e.g. click the range input and then type a number or use the arrow keys to adjust it.
    if (e.target.closest('button, input, textarea, select')) return;
    // Otherwise, focus the container to enable keyboard shortcuts
    viewerRef.current?.focus();
  };

  // Keyboard navigation: Up/Down adjust range, Left/Right pan by the shift step,
  // Page Up/Down jump by a full window, Home/End jump to the start/end of the recording.
  const handleKeyDown = (e) => {
    // Guard clause to ignore key presses when focused on anything other than
    // the viewer container — this allows form controls to receive focus and handle their own key events
    if (e.target !== viewerRef.current) return;
    switch (e.key) {
      case 'ArrowUp':
        // Zoom in (halve the y-range)
        e.preventDefault(); // prevent arrow keys from scrolling the page
        updateYScale(yScale / 2);
        break;
      case 'ArrowDown':
        // Zoom out (double the y-range)
        e.preventDefault();
        updateYScale(yScale * 2);
        break;
      case 'ArrowLeft':
        // Pan left by the shift step
        e.preventDefault();
        backwardshiftStartTime();
        break;
      case 'ArrowRight':
        // Pan right by the shift step
        e.preventDefault();
        forwardshiftStartTime();
        break;
      case 'PageUp':
        // Jump back by a full window
        e.preventDefault();
        setStartTime((start) => Math.max(0, start - windowSize));
        break;
      case 'PageDown':
        // Jump forward by a full window
        e.preventDefault();
        setStartTime((start) => Math.min(tMax - windowSize, start + windowSize));
        break;
      case ' ':
        // Jump forward by a full window
        e.preventDefault();
        setStartTime((start) => Math.min(tMax - windowSize, start + windowSize));
        break;
      case 'Home':
        // Jump to the start of the recording
        e.preventDefault();
        setStartTime(0);
        break;
      case 'End':
        // Jump to the end of the recording
        e.preventDefault();
        setStartTime(tMax - windowSize);
        break;
      default:
        break;
    }
  };

  // ─── Plot rendering ─────────────────────────────────────────────────────────
  // Px position (from the plot area's left edge) of the vertical marker for topoTimepoint — the
  // timestamp the electrode voltage snapshot was taken at, shared by the topography, ESI, and
  // 3D-render views. Null hides the marker: no snapshot yet, or it's scrolled outside the window.
  const snapshotMarkerLeft =
    topoTimepoint !== null && topoTimepoint >= startTime && topoTimepoint <= startTime + windowSize
      ? Y_AXIS_WIDTH +
        ((topoTimepoint - startTime) / windowSize) * (plotWidth - Y_AXIS_WIDTH - PLOT_RIGHT_PAD)
      : null;

  // Stacking only makes sense with more than one channel — if bad-channel/montage edits drop
  // displayRows to ≤1 row while stacked, fall back to unstacked instead of leaving the view
  // showing a "Stacked" single trace behind a now-disabled toggle
  useEffect(() => {
    if (eegIsStacked && displayRows.length <= 1) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setEegIsStacked(false);
    }
  }, [eegIsStacked, displayRows.length]);

  // eegLabelClickId is the count how many times a eeg channel label has been clicked
  // this is used as unique ID to ensure clicking the same channelPos again still triggers
  // moving the cursor despite the state not having changed (=> still the same pos)
  const clickEegLabelIdRef = useRef(0);
  const onChannelPositionClickRef = useRef(onChannelPositionClick);
  useEffect(() => {
    onChannelPositionClickRef.current = onChannelPositionClick;
  }, [onChannelPositionClick]);

  const handleChannelLabelClick = useCallback((pos) => {
    onChannelPositionClickRef.current?.({
      pos,
      clickId: ++clickEegLabelIdRef.current,
    });
  }, []);

  // Converts a click on a uPlot overlay into a recording timestamp. Prefers clientX when a
  // real pointer event is present (handles clicks/taps without a prior mousemove where
  // u.cursor.left is still -10), and falls back to u.cursor.left for synthetic clicks.
  const handleUplotOverlayClick = useCallback((u, event) => {
    const rect =
      typeof event?.clientX === 'number' && typeof u.over?.getBoundingClientRect === 'function'
        ? u.over.getBoundingClientRect()
        : null;
    const t =
      rect && rect.width > 0
        ? u.posToVal(event.clientX - rect.left, 'x')
        : u.posToVal(u.cursor.left, 'x');
    if (Number.isFinite(t)) {
      event?.stopPropagation?.();
      setTopoTimepoint(t);
    }
  }, []);

  // Handles clicks across the entire EEG plot area at the shared container level rather than
  // per-channel u.over nodes. Because unstacked lanes overlap via OVERDRAW, a click whose
  // mousedown/mouseup crosses a lane boundary dispatches `click` on this common ancestor —
  // never on either .u-over — so listening here keeps every click/tap reliable.
  const handlePlotAreaClick = (event) => {
    const innerWidth = plotWidth - Y_AXIS_WIDTH - PLOT_RIGHT_PAD;
    if (innerWidth <= 0) return;
    const plotLeft = event.currentTarget.getBoundingClientRect().left + Y_AXIS_WIDTH;
    const relX = event.clientX - plotLeft;
    if (relX < 0 || relX > innerWidth) return;
    const t = startTime + (relX / innerWidth) * windowSize;
    if (Number.isFinite(t)) {
      setTopoTimepoint(t);
    }
  };

  // Pre-compute each display row's 3D crosshair target once per displayRows/matched change so
  // virtualized UnstackedChannelRow props keep stable references across unrelated renders.
  const crosshairPosByRowId = useMemo(() => {
    const byId = Object.create(null);
    for (const row of displayRows) {
      byId[row.id] = getRowCrosshairPosition(row, matched);
    }
    return byId;
  }, [displayRows, matched]);

  const handleChannelScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el || eegIsStacked || plotHeight <= 0) return;
    const nextScrollTop = el.scrollTop;
    scrollTopRef.current = nextScrollTop;
    setCommittedScrollTop((prevScrollTop) => {
      const prevWin = computeVirtualRowWindow({
        scrollTop: prevScrollTop,
        viewportHeight: channelAreaHeight,
        rowHeight: plotHeight,
        rowCount: displayRows.length,
      });
      const nextWin = computeVirtualRowWindow({
        scrollTop: nextScrollTop,
        viewportHeight: channelAreaHeight,
        rowHeight: plotHeight,
        rowCount: displayRows.length,
      });
      return prevWin.startIndex === nextWin.startIndex && prevWin.endIndex === nextWin.endIndex
        ? prevScrollTop
        : nextScrollTop;
    });
  }, [containerRef, eegIsStacked, channelAreaHeight, plotHeight, displayRows.length]);

  const stackedClickCleanupRef = useRef(null);
  const handleStackedCreate = useCallback(
    (u) => {
      stackedClickCleanupRef.current?.();
      const handler = (event) => handleUplotOverlayClick(u, event);
      u.over.addEventListener('click', handler);
      stackedClickCleanupRef.current = () => {
        u.over?.removeEventListener?.('click', handler);
      };
    },
    [handleUplotOverlayClick]
  );
  const handleStackedDelete = useCallback(() => {
    stackedClickCleanupRef.current?.();
    stackedClickCleanupRef.current = null;
  }, []);

  // Current default view: virtualized unstacked channel rows, mounting only the visible lanes
  // plus a small overscan buffer while preserving full scroll height and OVERDRAW peak bleed.
  const renderUnstackedPlots = () => {
    const visibleRows = [];
    for (let rowIndex = virtualWindow.startIndex; rowIndex <= virtualWindow.endIndex; rowIndex++) {
      const row = displayRows[rowIndex];
      if (!row) continue;
      visibleRows.push(
        <UnstackedChannelRow
          key={row.id}
          rowId={row.id}
          rowName={row.name}
          rowColor={row.color}
          top={rowIndex * plotHeight}
          plotWidth={plotWidth}
          plotHeight={plotHeight}
          windowSize={windowSize}
          startTime={startTime}
          yScale={yScale}
          isDarkMode={isDarkMode}
          syncKey={syncKey}
          filteredRows={filteredRows}
          crosshairPos={crosshairPosByRowId[row.id] ?? null}
          onPlotOverlayClick={handleUplotOverlayClick}
          onLabelClick={handleChannelLabelClick}
        />
      );
    }

    return (
      <div
        className="relative"
        style={{ height: virtualWindow.totalHeight }}
        onClick={handlePlotAreaClick}
      >
        {/* Snapshot marker — one continuous vertical line spanning every channel, at the
            timepoint for the current topography/ESI/3D-render voltages. Rendered once
            here (rather than per-row) so there's no seam at each row's border, and placed
            before the rows so it paints behind their canvases like the zero-line does. */}
        {snapshotMarkerLeft !== null && (
          <div
            data-testid="snapshot-marker"
            className="absolute pointer-events-none top-0 bottom-0 w-0.25"
            style={{
              left: snapshotMarkerLeft,
              backgroundColor: 'var(--c-secondary)',
            }}
          />
        )}
        {visibleRows}
      </div>
    );
  };

  // Memoized — uplot-react recreates the whole uPlot instance if any nested option object
  // changes reference, which would wipe cursor focus state on every hover-triggered render
  const stackedPlotOptions = useMemo(
    () =>
      buildChannelOptions({
        isDarkMode,
        syncKey,
        width: plotWidth,
        height: channelAreaHeight,
        windowSize,
        startTime,
        yScale,
        color: displayRows.map((row) => row.color),
        stacked: true,
        onSeriesFocus: setHoveredStackedChannelIdx,
      }),
    [isDarkMode, syncKey, plotWidth, channelAreaHeight, windowSize, startTime, yScale, displayRows]
  );

  const renderStackedPlots = () => (
    <div className="relative" onClick={handlePlotAreaClick}>
      {/* Snapshot marker — one continuous vertical line spanning every channel, at the
          timepoint for the current topography/ESI/3D-render voltages. Rendered once
          here (rather than per-row) so there's no seam at each row's border, and placed
          before the rows so it paints behind their canvases like the zero-line does. */}
      {snapshotMarkerLeft !== null && (
        <div
          data-testid="snapshot-marker"
          className="absolute pointer-events-none top-0 bottom-0 w-0.25"
          style={{
            left: snapshotMarkerLeft,
            backgroundColor: 'var(--c-secondary)',
          }}
        />
      )}
      {/* Single lane filling the whole channel area — same height a lane would get if
          visibleChannelCount were 1, since every channel is overlaid into this one plot */}
      <div
        style={{
          height: channelAreaHeight,
          overflow: 'visible',
          borderBottom: `1px solid ${isDarkMode ? ROW_DIVIDER_COLOR_DARK : ROW_DIVIDER_COLOR_LIGHT}`,
        }}
        className="relative"
      >
        {/* Row name label — shows the hovered channel's name while the cursor is near a trace
            (see onSeriesFocus below), falling back to the plain "Stacked" label otherwise */}
        <span
          className="absolute left-0 top-1/2 -translate-y-1/2 text-xs text-center select-none z-10 px-0.5 truncate"
          style={{ width: Y_AXIS_WIDTH }}
          title={`Stacked EEG/Montage channels (n=${displayRows.length})`}
        >
          {displayRows[hoveredStackedChannelIdx]?.name ?? 'Stacked'}
        </span>
        {/* Zero-line at y=0, aligned with the plot area (not drawn by uPlot to avoid grid issues) */}
        <div
          className="absolute pointer-events-none"
          style={{
            top: '50%',
            left: Y_AXIS_WIDTH,
            right: PLOT_RIGHT_PAD,
            height: 1,
            backgroundColor: isDarkMode ? ZERO_LINE_COLOR_DARK : ZERO_LINE_COLOR_LIGHT,
          }}
        />
        {/* Canvas wrapper — no OVERDRAW/offset here (unlike the unstacked lanes): the canvas
            is exactly as tall as its container, since there's no adjacent lane for a peak to
            bleed into once this plot already fills the whole channel area */}
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
          }}
        >
          <UplotReact
            options={stackedPlotOptions}
            data={stackedDisplayData}
            onCreate={handleStackedCreate}
            onDelete={handleStackedDelete}
          />
        </div>
      </div>
    </div>
  );

  // ─── Render ─────────────────────────────────────────────────────────────────
  return (
    <>
      {/* min-h-full (not h-full) so this box grows with a dragged-taller plot row, keeping the
          absolute keyboard-hint icon below anchored to the real bottom instead of overlapping it */}
      {/* tabIndex + onKeyDown make the viewer keyboard-navigable once focused (see handleKeyDown) */}
      <div
        ref={viewerRef}
        data-testid="eeg-viewer-container"
        className="w-full min-h-full pb-2.5 px-2 flex flex-col group/viewer relative focus:outline-solid focus:outline-2 focus:outline-secondary focus:-outline-offset-2"
        tabIndex={0}
        onMouseDown={focusViewer}
        onKeyDown={handleKeyDown}
      >
        {/* Keyboard shortcut hint — bottom-right corner of the viewer pane.
            Uses a custom hover tooltip instead of the native title attribute, since native
            tooltips have a long built-in show delay — long enough that clicking the icon (to
            focus the viewer) often fired before the tooltip ever appeared. */}
        <div className="absolute bottom-18 right-3 z-20 group/tip">
          <div className="text-foreground/40 hover:text-foreground/80 group-focus/viewer:text-secondary transition-colors cursor-help">
            <Keyboard size={18} />
          </div>
          <div
            role="tooltip"
            className={cn(
              'opacity-0 invisible transition-opacity duration-250 ease-in', // fades in/out on hover
              'group-hover/tip:opacity-100 group-hover/tip:visible',
              'absolute bottom-full right-0 z-30 mb-1 w-max', // positioned above the icon, right-aligned
              'rounded-md border border-border bg-surface shadow-[var(--c-shadow)]', // card look
              'px-2 py-2 text-xs text-foreground' // spacing & text
            )}
          >
            <p className="mb-1.5 max-w-[250px]">
              Click the EEG viewer to enable keyboard navigation (
              <span className="text-secondary font-bold">blue </span>outline when active):
            </p>
            <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
              <span className="text-foreground/60">↑ / ↓</span>
              <span>Range adjustment up/down</span>
              <span className="text-foreground/60">← / →</span>
              <span>Move a time step back/forward</span>
              <span className="text-foreground/60">Space</span>
              <span>Jump a time window forward</span>
              <span className="text-foreground/60">Page ↑ / ↓</span>
              <span>Jump a time window back/forward</span>
              <span className="text-foreground/60">Home / End</span>
              <span>Jump to start/end</span>
            </div>
          </div>
        </div>
        {/* Plot row: sidebar + channel plots side by side; flex-1 so controls sit below.
            No min-h-0 here on purpose — its min-height stays content-based so the row can
            never shrink below the channel-area floor + x-axis + scrubber + controls. When the
            pane gets shorter than that, the viewer overflows and the pane scrolls (see the
            MIN_CHANNEL_AREA_HEIGHT floor below) rather than the fixed rows overlapping. */}
        <div
          ref={rowRef}
          data-testid="eeg-plot-row"
          className="flex-1 flex flex-row"
          style={{ minHeight: MIN_PLOT_ROW_HEIGHT }}
        >
          {/* Left sidebar: Topo/3D/ESI toggles at the top with the Channels controls directly below them, Montage pinned to the bottom-left corner */}
          <div className="shrink-0 flex flex-col px-1">
            <div className="flex flex-col gap-1 pl-7 pt-5 sm:pt-7">
              {/* EEG Topography Toggle*/}
              <div
                className=""
                onMouseEnter={() =>
                  !electrodes?.length && setHoveredLedHighlight('electrodePosition')
                }
                onMouseLeave={() => setHoveredLedHighlight(null)}
              >
                <button
                  type="button"
                  className="button size-icon"
                  title={
                    electrodes?.length > 0
                      ? `${topoEnabled ? 'Close Topograph Map' : 'EEG Topograph Map. If enabled: click EEG plot to generate an EEG Topography map at selected timestamp (requires known electrode positions)'}`
                      : 'EEG Topograph Map. Requires known electrode positions'
                  }
                  aria-label={`${topoEnabled ? 'Disable' : 'Enable'} Topograph Map`}
                  aria-pressed={topoEnabled}
                  disabled={!electrodes?.length}
                  onClick={() => setTopoEnabled(!topoEnabled)}
                >
                  <Map size={ICON_SIZE} />
                </button>
              </div>
              {/* 3D Electrode Render Toggle*/}
              <div
                className=""
                onMouseEnter={() =>
                  (!electrodes?.length || isStandardElectrodes) &&
                  setHoveredLedHighlight('electrodePosition')
                }
                onMouseLeave={() => setHoveredLedHighlight(null)}
              >
                <button
                  type="button"
                  className="button size-icon"
                  title={
                    electrodes?.length > 0 && !isStandardElectrodes
                      ? `${electrodeRenderEnabled ? 'Close 3D Electrode Rendering' : 'Open 3D Electrode Rendering'}`
                      : majorityIsSeeg
                        ? '3D Electrode Rendering. Requires known electrode positions'
                        : "3D Electrode Rendering. Requires a patient-specific electrode position file — the fsaverage_1005 (FreeSurfer) template is only an indicative layout, not this patient's actual head geometry"
                  }
                  aria-label={`${electrodeRenderEnabled ? 'Hide' : 'Show'} 3D Electrode Rendering`}
                  aria-pressed={electrodeRenderEnabled}
                  disabled={!electrodes?.length || isStandardElectrodes}
                  onClick={() => onElectrodeRenderChange(!electrodeRenderEnabled)}
                >
                  <Box size={ICON_SIZE} />
                </button>
              </div>
              {/* Electrical Source Imaging (ESI) Toggle*/}
              <div
                className=""
                onMouseEnter={() =>
                  (!inverseSolutionFileName || !isEsiChannelMatchGoodForLed) &&
                  setHoveredLedHighlight('inverseSolution')
                }
                onMouseLeave={() => setHoveredLedHighlight(null)}
              >
                <button
                  type="button"
                  className="button size-icon"
                  title={
                    inverseSolutionFileName && isEsiChannelMatchGoodForLed
                      ? `${esiEnabled ? 'Disable Electrical Source Imaging' : 'Electrical Source Imaging. If enabled: click EEG plot to compute source power at selected timestamp'}`
                      : inverseSolutionFileName
                        ? esiNonEegChannelNames.length > 0
                          ? 'Electrical Source Imaging not available when not all required channels have type EEG'
                          : 'Electrical Source Imaging. Inverse solution channels do not fully match this recording'
                        : 'Electrical Source Imaging. Requires a loaded inverse solution'
                  }
                  aria-label={`${esiEnabled ? 'Disable' : 'Enable'} Electrical Source Imaging`}
                  aria-pressed={esiEnabled}
                  disabled={!inverseSolutionFileName || !isEsiChannelMatchGoodForLed}
                  onClick={() => {
                    const next = !esiEnabled;
                    onEsiEnabledChange(next);
                    if (next && topoTimepoint === null) {
                      setStatus({
                        message: 'ESI enabled — click any time point on the EEG trace',
                        progress: 0,
                        running: false,
                        error: false,
                      });
                    }
                  }}
                >
                  <LocateFixed size={ICON_SIZE} />
                </button>
              </div>
            </div>

            {/* Channel Controls — vertically centred between the toggles and Filters/Montage, and
                right-aligned so the box's open side sits next to the plots */}
            <div className="flex-1 flex flex-row items-center justify-end my-5 sm:my-10">
              <div className="flex flex-row items-center gap-1 py-1 border-border/50 border-1 border-r-0 rounded-tl-md rounded-bl-md">
                <span className="text-xs text-foreground/60 whitespace-nowrap [writing-mode:vertical-rl] rotate-180 select-none pointer-events-none">
                  Channels
                </span>
                <div className="flex flex-col items-center gap-1">
                  <button
                    type="button"
                    className="button button-neutral size-icon"
                    onClick={() => updateVisibleChannelCount(visibleChannelCount + 10)}
                    title="Show more channels"
                    disabled={eegIsStacked}
                  >
                    <ListChevronsUpDown size={ICON_SIZE} />
                  </button>
                  <input
                    id="eeg-visible-channels"
                    type="number"
                    value={visibleChannelCountStr}
                    min={1}
                    max={displayRows.length}
                    style={{ width: inputWidth(visibleChannelCountStr) }}
                    onChange={onVisibleChannelCountChange}
                    onBlur={onVisibleChannelCountBlur}
                    className="text-center border border-border rounded px-1 py-0.5 text-sm bg-background text-foreground [appearance:textfield] disabled:opacity-40 disabled:cursor-not-allowed"
                    aria-label="Number of channels displayed"
                    disabled={eegIsStacked}
                  />
                  <button
                    type="button"
                    className="button button-neutral size-icon"
                    onClick={() => updateVisibleChannelCount(visibleChannelCount - 10)}
                    title="Show fewer channels"
                    disabled={eegIsStacked}
                  >
                    <ListChevronsDownUp size={ICON_SIZE} />
                  </button>
                  {/* Stack/Unstack EEG toggle — set apart from the channel-count buttons above */}
                  <div className="mt-2 flex">
                    <button
                      type="button"
                      className="button size-icon"
                      title={
                        displayRows.length > 1
                          ? `${eegIsStacked ? 'Unstack' : 'Stack'} EEG Plots`
                          : 'Stacking EEG plots requires more than 1 active channel'
                      }
                      aria-label={`${eegIsStacked ? 'Unstack' : 'Stack'} EEG Plots`}
                      aria-pressed={eegIsStacked}
                      disabled={displayRows.length <= 1}
                      onClick={() => setEegIsStacked(!eegIsStacked)}
                    >
                      {eegIsStacked ? (
                        <LayersArrowDown size={ICON_SIZE} />
                      ) : (
                        <Layers size={ICON_SIZE} />
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>
            {/* EEG Montage: opens the montage editor window for per-channel/row referencing,
                plus a quick template <select> below it that applies a preset straight to
                the live montage (no Apply/OK gate) — None always offered, Common Average
                Reference unless the recording is SEEG (a global average across depth contacts
                isn't a meaningful reference; still listed while it's the active montage, which
                the editor can build, so this <select> can show it), "Custom" only once a
                hand-built montage exists to switch back to. */}
            <div className="flex flex-col items-start gap-1 pb-1">
              <button
                type="button"
                className="button"
                onClick={() => setGlobalFiltersVisible((v) => !v)}
                data-active={filtersActive}
                title={
                  filtersActive ? 'Global EEG Filters (active)' : 'Global EEG Filters (inactive)'
                }
              >
                <Funnel size={ICON_SIZE * 0.75} />
                Filters
              </button>
              <button
                type="button"
                className="button"
                onClick={() => setMontageVisible((v) => !v)}
                data-active={montageActive}
                title={montageActive ? 'Montage (active)' : 'Montage (inactive)'}
              >
                <TableColumnsSplit className="scale-x-[-1]" size={ICON_SIZE * 0.75} />
                Montage
              </button>
              {/* w-26 with -mr-6: the negative margin cancels the extra 1.5rem in the sidebar's
                  width calculation (it still sizes as w-20), so the select overhangs into the
                  empty Y_AXIS_WIDTH padding left of the x-axis/scrubber instead of narrowing the
                  traces. relative z-10 keeps it above the right column, which would otherwise
                  paint over it and swallow its clicks. */}
              <select
                className="relative z-10 text-xs w-26 -mr-6 border border-border rounded bg-surface disabled:opacity-40 disabled:cursor-not-allowed"
                data-testid="montage-template-select"
                title={
                  montageVisible
                    ? 'Close the montage editor to apply a template'
                    : 'Montage template'
                }
                value={montageTemplate}
                onChange={(e) => applyTemplateSelection(e.target.value)}
                disabled={montageVisible}
              >
                <option value="none">No montage</option>
                {/* always listed so it can be found, but disabled until a montage has been
                    built in the editor — before that there's nothing to restore. The browser's
                    own disabled grey is meant for light backgrounds, so the theme colour is used
                    instead (a cursor can't be set: browsers ignore it on options) */}
                <option
                  value="custom"
                  disabled={!customMontageChannels}
                  className="disabled:text-foreground/50"
                >
                  {customMontageChannels ? 'Custom montage' : 'Custom montage (none set)'}
                </option>
                {(!detectedIsSeeg || montageTemplate === 'average') && (
                  <option value="average">CAR (Common Average Reference)</option>
                )}
                {montageTemplates.map((template) => (
                  <option key={template.id} value={template.id}>
                    {template.name}
                  </option>
                ))}
                {recordingMontages.length > 0 && (
                  <optgroup label="From recording">
                    {recordingMontages.map((montage) => (
                      <option key={montage.id} value={montage.id}>
                        {montage.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </div>
          </div>

          {/* flex-col so the scroll area and fixed x-axis strip stack vertically */}
          <div className="flex-1 min-w-0 flex flex-col">
            {/* relative wrapper: sized by flex layout, never by content. minHeight floors the
                channel-plot area so it stays viewable; once the pane is too short to honour
                this floor, the whole viewer overflows into the pane's scroll container instead
                of the plots collapsing to nothing. */}
            <div className="flex-1 relative" style={{ minHeight: MIN_CHANNEL_AREA_HEIGHT }}>
              {/* Loading spinner overlay — pointer-events-none so the plots underneath can
                  still be scrolled and clicked */}
              {isTracesPending && (
                <div
                  data-testid="eeg-loading-spinner"
                  className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none"
                >
                  <LoadingSpinner />
                </div>
              )}
              {/* containerRef is on the scroll div itself: absolute inset-0 fixes its size so
                content can never inflate it. scrollbar-gutter:stable always reserves the scrollbar
                lane so contentRect.width is stable and no horizontal scrollbar ever appears */}
              <div
                ref={containerRef}
                className="absolute top-2 left-0 bottom-0 right-0 overflow-y-auto themed-scrollbar"
                onScroll={handleChannelScroll}
                title={
                  visibleMatched.length > 0 && topoEnabled && !topoVisible
                    ? 'Click any channel to view the EEG topography for that time point'
                    : undefined
                }
                style={{ scrollbarGutter: 'stable' }}
              >
                {/* Wait for first measurements before rendering — avoids zero-size flash */}
                {plotWidth > 0 &&
                  plotHeight > 0 &&
                  (eegIsStacked ? renderStackedPlots() : renderUnstackedPlots())}
              </div>
            </div>

            {/* Fixed x-axis strip — always visible, never scrolls with the channels */}
            {plotWidth > 0 && (
              <div className="shrink-0" style={{ height: X_AXIS_HEIGHT }}>
                <MemoXAxisStrip
                  plotWidth={plotWidth}
                  height={X_AXIS_HEIGHT}
                  axisColor={axisColor}
                  syncKey={syncKey}
                  startTime={startTime}
                  windowSize={windowSize}
                  timestamps={timestamps}
                />
              </div>
            )}

            {/* Timeline scrubber: thumb position = startTime, thumb width = windowSize */}
            {plotWidth > 0 && (
              <div
                className="shrink-0 py-2"
                style={{
                  width: plotWidth,
                  paddingLeft: Y_AXIS_WIDTH,
                  paddingRight: PLOT_RIGHT_PAD,
                }}
              >
                <div
                  ref={scrubberRef}
                  data-testid="timeline-scrubber"
                  className="relative h-3 bg-surface cursor-pointer"
                  onMouseMove={(e) => updateScrubberHover(e.clientX)}
                  onMouseLeave={() => setScrubberHover(null)}
                  onMouseDown={(e) => {
                    const preview = getScrubberWindowAtPosition(e.clientX);
                    if (preview) setStartTime(preview.start);
                    setScrubberHover(null);
                  }}
                >
                  {/* Timeline thumb. left/width are clamped so the thumb can never extend past
                      the track's right edge — decimal-rounding in updateWindowSize can leave
                      windowSize a hair above tMax, which would otherwise push the thumb past
                      100% and overflow the panel (horizontal scrollbar / misaligned scrubber). */}
                  <div
                    data-testid="timeline-thumb"
                    style={{
                      left: `${Math.max(0, Math.min(100, (startTime / tMax) * 100))}%`,
                      width: `${Math.min(100 - (startTime / tMax) * 100, (windowSize / tMax) * 100)}%`,
                    }}
                    className={`absolute inset-y-0 cursor-grab active:cursor-grabbing ${isDragging ? 'bg-primary' : 'bg-border hover:bg-foreground'}`}
                    onMouseDown={(e) => startDrag(e, 'move')}
                  >
                    {/* Left resize handle — secondary-coloured line extending above and below the thumb */}
                    <div
                      data-testid="timeline-resize-left"
                      className="absolute left-0 w-0.75 cursor-ew-resize"
                      style={{ top: '-4px', bottom: '-4px', backgroundColor: 'var(--c-secondary)' }}
                      onMouseDown={(e) => startDrag(e, 'resize-left')}
                    />
                    {/* Right resize handle */}
                    <div
                      data-testid="timeline-resize-right"
                      className="absolute right-0 w-0.75 cursor-ew-resize"
                      style={{ top: '-4px', bottom: '-4px', backgroundColor: 'var(--c-secondary)' }}
                      onMouseDown={(e) => startDrag(e, 'resize-right')}
                    />
                  </div>
                  {/* Timeline tooltip: the time a click here would center the window on. Portaled
                      to <body> and fixed-positioned so it floats over the viewer — inside the
                      scrubber it stuck out past the panel near the end, added a horizontal
                      scrollbar and shifted the scrubber away from the cursor (jitter loop).
                      left is set by the layout effect next to updateScrubberHover. */}
                  {scrubberHover &&
                    createPortal(
                      <div
                        ref={timelineTooltipRef}
                        role="tooltip"
                        data-testid="timeline-tooltip"
                        className={cn(
                          'fixed z-50 -translate-x-1/2 -translate-y-full pointer-events-none', // floats above the scrubber, centered on the cursor
                          'whitespace-nowrap rounded border border-border bg-surface', // card look
                          'px-1 py-[2px] text-[13px] leading-none text-foreground tabular-nums' // spacing & text — leading-none drops the inherited 1.5 line height (extra space above/below the text); fixed-width digits so the box doesn't jitter while moving
                        )}
                        style={{ top: scrubberHover.barTop - TIMELINE_TOOLTIP_GAP }}
                      >
                        {timelineTooltipTime.time}
                        {/* dimmed so the clock reads first; the seconds match the x-axis */}
                        {timelineTooltipTime.seconds && (
                          <span className="opacity-60"> ({timelineTooltipTime.seconds})</span>
                        )}
                      </div>,
                      document.body
                    )}
                </div>
              </div>
            )}

            {/* Range: shrink/expand the shared y-range (all channels) */}
            {/* shrink-0 pins the controls at the bottom, never squeezed by the channel area.
                px-8 reserves room matching the keyboard hint icon (absolute bottom-right, see
                above) on both sides — flex-wrap can't otherwise see that icon, so without this
                the row stays unwrapped right up until its last button sits behind the icon. */}
            <div className="shrink-0 flex flex-wrap justify-center gap-x-4 gap-y-1 py-1 px-8">
              <div className="flex flex-col items-center gap-0.5 px-1 pb-1 border-border/50 border-1 border-t-0 rounded-bl-md rounded-br-md">
                <label htmlFor="eeg-range" className="text-xs text-foreground/60 select-none">
                  Range (µV)
                </label>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="button button-neutral size-icon"
                    onClick={() => updateYScale(yScale * 2)}
                    title="Zoom out"
                  >
                    <ZoomOut size={ICON_SIZE} />
                  </button>
                  <input
                    id="eeg-range"
                    type="number"
                    value={yScaleStr}
                    min={1}
                    style={{ width: inputWidth(yScaleStr) }}
                    onChange={onYScaleChange}
                    onBlur={onYScaleBlur}
                    className="text-center border border-border rounded px-1 py-0.5 text-sm bg-background text-foreground [appearance:textfield]"
                    aria-label="Range (µV)"
                  />
                  <button
                    type="button"
                    className="button button-neutral size-icon"
                    onClick={() => updateYScale(yScale / 2)}
                    title="Zoom in"
                  >
                    <ZoomIn size={ICON_SIZE} />
                  </button>
                </div>
              </div>

              {/* Time Step: move the x-range forward/backward by a user-defined step */}
              <div className="flex flex-col items-center gap-0.5 px-1 pb-1 border-border/50 border-1 border-t-0 rounded-bl-md rounded-br-md">
                <label htmlFor="eeg-time-step" className="text-xs text-foreground/60 select-none">
                  Time Step (s)
                </label>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="button button-neutral size-icon"
                    onClick={() => setStartTime(0)}
                    title="Jump to start"
                  >
                    <ChevronFirst size={15} />
                  </button>
                  <button
                    type="button"
                    className="button button-neutral size-icon"
                    onClick={backwardshiftStartTime}
                    title="Shift backward"
                  >
                    <ChevronLeft size={ICON_SIZE} />
                  </button>
                  <input
                    id="eeg-time-step"
                    type="number"
                    value={shiftTimeStepSizeStr}
                    min={1}
                    max={windowSize}
                    style={{ width: inputWidth(shiftTimeStepSizeStr) }}
                    onChange={onShiftTimeStepChange}
                    onBlur={onShiftTimeStepBlur}
                    className="text-center border border-border rounded px-1 py-0.5 text-sm bg-background text-foreground [appearance:textfield]"
                    aria-label="Time step (s)"
                  />
                  <button
                    type="button"
                    className="button button-neutral size-icon"
                    onClick={forwardshiftStartTime}
                    title="Shift forward"
                  >
                    <ChevronRight size={ICON_SIZE} />
                  </button>
                  <button
                    type="button"
                    className="button button-neutral size-icon"
                    onClick={() => setStartTime(tMax - windowSize)}
                    title="Jump to end"
                  >
                    <ChevronLast size={15} />
                  </button>
                </div>
              </div>

              {/* Window Size: increase/decrease the total visible x-range */}
              <div className="flex flex-col items-center gap-0.5 px-1 pb-1 border-border/50 border-1 border-t-0 rounded-bl-md rounded-br-md">
                <label htmlFor="eeg-window-size" className="text-xs text-foreground/60 select-none">
                  Window Size (s)
                </label>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="button button-neutral size-icon"
                    onClick={decreaseWindowSize}
                    title="Decrease window size"
                  >
                    <Minus size={ICON_SIZE} />
                  </button>
                  <input
                    id="eeg-window-size"
                    type="number"
                    value={windowSizeStr}
                    min={1}
                    style={{ width: inputWidth(windowSizeStr) }}
                    max={tMax}
                    onChange={onWindowSizeChange}
                    onBlur={onWindowSizeBlur}
                    className="text-center border border-border rounded px-1 py-0.5 text-sm bg-background text-foreground [appearance:textfield]"
                    aria-label="Window size (s)"
                  />
                  <button
                    type="button"
                    className="button button-neutral size-icon"
                    onClick={increaseWindowSize}
                    title="Increase window size"
                  >
                    <Plus size={ICON_SIZE} />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Persistent dropzone, always available once EEG is loaded (not just buried in the
            topography popup). Drops go through the shared intake (useFileIntake), like every
            other zone: electrode positions, inverse solutions and montages replace the current
            ones, imaging goes to the Neuroimaging panel, and a new recording is skipped while
            this one is loaded. accepted_formats only filters the file picker; drops take anything. */}
        <FileDropZone
          onFiles={onFiles}
          accepted_formats=".elc,.tsv,.mat,.mtg"
          label="Browse or drop electrode positions / inverse solution / montage"
          compact
          className="shrink-0 mb-2 mt-1"
        >
          {/* Makes it clear whether a custom electrode-position/inverse-solution file is
              currently active, rather than leaving the user to guess from the dropzone alone
              (which shows no state of its own in compact mode). shrink-0 keeps this block at
              its natural size instead of being squeezed as the panel is resized narrower. */}
          <div className="flex flex-col items-start gap-1 pr-2 mr-1 border-r border-border/50 text-[10px] text-foreground/60 shrink-0">
            <StatusLed
              label="Electrode Position"
              fileName={customElecPosFileName}
              matchCount={electrodePositionMatchCount}
              totalCount={electrodePositionTotalCount}
              isGoodMatch={isElectrodePositionMatchGoodForLed}
              defaultSourceLabel={standardTemplateName}
              highlighted={hoveredLedHighlight === 'electrodePosition'}
            />
            <StatusLed
              label="Inverse Solution"
              fileName={inverseSolutionFileName}
              matchCount={esiChannelMatchCount}
              totalCount={esiChannelTotalCount}
              isGoodMatch={isEsiChannelMatchGoodForLed}
              matchIssue={
                esiNonEegChannelNames.length > 0
                  ? "Alert: some required channels don't have EEG type"
                  : undefined
              }
              highlighted={hoveredLedHighlight === 'inverseSolution'}
            />
          </div>
        </FileDropZone>

        {/* Resize handle — drag down to grow the EEG plot area past flex size, drag up to shrink back.
          Once it reaches the row's natural flex size, further upward dragging has no effect,
          since min-height never shrinks a flex item below what it'd render at anyway. See useRowResize*/}
        <div
          data-testid="eeg-plot-resize-handle"
          className={`h-1.5 pointer-coarse:h-3 w-full shrink-0 cursor-row-resize rounded-sm select-none touch-none ${isRowResizing ? 'bg-primary' : 'bg-border hover:bg-secondary'}`}
          title="Drag to resize the EEG plot area, double-click to reset"
          onMouseDown={handleResizeStart}
          onTouchStart={handleResizeStart}
          onClick={handleResetSize}
        />
      </div>

      {/* Floating topography viewer */}
      {topoVisible && (
        <EegTopoViewer
          nvRef={nvRef_eegtopo}
          electrodes={electrodes}
          matched={eegMesh.matched}
          voltages={eegMesh.voltages}
          channelNames={channelNames}
          channelTypes={channelTypes}
          voltagesByChannel={topoVoltagesByChannel}
          totalChannels={eegChannelCount}
          onClose={() => setTopoEnabled(false)}
          onTopoNvReady={onTopoNvReady}
          isStandardElectrodes={isStandardElectrodes}
          standardTemplateLabel={standardTemplateName}
          onElecPosFile={onElecPosFile}
          customFileName={customElecPosFileName}
          isIntracranial={majorityIsSeeg}
          hasEegChannels={hasEegChannels}
          globalFilters={globalFilters}
          channelCountByType={channelCountByType}
          hasMontageRowFilters={hasMontageRowFilters}
          openingLayout={recordingView?.topographyWindow}
          openingTab={recordingView?.topographyTab}
          openingZoom={recordingView?.topographyCamera?.zoom}
          getTopographySceneRef={getTopographySceneRef}
        />
      )}
      {/* Floating EEG Global Filters Editor */}
      {globalFiltersVisible && (
        <EegGlobalFiltersEditor
          globalFilters={globalFilters}
          fs={provider.fs}
          channelCountByType={channelCountByType}
          montageChannels={montageChannels}
          onApplyMontageChannels={applyMontageChannels}
          montageEditorOpen={montageVisible}
          onApplyGlobalFilters={setGlobalFilters}
          onClose={() => setGlobalFiltersVisible(false)}
        />
      )}

      {/* Floating EEG Montage Editor */}
      {montageVisible && (
        <EegMontageEditor
          matched={matched}
          channelNames={channelNames}
          onClose={() => setMontageVisible(false)}
          isStandardElectrodes={isStandardElectrodes}
          standardTemplateLabel={standardTemplateName}
          onElecPosFile={onElecPosFile}
          customFileName={customElecPosFileName}
          channelSettings={channelSettings}
          onApplyChannelSettings={applyChannelSettings}
          montageChannels={montageChannels}
          onApplyMontageChannels={applyMontageChannels}
          onApplyGlobalFilters={setGlobalFilters}
          fs={provider.fs}
          globalFilters={globalFilters}
        />
      )}
    </>
  );
};
