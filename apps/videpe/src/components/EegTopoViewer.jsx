import { useRef, useEffect, useImperativeHandle, useMemo, useState } from 'react';
import { NVMesh, NVMeshUtilities, SLICE_TYPE } from '@niivue/niivue';
import { TrafficLightButtons } from './TrafficLightButtons';
import { WindowResizeHandles } from './WindowResizeHandles';
import { useFloatingWindow } from '@/hooks/useFloatingWindow';
import {
  buildElectrodeMesh,
  MIN_MESH_ELECTRODES,
  interpolateMeshVoltages,
  buildElectrodeMarkers,
} from '@/utils/eegTopographyUtils';
import {
  EEG_TOPO_COLORMAP_KEY,
  EEG_TOPO_COLORMAP,
  EEG_TOPO_COLORMAP_COLORBLIND_KEY,
  EEG_TOPO_COLORMAP_COLORBLIND,
  EEG_NODE_POS_KEY,
  EEG_NODE_POS,
  EEG_NODE_NEG_KEY,
  EEG_NODE_NEG,
  EEG_NODE_POS_COLORBLIND_KEY,
  EEG_NODE_POS_COLORBLIND,
  EEG_NODE_NEG_COLORBLIND_KEY,
  EEG_NODE_NEG_COLORBLIND,
  EEG_NODE_UNMAPPED_KEY,
  EEG_NODE_UNMAPPED,
} from '@/utils/eegColormaps';
import { EegMatrixViewer } from './EegMatrixViewer';
import { useColorBlindMode } from '@/hooks/useColorBlindMode';
import { cn } from '@/utils/utils';
import { TYPE_LIST, TYPE_ORDER } from '@/utils/channelTypes';
import { formatFilterSummary } from '@/utils/eegFilters';

// ─── Window sizing constants ────────────────────────────────────────────────

// Default position and default/minimum window size in px
const WINDOW_LAYOUT = {
  defaultPosition: { x: 220, y: 100 },
  defaultSize: { width: 500, height: 400 },
  minSize: { width: 220, height: 220 },
};

// ─── Electrode marker layer builder ────────────────────────────────────────

// Marker sizes in mm radius (sizeValue × nodeScale) — unmapped electrodes are small dots
// that trace out the template grid; matched electrodes are larger and colour-coded by voltage.
const UNMAPPED_NODE_SCALE = 1.5;
const MATCHED_NODE_SCALE = 4;

// Builds the two marker "layers" (unmapped template dots + matched, voltage-coloured dots)
// as NiiVue connectome meshes and adds them on top of whatever meshes are already loaded.
// Connectome nodes render as solid spheres positioned in the same mm space as the mesh.
function addElectrodeMarkers(nv, markers, calMax, colorBlindMode) {
  const unmappedNodes = markers
    .filter((m) => !m.isMatched)
    .map((m) => ({ name: m.label, x: m.x, y: m.y, z: m.z, colorValue: 0, sizeValue: 1 }));
  const matchedNodes = markers
    .filter((m) => m.isMatched)
    .map((m) => ({ name: m.label, x: m.x, y: m.y, z: m.z, colorValue: m.value, sizeValue: 1 }));

  if (unmappedNodes.length > 0) {
    const unmappedMesh = nv.loadConnectomeAsMesh({
      name: 'eeg-electrodes-unmapped',
      nodeColormap: EEG_NODE_UNMAPPED_KEY,
      nodeColormapNegative: EEG_NODE_UNMAPPED_KEY,
      nodeMinColor: 0,
      nodeMaxColor: 0, // forces every node to the same flat colour, regardless of colorValue
      nodeScale: UNMAPPED_NODE_SCALE,
      showLegend: false,
      nodes: unmappedNodes,
      // No `edges` key — NiiVue adds an edge colormap colorbar entry for any connectome
      // that has one, even an empty array, which would draw an extra, meaningless bar.
    });
    nv.addMesh(unmappedMesh);
    nv.setMeshShader(unmappedMesh.id, 'Rim'); // Rim gives a muted appearance to unmapped electrode positions
  }
  if (matchedNodes.length > 0) {
    const matchedMesh = nv.loadConnectomeAsMesh({
      name: 'eeg-electrodes-matched',
      nodeColormap: colorBlindMode ? EEG_NODE_POS_COLORBLIND_KEY : EEG_NODE_POS_KEY,
      nodeColormapNegative: colorBlindMode ? EEG_NODE_NEG_COLORBLIND_KEY : EEG_NODE_NEG_KEY,
      nodeMinColor: 0,
      nodeMaxColor: calMax,
      nodeScale: MATCHED_NODE_SCALE,
      showLegend: false,
      nodes: matchedNodes,
      // No `edges` key — see comment on the unmapped layer above.
    });
    nv.addMesh(matchedMesh);
    nv.setMeshShader(matchedMesh.id, 'Harmonic'); // Harmonic is a balance vs too shiny phong and matte
  }
}

export function EegTopoViewer({
  nvRef,
  electrodes,
  matched,
  voltages,
  totalChannels,
  onClose,
  onTopoNvReady,
  isStandardElectrodes = true,
  standardTemplateLabel, // display name of the best-matching built-in template — always passed by EegViewer
  onElecPosFile,
  isIntracranial = false,
  hasEegChannels = true,
  channelNames,
  channelTypes,
  voltagesByChannel,
  customFileName = null, // filename (no extension) of the loaded custom positions file — owned by PatientView, passed down
  globalFilters, // Record<type, {highPass, lowPass, notch}> — the filters the voltages went through; no filter row without it
  channelCountByType, // Record<type, number> — only types with channels are listed in the filter row
  hasMontageRowFilters = false, // whether any montage row has its own filters, which don't apply here
  openingLayout = null, // where a scene has this window (see useFloatingWindow); null for the default place
  openingTab = null, // the tab a scene opens this window on, 'mesh' or 'matrix'; null for the default one
  openingZoom, // a scene's 3D zoom for the mesh; left out for the default one
  getTopographySceneRef, // hands EegViewer a function that gives what a scene saves of this window
}) {
  // ─── Refs ───────────────────────────────────────────────────────────────────
  const canvasRef = useRef(null);
  const fileInputRef = useRef(null);
  const meshLoadRef = useRef(null); // tracks the in-flight load so StrictMode's double-invoke can't add two meshes (and so two colorbars)

  // ─── State ──────────────────────────────────────────────────────────────────
  // Floating window position, size and maximize state, with title bar drag and edge resize
  const {
    isMaximized,
    toggleMaximize,
    windowProps,
    getLayout,
    handleDragStart,
    handleResizeStart,
  } = useFloatingWindow({ ...WINDOW_LAYOUT, openingLayout });
  // App-wide colorblind colormap mode, toggled in the PatientView header (ColorBlindToggle)
  const { isColorBlindMode: colorBlindMode } = useColorBlindMode();
  // Which of the two views (3D mesh / electrode matrix) the user last picked, via the title
  // bar tabs below. Seeded from the majority-SEEG heuristic so the window opens on whichever
  // view is most likely relevant, unless a scene sets the tab.
  const [selectedView, setSelectedView] = useState(
    openingTab ?? (isIntracranial ? 'matrix' : 'mesh')
  );
  // Derived, not stored: falls back to the matrix whenever the mesh is unavailable (e.g.
  // every channel is retyped away from EEG in the Montage Editor) instead of leaving a dead
  // tab selected — and remembers the user's mesh choice if EEG channels reappear later.
  const activeView = hasEegChannels ? selectedView : 'matrix';

  // What a scene saves of this window
  useImperativeHandle(getTopographySceneRef, () => () => {
    const { scene, volScaleMultiplier } = nvRef.current;
    return {
      tab: activeView,
      // Without EEG channels there's no 3D view
      camera: hasEegChannels
        ? {
            azimuth: scene.renderAzimuth,
            elevation: scene.renderElevation,
            zoom: volScaleMultiplier,
          }
        : undefined,
      window: getLayout(),
    };
  });

  // Filter row entries, shown as 'Global Filters: EEG 0.5–40 Hz, notch 50 Hz | SEEG unfiltered' —
  // only the types that have channels, since a type's filters affect nothing without them.
  // "Global" matches the Global EEG Filters window, where these are set. null hides the row.
  const filterEntries =
    globalFilters && channelCountByType
      ? TYPE_ORDER.filter((type) => channelCountByType[type] > 0).map((type) => ({
          type,
          label: TYPE_LIST[type],
          summary: formatFilterSummary(globalFilters[type]),
        }))
      : null;
  // Same text as one string, for the tooltip
  const filterSummary = filterEntries
    ? `Global Filters: ${filterEntries.map((entry) => `${entry.label} ${entry.summary}`).join(' | ')}`
    : null;

  // ─── Hooks: NiiVue lifecycle ──────────────────────────────────────────────────
  // Initialise NiiVue once on mount — skipped entirely when there are no EEG-typed channels,
  // since there's then no mesh data to ever show and nothing worth attaching a canvas to.
  useEffect(() => {
    if (!hasEegChannels) return;
    const nv = nvRef.current;
    nv.setSliceType(SLICE_TYPE.RENDER); // force slicetype to render for a 3D view
    nv.addColormap(EEG_TOPO_COLORMAP_KEY, EEG_TOPO_COLORMAP);
    nv.addColormap(EEG_TOPO_COLORMAP_COLORBLIND_KEY, EEG_TOPO_COLORMAP_COLORBLIND);
    nv.addColormap(EEG_NODE_POS_KEY, EEG_NODE_POS);
    nv.addColormap(EEG_NODE_NEG_KEY, EEG_NODE_NEG);
    nv.addColormap(EEG_NODE_POS_COLORBLIND_KEY, EEG_NODE_POS_COLORBLIND);
    nv.addColormap(EEG_NODE_NEG_COLORBLIND_KEY, EEG_NODE_NEG_COLORBLIND);
    nv.addColormap(EEG_NODE_UNMAPPED_KEY, EEG_NODE_UNMAPPED);
    nv.opts.isColorbar = true; // master switch NiiVue checks before drawing any colorbar
    // NiiVue overlays the colorbar on the viewport's bottom edge instead of reserving
    // space for it here, so narrow the bar and shrink the mesh slightly to compensate.
    nv.opts.colorbarWidth = 0.5;
    // Attach to a canvas and signal PatientView it is ready for synchronising to the EegTopoViewer
    nv.attachToCanvas(canvasRef.current);
    nv.volScaleMultiplier = openingZoom ?? 0.85;
    onTopoNvReady?.();
  }, [nvRef, onTopoNvReady, hasEegChannels, openingZoom]);

  // ─── Derived values ─────────────────────────────────────────────────────────
  // The convex-hull triangulation only depends on the electrode template, not on the
  // per-timepoint voltages — caching it here avoids re-triangulating on every topo
  // timepoint click, when only the voltage interpolation below actually needs to change.
  // Skipped when there are no EEG channels, where there's no mesh to triangulate.
  // Also null when no surface can be made from the positions (e.g. three electrodes, or a flat layout):
  // an error thrown here, while rendering, would take down the whole app.
  const electrodeMesh = useMemo(() => {
    if (!hasEegChannels) return null;
    try {
      return buildElectrodeMesh(electrodes);
    } catch (err) {
      console.warn('[EegTopoViewer] no 3D map:', err.message);
      return null;
    }
  }, [electrodes, hasEegChannels]);

  // ─── Hooks: mesh loading ──────────────────────────────────────────────────────
  // Rebuild and reload the mesh whenever electrodes, matched channels, voltages, or
  // re-referencing mode change. Clears any previously loaded mesh first. Kept mounted (and
  // loaded) even while the matrix tab is the one currently visible, so flipping back to the
  // mesh tab is instant rather than re-attaching NiiVue and re-loading from scratch.
  useEffect(() => {
    const nv = nvRef.current;
    if (!hasEegChannels || !nv) return;

    // Identifies this specific load — StrictMode double-invokes this effect in dev,
    // which would otherwise let a stale call add a second, overlapping mesh once the
    // earlier (superseded) call's loadFromUrl resolves. Invalidated (and the mesh cleared)
    // unconditionally, before the "anything to plot" guard below, so that e.g. marking every
    // EEG channel bad — which empties `voltages` — clears the stale mesh instead of leaving
    // whatever was loaded previously stranded on screen.
    const loadToken = {};
    meshLoadRef.current = loadToken;
    nv.meshes = [];

    if (!electrodeMesh || !voltages?.length) {
      nv.updateGLVolume();
      return;
    }

    const { vertices, indices } = electrodeMesh;
    const scalars = interpolateMeshVoltages(electrodes, matched, voltages);
    const buffer = NVMeshUtilities.createMZ3(vertices, indices, false, null, scalars);
    const markers = buildElectrodeMarkers(electrodes, matched, voltages);

    // Symmetric colormap range so blue/red are equal distance from zero
    const calMax = Math.max(...voltages.map(Math.abs));

    const loadMesh = async () => {
      try {
        // url must be non-empty and carry the .mz3 extension — NiiVue derives the mesh
        // format from url when name is absent; the buffer is used for actual data so no
        // network request is made.
        const mesh = await NVMesh.loadFromUrl({
          url: 'eeg-topo.mz3',
          buffer,
          gl: nv.gl,
          // name intentionally omitted — NiiVue derives 'eeg-topo.mz3' from url, giving
          // readMesh the .mz3 extension it needs for format detection. Passing a name
          // without an extension causes readMesh to throw on ext.toUpperCase().
        });
        if (!nvRef.current || meshLoadRef.current !== loadToken) return; // superseded by a newer load

        // Override the auto-created scalar layer's colormap before the mesh is rendered
        if (mesh.layers.length > 0) {
          Object.assign(mesh.layers[0], {
            colormap: colorBlindMode ? EEG_TOPO_COLORMAP_COLORBLIND_KEY : EEG_TOPO_COLORMAP_KEY,
            cal_min: -calMax,
            cal_max: calMax,
            opacity: 1,
          });
          mesh.updateMesh(nv.gl); // rebuild GL color buffers with the new colormap
        }

        nv.addMesh(mesh);
        addElectrodeMarkers(nv, markers, calMax, colorBlindMode);
        nv.updateGLVolume();
      } catch (err) {
        console.error('[EegTopoViewer] mesh load failed:', err);
      }
    };

    // Generate mesh for current electrode layout and load into NiiVue canvas
    loadMesh();
  }, [nvRef, electrodeMesh, electrodes, matched, voltages, colorBlindMode, hasEegChannels]);

  // ─── Render ─────────────────────────────────────────────────────────────────
  return (
    <div {...windowProps}>
      {/* Title bar — drag handle; explicit bg-surface so NiiVue's black canvas doesn't bleed through */}
      <div
        data-testid="topo-title-bar"
        className="flex items-center justify-between px-2 border-b border-border cursor-grab select-none touch-none shrink-0 bg-surface"
        onMouseDown={handleDragStart}
        onTouchStart={handleDragStart}
      >
        {/* Underlined tabs, flush with the title bar's own bottom border — the active tab's
            indicator overlays it so the tab reads as attached to the panel below. */}
        <div
          role="tablist"
          aria-label="Topography view"
          className="flex items-stretch gap-3 -mb-px"
        >
          <button
            type="button"
            role="tab"
            id="topo-tab-mesh"
            aria-controls="topo-panel-mesh"
            aria-selected={activeView === 'mesh'}
            data-testid="topo-tab-mesh"
            disabled={!hasEegChannels}
            onClick={() => setSelectedView('mesh')}
            className={cn(
              'px-0.5 py-1.5 text-xs font-medium border-b-2 transition-colors cursor-pointer',
              activeView === 'mesh'
                ? 'border-primary text-heading'
                : 'border-transparent text-foreground/50 hover:text-heading',
              !hasEegChannels && 'opacity-40 cursor-not-allowed hover:text-foreground/50'
            )}
            title={
              hasEegChannels
                ? '3D scalp mesh'
                : 'No channels are typed EEG — mark at least one channel as EEG in the Montage Editor to enable the 3D mesh'
            }
          >
            3D Mesh
          </button>
          <button
            type="button"
            role="tab"
            id="topo-tab-matrix"
            aria-controls="topo-panel-matrix"
            aria-selected={activeView === 'matrix'}
            data-testid="topo-tab-matrix"
            onClick={() => setSelectedView('matrix')}
            className={cn(
              'px-0.5 py-1.5 text-xs font-medium border-b-2 transition-colors cursor-pointer',
              activeView === 'matrix'
                ? 'border-primary text-heading'
                : 'border-transparent text-foreground/50 hover:text-heading'
            )}
            title="Electrode matrix"
          >
            Matrix
          </button>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <TrafficLightButtons
            onMaximize={toggleMaximize}
            isMaximized={isMaximized}
            onClose={onClose}
          />
        </div>
      </div>

      {/* NiiVue positions its canvas absolutely inside whatever element it attaches to.
          This wrapper is the containing block so the canvas stays within the middle zone.
          The mesh canvas (when there are EEG channels at all) stays mounted even while the
          matrix tab is showing — only hidden via CSS — so flipping tabs doesn't re-attach
          NiiVue or re-trigger the async mesh load. */}
      <div className="relative flex-1 min-h-0">
        {hasEegChannels && (
          <div
            id="topo-panel-mesh"
            role="tabpanel"
            aria-labelledby="topo-tab-mesh"
            className={cn('absolute inset-0', activeView !== 'mesh' && 'hidden')}
          >
            <canvas ref={canvasRef} className="absolute inset-0 w-full h-full" />
            {/* NiiVue's colorbar has no unit support — label it ourselves. pointer-events-none
                so it doesn't block dragging/rotating the 3D view underneath. */}
            <span
              className="absolute bottom-1 right-2 text-[10px] text-white/60 cursor-help"
              title="Colorbar indicates EEG voltages in µV"
            >
              µV
            </span>
            {/* Covers the empty canvas when there's no surface to show */}
            {!electrodeMesh && (
              <div className="absolute inset-0 flex items-center justify-center p-4 bg-surface text-sm text-center text-foreground">
                Can&apos;t make a 3D map from these electrode positions. It needs at least{' '}
                {MIN_MESH_ELECTRODES} electrodes that aren&apos;t all in one plane.
              </div>
            )}
          </div>
        )}
        {activeView === 'matrix' && (
          <div id="topo-panel-matrix" role="tabpanel" aria-labelledby="topo-tab-matrix">
            <EegMatrixViewer
              channelNames={channelNames}
              voltages={voltagesByChannel}
              channelTypes={channelTypes}
              colorBlindMode={colorBlindMode}
            />
          </div>
        )}
      </div>

      {/* Bottom rows share one colour scheme: labels/groupers text-foreground/60, data
          text-foreground, clickable = data colour + underline (hover:text-heading), warnings
          text-alert. Headers (the active tab) are text-heading. */}

      {/* Filter row — on both tabs, since the mesh and the matrix show the same filtered
          voltages. Montage rows' own filters don't apply here (see useTimepointSnapshot), so a
          note says so when there are any, instead of the map silently differing from the traces. */}
      {filterSummary !== null && (
        <div
          data-testid="topo-filter-summary"
          className="flex items-center justify-between gap-2 px-2 py-1 text-xs border-t border-border shrink-0 bg-surface"
        >
          <span
            className="min-w-0 truncate text-foreground/60 cursor-help"
            title={`${filterSummary}\nThe topography, 3D connectome and ESI use the Global EEG Filters of each channel's type.`}
          >
            Global Filters:
            {/* type names are groupers (muted), the values data — so 'EEG notch 50 Hz' doesn't read as one phrase */}
            {filterEntries.map((entry, index) => (
              <span key={entry.type}>
                {index > 0 && ' |'} {entry.label}{' '}
                <span className="text-foreground">{entry.summary}</span>
              </span>
            ))}
          </span>
          {hasMontageRowFilters && (
            <span
              data-testid="topo-montage-filters-note"
              className="shrink-0 text-alert cursor-help"
              title={`Montage rows' own filters only change the traces.\nThe topography, 3D connectome and ESI use the Global EEG Filters, so every channel of a type is filtered the same way.\nSet the filters there to apply them here too.`}
            >
              Montage row filters not applied
            </span>
          )}
        </div>
      )}

      {/* Footer + electrode source row — position-file matching only means anything for the
          3D mesh (the matrix is purely channel-name-derived, no position file involved), so
          both are hidden while the matrix tab is showing. */}
      {activeView === 'mesh' && (
        <>
          {/* Footer — explicit bg-surface for the same reason as the title bar */}
          <div className="flex items-center justify-between px-2 py-1 text-xs border-t border-border shrink-0 bg-surface">
            <span
              data-testid="topo-mapped-count"
              className="text-foreground/60 cursor-help"
              title={`${matched.length} out of ${totalChannels} EEG channels could be identified with the electrode position template below.\nUse custom electrode position file or adapt EEG channel naming to the template to increase the amount.`}
            >
              <span className="text-foreground">
                {matched.length} / {totalChannels}
              </span>{' '}
              EEG channels mapped
            </span>
          </div>

          {/* Electrode source row */}
          <div className="flex items-center justify-between px-2 py-1 text-xs border-t border-border shrink-0 bg-surface">
            <span
              data-testid="topo-electrode-source"
              className="text-foreground/60 cursor-help"
              title={
                isStandardElectrodes
                  ? `Electrode positions from the built-in template "${standardTemplateLabel}" — the best match for this recording's channel names.\nUse custom positions to load your own .elc or .tsv file.`
                  : `Electrode positions from the loaded file "${customFileName ?? 'Custom'}".\nUse custom positions to load a different .elc or .tsv file.`
              }
            >
              {isStandardElectrodes && 'Default: '}
              <span className="text-foreground">
                {isStandardElectrodes ? standardTemplateLabel : (customFileName ?? 'Custom')}
              </span>
            </span>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="text-foreground hover:text-heading cursor-pointer underline underline-offset-2"
              aria-label="Click to browse file to use custom defined electrode positions"
              title="Click to browse file to use custom defined electrode positions"
            >
              Use custom positions
            </button>
            {/* accept is .elc only for now — more parsers will extend this list later */}
            <input
              id="videpe-electrode-file-input"
              ref={fileInputRef}
              type="file"
              accept=".elc,.tsv"
              hidden
              data-neurodesk-input="metadata"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  onElecPosFile?.(file); // customFileName display is owned by PatientView, derived from this callback
                }
                e.target.value = ''; // reset so the same file can be re-selected
              }}
            />
          </div>
        </>
      )}

      {/* Resize handles — hidden while maximized since the window already fills the screen.
          Drawn above the content at the edges, as in the other floating windows. */}
      {!isMaximized && (
        <WindowResizeHandles testIdPrefix="topo" onResizeStart={handleResizeStart} />
      )}
    </div>
  );
}
