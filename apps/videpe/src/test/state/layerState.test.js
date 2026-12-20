import { describe, it, expect } from 'vitest';
import {
  layerReducer,
  initLayerState,
  selectOrderedLayers,
  selectLayerSettings,
  selectEntry,
  selectNvVolumeIndex,
  LOAD_FILE_LAYERS,
  APPEND_FILE_LAYERS,
  REMOVE_LAYERS,
  SYNC_GENERATED_LAYER,
  REORDER,
  PLACE_ESI_VOLUME,
  UPDATE_SETTINGS,
  isFileConnectomeLayer,
  isFileMeshLayer,
} from '@/state/layerState';
import {
  isImageVolumeLayer,
  DEFAULT_MESH_XRAY,
  ELECTRODE_LAYER_URL,
  ESI_LAYER_URL,
} from '@/utils/NiiViewer.utils';

const mri = { url: 'blob:mri', type: 'MRI', kind: 'volume' };
const pet = { url: 'blob:pet', type: 'PET', kind: 'volume' };
const pial = { url: 'blob:pial', type: 'pial', kind: 'mesh' };
const electrodes = { url: ELECTRODE_LAYER_URL, type: 'Electrodes', kind: 'connectome' };
const esiVolume = { url: ESI_LAYER_URL, type: 'Electrical Source Imaging', kind: 'volume' };
const esiConnectome = { url: ESI_LAYER_URL, type: 'Electrical Source Imaging', kind: 'connectome' };
const fileConnectome = { url: 'blob:network', type: 'Connectome', kind: 'connectome' };

const urls = (state) => state.entries.map((entry) => entry.url);
const expandedUrls = (state) =>
  state.entries.filter((entry) => entry.settings.expanded).map((entry) => entry.url);
const run = (state, ...actions) => actions.reduce(layerReducer, state);

// The invariants every action must leave intact — see layerState.js's header comment.
function expectInvariants(state) {
  const allUrls = urls(state);
  expect(new Set(allUrls).size).toBe(allUrls.length); // unique
  state.entries.forEach((entry) => expect(entry.settings.url).toBe(entry.url)); // aligned
  const firstNonVolume = state.entries.findIndex((e) => !isImageVolumeLayer(e.layer));
  if (firstNonVolume !== -1) {
    // volumes first: nothing after the first mesh/connectome is an image volume
    expect(state.entries.slice(firstNonVolume).every((e) => !isImageVolumeLayer(e.layer))).toBe(
      true
    );
  }
  const xrays = state.entries
    .filter((e) => !isImageVolumeLayer(e.layer))
    .map((e) => e.settings.meshXRay);
  expect(new Set(xrays).size).toBeLessThanOrEqual(1); // shared meshXRay
  expect(expandedUrls(state).length).toBeLessThanOrEqual(1); // one open card
}

describe('initLayerState', () => {
  it('seeds one entry per layer, the first fully opaque, ESI mode defaulting to volume', () => {
    const state = initLayerState([mri, pet]);
    expect(urls(state)).toEqual(['blob:mri', 'blob:pet']);
    expect(state.entries[0].settings.opacity).toBe(1);
    expect(state.entries[1].settings.opacity).toBe(0.6);
    expect(state.lastEsiVolumeMode).toBe(true);
  });

  it('starts empty without layers', () => {
    expect(initLayerState().entries).toEqual([]);
  });
});

// Layers of a scene carry the settings it saved (see filesToLayers)
describe('initialSettings', () => {
  it('replace the defaults they name, on load and on append', () => {
    const scenePet = { ...pet, initialSettings: { colormap: 'inferno', opacity: 0.3 } };
    const loaded = initLayerState([mri, scenePet]);
    const appended = run(initLayerState([mri]), { type: APPEND_FILE_LAYERS, layers: [scenePet] });
    [loaded, appended].forEach((state) => {
      const { settings } = selectEntry(state, 'blob:pet');
      expect(settings).toMatchObject({ url: 'blob:pet', colormap: 'inferno', opacity: 0.3 });
      expect(settings.cal_max).toBe(1); // not named, so the default
    });
  });

  it('share their meshXRay with every mesh and connectome', () => {
    const scenePial = { ...pial, initialSettings: { meshXRay: 0.2 } };
    const state = run(
      initLayerState(),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: APPEND_FILE_LAYERS, layers: [fileConnectome, scenePial] }
    );
    state.entries.forEach((entry) => expect(entry.settings.meshXRay).toBe(0.2));
    expectInvariants(state);

    const loaded = run(
      initLayerState(),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: LOAD_FILE_LAYERS, layers: [scenePial] }
    );
    loaded.entries.forEach((entry) => expect(entry.settings.meshXRay).toBe(0.2));
  });
});

describe('LOAD_FILE_LAYERS', () => {
  it('replaces the file layers but keeps the electrode/ESI entries and their settings', () => {
    let state = run(
      initLayerState([mri]),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: UPDATE_SETTINGS, url: ELECTRODE_LAYER_URL, patch: { nodeScale: 9 } }
    );
    state = layerReducer(state, { type: LOAD_FILE_LAYERS, layers: [pet] });
    expect(urls(state)).toEqual(['blob:pet', ELECTRODE_LAYER_URL]);
    expect(selectEntry(state, ELECTRODE_LAYER_URL).settings.nodeScale).toBe(9);
    expect(selectEntry(state, 'blob:pet').settings.opacity).toBe(1); // first file layer again
  });

  // Regression: the old empty-`layers` branch kept connectome *layers* by kind but their
  // *settings* by url, so an ESI volume (kind 'volume') lost its layer but kept its settings.
  it('with no layers, keeps an ESI volume entry whole (layer and settings together)', () => {
    let state = run(initLayerState([mri]), {
      type: SYNC_GENERATED_LAYER,
      url: ESI_LAYER_URL,
      layer: esiVolume,
    });
    state = layerReducer(state, { type: LOAD_FILE_LAYERS, layers: [] });
    expect(urls(state)).toEqual([ESI_LAYER_URL]);
    expect(state.entries[0].layer).toBe(esiVolume);
    expectInvariants(state);
  });

  it("joins new file meshes at the scene's current meshXRay", () => {
    let state = run(
      initLayerState(),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: UPDATE_SETTINGS, url: ELECTRODE_LAYER_URL, patch: { meshXRay: 0.3 } }
    );
    state = layerReducer(state, { type: LOAD_FILE_LAYERS, layers: [pial] });
    expect(selectEntry(state, 'blob:pial').settings.meshXRay).toBe(0.3);
  });

  // A connectome loaded from a .jcon file is a file layer like any other — only the generated
  // (electrode/ESI) connectomes survive a reload, not every layer of kind 'connectome'.
  it('replaces a file-loaded connectome, while keeping the generated electrode connectome', () => {
    let state = run(initLayerState([fileConnectome]), {
      type: SYNC_GENERATED_LAYER,
      url: ELECTRODE_LAYER_URL,
      layer: electrodes,
    });
    state = layerReducer(state, { type: LOAD_FILE_LAYERS, layers: [mri] });
    expect(urls(state)).toEqual(['blob:mri', ELECTRODE_LAYER_URL]);
    expectInvariants(state);
  });
});

describe('isFileConnectomeLayer', () => {
  it('is true only for connectomes loaded from a file, not the generated electrode/ESI ones', () => {
    expect(isFileConnectomeLayer(fileConnectome)).toBe(true);
    expect(isFileConnectomeLayer(electrodes)).toBe(false);
    expect(isFileConnectomeLayer(esiConnectome)).toBe(false);
    expect(isFileConnectomeLayer(pial)).toBe(false);
    expect(isFileConnectomeLayer(mri)).toBe(false);
  });
});

describe('isFileMeshLayer', () => {
  it('is true for every mesh loaded from a file — surface meshes and file connectomes', () => {
    expect(isFileMeshLayer(pial)).toBe(true);
    expect(isFileMeshLayer(fileConnectome)).toBe(true);
    // the generated connectomes are meshes too, but owned by their own hooks
    expect(isFileMeshLayer(electrodes)).toBe(false);
    expect(isFileMeshLayer(esiConnectome)).toBe(false);
    expect(isFileMeshLayer(mri)).toBe(false);
  });
});

describe('APPEND_FILE_LAYERS', () => {
  it('appends after the existing layers, without the first-layer full opacity', () => {
    const state = layerReducer(initLayerState([mri]), { type: APPEND_FILE_LAYERS, layers: [pet] });
    expect(urls(state)).toEqual(['blob:mri', 'blob:pet']);
    expect(selectEntry(state, 'blob:pet').settings.opacity).toBe(0.6);
  });

  it('places an appended volume above existing connectomes (volumes first)', () => {
    const state = run(
      initLayerState([mri]),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: APPEND_FILE_LAYERS, layers: [pet] }
    );
    expect(urls(state)).toEqual(['blob:mri', 'blob:pet', ELECTRODE_LAYER_URL]);
  });
});

// The first image is NiiVue's background, so a segmentation there colors everything around the head
describe('where new layers start', () => {
  const t1 = { url: 'blob:t1', type: 'ANAT' };
  const t2 = { url: 'blob:t2', type: 'ANAT' };
  const aseg = { url: 'blob:aseg', type: 'DSEG' };
  const brain = { url: 'blob:brain', type: 'brain' }; // a name that says nothing about its type
  const append = (state, ...layers) => layerReducer(state, { type: APPEND_FILE_LAYERS, layers });
  const opacity = (state, layer) => selectEntry(state, layer.url).settings.opacity;

  it('is anatomy first, then other images, segmentations and meshes, each in the order they came', () => {
    const state = initLayerState([pial, pet, aseg, t1, brain, t2]);
    expect(urls(state)).toEqual([t1, t2, pet, brain, aseg, pial].map((layer) => layer.url));
    expect(opacity(state, t1)).toBe(1); // the first one shown, not the first one dropped
    expect(opacity(state, pial)).toBe(0.6);
  });

  it('is below the other images for a segmentation without anatomy', () => {
    expect(urls(initLayerState([aseg, brain, pet]))).toEqual([brain.url, pet.url, aseg.url]);
  });

  it('is on top for anatomy added later, making what was on top transparent', () => {
    const state = append(initLayerState([aseg]), t1);
    expect(urls(state)).toEqual([t1.url, aseg.url]);
    expect([opacity(state, t1), opacity(state, aseg)]).toEqual([1, 0.6]);
    expect(urls(append(initLayerState([t1, aseg]), pet))).toEqual([t1.url, pet.url, aseg.url]);
  });

  it("keeps the user's own order of the layers already there", () => {
    const reordered = layerReducer(initLayerState([t1, aseg]), {
      type: REORDER,
      urls: [aseg.url, t1.url],
    });
    expect(urls(append(reordered, t2))).toEqual([aseg.url, t1.url, t2.url]);
  });

  it("keeps a scene's order", () => {
    const inScene = [aseg, t1].map((layer) => ({ ...layer, initialSettings: { opacity: 0.5 } }));
    expect(urls(initLayerState(inScene))).toEqual([aseg.url, t1.url]);
  });
});

describe('REMOVE_LAYERS', () => {
  it('removes entries by url, layer and settings together', () => {
    const state = layerReducer(initLayerState([mri, pet]), {
      type: REMOVE_LAYERS,
      urls: ['blob:mri'],
    });
    expect(urls(state)).toEqual(['blob:pet']);
    expectInvariants(state);
  });

  it('returns the same state when none of the urls are present', () => {
    const state = initLayerState([mri]);
    expect(layerReducer(state, { type: REMOVE_LAYERS, urls: ['blob:nope'] })).toBe(state);
  });
});

// Only one card is open at a time
describe('the expanded card', () => {
  const expand = (url, expanded = true) => ({ type: UPDATE_SETTINGS, url, patch: { expanded } });
  const addElectrodes = (initialSettings) => ({
    type: SYNC_GENERATED_LAYER,
    url: ELECTRODE_LAYER_URL,
    layer: electrodes,
    initialSettings,
  });

  it('is none by default, and opening one closes the other', () => {
    let state = initLayerState([mri, pet]);
    expect(expandedUrls(state)).toEqual([]);
    state = run(state, expand('blob:mri'), expand('blob:pet'));
    expect(expandedUrls(state)).toEqual(['blob:pet']);
    expect(expandedUrls(layerReducer(state, expand('blob:pet', false)))).toEqual([]);
  });

  it('stays open when another setting changes or the cards move', () => {
    const state = run(
      initLayerState([mri, pet]),
      expand('blob:mri'),
      { type: UPDATE_SETTINGS, url: 'blob:pet', patch: { opacity: 0.2 } },
      { type: REORDER, urls: ['blob:pet', 'blob:mri'] }
    );
    expect(expandedUrls(state)).toEqual(['blob:mri']);
  });

  it("is a scene's, the first one when it has more", () => {
    const initialSettings = { expanded: true };
    const scenePet = { ...pet, initialSettings };
    expect(
      expandedUrls(layerReducer(initLayerState([mri]), addElectrodes(initialSettings)))
    ).toEqual([ELECTRODE_LAYER_URL]);
    const state = initLayerState([mri, scenePet, { ...pial, initialSettings }]);
    expect(expandedUrls(state)).toEqual(['blob:pet']);
    expectInvariants(state);
  });

  it("isn't closed by a scene's layer that appears later", () => {
    const state = run(initLayerState([mri]), expand('blob:mri'), addElectrodes({ expanded: true }));
    expect(expandedUrls(state)).toEqual(['blob:mri']);
  });
});

describe('PLACE_ESI_VOLUME', () => {
  const withEsi = (layers, esi) =>
    run(
      initLayerState(layers),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esi }
    );
  const place = (state, position) => layerReducer(state, { type: PLACE_ESI_VOLUME, position });

  it('moves the ESI volume to this card position among the images', () => {
    const state = withEsi([mri, pet], esiVolume);
    expect(urls(place(state, 1))).toEqual([
      ESI_LAYER_URL,
      'blob:mri',
      'blob:pet',
      ELECTRODE_LAYER_URL,
    ]);
    const second = place(state, 2);
    expect(urls(second)).toEqual(['blob:mri', ESI_LAYER_URL, 'blob:pet', ELECTRODE_LAYER_URL]);
    expectInvariants(second);
  });

  it('returns the same state when there is nothing to move', () => {
    const state = withEsi([mri, pet], esiVolume);
    expect(place(state, 3)).toBe(state);
    expect(place(state, 9)).toBe(state); // past the images: last
    const connectome = withEsi([mri, pet], esiConnectome); // always below the images
    expect(place(connectome, 1)).toBe(connectome);
    const without = initLayerState([mri]);
    expect(place(without, 1)).toBe(without);
  });
});

describe('SYNC_GENERATED_LAYER', () => {
  it('no layer + not present: returns the same state', () => {
    const state = initLayerState([mri]);
    expect(
      layerReducer(state, { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: null })
    ).toBe(state);
  });

  it('no layer + present: removes the entry', () => {
    const state = run(
      initLayerState([mri]),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: null }
    );
    expect(urls(state)).toEqual(['blob:mri']);
  });

  it('layer + not present: appends it with default settings', () => {
    const state = layerReducer(initLayerState([mri]), {
      type: SYNC_GENERATED_LAYER,
      url: ELECTRODE_LAYER_URL,
      layer: electrodes,
    });
    expect(urls(state)).toEqual(['blob:mri', ELECTRODE_LAYER_URL]);
    expect(selectEntry(state, ELECTRODE_LAYER_URL).settings).toMatchObject({
      url: ELECTRODE_LAYER_URL,
      electrodeDisplayMode: 'none',
      meshXRay: DEFAULT_MESH_XRAY,
    });
  });

  it("layer + not present: starts with a scene's settings where given", () => {
    const state = layerReducer(initLayerState([mri, pial]), {
      type: SYNC_GENERATED_LAYER,
      url: ELECTRODE_LAYER_URL,
      layer: electrodes,
      initialSettings: { electrodeDisplayMode: 'voltage', nodeScale: 2, meshXRay: 0.2 },
    });
    const entry = selectEntry(state, ELECTRODE_LAYER_URL);
    expect(entry.settings).toMatchObject({ electrodeDisplayMode: 'voltage', nodeScale: 2 });
    expect(entry.settings.visible).toBe(true); // a default
    expect(selectEntry(state, 'blob:pial').settings.meshXRay).toBe(0.2); // shared
    expectInvariants(state);
  });

  it("starts the ESI layer in a scene's mode, which is kept when the layer is deleted", () => {
    const sync = {
      type: SYNC_GENERATED_LAYER,
      url: ESI_LAYER_URL,
      layer: esiVolume,
      initialSettings: { isEsiVolume: false },
    };
    const state = layerReducer(initLayerState([mri]), sync);
    expect(selectEntry(state, ESI_LAYER_URL).settings).toMatchObject({
      isEsiVolume: false,
      opacity: 0.6, // the connectome's default
    });
    const deleted = layerReducer(state, { type: REMOVE_LAYERS, urls: [ESI_LAYER_URL] });
    expect(deleted.lastEsiVolumeMode).toBe(false);
  });

  // NiiViewer only knows the scene's mode once the entry exists, so the volume arrives first
  it("shares the meshXRay of a scene's ESI connectome, not of its ESI volume", () => {
    const pialXRay = (isEsiVolume) => {
      const state = run(
        initLayerState([pial]),
        {
          type: SYNC_GENERATED_LAYER,
          url: ESI_LAYER_URL,
          layer: esiVolume,
          initialSettings: { isEsiVolume, meshXRay: 0.2 },
        },
        {
          type: SYNC_GENERATED_LAYER,
          url: ESI_LAYER_URL,
          layer: isEsiVolume ? esiVolume : esiConnectome,
        }
      );
      expectInvariants(state);
      return selectEntry(state, 'blob:pial').settings.meshXRay;
    };
    expect(pialXRay(false)).toBe(0.2);
    expect(pialXRay(true)).toBe(DEFAULT_MESH_XRAY);
  });

  it('layer + present: leaves its settings alone, also with initial ones', () => {
    const sync = {
      type: SYNC_GENERATED_LAYER,
      url: ELECTRODE_LAYER_URL,
      layer: electrodes,
      initialSettings: { nodeScale: 2 },
    };
    const state = run(
      initLayerState(),
      sync,
      { type: UPDATE_SETTINGS, url: ELECTRODE_LAYER_URL, patch: { nodeScale: 9 } },
      { ...sync, layer: { ...electrodes } }
    );
    expect(selectEntry(state, ELECTRODE_LAYER_URL).settings.nodeScale).toBe(9);
  });

  it('layer + present, same object: returns the same state', () => {
    const state = layerReducer(initLayerState(), {
      type: SYNC_GENERATED_LAYER,
      url: ELECTRODE_LAYER_URL,
      layer: electrodes,
    });
    expect(
      layerReducer(state, {
        type: SYNC_GENERATED_LAYER,
        url: ELECTRODE_LAYER_URL,
        layer: electrodes,
      })
    ).toBe(state);
  });

  it("layer + present, new object: swaps the layer but keeps the user's settings", () => {
    const refreshed = { ...electrodes, hasVoltageSnapshot: true };
    const state = run(
      initLayerState([mri]),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      {
        type: UPDATE_SETTINGS,
        url: ELECTRODE_LAYER_URL,
        patch: { electrodeDisplayMode: 'voltage' },
      },
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: refreshed }
    );
    const entry = selectEntry(state, ELECTRODE_LAYER_URL);
    expect(entry.layer).toBe(refreshed);
    expect(entry.settings.electrodeDisplayMode).toBe('voltage');
  });

  it('layer + present, new object: replaces it in place, keeping its position', () => {
    const state = run(
      initLayerState([mri]),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esiConnectome }, // below electrodes
      {
        type: SYNC_GENERATED_LAYER,
        url: ELECTRODE_LAYER_URL,
        layer: { ...electrodes, hasVoltageSnapshot: true },
      }
    );
    // the refreshed electrodes stay above the ESI connectome — not moved to the end
    expect(urls(state)).toEqual(['blob:mri', ELECTRODE_LAYER_URL, ESI_LAYER_URL]);
  });

  it('places a new ESI volume above the electrode connectome (volumes first)', () => {
    const state = run(
      initLayerState([mri]),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esiVolume }
    );
    expect(urls(state)).toEqual(['blob:mri', ESI_LAYER_URL, ELECTRODE_LAYER_URL]);
  });

  it('moves the ESI entry up into the volume group when it switches from connectome to volume', () => {
    const state = run(
      initLayerState([mri]),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esiConnectome }, // below electrodes
      { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esiVolume }
    );
    expect(urls(state)).toEqual(['blob:mri', ESI_LAYER_URL, ELECTRODE_LAYER_URL]);
  });

  it('seeds a new ESI entry with the last chosen mode and its 0.9 volume opacity', () => {
    const state = layerReducer(initLayerState([mri]), {
      type: SYNC_GENERATED_LAYER,
      url: ESI_LAYER_URL,
      layer: esiVolume,
    });
    expect(selectEntry(state, ESI_LAYER_URL).settings).toMatchObject({
      isEsiVolume: true,
      opacity: 0.9,
    });
  });

  it("joins a new connectome at the scene's current meshXRay instead of the default", () => {
    const state = run(
      initLayerState([pial]),
      { type: UPDATE_SETTINGS, url: 'blob:pial', patch: { meshXRay: 0.3 } },
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes }
    );
    expect(selectEntry(state, ELECTRODE_LAYER_URL).settings.meshXRay).toBe(0.3);
  });
});

describe('REORDER', () => {
  it('reorders entries by url, layers and settings together', () => {
    const state = layerReducer(initLayerState([mri, pet]), {
      type: REORDER,
      urls: ['blob:pet', 'blob:mri'],
    });
    expect(urls(state)).toEqual(['blob:pet', 'blob:mri']);
    expectInvariants(state);
  });

  it('keeps volumes first even if the requested order puts a connectome above them', () => {
    const state = run(
      initLayerState([mri]),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: REORDER, urls: [ELECTRODE_LAYER_URL, 'blob:mri'] }
    );
    expect(urls(state)).toEqual(['blob:mri', ELECTRODE_LAYER_URL]);
  });

  it('keeps entries the new order did not mention', () => {
    const state = layerReducer(initLayerState([mri, pet]), { type: REORDER, urls: ['blob:pet'] });
    expect(urls(state)).toEqual(['blob:pet', 'blob:mri']);
  });
});

describe('UPDATE_SETTINGS', () => {
  it("patches only the targeted entry's settings", () => {
    const state = layerReducer(initLayerState([mri, pet]), {
      type: UPDATE_SETTINGS,
      url: 'blob:pet',
      patch: { opacity: 0.3, colormap: 'hot' },
    });
    expect(selectEntry(state, 'blob:pet').settings).toMatchObject({
      opacity: 0.3,
      colormap: 'hot',
    });
    expect(selectEntry(state, 'blob:mri').settings.opacity).toBe(1);
  });

  it('writes meshXRay onto every mesh/connectome entry, not onto image volumes', () => {
    const state = run(
      initLayerState([mri, pial]),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: UPDATE_SETTINGS, url: ELECTRODE_LAYER_URL, patch: { meshXRay: 0.2 } }
    );
    expect(selectEntry(state, ELECTRODE_LAYER_URL).settings.meshXRay).toBe(0.2);
    expect(selectEntry(state, 'blob:pial').settings.meshXRay).toBe(0.2);
    expect(selectEntry(state, 'blob:mri').settings.meshXRay).toBe(DEFAULT_MESH_XRAY);
  });

  it("remembers the ESI layer's isEsiVolume choice in lastEsiVolumeMode, which outlives the entry", () => {
    const state = run(
      initLayerState(),
      { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esiVolume },
      { type: UPDATE_SETTINGS, url: ESI_LAYER_URL, patch: { isEsiVolume: false } },
      { type: REMOVE_LAYERS, urls: [ESI_LAYER_URL] },
      { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esiConnectome }
    );
    expect(state.lastEsiVolumeMode).toBe(false);
    expect(selectEntry(state, ESI_LAYER_URL).settings.isEsiVolume).toBe(false);
  });

  it('returns the same state for an unknown url', () => {
    const state = initLayerState([mri]);
    expect(
      layerReducer(state, { type: UPDATE_SETTINGS, url: 'blob:nope', patch: { opacity: 0 } })
    ).toBe(state);
  });

  // The ESI/electrode black-render bug, at reducer level: a settings change addressed by url
  // lands on the right layer no matter what was merged or re-sorted before it was applied.
  it('lands on the right layer even after an ESI volume was merged in and re-sorted first', () => {
    const state = run(
      initLayerState([mri]),
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esiVolume }, // sorted above electrodes
      {
        type: UPDATE_SETTINGS,
        url: ELECTRODE_LAYER_URL,
        patch: { electrodeDisplayMode: 'voltage' },
      }
    );
    expect(selectEntry(state, ELECTRODE_LAYER_URL).settings.electrodeDisplayMode).toBe('voltage');
    expect(selectEntry(state, ESI_LAYER_URL).settings.electrodeDisplayMode).toBeUndefined();
    expectInvariants(state);
  });
});

describe('selectors', () => {
  const state = run(
    initLayerState([mri, pial, pet]),
    { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
    { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esiVolume }
  );

  it('selectOrderedLayers/selectLayerSettings return index-aligned arrays', () => {
    const layers = selectOrderedLayers(state);
    const settings = selectLayerSettings(state);
    expect(layers.map((l) => l.url)).toEqual(settings.map((s) => s.url));
  });

  it('selectNvVolumeIndex counts only the image volumes before the layer', () => {
    // order: mri, pet, esi (volumes), pial, electrodes
    expect(selectNvVolumeIndex(state, 'blob:mri')).toBe(0);
    expect(selectNvVolumeIndex(state, 'blob:pet')).toBe(1);
    expect(selectNvVolumeIndex(state, ESI_LAYER_URL)).toBe(2);
  });

  it('selectNvVolumeIndex is -1 for meshes, connectomes and unknown urls', () => {
    expect(selectNvVolumeIndex(state, 'blob:pial')).toBe(-1);
    expect(selectNvVolumeIndex(state, ELECTRODE_LAYER_URL)).toBe(-1);
    expect(selectNvVolumeIndex(state, 'blob:nope')).toBe(-1);
  });
});

describe('invariants', () => {
  // Every action, in an order that exercises merges, kind switches, reorders and removals,
  // with the invariants checked after each single step.
  it('hold after every action in a mixed sequence', () => {
    const actions = [
      { type: LOAD_FILE_LAYERS, layers: [mri] },
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: electrodes },
      { type: APPEND_FILE_LAYERS, layers: [pial, pet] },
      { type: UPDATE_SETTINGS, url: 'blob:pial', patch: { meshXRay: 0.4 } },
      { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esiVolume },
      { type: REORDER, urls: [ELECTRODE_LAYER_URL, 'blob:pet', ESI_LAYER_URL, 'blob:mri'] },
      { type: SYNC_GENERATED_LAYER, url: ESI_LAYER_URL, layer: esiConnectome },
      { type: UPDATE_SETTINGS, url: ESI_LAYER_URL, patch: { isEsiVolume: false } },
      { type: REMOVE_LAYERS, urls: ['blob:pet'] },
      { type: LOAD_FILE_LAYERS, layers: [] },
      { type: SYNC_GENERATED_LAYER, url: ELECTRODE_LAYER_URL, layer: null },
    ];
    let state = initLayerState();
    for (const action of actions) {
      state = layerReducer(state, action);
      expectInvariants(state);
    }
  });

  it('throws on an unknown action type', () => {
    expect(() => layerReducer(initLayerState(), { type: 'NOPE' })).toThrow(/unknown action/);
  });
});
