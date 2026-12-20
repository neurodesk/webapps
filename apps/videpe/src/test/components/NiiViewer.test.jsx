import { StrictMode, useRef } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  getInitialLayerSettings,
  detectVolumeType,
  filesToLayers,
  ESI_LAYER_URL,
  ELECTRODE_LAYER_URL,
  DEFAULT_MESH_XRAY,
  syncVolumesAndApplySettings,
  syncMeshesAndApplySettings,
} from '@/utils/NiiViewer.utils';
import { NiiViewer as NiiViewerComponent } from '@/components/NiiViewer';
import { dicomLoader } from '@niivue/dicom-loader';

// NiiViewer wired the way PatientView wires it: its drop zone hands { file, path } items to
// onFiles (the shared intake), which appends imaging through appendImagingFilesRef. Here every
// dropped file goes straight back to that append handler, so these tests keep exercising
// NiiViewer's own loading. The sorting itself is tested in useFileIntake.test.js and
// sortDroppedFiles.test.js.
function NiiViewer(props) {
  const appendImagingFilesRef = useRef(null);
  return (
    <NiiViewerComponent
      {...props}
      appendImagingFilesRef={appendImagingFilesRef}
      onFiles={(items) => appendImagingFilesRef.current?.(items.map((item) => item.file))}
    />
  );
}
// Mirrors the real @niivue/niivue MESH_EXTENSIONS list closely enough to exercise
// isMeshExt's actual extension-based routing without pulling in the real package.
const MOCK_MESH_EXTENSIONS = [
  'ASC',
  'BYU',
  'DFS',
  'FSM',
  'PIAL',
  'ORIG',
  'INFLATED',
  'SMOOTHWM',
  'SPHERE',
  'WHITE',
  'G',
  'GEO',
  'GII',
  'ICO',
  'MZ3',
  'NV',
  'OBJ',
  'OFF',
  'PLY',
  'SRF',
  'STL',
  'TCK',
  'TRACT',
  'TRI',
  'TRK',
  'TT',
  'TRX',
  'VTK',
  'WRL',
  'X3D',
  'JCON',
  'JSON',
];
function mockIsMeshExt(name) {
  const match = /\.([^.]+)$/.exec(name);
  return match ? MOCK_MESH_EXTENSIONS.includes(match[1].toUpperCase()) : false;
}

const SLICE_TYPE_OPTIONS = [
  { ariaLabel: 'Axial view', key: 'AXIAL' },
  { ariaLabel: 'Coronal view', key: 'CORONAL' },
  { ariaLabel: 'Sagittal view', key: 'SAGITTAL' },
  { ariaLabel: 'Multiplanar view', key: 'MULTIPLANAR' },
  { ariaLabel: '3D view', key: 'RENDER' },
];

const makeIntracranialLayer = (overrides = {}) => ({
  url: '__electrodes__',
  name: 'Electrodes',
  type: 'Electrodes',
  subtype: 'Intracranial EEG',
  kind: 'connectome',
  nodes: [
    { name: 'B1', x: 0, y: 0, z: 0, colorValue: 1, sizeValue: 1 },
    { name: 'B2', x: 1, y: 0, z: 0, colorValue: 1, sizeValue: 1 },
  ],
  edges: [{ first: 0, second: 1, colorValue: 1 }],
  calMax: 1,
  ...overrides,
});

const makeSurfaceEegLayer = (overrides = {}) => ({
  url: '__electrodes__',
  name: 'Electrodes',
  type: 'Electrodes',
  subtype: 'Surface EEG',
  kind: 'connectome',
  nodes: [{ name: 'B1', x: 0, y: 0, z: 0, colorValue: 1, sizeValue: 1 }],
  edges: [],
  calMax: 1,
  ...overrides,
});

const makeConnectomeLayer = (overrides = {}) => ({
  url: ESI_LAYER_URL,
  name: 'ESI Source Power',
  kind: 'connectome',
  nodes: [{ name: 'esi-src-0', x: 0, y: 0, z: 0, colorValue: 0.5, sizeValue: 0.5 }],
  edges: [],
  boundMin: 0,
  boundMax: 1,
  ...overrides,
});

const makeVolumeLayer = (overrides = {}) => ({
  url: ESI_LAYER_URL,
  name: 'ESI Source Power.nii',
  bytes: new Uint8Array([1, 2, 3]),
  kind: 'volume',
  boundMin: 0,
  boundMax: 1,
  ...overrides,
});

const makeEsiLayer = ({ connectome, volume, maxSourcePowerLocation } = {}) => ({
  maxSourcePowerLocation: maxSourcePowerLocation ?? [1, 2, 3],
  sourcePowerConnectomes: connectome ?? makeConnectomeLayer(),
  sourcePowerVolume: volume ?? makeVolumeLayer(),
});

vi.mock('react-hot-toast', () => ({
  default: {
    error: vi.fn(),
    loading: vi.fn(),
    success: vi.fn(),
    dismiss: vi.fn(),
  },
}));

vi.mock('@niivue/niivue', () => ({
  Niivue: vi.fn().mockImplementation(function () {
    const instance = {
      attachToCanvas: vi.fn(),
      loadVolumes: vi.fn().mockImplementation(async function (vols) {
        instance.volumes = vols; // mirrors what real NiiVue does so updateSetting can look up by url
      }),
      addVolumesFromUrl: vi.fn().mockImplementation(async function (vols) {
        // mirrors what real NiiVue does — appends the newly loaded volumes to the existing ones
        instance.volumes = [...instance.volumes, ...vols];
      }),
      removeVolumeByIndex: vi.fn().mockImplementation(async function (index) {
        // mirrors what real NiiVue does — removes the volume with a certain index
        instance.volumes = instance.volumes.filter((_, i) => i !== index);
      }),
      setOpacity: vi.fn(),
      setColormap: vi.fn(),
      addColormap: vi.fn(),
      // loadConnectomeAsMesh is synchronous in real NiiVue (returns but doesn't add the mesh) —
      // mirror that by handing back a plain object carrying the json's properties plus the
      // opacity/visible defaults the real NVConnectome constructor would apply, plus a stubbed
      // updateMesh — the real NVConnectome recomputes its color buffers there, called whenever
      // the Threshold slider changes (see applyConnectomeSettingChange in NiiViewer.jsx).
      loadConnectomeAsMesh: vi.fn().mockImplementation((json) => ({
        ...json,
        opacity: 1,
        visible: true,
        updateMesh: vi.fn(),
      })),
      addMesh: vi.fn().mockImplementation(function (mesh) {
        // mirrors what real NiiVue does — appends the mesh to the existing ones
        instance.meshes = [...instance.meshes, mesh];
      }),
      removeMesh: vi.fn().mockImplementation(function (mesh) {
        // mirrors what real NiiVue does — drops the mesh from the existing ones
        instance.meshes = instance.meshes.filter((m) => m !== mesh);
      }),
      // Real NiiVue fetches each url, parses it into an NVMesh (an NVConnectome for .jcon/.json),
      // calls addMesh for each one, and returns the created mesh objects — mirror the observable
      // parts of that, incl. a stubbed updateMesh (which rebuilds a mesh's buffers).
      addMeshesFromUrl: vi.fn().mockImplementation(async function (meshItems) {
        const addedMeshes = meshItems.map((item) => ({
          ...item,
          opacity: 1,
          visible: true,
          updateMesh: vi.fn(),
        }));
        instance.meshes = [...instance.meshes, ...addedMeshes];
        return addedMeshes;
      }),
      // mirrors what real NiiVue does — moves the volume to this index
      setVolume: vi.fn().mockImplementation(function (volume, toIndex) {
        instance.volumes = instance.volumes.filter((v) => v !== volume);
        instance.volumes.splice(toIndex, 0, volume);
      }),
      updateGLVolume: vi.fn(),
      // The view setters keep their values where real NiiVue does, as a scene is saved from there
      setSliceType: vi.fn((sliceType) => {
        instance.opts.sliceType = sliceType;
      }),
      setMultiplanarLayout: vi.fn(),
      setCornerOrientationText: vi.fn(),
      setMeshShader: vi.fn(),
      getRadiologicalConvention: vi.fn(() => instance.opts.isRadiologicalConvention),
      setRadiologicalConvention: vi.fn((isRadiological) => {
        instance.opts.isRadiologicalConvention = isRadiological;
      }),
      setClipPlane: vi.fn((clipPlane) => {
        instance.scene.clipPlaneDepthAziElevs = [clipPlane];
      }),
      setHighResolutionCapable: vi.fn(),
      setRenderAzimuthElevation: vi.fn((azimuth, elevation) => {
        instance.scene.renderAzimuth = azimuth;
        instance.scene.renderElevation = elevation;
      }),
      setScale: vi.fn((scale) => {
        instance.scene.volScaleMultiplier = scale;
      }),
      setPan2Dxyzmm: vi.fn((panZoom) => {
        instance.scene.pan2Dxyzmm = new Float32Array(panZoom);
      }),
      // mm2frac/scene.crosshairPos back the ESI "snap the 3D crosshair to the peak source"
      // behavior (see useEsiLayer.js) — identity stand-in, tests assert on what's passed in.
      mm2frac: vi.fn((mm) => mm),
      frac2mm: vi.fn((frac) => new Float32Array([...frac, 1])), // real one gives a vec4 too
      scene: {
        crosshairPos: null,
        renderAzimuth: 110,
        renderElevation: 10,
        volScaleMultiplier: 1,
        pan2Dxyzmm: new Float32Array([0, 0, 0, 1]),
        clipPlaneDepthAziElevs: [[2, 0, 0]],
      },
      opts: {
        isColorbar: false,
        multiplanarShowRender: null,
        multiplanarEqualSize: true,
        sliceType: 3,
        isRadiologicalConvention: false,
      },
      sliceTypeMultiplanar: 1,
      volumes: [],
      meshes: [],
    };
    return instance;
  }),
  SHOW_RENDER: { ALWAYS: 2 },
  MULTIPLANAR_TYPE: { GRID: 2, AUTO: 3 },
  SLICE_TYPE: {
    AXIAL: 0,
    CORONAL: 1,
    SAGITTAL: 2,
    MULTIPLANAR: 3,
    RENDER: 4,
  },
  isMeshExt: vi.fn(mockIsMeshExt),
  // Mirrors the real @niivue/niivue isDicomExtension (ext.toUpperCase() === 'DCM').
  isDicomExtension: vi.fn((ext) => ext.toUpperCase() === 'DCM'),
}));

// @niivue/dcm2niix (the real dicomLoader's WASM/worker dependency) doesn't load under jsdom,
// so the loader itself is mocked — tests drive its behavior per-case via mockResolvedValue etc.
vi.mock('@niivue/dicom-loader', () => ({
  dicomLoader: vi.fn(),
}));

// The colorblind mode is app-wide state from ColorBlindProvider — stub it off here rather
// than wrapping every render in the provider; its effect on the connectome is covered in
// useElectrodeConnectome.test.js.
vi.mock('@/hooks/useColorBlindMode', () => ({
  useColorBlindMode: () => ({ isColorBlindMode: false }),
}));

describe('syncVolumesAndApplySettings', () => {
  const makeVolume = (url, id) => ({ url, id });
  const makeLayerSetting = (overrides = {}) => ({
    colormap: 'gray',
    visible: true,
    opacity: 1.0,
    invert: false,
    showColorbar: false,
    ...overrides,
  });

  let nv;
  beforeEach(() => {
    nv = {
      loadVolumes: vi.fn().mockImplementation(async (vols) => {
        nv.volumes = vols;
      }),
      setColormap: vi.fn(),
      setOpacity: vi.fn(),
      updateGLVolume: vi.fn(),
      opts: { isColorbar: false },
      volumes: [],
    };
  });

  it('calls loadVolumes with the provided volumes', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [makeLayerSetting()]);
    expect(nv.loadVolumes).toHaveBeenCalledWith(volumes);
  });

  it('sets colormap for each volume after loading', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri'), makeVolume('/pet.nii', 'id-pet')];
    const settings = [
      makeLayerSetting({ colormap: 'gray' }),
      makeLayerSetting({ colormap: 'viridis' }),
    ];
    await syncVolumesAndApplySettings(nv, volumes, settings);
    expect(nv.setColormap).toHaveBeenCalledWith('id-mri', 'gray');
    expect(nv.setColormap).toHaveBeenCalledWith('id-pet', 'viridis');
  });

  // The robust range leaves out the outer values, so the highest labels would share one color
  it('uses the full data range for a randomised colormap, and the robust range for the others', async () => {
    nv.addColormap = vi.fn();
    const range = { global_min: 0, global_max: 115, robust_min: 10, robust_max: 100 };
    const volumes = [
      { ...makeVolume('/dseg.nii', 'id-dseg'), ...range },
      { ...makeVolume('/mri.nii', 'id-mri'), ...range },
    ];
    await syncVolumesAndApplySettings(nv, volumes, [
      makeLayerSetting({ colormap: 'randomised', cal_min: 0, cal_max: 1 }),
      makeLayerSetting({ colormap: 'gray', cal_min: 0, cal_max: 1 }),
    ]);
    expect(nv.volumes[0]).toMatchObject({ cal_min: 0, cal_max: 115 });
    expect(nv.volumes[1]).toMatchObject({ cal_min: 10, cal_max: 100 });
  });

  it('sets full opacity for a visible volume', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [
      makeLayerSetting({ visible: true, opacity: 0.7 }),
    ]);
    expect(nv.setOpacity).toHaveBeenCalledWith(0, 0.7);
  });

  it('sets opacity to 0 for a hidden volume regardless of its opacity value', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [
      makeLayerSetting({ visible: false, opacity: 0.8 }),
    ]);
    expect(nv.setOpacity).toHaveBeenCalledWith(0, 0);
  });

  it('sets colormapInvert on the volume object when invert is true', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [makeLayerSetting({ invert: true })]);
    expect(nv.volumes[0].colormapInvert).toBe(true);
  });

  it('does not set colormapInvert when invert is false', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [makeLayerSetting({ invert: false })]);
    expect(nv.volumes[0].colormapInvert).toBeUndefined();
  });

  it('sets colorbarVisible to true on a volume with showColorbar true', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [makeLayerSetting({ showColorbar: true })]);
    expect(nv.volumes[0].colorbarVisible).toBe(true);
  });

  it('sets colorbarVisible to false on a volume with showColorbar false', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [makeLayerSetting({ showColorbar: false })]);
    expect(nv.volumes[0].colorbarVisible).toBe(false);
  });

  it('sets colorbarVisible independently per volume', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri'), makeVolume('/pet.nii', 'id-pet')];
    const settings = [
      makeLayerSetting({ showColorbar: true }),
      makeLayerSetting({ showColorbar: false }),
    ];
    await syncVolumesAndApplySettings(nv, volumes, settings);
    expect(nv.volumes[0].colorbarVisible).toBe(true);
    expect(nv.volumes[1].colorbarVisible).toBe(false);
  });

  it('sets isColorbar to true when any layer has showColorbar', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri'), makeVolume('/pet.nii', 'id-pet')];
    const settings = [
      makeLayerSetting({ showColorbar: false }),
      makeLayerSetting({ showColorbar: true }),
    ];
    await syncVolumesAndApplySettings(nv, volumes, settings);
    expect(nv.opts.isColorbar).toBe(true);
  });

  it('sets isColorbar to false when no layer has showColorbar', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [makeLayerSetting({ showColorbar: false })]);
    expect(nv.opts.isColorbar).toBe(false);
  });

  it('sets colorbarVisible to false on a hidden volume even if showColorbar is true', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [
      makeLayerSetting({ showColorbar: true, visible: false }),
    ]);
    expect(nv.volumes[0].colorbarVisible).toBe(false);
  });

  it('sets isColorbar to false when the only layer with showColorbar is hidden', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [
      makeLayerSetting({ showColorbar: true, visible: false }),
    ]);
    expect(nv.opts.isColorbar).toBe(false);
  });

  it('sets isColorbar to true when a hidden layer has showColorbar but a visible one also does', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri'), makeVolume('/pet.nii', 'id-pet')];
    const settings = [
      makeLayerSetting({ showColorbar: true, visible: false }),
      makeLayerSetting({ showColorbar: true, visible: true }),
    ];
    await syncVolumesAndApplySettings(nv, volumes, settings);
    expect(nv.opts.isColorbar).toBe(true);
  });

  it('calls updateGLVolume after applying all settings', async () => {
    const volumes = [makeVolume('/mri.nii', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [makeLayerSetting()]);
    expect(nv.updateGLVolume).toHaveBeenCalledOnce();
  });

  it('revokes each blob: volume url once it has been loaded into nv', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const volumes = [makeVolume('blob:mri', 'id-mri')];
    await syncVolumesAndApplySettings(nv, volumes, [makeLayerSetting()]);
    expect(revokeSpy).toHaveBeenCalledWith('blob:mri');
    revokeSpy.mockRestore();
  });

  it('does not revoke a non-blob volume url (e.g. a connectome sentinel)', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const volumes = [makeVolume('__esi-source-power__', 'id-esi')];
    await syncVolumesAndApplySettings(nv, volumes, [makeLayerSetting()]);
    expect(revokeSpy).not.toHaveBeenCalled();
    revokeSpy.mockRestore();
  });

  describe('appending volumes to an already-loaded NiiVue instance', () => {
    beforeEach(() => {
      // Simulate an instance that already finished its initial load
      nv.volumes = [makeVolume('/mri.nii', 'id-mri')];
      nv.addVolumesFromUrl = vi.fn().mockImplementation(async (vols) => {
        nv.volumes = [...nv.volumes, ...vols];
      });
    });

    it('calls addVolumesFromUrl with only the newly added volumes', async () => {
      const petVolume = makeVolume('/pet.nii', 'id-pet');
      const allVolumes = [makeVolume('/mri.nii', 'id-mri'), petVolume];
      const allSettings = [makeLayerSetting(), makeLayerSetting({ colormap: 'viridis' })];

      await syncVolumesAndApplySettings(nv, allVolumes, allSettings);

      expect(nv.addVolumesFromUrl).toHaveBeenCalledWith([petVolume]);
      expect(nv.loadVolumes).not.toHaveBeenCalled();
    });

    it('applies settings to pre-existing volumes as well as newly added ones', async () => {
      const allVolumes = [makeVolume('/mri.nii', 'id-mri'), makeVolume('/pet.nii', 'id-pet')];
      const allSettings = [
        makeLayerSetting({ colormap: 'gray' }),
        makeLayerSetting({ colormap: 'viridis' }),
      ];

      await syncVolumesAndApplySettings(nv, allVolumes, allSettings);

      expect(nv.setColormap).toHaveBeenCalledWith('id-mri', 'gray');
      expect(nv.setColormap).toHaveBeenCalledWith('id-pet', 'viridis');
    });

    it('does not call loadVolumes or addVolumesFromUrl when there are no new volumes', async () => {
      const allVolumes = [makeVolume('/mri.nii', 'id-mri')];

      await syncVolumesAndApplySettings(nv, allVolumes, [makeLayerSetting()]);

      expect(nv.loadVolumes).not.toHaveBeenCalled();
      expect(nv.addVolumesFromUrl).not.toHaveBeenCalled();
    });

    it('revokes only the newly added volume url, leaving the pre-existing one alone', async () => {
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const petVolume = makeVolume('blob:pet', 'id-pet');
      const allVolumes = [makeVolume('/mri.nii', 'id-mri'), petVolume];
      const allSettings = [makeLayerSetting(), makeLayerSetting({ colormap: 'viridis' })];

      await syncVolumesAndApplySettings(nv, allVolumes, allSettings);

      expect(revokeSpy).toHaveBeenCalledWith('blob:pet');
      expect(revokeSpy).not.toHaveBeenCalledWith('/mri.nii');
      revokeSpy.mockRestore();
    });
  });
});

describe('syncMeshesAndApplySettings', () => {
  const makeMeshLayer = (url, name) => ({ url, name, kind: 'mesh' });
  const makeMeshSetting = (overrides = {}) => ({
    visible: true,
    opacity: 0.6,
    meshXRay: 1,
    ...overrides,
  });

  let nv;
  beforeEach(() => {
    nv = {
      meshes: [],
      // Mirrors the real API: fetches/parses each url, adds the mesh to nv.meshes, returns
      // the created mesh objects in the same order as the input list.
      // updateMesh is stubbed like the real NVMesh/NVConnectome's, which rebuilds the buffers.
      addMeshesFromUrl: vi.fn().mockImplementation(async (items) => {
        const added = items.map((item) => ({
          ...item,
          opacity: 1,
          visible: true,
          updateMesh: vi.fn(),
        }));
        nv.meshes = [...nv.meshes, ...added];
        return added;
      }),
      updateGLVolume: vi.fn(),
      opts: {},
    };
  });

  // Connectome files are meshes in nv too — NiiVue's addMeshesFromUrl builds one from a
  // .jcon/.json (it reads the extension from `name`) — so they share this one load path.
  describe('file connectomes (.jcon/.json)', () => {
    const makeConnectomeLayer = (url, name) => ({ url, name, kind: 'connectome' });

    it('loads a connectome through addMeshesFromUrl in the same batch as surface meshes', async () => {
      await syncMeshesAndApplySettings(
        nv,
        [makeMeshLayer('blob:cortex', 'cortex.gii'), makeConnectomeLayer('blob:net', 'net.jcon')],
        [makeMeshSetting(), makeMeshSetting()],
        new Map()
      );
      expect(nv.addMeshesFromUrl).toHaveBeenCalledWith([
        { url: 'blob:cortex', name: 'cortex.gii' },
        { url: 'blob:net', name: 'net.jcon' },
      ]);
    });

    it("seeds a new connectome's node/edge size from its settings and rebuilds it, so slider and render agree", async () => {
      const map = new Map();
      await syncMeshesAndApplySettings(
        nv,
        [makeConnectomeLayer('blob:net', 'net.jcon')],
        [makeMeshSetting({ nodeScale: 2, edgeScale: 1.5 })],
        map
      );
      const connectome = map.get('blob:net');
      expect(connectome.nodeScale).toBe(2);
      expect(connectome.edgeScale).toBe(1.5);
      expect(connectome.updateMesh).toHaveBeenCalled();
    });

    it("hides a new connectome's node name labels, which NiiVue would otherwise list for every node", async () => {
      const map = new Map();
      await syncMeshesAndApplySettings(
        nv,
        [makeConnectomeLayer('blob:net', 'net.jcon')],
        [makeMeshSetting()],
        map
      );
      expect(map.get('blob:net').showLegend).toBe(false);
    });

    it('leaves node/edge size alone on a surface mesh', async () => {
      const map = new Map();
      await syncMeshesAndApplySettings(
        nv,
        [makeMeshLayer('blob:cortex', 'cortex.gii')],
        [makeMeshSetting({ nodeScale: 2, edgeScale: 1.5 })],
        map
      );
      const mesh = map.get('blob:cortex');
      expect(mesh.nodeScale).toBeUndefined();
      expect(mesh.updateMesh).not.toHaveBeenCalled();
    });
  });

  it('loads new mesh layers via addMeshesFromUrl, forwarding url and name', async () => {
    const layer = makeMeshLayer('blob:cortex', 'cortex.gii');
    await syncMeshesAndApplySettings(nv, [layer], [makeMeshSetting()], new Map());
    // name (with its extension) is essential — the blob: url alone has no extension for
    // NiiVue to detect the mesh format from.
    expect(nv.addMeshesFromUrl).toHaveBeenCalledWith([{ url: 'blob:cortex', name: 'cortex.gii' }]);
  });

  it('records loaded meshes in the provided map keyed by layer url', async () => {
    const map = new Map();
    await syncMeshesAndApplySettings(
      nv,
      [makeMeshLayer('blob:cortex', 'cortex.gii')],
      [makeMeshSetting()],
      map
    );
    expect(map.get('blob:cortex')).toBeDefined();
  });

  it('does not reload a mesh already tracked in the map', async () => {
    const map = new Map([['blob:cortex', { opacity: 1 }]]);
    await syncMeshesAndApplySettings(
      nv,
      [makeMeshLayer('blob:cortex', 'cortex.gii')],
      [makeMeshSetting()],
      map
    );
    expect(nv.addMeshesFromUrl).not.toHaveBeenCalled();
  });

  it('applies the settings opacity to a visible mesh', async () => {
    const map = new Map();
    await syncMeshesAndApplySettings(
      nv,
      [makeMeshLayer('blob:cortex', 'cortex.gii')],
      [makeMeshSetting({ opacity: 0.4 })],
      map
    );
    expect(map.get('blob:cortex').opacity).toBe(0.4);
  });

  it('sets mesh opacity to 0 when the layer is hidden', async () => {
    const map = new Map();
    await syncMeshesAndApplySettings(
      nv,
      [makeMeshLayer('blob:cortex', 'cortex.gii')],
      [makeMeshSetting({ visible: false, opacity: 0.6 })],
      map
    );
    expect(map.get('blob:cortex').opacity).toBe(0);
  });

  it('calls updateGLVolume after loading meshes', async () => {
    await syncMeshesAndApplySettings(
      nv,
      [makeMeshLayer('blob:c', 'c.gii')],
      [makeMeshSetting()],
      new Map()
    );
    expect(nv.updateGLVolume).toHaveBeenCalled();
  });

  it('does nothing when there are no mesh layers', async () => {
    await syncMeshesAndApplySettings(nv, [], [], new Map());
    expect(nv.addMeshesFromUrl).not.toHaveBeenCalled();
    expect(nv.updateGLVolume).not.toHaveBeenCalled();
  });

  it('revokes a newly loaded mesh url once it has been added to nv', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    await syncMeshesAndApplySettings(
      nv,
      [makeMeshLayer('blob:cortex', 'cortex.gii')],
      [makeMeshSetting()],
      new Map()
    );
    expect(revokeSpy).toHaveBeenCalledWith('blob:cortex');
    revokeSpy.mockRestore();
  });

  it('does not revoke the url of a mesh already tracked in the map', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const map = new Map([['blob:cortex', { opacity: 1 }]]);
    await syncMeshesAndApplySettings(
      nv,
      [makeMeshLayer('blob:cortex', 'cortex.gii')],
      [makeMeshSetting()],
      map
    );
    expect(revokeSpy).not.toHaveBeenCalled();
    revokeSpy.mockRestore();
  });
});

describe('detectVolumeType', () => {
  describe('BIDS suffix detection', () => {
    it('detects T1w in .nii as ANAT with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('sub-01_T1w.nii')).toEqual({ type: 'ANAT', subtype: 'sub-01_T1w' });
    });

    it('detects T1w in .nii.gz (compressed) as ANAT — extension must not interfere', () => {
      expect(detectVolumeType('sub-01_T1w.nii.gz')).toEqual({
        type: 'ANAT',
        subtype: 'sub-01_T1w',
      });
    });

    it('detects T2w as ANAT with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('sub-01_ses-01_T2w.nii.gz')).toEqual({
        type: 'ANAT',
        subtype: 'sub-01_ses-01_T2w',
      });
    });

    it('detects FLAIR as ANAT with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('sub-01_FLAIR.nii.gz')).toEqual({
        type: 'ANAT',
        subtype: 'sub-01_FLAIR',
      });
    });

    it('detects T2star as ANAT with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('sub-01_T2star.nii.gz')).toEqual({
        type: 'ANAT',
        subtype: 'sub-01_T2star',
      });
    });

    it('detects pet suffix as PET with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('sub-01_pet.nii.gz')).toEqual({ type: 'PET', subtype: 'sub-01_pet' });
    });

    it('detects spect suffix as SPECT with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('sub-01_spect.nii.gz')).toEqual({
        type: 'SPECT',
        subtype: 'sub-01_spect',
      });
    });

    it('does not match PET (uppercase) as BIDS pet — falls through to keyword with nameWithoutExtension as subtype', () => {
      // BIDS suffix 'pet' is lowercase; 'PET' does not match BIDS but keyword fallback catches it
      expect(detectVolumeType('scan_PET.nii')).toEqual({ type: 'PET', subtype: 'scan_PET' });
    });

    it('detects dseg suffix as DSEG with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('sub-synth_label-WM_dseg.nii.gz')).toEqual({
        type: 'DSEG',
        subtype: 'sub-synth_label-WM_dseg',
      });
    });

    it('detects dseg suffix as DSEG when preceded by atlas/res entities', () => {
      expect(detectVolumeType('sub-synth_atlas-L2018_res-scale1_dseg.nii.gz')).toEqual({
        type: 'DSEG',
        subtype: 'sub-synth_atlas-L2018_res-scale1_dseg',
      });
    });
  });

  describe('keyword fallback for non-BIDS filenames', () => {
    it('detects t1 keyword as MRI with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('my_t1_scan.nii')).toEqual({ type: 'ANAT', subtype: 'my_t1_scan' });
    });

    it('detects fdg keyword as PET with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('fdg_uptake.nii.gz')).toEqual({ type: 'PET', subtype: 'fdg_uptake' });
    });

    it('detects siscom keyword as SPECT with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('pat_siscom_17-13.nii')).toEqual({
        type: 'SPECT',
        subtype: 'pat_siscom_17-13',
      });
    });

    it('detects mprage keyword as MRI with nameWithoutExtension as subtype', () => {
      expect(detectVolumeType('mprage.nii.gz')).toEqual({ type: 'ANAT', subtype: 'mprage' });
    });

    it('detects FreeSurfer aparc+aseg as DSEG', () => {
      expect(detectVolumeType('aparc+aseg.nii.gz')).toEqual({
        type: 'DSEG',
        subtype: 'aparc+aseg',
      });
    });

    it('detects parcels keyword as DSEG', () => {
      expect(detectVolumeType('Schaefer2018_400Parcels_7Networks.nii.gz')).toEqual({
        type: 'DSEG',
        subtype: 'Schaefer2018_400Parcels_7Networks',
      });
    });

    it('detects labels keyword as DSEG', () => {
      expect(detectVolumeType('brain_labels.nii')).toEqual({
        type: 'DSEG',
        subtype: 'brain_labels',
      });
    });

    it('detects FreeSurfer aseg as a standalone token as DSEG', () => {
      expect(detectVolumeType('aseg.nii.gz')).toEqual({ type: 'DSEG', subtype: 'aseg' });
    });

    it('detects seg as a standalone token as DSEG', () => {
      expect(detectVolumeType('tissue_seg.nii')).toEqual({ type: 'DSEG', subtype: 'tissue_seg' });
    });

    it('does not match seg inside joined words (phase + GRE)', () => {
      expect(detectVolumeType('phaseGRE.nii')).toEqual({ type: 'phaseGRE', subtype: null });
    });

    it('checks DSEG keywords before modality keywords — atlas wins over t1', () => {
      expect(detectVolumeType('atlas_in_t1_space.nii')).toEqual({
        type: 'DSEG',
        subtype: 'atlas_in_t1_space',
      });
    });

    it('checks DSEG keywords before modality keywords — atlas wins over the broad CT "os" match', () => {
      expect(detectVolumeType('postop_atlas.nii')).toEqual({
        type: 'DSEG',
        subtype: 'postop_atlas',
      });
    });
  });

  describe('unknown filenames', () => {
    it('returns the filename without extension as type with no subtype', () => {
      expect(detectVolumeType('scan.nii')).toEqual({ type: 'scan', subtype: null });
    });

    it('handles files with no extension', () => {
      expect(detectVolumeType('unknown_volume')).toEqual({ type: 'unknown_volume', subtype: null });
    });

    it('uses the full name without extension when no _ separator is present', () => {
      expect(detectVolumeType('brainmask.nii.gz')).toEqual({ type: 'brainmask', subtype: null });
    });
  });
});

describe('filesToLayers', () => {
  const makeFile = (name) => new File(['data'], name);

  // DICOM "Part 10" files have a 128-byte preamble followed by the literal ASCII "DICM" at
  // offset 128-131 — see isDicomFile's magic-bytes fallback in NiiViewer.utils.js, used to
  // detect DICOM files with no extension (e.g. PACS exports like "IM000001").
  const makeDicomBytes = () => {
    const bytes = new Uint8Array(140);
    bytes.set(new TextEncoder().encode('DICM'), 128);
    return bytes;
  };

  beforeEach(() => {
    dicomLoader.mockReset();
  });

  it('tags a GIFTI file as a mesh layer', async () => {
    const [layer] = await filesToLayers([makeFile('cortex.gii')]);
    expect(layer.kind).toBe('mesh');
    expect(layer.type).toBe('Mesh');
    expect(layer.subtype).toBe('cortex');
  });

  it('tags a PLY file as a mesh layer', async () => {
    const [layer] = await filesToLayers([makeFile('skull.ply')]);
    expect(layer.kind).toBe('mesh');
  });

  it('tags an OBJ file as a mesh layer', async () => {
    const [layer] = await filesToLayers([makeFile('head.obj')]);
    expect(layer.kind).toBe('mesh');
  });

  // NiiVue's own isMeshExt also matches JCON/JSON — a connectome file must not be routed down
  // the surface-mesh path, but tagged as a connectome so it gets the connectome controls.
  it.each(['network.jcon', 'network.json', 'NETWORK.JCON'])(
    'tags %s as a connectome layer, not a mesh',
    async (fileName) => {
      const [layer] = await filesToLayers([makeFile(fileName)]);
      expect(layer.kind).toBe('connectome');
      expect(layer.type).toBe('Connectome');
      expect(layer.subtype).toBe(fileName.split('.')[0]);
      expect(layer.url).toMatch(/^blob:/);
    }
  );

  it('assigns a blob url to a mesh layer, same as an image volume layer', async () => {
    const [layer] = await filesToLayers([makeFile('cortex.gii')]);
    expect(layer.url).toMatch(/^blob:/);
    expect(layer.name).toBe('cortex.gii');
  });

  it('does not tag a NIfTI file as a mesh layer', async () => {
    const [layer] = await filesToLayers([makeFile('brain_T1w.nii.gz')]);
    expect(layer.kind).toBeUndefined();
    expect(layer.type).toBe('ANAT');
  });

  it('handles a mix of image volumes and mesh files in the same drop', async () => {
    const layers = await filesToLayers([makeFile('brain_T1w.nii.gz'), makeFile('cortex.gii')]);
    expect(layers[0].kind).toBeUndefined();
    expect(layers[1].kind).toBe('mesh');
  });

  it('converts a single dropped .dcm file into a volume layer via dicomLoader', async () => {
    dicomLoader.mockResolvedValue([{ name: 'brain_T1w.nii', data: new ArrayBuffer(8) }]);
    const dcmFile = makeFile('IM0001.dcm');

    const layers = await filesToLayers([dcmFile]);

    expect(dicomLoader).toHaveBeenCalledWith([dcmFile]);
    expect(layers).toHaveLength(1);
    expect(layers[0].kind).toBeUndefined(); // image volume, not a mesh
    expect(layers[0].name).toBe('brain_T1w.nii');
    expect(layers[0].type).toBe('ANAT');
    expect(layers[0].url).toMatch(/^blob:/);
  });

  it('groups every dropped .dcm file into one dicomLoader call, not one per file', async () => {
    dicomLoader.mockResolvedValue([{ name: 'series1.nii', data: new ArrayBuffer(8) }]);
    const slice1 = makeFile('IM0001.dcm');
    const slice2 = makeFile('IM0002.dcm');

    await filesToLayers([slice1, slice2]);

    expect(dicomLoader).toHaveBeenCalledTimes(1);
    expect(dicomLoader).toHaveBeenCalledWith([slice1, slice2]);
  });

  it('produces one layer per series when dicomLoader returns multiple converted files', async () => {
    dicomLoader.mockResolvedValue([
      { name: 'series1_T1w.nii', data: new ArrayBuffer(8) },
      { name: 'series2_T2w.nii', data: new ArrayBuffer(8) },
    ]);

    const layers = await filesToLayers([makeFile('IM0001.dcm'), makeFile('IM0002.dcm')]);

    expect(layers).toHaveLength(2);
    expect(layers.map((l) => l.name)).toEqual(['series1_T1w.nii', 'series2_T2w.nii']);
  });

  it('handles a mix of .dcm and regular files in the same drop', async () => {
    dicomLoader.mockResolvedValue([{ name: 'converted.nii', data: new ArrayBuffer(8) }]);

    const layers = await filesToLayers([makeFile('brain_T1w.nii.gz'), makeFile('IM0001.dcm')]);

    expect(layers.map((l) => l.name)).toEqual(['brain_T1w.nii.gz', 'converted.nii']);
    expect(dicomLoader).toHaveBeenCalledWith([expect.objectContaining({ name: 'IM0001.dcm' })]);
  });

  it("puts a scene's images first, in the scene's order and with its settings", async () => {
    const [t1, t2, pial] = ['a_T1w.nii', 'a_T2w.nii', 'lh.gii'].map(makeFile);
    const layers = await filesToLayers(
      [t1, t2, pial],
      [
        { files: [pial], settings: { meshXRay: 0.4 } },
        { files: [t2], settings: { colormap: 'inferno', opacity: 9 } },
      ]
    );
    expect(layers.map((l) => [l.name, l.initialSettings])).toEqual([
      ['lh.gii', { meshXRay: 0.4 }],
      ['a_T2w.nii', { colormap: 'inferno' }],
      ['a_T1w.nii', undefined],
    ]);
  });

  it("converts each of a scene's DICOM series apart, so each gets its own settings", async () => {
    dicomLoader.mockImplementation(async ([file]) => [
      { name: `${file.name}.nii`, data: new ArrayBuffer(8) },
    ]);
    const [a, b] = ['A1.dcm', 'B1.dcm'].map(makeFile);
    const layers = await filesToLayers([a, b], [{ files: [b], settings: { opacity: 0.5 } }]);
    expect(dicomLoader.mock.calls).toEqual([[[b]], [[a]]]);
    expect(layers.map((l) => l.initialSettings)).toEqual([{ opacity: 0.5 }, undefined]);
  });

  it('keeps the files each layer came from, for saving a scene', async () => {
    dicomLoader.mockResolvedValue([{ name: 'converted.nii', data: new ArrayBuffer(8) }]);
    const [t1, a, b] = ['a_T1w.nii', 'A1.dcm', 'A2.dcm'].map(makeFile);
    const layers = await filesToLayers([t1, a, b]);
    expect(layers.map((l) => l.files)).toEqual([[t1], [a, b]]);
  });

  it('does not call dicomLoader when no .dcm files are dropped', async () => {
    await filesToLayers([makeFile('brain_T1w.nii.gz')]);
    expect(dicomLoader).not.toHaveBeenCalled();
  });

  it('treats an extensionless file as DICOM when it has the DICOM magic bytes', async () => {
    dicomLoader.mockResolvedValue([{ name: 'converted.nii', data: new ArrayBuffer(8) }]);
    const extensionlessDicomFile = new File([makeDicomBytes()], 'IM000001');

    const layers = await filesToLayers([extensionlessDicomFile]);

    expect(dicomLoader).toHaveBeenCalledWith([extensionlessDicomFile]);
    expect(layers.map((l) => l.name)).toEqual(['converted.nii']);
  });

  it('does not treat an extensionless file as DICOM when it lacks the magic bytes', async () => {
    const extensionlessTextFile = new File(['just some plain text content'], 'README');

    const layers = await filesToLayers([extensionlessTextFile]);

    expect(dicomLoader).not.toHaveBeenCalled();
    expect(layers.map((l) => l.name)).toEqual(['README']);
  });

  it('skips the magic-bytes check for a file with a real extension, even if its content matches', async () => {
    const fileWithMagicBytesButRealExtension = new File([makeDicomBytes()], 'notes.txt');

    const layers = await filesToLayers([fileWithMagicBytesButRealExtension]);

    expect(dicomLoader).not.toHaveBeenCalled();
    expect(layers.map((l) => l.name)).toEqual(['notes.txt']);
  });

  it('groups an extensionless DICOM file (detected by magic bytes) with a .dcm file in the same dicomLoader call', async () => {
    dicomLoader.mockResolvedValue([{ name: 'series1.nii', data: new ArrayBuffer(8) }]);
    const dcmFile = makeFile('IM0001.dcm');
    const extensionlessDicomFile = new File([makeDicomBytes()], 'IM0002');

    await filesToLayers([dcmFile, extensionlessDicomFile]);

    expect(dicomLoader).toHaveBeenCalledTimes(1);
    expect(dicomLoader).toHaveBeenCalledWith([dcmFile, extensionlessDicomFile]);
  });

  it('propagates a dicomLoader rejection so callers can surface the error', async () => {
    dicomLoader.mockRejectedValue(new Error('dcm2niix failed'));
    await expect(filesToLayers([makeFile('IM0001.dcm')])).rejects.toThrow('dcm2niix failed');
  });
});

describe('NiiViewer', () => {
  // requestAnimationFrame is stubbed to run its callback immediately (instead of waiting for a
  // real animation frame) for the whole suite, not just the settings-change tests below: every
  // opacity/threshold/meshXRay write and the layerSettings React commit itself are now throttled
  // through rAF (see NiiViewer.jsx's opacityRafRef/thresholdRafRef/meshXRayRafRef/
  // settingsCommitRafRef), and jsdom's real rAF is timer-backed rather than instant, so leaving
  // it un-stubbed would make assertions dependent on real wall-clock timing instead of failing
  // deterministically.
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (cb) => {
      cb();
      return 0;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('getInitialLayerSettings', () => {
    it('starts all layers visible', () => {
      const result = getInitialLayerSettings([
        { type: 'ANAT' },
        { type: 'PET' },
        { type: 'SPECT' },
      ]);
      expect(result.every((layer) => layer.visible)).toBe(true);
    });

    it('first layer is fully opaque, subsequent layers default to 0.6', () => {
      const result = getInitialLayerSettings([
        { type: 'ANAT' },
        { type: 'PET' },
        { type: 'SPECT' },
      ]);
      expect(result[0].opacity).toBe(1.0);
      expect(result[1].opacity).toBe(0.6);
      expect(result[2].opacity).toBe(0.6);
    });

    it('derives colormap from volume type via TYPE_COLORMAP_DEFAULTS', () => {
      const result = getInitialLayerSettings([
        { type: 'ANAT' },
        { type: 'PET' },
        { type: 'SPECT' },
        { type: 'CT' },
      ]);
      expect(result[0].colormap).toBe('gray');
      expect(result[1].colormap).toBe('turbo');
      expect(result[2].colormap).toBe('magma');
      expect(result[3].colormap).toBe('ct_skull');
    });

    it('defaults DSEG colormap to randomised', () => {
      const result = getInitialLayerSettings([
        { type: 'DSEG', subtype: 'sub-synth_atlas-L2018_res-scale1_dseg' },
      ]);
      expect(result[0].colormap).toBe('randomised');
    });

    it('defaults white matter DSEG layers to gray so the mask renders plain white', () => {
      const result = getInitialLayerSettings([
        { type: 'DSEG', subtype: 'sub-synth_label-WM_dseg' },
        { type: 'DSEG', subtype: 'wm_seg' },
        { type: 'DSEG', subtype: 'white_matter_labels' },
        { type: 'DSEG', subtype: 'WhiteMatter_seg' },
      ]);
      expect(result.map((layer) => layer.colormap)).toEqual(['gray', 'gray', 'gray', 'gray']);
    });

    it('keeps the DSEG colormap for wm inside a longer word (FreeSurfer wmparc has many labels)', () => {
      const result = getInitialLayerSettings([{ type: 'DSEG', subtype: 'wmparc' }]);
      expect(result[0].colormap).toBe('randomised');
    });

    it('defaults colormap to gray for unknown types', () => {
      const result = getInitialLayerSettings([{ type: 'unknown_scan' }]);
      expect(result[0].colormap).toBe('gray');
    });

    it('defaults the ESI layer colormap to inferno', () => {
      const result = getInitialLayerSettings([{ type: 'Electrical Source Imaging' }]);
      expect(result[0].colormap).toBe('inferno');
    });

    it('defaults invert and showColorbar to false', () => {
      const result = getInitialLayerSettings([{ type: 'ANAT' }]);
      expect(result[0].invert).toBe(false);
      expect(result[0].showColorbar).toBe(false);
    });

    it('with startIndex > 0 (volumes already loaded), the first new volume does not get full opacity', () => {
      const result = getInitialLayerSettings([{ type: 'PET' }, { type: 'SPECT' }], 1);
      expect(result[0].opacity).toBe(0.6);
      expect(result[1].opacity).toBe(0.6);
    });

    it('in ESI volume mode, a non-first layer defaults to 0.9 opacity, but the first layer stays fully opaque', () => {
      const [first] = getInitialLayerSettings([{ url: ESI_LAYER_URL }], 0, true);
      const [later] = getInitialLayerSettings([{ url: ESI_LAYER_URL }], 1, true);
      expect(first.opacity).toBe(1.0);
      expect(later.opacity).toBe(0.9);
    });

    it('defaults electrodeDisplayMode to "none" for the Electrodes layer only', () => {
      const result = getInitialLayerSettings([
        { type: 'ANAT' },
        { url: ELECTRODE_LAYER_URL, type: 'Electrodes' },
      ]);
      expect(result[0].electrodeDisplayMode).toBeUndefined(); // not the Electrodes layer
      expect(result[1].electrodeDisplayMode).toBe('none');
    });
  });

  describe('component rendering', () => {
    it('renders a label for each loaded volume', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const volumes = [
        { type: 'ANAT', url: '/mri.nii' },
        { type: 'PET', url: '/pet.nii' },
        { type: 'SPECT', url: '/spect.nii' },
      ];
      render(<NiiViewer nvRef={nvRef} layers={volumes} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      expect(screen.getByText('ANAT')).toBeInTheDocument();
      expect(screen.getByText('PET')).toBeInTheDocument();
      expect(screen.getByText('SPECT')).toBeInTheDocument();
    });

    it('shows a loading spinner while volumes are loading', async () => {
      const { Niivue } = await import('@niivue/niivue');
      // Block loadVolumes so the loading state never resolves during this test
      Niivue.mockImplementationOnce(function () {
        return {
          attachToCanvas: vi.fn(),
          loadVolumes: vi.fn().mockReturnValue(new Promise(() => {})),
          setOpacity: vi.fn(),
          setColormap: vi.fn(),
          addColormap: vi.fn(),
          updateGLVolume: vi.fn(),
          setSliceType: vi.fn(),
          setMultiplanarLayout: vi.fn(),
          setCornerOrientationText: vi.fn(),
          getRadiologicalConvention: vi.fn(() => false),
          setRadiologicalConvention: vi.fn(),
          setClipPlane: vi.fn(),
          setRenderAzimuthElevation: vi.fn(),
          setScale: vi.fn(),
          setPan2Dxyzmm: vi.fn(),
          scene: {},
          setHighResolutionCapable: vi.fn(),
          opts: { isColorbar: false, multiplanarShowRender: null, multiplanarEqualSize: true },
          sliceTypeMultiplanar: 1,
          volumes: [],
        };
      });
      const nvRef = { current: new Niivue() };

      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);
      expect(screen.getByTestId('loading-spinner')).toBeInTheDocument();
    });

    it('hides the loading spinner once volumes have loaded', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
    });

    it('shows a toast error when loadVolumes rejects', async () => {
      const { Niivue } = await import('@niivue/niivue');
      Niivue.mockImplementationOnce(function () {
        return {
          attachToCanvas: vi.fn(),
          loadVolumes: vi.fn().mockRejectedValue(new Error('Network error')),
          setOpacity: vi.fn(),
          setColormap: vi.fn(),
          addColormap: vi.fn(),
          updateGLVolume: vi.fn(),
          setSliceType: vi.fn(),
          setMultiplanarLayout: vi.fn(),
          setCornerOrientationText: vi.fn(),
          getRadiologicalConvention: vi.fn(() => false),
          setRadiologicalConvention: vi.fn(),
          setClipPlane: vi.fn(),
          setRenderAzimuthElevation: vi.fn(),
          setScale: vi.fn(),
          setPan2Dxyzmm: vi.fn(),
          scene: {},
          setHighResolutionCapable: vi.fn(),
          opts: { isColorbar: false, multiplanarShowRender: null, multiplanarEqualSize: true },
          sliceTypeMultiplanar: 1,
          volumes: [],
        };
      });

      const nvRef = { current: new Niivue() };
      const { default: toast } = await import('react-hot-toast');
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/failed to load image/i))
      );
    });

    it('does not leave a settings card when a layer passed via the layers prop fails to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      Niivue.mockImplementationOnce(function () {
        return {
          attachToCanvas: vi.fn(),
          loadVolumes: vi.fn().mockRejectedValue(new Error('Image type not supported')),
          setOpacity: vi.fn(),
          setColormap: vi.fn(),
          addColormap: vi.fn(),
          updateGLVolume: vi.fn(),
          setSliceType: vi.fn(),
          setMultiplanarLayout: vi.fn(),
          setCornerOrientationText: vi.fn(),
          getRadiologicalConvention: vi.fn(() => false),
          setRadiologicalConvention: vi.fn(),
          setClipPlane: vi.fn(),
          setRenderAzimuthElevation: vi.fn(),
          setScale: vi.fn(),
          setPan2Dxyzmm: vi.fn(),
          scene: {},
          setHighResolutionCapable: vi.fn(),
          opts: { isColorbar: false, multiplanarShowRender: null, multiplanarEqualSize: true },
          sliceTypeMultiplanar: 1,
          volumes: [],
        };
      });

      const nvRef = { current: new Niivue() };
      const { default: toast } = await import('react-hot-toast');
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/failed to load image/i))
      );
      // The card must not linger for a volume that never actually loaded.
      expect(screen.queryByText('ANAT')).not.toBeInTheDocument();
    });

    it("calls onLoadError with the failed layer's url when a layer passed via the layers prop fails to load", async () => {
      const { Niivue } = await import('@niivue/niivue');
      Niivue.mockImplementationOnce(function () {
        return {
          attachToCanvas: vi.fn(),
          loadVolumes: vi.fn().mockRejectedValue(new Error('Image type not supported')),
          setOpacity: vi.fn(),
          setColormap: vi.fn(),
          addColormap: vi.fn(),
          updateGLVolume: vi.fn(),
          setSliceType: vi.fn(),
          setMultiplanarLayout: vi.fn(),
          setCornerOrientationText: vi.fn(),
          getRadiologicalConvention: vi.fn(() => false),
          setRadiologicalConvention: vi.fn(),
          setClipPlane: vi.fn(),
          setRenderAzimuthElevation: vi.fn(),
          setScale: vi.fn(),
          setPan2Dxyzmm: vi.fn(),
          scene: {},
          setHighResolutionCapable: vi.fn(),
          opts: { isColorbar: false, multiplanarShowRender: null, multiplanarEqualSize: true },
          sliceTypeMultiplanar: 1,
          volumes: [],
        };
      });

      const nvRef = { current: new Niivue() };
      const onLoadError = vi.fn();
      render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          onLoadError={onLoadError}
        />
      );

      await waitFor(() => expect(onLoadError).toHaveBeenCalledWith(new Set(['/mri.nii'])));
    });

    it('revokes the blob url of a layer passed via the layers prop that fails to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      Niivue.mockImplementationOnce(function () {
        return {
          attachToCanvas: vi.fn(),
          loadVolumes: vi.fn().mockRejectedValue(new Error('Image type not supported')),
          setOpacity: vi.fn(),
          setColormap: vi.fn(),
          addColormap: vi.fn(),
          updateGLVolume: vi.fn(),
          setSliceType: vi.fn(),
          setMultiplanarLayout: vi.fn(),
          setCornerOrientationText: vi.fn(),
          getRadiologicalConvention: vi.fn(() => false),
          setRadiologicalConvention: vi.fn(),
          setClipPlane: vi.fn(),
          setRenderAzimuthElevation: vi.fn(),
          setScale: vi.fn(),
          setPan2Dxyzmm: vi.fn(),
          scene: {},
          setHighResolutionCapable: vi.fn(),
          opts: { isColorbar: false, multiplanarShowRender: null, multiplanarEqualSize: true },
          sliceTypeMultiplanar: 1,
          volumes: [],
        };
      });

      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: 'blob:mri' }]} />);

      await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith('blob:mri'));
      revokeSpy.mockRestore();
    });

    it('does not show the "Imaging data loaded!" success toast when a layer passed via the layers prop fails to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      nvRef.current.loadVolumes = vi.fn().mockRejectedValue(new Error('Image type not supported'));
      const { default: toast } = await import('react-hot-toast');
      toast.success.mockClear();

      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);

      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('names the failed file in the toast when a volume layer fails to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      nvRef.current.loadVolumes = vi.fn().mockRejectedValue(new Error('Network error'));
      const { default: toast } = await import('react-hot-toast');
      toast.error.mockClear();

      render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii', name: 'sub-01_T1w.nii' }]}
        />
      );

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('sub-01_T1w.nii'))
      );
    });

    it('shows one toast per layer kind — not a single combined toast — when both a volume and a mesh fail to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      nvRef.current.loadVolumes = vi.fn().mockRejectedValue(new Error('Network error'));
      nvRef.current.addMeshesFromUrl = vi
        .fn()
        .mockRejectedValue(new Error('Mesh type not supported'));
      const { default: toast } = await import('react-hot-toast');
      toast.error.mockClear();

      render(
        <NiiViewer
          nvRef={nvRef}
          layers={[
            { type: 'ANAT', url: '/mri.nii', name: 'sub-01_T1w.nii' },
            { kind: 'mesh', url: '/cortex.gii', name: 'cortex.gii' },
          ]}
        />
      );

      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('sub-01_T1w.nii'));
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('cortex.gii'));
    });

    it('calls nv.setColormap when the colormap setting changes', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(
        <NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii', id: 'mri-id' }]} />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // Expand the MRI card and change the colormap
      await userEvent.click(screen.getByRole('button', { name: /expand.*anat/i }));
      await userEvent.selectOptions(screen.getByLabelText('ANAT colormap'), 'magma');

      const nv = nvRef.current;
      // toHaveBeenLastCalledWith isolates the handleSettingChange call from the initial syncVolumesAndApplySettings call
      expect(nv.setColormap).toHaveBeenLastCalledWith('mri-id', 'magma');
    });

    it('reapplies the user-chosen cal_min/cal_max after a colormap change, since NiiVue setColormap triggers its own cal auto-scan internally', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(
        <NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii', id: 'mri-id' }]} />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const nvVolume = nv.volumes[0];
      // Mirrors real NiiVue: setColormap's internal updateGLVolume() re-runs its own
      // cal_min/cal_max auto-scan, resetting them back to the volume's full range.
      nv.setColormap.mockImplementation(() => {
        nvVolume.cal_min = 0;
        nvVolume.cal_max = 1;
      });

      await userEvent.click(screen.getByRole('button', { name: /expand.*anat/i }));
      fireEvent.change(screen.getByLabelText('ANAT Threshold minimum'), {
        target: { value: '40' },
      });
      // mockClear() resets a vi.fn() mock's recorded call history (call count, arguments) back to empty
      // wiping out the record of the updateGLVolume() that changing the colormap triggered internally.
      // This allows expect(nv.updateGLVolume).toHaveBeenCalled()  to only reflects a updateGLVolume that
      // has been run again AFTER the colormap and cal_min/max changes.
      nv.updateGLVolume.mockClear();

      await userEvent.selectOptions(screen.getByLabelText('ANAT colormap'), 'magma');

      // The user's own threshold (40%) must survive setColormap's reset...
      expect(nvVolume.cal_min).toBeCloseTo(0.4);
      // ...and the canvas must actually be redrawn with it — setting nvVolume.cal_min alone,
      // without a following updateGLVolume(), would leave the (reset) old threshold on screen.
      expect(nv.updateGLVolume).toHaveBeenCalled();
    });
  });

  describe('canvas aspect ratio layout', () => {
    // Not just NiiViewer's own canvas-size observer — Radix Slider's Thumb (used by the
    // Threshold control) also constructs its own ResizeObserver to measure itself. Capture
    // every instance and broadcast to all of them, rather than assuming there's only one.
    let resizeCallbacks;
    const resizeCallback = (entries) => resizeCallbacks.forEach((cb) => cb(entries));

    beforeEach(() => {
      resizeCallbacks = [];
      global.ResizeObserver = class {
        constructor(cb) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      };
      // shouldAdvanceTime keeps real-time-driven helpers like waitFor working alongside fake timers
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const setup = async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      const nv = nvRef.current;
      nv.setMultiplanarLayout.mockClear();
      return nv;
    };

    // The aspect-ratio/debounce math itself (AUTO vs GRID thresholds, rapid-resize debouncing)
    // is unit-tested directly in useCanvasAutoLayout.test.jsx. This smoke test only confirms
    // NiiViewer actually wires a real canvas resize through to nv.setMultiplanarLayout.
    it('wires canvas container resizes through to nv.setMultiplanarLayout', async () => {
      const { MULTIPLANAR_TYPE } = await import('@niivue/niivue');
      const nv = await setup();

      act(() => {
        resizeCallback([{ contentRect: { width: 800, height: 200 } }]);
        vi.advanceTimersByTime(150); // flush the resize-size debounce
      });

      expect(nv.setMultiplanarLayout).toHaveBeenCalledWith(MULTIPLANAR_TYPE.AUTO);
    });
  });

  describe('handleSettingChange', () => {
    // Helper: render NiiViewer, wait for load, return the nv mock instance with mocks cleared
    const setup = async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      const nv = nvRef.current;
      // Clear calls from initial load so assertions only count post-load interactions
      nv.setOpacity.mockClear();
      nv.updateGLVolume.mockClear();
      return nv;
    };

    it('calls nv.setOpacity with 0 when hiding a visible volume', async () => {
      const nv = await setup();
      await userEvent.click(screen.getByRole('button', { name: /hide.*anat/i }));
      expect(nv.setOpacity).toHaveBeenCalledWith(0, 0);
    });

    it('sets colormapInvert on the NVImage and calls updateGLVolume when invert is toggled', async () => {
      const nv = await setup();
      await userEvent.click(screen.getByRole('button', { name: /expand.*anat/i }));
      await userEvent.click(screen.getByRole('switch', { name: /invert.*anat/i }));
      expect(nv.volumes[0].colormapInvert).toBe(true);
      expect(nv.updateGLVolume).toHaveBeenCalledOnce();
    });

    it('sets colorbarVisible on the NVImage and calls updateGLVolume when colorbar is toggled', async () => {
      const nv = await setup();
      await userEvent.click(screen.getByRole('button', { name: /expand.*anat/i }));
      await userEvent.click(screen.getByRole('switch', { name: /anat.*colorbar/i }));
      expect(nv.volumes[0].colorbarVisible).toBe(true);
      expect(nv.updateGLVolume).toHaveBeenCalledOnce();
    });

    describe('hiding a volume also hides its own colorbar', () => {
      // Regression coverage: NiiVue's own colorbar drawing only ever checks colorbarVisible,
      // never opacity/visibility — so without this, a hidden volume's colorbar would keep
      // drawing. Mirrors the same fix applied to the electrode connectome's colorbar-only mesh
      // in useElectrodeConnectome.js.
      const turnOnColorbarThenHide = async () => {
        const nv = await setup();
        await userEvent.click(screen.getByRole('button', { name: /expand.*anat/i }));
        await userEvent.click(screen.getByRole('switch', { name: /anat.*colorbar/i }));
        expect(nv.volumes[0].colorbarVisible).toBe(true);

        await userEvent.click(screen.getByRole('button', { name: /hide.*anat/i }));
        return nv;
      };

      it('sets colorbarVisible to false while hidden, without touching the showColorbar setting itself', async () => {
        const nv = await turnOnColorbarThenHide();
        expect(nv.volumes[0].colorbarVisible).toBe(false);
        // The toggle's own state survives — it's still checked, just suppressed while hidden.
        expect(screen.getByRole('switch', { name: /anat.*colorbar/i })).toHaveAttribute(
          'aria-checked',
          'true'
        );
      });

      it('sets isColorbar to false once the only colorbar-wanting volume is hidden', async () => {
        const nv = await turnOnColorbarThenHide();
        expect(nv.opts.isColorbar).toBe(false);
      });

      it('brings the colorbar back automatically when shown again, without re-toggling showColorbar', async () => {
        const nv = await turnOnColorbarThenHide();

        await userEvent.click(screen.getByRole('button', { name: /show.*anat/i }));

        expect(nv.volumes[0].colorbarVisible).toBe(true);
        expect(nv.opts.isColorbar).toBe(true);
      });
    });

    describe('opacity/threshold — throttled through requestAnimationFrame', () => {
      // opacity and cal_min/cal_max/cal_range writes are throttled to one GL redraw per frame
      // (see applyVolumeSettingChange in NiiViewer.jsx) — rAF is stubbed synchronous for the
      // whole suite (see the top of this describe('NiiViewer', ...) block).
      it("calls nv.setOpacity with the new value when a visible volume's opacity changes", async () => {
        const nv = await setup();
        await userEvent.click(screen.getByRole('button', { name: /expand.*anat/i }));
        fireEvent.change(screen.getByLabelText('ANAT opacity'), { target: { value: '55' } });
        expect(nv.setOpacity).toHaveBeenCalledWith(0, 0.55);
      });

      it('sets nvVolume.cal_min/cal_max from the dragged threshold and calls updateGLVolume', async () => {
        const nv = await setup();
        await userEvent.click(screen.getByRole('button', { name: /expand.*anat/i }));
        fireEvent.change(screen.getByLabelText('ANAT Threshold minimum'), {
          target: { value: '30' },
        });
        fireEvent.change(screen.getByLabelText('ANAT Threshold maximum'), {
          target: { value: '80' },
        });
        expect(nv.volumes[0].cal_min).toBeCloseTo(0.3);
        expect(nv.volumes[0].cal_max).toBeCloseTo(0.8);
        expect(nv.updateGLVolume).toHaveBeenCalled();
      });
    });
  });

  describe('meshXRay setting', () => {
    const meshLayer = {
      url: 'blob:cortex',
      name: 'cortex.gii',
      type: 'Mesh',
      subtype: 'cortex',
      kind: 'mesh',
    };

    // Regression test: NiiVue's own default for nv.opts.meshXRay is 0, but this app's default
    // settings value (DEFAULT_MESH_XRAY) differs — that default must be written onto
    // nv.opts.meshXRay as soon as a mesh/connectome is built, not only once the user drags the
    // slider (which is the only other place that write happened before this fix).
    it('initializes nv.opts.meshXRay to DEFAULT_MESH_XRAY as soon as a mesh/connectome loads, without needing a user interaction', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(
        <NiiViewer nvRef={nvRef} layers={[meshLayer]} electrodeLayer={makeIntracranialLayer()} />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(nvRef.current.opts.meshXRay).toBe(DEFAULT_MESH_XRAY);
    });

    // meshXRay's nv-side write is throttled through requestAnimationFrame (one redraw per frame
    // — see applyConnectomeSettingChange/applyFileMeshSettingChange in NiiViewer.jsx); rAF is
    // stubbed synchronous for the whole suite (see the top of this describe('NiiViewer', ...) block).
    it('writes to nv.opts.meshXRay (not a top-level nv property) and calls updateGLVolume', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      nv.updateGLVolume.mockClear();
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      fireEvent.change(screen.getByLabelText('Electrodes - Intracranial EEG meshXRay'), {
        target: { value: '40' },
      });

      expect(nv.opts.meshXRay).toBe(0.4);
      expect(nv.meshXRay).toBeUndefined(); // not the stray top-level property
      expect(nv.updateGLVolume).toHaveBeenCalled();
    });

    it('changing meshXRay on one mesh/connectome card updates the value shown on every other one, since nv.opts.meshXRay is scene-global', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(
        <NiiViewer nvRef={nvRef} layers={[meshLayer]} electrodeLayer={makeIntracranialLayer()} />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // Expand both cards so their meshXRay inputs are in the DOM.
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      await userEvent.click(screen.getByRole('button', { name: /expand.*mesh - cortex/i }));

      fireEvent.change(screen.getByLabelText('Electrodes - Intracranial EEG meshXRay'), {
        target: { value: '25' },
      });

      expect(screen.getByLabelText('Electrodes - Intracranial EEG meshXRay')).toHaveValue(25);
      expect(screen.getByLabelText('Mesh - cortex meshXRay')).toHaveValue(25);
    });

    it('does not reset nv.opts.meshXRay back to the default when a second mesh is dropped in after the user has already customized it', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      fireEvent.change(screen.getByLabelText('Electrodes - Intracranial EEG meshXRay'), {
        target: { value: '30' },
      });
      expect(nvRef.current.opts.meshXRay).toBe(0.3);

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'cortex.gii'));
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(nvRef.current.opts.meshXRay).toBe(0.3);
    });

    it('does not affect the meshXRay value shown on other layers when a non-meshXRay setting changes', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(
        <NiiViewer nvRef={nvRef} layers={[meshLayer]} electrodeLayer={makeIntracranialLayer()} />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      await userEvent.click(screen.getByRole('button', { name: /expand.*mesh - cortex/i }));

      // Toggling one card's visibility is unrelated to meshXRay and shouldn't broadcast anything.
      await userEvent.click(screen.getByRole('button', { name: /hide.*mesh - cortex/i }));

      expect(screen.getByLabelText('Electrodes - Intracranial EEG meshXRay')).toHaveValue(
        DEFAULT_MESH_XRAY * 100
      );
    });
  });

  describe('handleSliceTypeChange', () => {
    // Helper: render NiiViewer, wait for load, return the nv mock instance with mocks cleared
    const setup = async () => {
      const { Niivue, SLICE_TYPE } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      const nv = nvRef.current;
      // Clear calls from initial load so assertions only count post-load interactions
      nv.setSliceType.mockClear();
      return { nv, SLICE_TYPE };
    };

    it.each(SLICE_TYPE_OPTIONS.map((option) => [option.ariaLabel, option.key]))(
      'calls setSliceType with %s',
      async (ariaLabel, sliceTypeKey) => {
        const { nv, SLICE_TYPE } = await setup();
        await userEvent.click(screen.getByRole('button', { name: ariaLabel }));
        expect(nv.setSliceType).toHaveBeenCalledWith(SLICE_TYPE[sliceTypeKey]);
      }
    );

    it('renders all slice type buttons', async () => {
      await setup();
      expect(screen.getByRole('button', { name: 'Axial view' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Coronal view' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Sagittal view' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Multiplanar view' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '3D view' })).toBeInTheDocument();
    });

    it('groups the slice type buttons together, as only one view can be active', async () => {
      await setup();
      const group = screen.getByRole('group', { name: 'View' });
      expect(
        within(group)
          .getAllByRole('button')
          .map((b) => b.getAttribute('aria-label'))
      ).toEqual(SLICE_TYPE_OPTIONS.map((option) => option.ariaLabel));
    });

    it.each(SLICE_TYPE_OPTIONS.map((option) => [option.ariaLabel]))(
      'clicking %s sets aria-pressed correctly',
      async (ariaLabel) => {
        const allLabels = SLICE_TYPE_OPTIONS.map((option) => option.ariaLabel);
        await setup();
        // click the button
        await userEvent.click(screen.getByRole('button', { name: ariaLabel }));
        // the clicked button should have aria-pressed true
        expect(screen.getByRole('button', { name: ariaLabel })).toHaveAttribute(
          'aria-pressed',
          'true'
        );
        // all other buttons should have aria-pressed false
        for (const otherLabel of allLabels.filter((l) => l !== ariaLabel)) {
          expect(screen.getByRole('button', { name: otherLabel })).toHaveAttribute(
            'aria-pressed',
            'false'
          );
        }
      }
    );
  });

  describe('slice type buttons without an image volume', () => {
    it('disables the 2D slice buttons but keeps 3D enabled', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(screen.getByRole('button', { name: 'Axial view' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Coronal view' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Sagittal view' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Multiplanar view' })).toBeDisabled();
      expect(screen.getByRole('button', { name: '3D view' })).not.toBeDisabled();
    });

    it('forces the 3D view as active when there is no image volume', async () => {
      const { Niivue, SLICE_TYPE } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(screen.getByRole('button', { name: '3D view' })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      expect(nvRef.current.setSliceType).toHaveBeenCalledWith(SLICE_TYPE.RENDER);
    });

    it('re-enables the 2D buttons once an image volume is loaded', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { rerender } = render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      rerender(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(screen.getByRole('button', { name: 'Axial view' })).not.toBeDisabled();
    });

    it('forces back to 3D when the last image volume is removed (e.g. an imaging-only reset)', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { rerender } = render(
        <NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      await userEvent.click(screen.getByRole('button', { name: 'Axial view' }));
      expect(screen.getByRole('button', { name: 'Axial view' })).toHaveAttribute(
        'aria-pressed',
        'true'
      );

      rerender(<NiiViewer nvRef={nvRef} layers={[]} />);

      expect(screen.getByRole('button', { name: '3D view' })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      expect(screen.getByRole('button', { name: 'Axial view' })).toBeDisabled();
    });

    it('re-enables the buttons once a volume is added via the internal drop zone, not just via the layers prop', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      // layers prop never changes here — the connectome is what keeps the component
      // mounted, and the new volume below arrives only through the component's own
      // compact drop zone, bypassing `layers` entirely.
      render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      expect(screen.getByRole('button', { name: 'Axial view' })).toBeDisabled();

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'scan.nii'));
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(screen.getByRole('button', { name: 'Axial view' })).not.toBeDisabled();
    });

    it('explicitly syncs nv to the current slice type once an image volume is present, instead of leaving nv at whatever it was last set to', async () => {
      const { Niivue, SLICE_TYPE } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // Without this explicit sync, a fresh mount with a volume already present would
      // never call setSliceType at all, silently inheriting nv's last value (e.g. RENDER,
      // forced during an earlier connectome-only phase on this same long-lived instance)
      // while the buttons show React's own (different) default of MULTIPLANAR.
      expect(nvRef.current.setSliceType).toHaveBeenCalledWith(SLICE_TYPE.MULTIPLANAR);
    });
  });

  describe('appending volumes via the file drop zone', () => {
    it('does not give a newly-appended volume full opacity when other volumes are already loaded', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'scan.nii'));

      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      await userEvent.click(screen.getByRole('button', { name: /expand.*scan/i }));
      expect(screen.getByLabelText('scan opacity')).toHaveValue(60);
    });

    it('does not pass the connectome to nv.loadVolumes and clears the spinner when adding a file while a connectome is loaded', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'scan.nii'));

      // Previously this never resolved: syncVolumesAndApplySettings tried to nv.loadVolumes()
      // the connectome's sentinel url as if it were a real image file, and with no try/catch
      // the spinner stayed stuck forever.
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(nv.loadVolumes).toHaveBeenCalledTimes(1);
      const loadedUrls = nv.loadVolumes.mock.calls[0][0].map((l) => l.url);
      expect(loadedUrls).not.toContain(ELECTRODE_LAYER_URL);

      // Both cards are present — the new volume alongside the untouched connectome.
      expect(screen.getByRole('button', { name: /expand.*scan/i })).toBeInTheDocument();
      expect(screen.getByText('Electrodes')).toBeInTheDocument();
    });

    it('does not leave a settings card when a dropped volume fails to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { default: toast } = await import('react-hot-toast');
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // Simulate NiiVue rejecting an unsupported file (e.g. "Image type not supported").
      nvRef.current.loadVolumes.mockRejectedValueOnce(new Error('Image type not supported'));

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'notes.nii'));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/failed to load/i))
      );
      // The optimistically-added card for the failed file must be rolled back, not left behind.
      expect(screen.queryByText('notes')).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /Expand notes controls/i })
      ).not.toBeInTheDocument();
    });

    it('keeps already-loaded cards when a newly dropped file fails to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { default: toast } = await import('react-hot-toast');
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // The append path uses addVolumesFromUrl (nv already has a volume) — reject that.
      nvRef.current.addVolumesFromUrl.mockRejectedValueOnce(new Error('Image type not supported'));

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'notes.nii'));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/failed to load/i))
      );
      // The pre-existing MRI card survives; only the failed file's card is dropped.
      expect(screen.getByText('ANAT')).toBeInTheDocument();
      expect(screen.queryByText('notes')).not.toBeInTheDocument();
    });

    it('does not leave a settings card when a dropped mesh fails to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { default: toast } = await import('react-hot-toast');
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      nvRef.current.addMeshesFromUrl.mockRejectedValueOnce(new Error('Mesh type not supported'));

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'corrupt.gii'));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/failed to load/i))
      );
      expect(screen.queryByText('Mesh')).not.toBeInTheDocument();
    });

    it('does not show the "Imaging data loaded!" success toast when a dropped volume fails to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { default: toast } = await import('react-hot-toast');
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      nvRef.current.loadVolumes.mockRejectedValueOnce(new Error('Image type not supported'));
      toast.error.mockClear();
      toast.success.mockClear();

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'scan.nii'));

      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('revokes the blob url of a dropped volume that fails to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      nvRef.current.loadVolumes.mockRejectedValueOnce(new Error('Image type not supported'));
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'scan.nii'));

      await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith(expect.stringMatching(/^blob:/)));
      revokeSpy.mockRestore();
    });

    it('names the failed file in the toast when a dropped volume fails to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { default: toast } = await import('react-hot-toast');
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      nvRef.current.loadVolumes.mockRejectedValueOnce(new Error('Image type not supported'));
      toast.error.mockClear();

      // Uses an accepted extension (.nii) — the failure is injected via the mocked rejection
      // above, not via an unsupported extension. The hidden <input>'s accept attribute is only
      // enforced by userEvent.upload's file-picker simulation (matching real <input> behavior);
      // a real unsupported file reaches this handler via drag-and-drop instead, which bypasses
      // accept entirely (FileDropZone's handleDrop reads e.dataTransfer.files directly).
      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'scan.nii'));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('scan.nii'))
      );
    });

    it('shows one toast per layer kind — not a single combined toast — when a dropped volume and a dropped mesh both fail to load', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { default: toast } = await import('react-hot-toast');
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      nvRef.current.loadVolumes.mockRejectedValueOnce(new Error('Network error'));
      nvRef.current.addMeshesFromUrl.mockRejectedValueOnce(new Error('Mesh type not supported'));
      toast.error.mockClear();

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, [
        new File(['data'], 'scan.nii'),
        new File(['data'], 'corrupt.gii'),
      ]);

      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('scan.nii'));
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('corrupt.gii'));
    });
  });

  describe('handleDeleteVolume', () => {
    const setup = async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(
        <NiiViewer
          nvRef={nvRef}
          layers={[
            { type: 'ANAT', url: '/mri.nii' },
            { type: 'PET', url: '/pet.nii' },
          ]}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      const nv = nvRef.current;
      // Clear calls from initial load so assertions only count post-load interactions
      nv.setOpacity.mockClear();
      nv.updateGLVolume.mockClear();
      return nv;
    };

    it('removes the correct volume from the NiiVue instance when delete is clicked', async () => {
      const nv = await setup();

      // click expand settings on the first volume (=> index = 0 )
      await userEvent.click(screen.getByRole('button', { name: /expand.*anat/i }));
      // click the delete volume button
      await userEvent.click(screen.getByRole('button', { name: /close.*anat/i }));
      // expect to only have 1 volume left
      expect(nv.volumes.length).toBe(1);
      // expect the remaining volume to have the right url
      expect(nv.volumes[0].url).toBe('/pet.nii');
    });

    it('removes the volume settings card from the UI when delete is clicked', async () => {
      await setup();

      // click expand settings on the first volume (=> index = 0 )
      await userEvent.click(screen.getByRole('button', { name: /expand.*anat/i }));
      // click the delete volume button
      await userEvent.click(screen.getByRole('button', { name: /close.*anat/i }));
      // expect the settings card to be removed
      expect(screen.queryByText('ANAT')).not.toBeInTheDocument();
      // expect the other settings card to still be there
      expect(screen.queryByText('PET')).toBeInTheDocument();
    });

    it('revokes the deleted volume blob url', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: 'blob:mri' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // Spy only from here — the initial load already revoked it once (see
      // syncVolumesAndApplySettings), this isolates the delete-time revoke.
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      await userEvent.click(screen.getByRole('button', { name: /expand.*anat/i }));
      await userEvent.click(screen.getByRole('button', { name: /close.*anat/i }));

      expect(revokeSpy).toHaveBeenCalledWith('blob:mri');
      revokeSpy.mockRestore();
    });

    it('does not attempt to revoke a connectome sentinel url when its card is deleted', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      await userEvent.click(
        screen.getByRole('button', { name: /close.*electrodes - intracranial eeg/i })
      );

      expect(revokeSpy).not.toHaveBeenCalled();
      revokeSpy.mockRestore();
    });
  });

  // jsdom has no layout, so the cap is checked on the classes
  describe('layer controls panel', () => {
    it('is capped in height, so many layer cards scroll instead of squeezing the canvas', async () => {
      const { Niivue } = await import('@niivue/niivue');
      render(<NiiViewer nvRef={{ current: new Niivue() }} layers={[]} />);
      expect(screen.getByTestId('nii-controls-panel')).toHaveClass('max-h-[30%]');
    });

    // Regression: with min-h-0 the panel shrank to nothing when the canvas grew (dragging the
    // resize handle, or the canvas's minimum height on short mobile screens)
    it('never shrinks to make room for the canvas', async () => {
      const { Niivue } = await import('@niivue/niivue');
      render(<NiiViewer nvRef={{ current: new Niivue() }} layers={[]} />);
      const panel = screen.getByTestId('nii-controls-panel');
      expect(panel).toHaveClass('shrink-0');
      expect(panel).not.toHaveClass('min-h-0');
    });
  });

  describe('expand canvas toggle', () => {
    const setup = async () => {
      const { Niivue } = await import('@niivue/niivue');
      render(<NiiViewer nvRef={{ current: new Niivue() }} layers={[]} />);
      return screen.getByRole('button', { name: 'Expand canvas' });
    };

    it('starts off, with the layer controls panel shown', async () => {
      const button = await setup();
      expect(button).toHaveAttribute('aria-pressed', 'false');
      expect(screen.getByTestId('nii-controls-panel')).not.toHaveClass('hidden');
    });

    it('hides the layer controls panel so the canvas fills the pane, and shows it again', async () => {
      const button = await setup();
      fireEvent.click(button);
      expect(button).toHaveAttribute('aria-pressed', 'true');
      // hidden rather than unmounted, so the cards keep their state (e.g. which one is expanded)
      expect(screen.getByTestId('nii-controls-panel')).toHaveClass('hidden');
      // top padding, so the canvas doesn't touch the top of the pane
      expect(screen.getByTestId('nii-canvas-row').parentElement).toHaveClass('pt-2');

      fireEvent.click(button);
      expect(screen.getByTestId('nii-canvas-row').parentElement).not.toHaveClass('pt-2');
      expect(button).toHaveAttribute('aria-pressed', 'false');
      expect(screen.getByTestId('nii-controls-panel')).not.toHaveClass('hidden');
    });

    it('sits above the view buttons', async () => {
      const button = await setup();
      const viewGroup = screen.getByRole('group', { name: 'View' });
      // DOCUMENT_POSITION_FOLLOWING: the view group comes after the toggle in the document
      expect(
        button.compareDocumentPosition(viewGroup) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    });
  });

  describe('canvas resize handle', () => {
    const setup = async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      const row = screen.getByTestId('nii-canvas-row');
      vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({ height: 400 });
      return row;
    };

    it('renders a resize handle below the canvas', async () => {
      await setup();
      expect(screen.getByTestId('nii-canvas-resize-handle')).toBeInTheDocument();
    });

    // The drag/clamp math itself (raise/lower, floor clamping, stopping after mouseup) is
    // unit-tested directly in useRowResize.test.jsx. This smoke test only confirms
    // NiiViewer actually wires a real drag on its own resize handle through to the row's
    // min-height, with its own MIN_CANVAS_HEIGHT floor.
    it('wires drags on its own resize handle through to the canvas row min-height', async () => {
      const row = await setup();
      fireEvent.mouseDown(screen.getByTestId('nii-canvas-resize-handle'), { clientY: 0 });
      fireEvent.mouseMove(window, { clientY: 150 });
      fireEvent.mouseUp(window);

      expect(row.style.minHeight).toBe('550px'); // 400 (starting height) + 150 (drag delta)
    });

    it('resets the canvas row to its minimum height when the resize handle is double-clicked', async () => {
      const row = await setup();
      const handle = screen.getByTestId('nii-canvas-resize-handle');
      // drag the row to 700px (400 + 300)
      fireEvent.mouseDown(handle, { clientY: 0 });
      fireEvent.mouseMove(window, { clientY: 300 });
      fireEvent.mouseUp(window);
      // double-click the handle to reset it: two clicks, which a double tap also sends
      fireEvent.click(handle);
      fireEvent.click(handle);
      expect(row.style.minHeight).toBe('350px'); // MIN_CANVAS_HEIGHT
    });
  });

  // The narrow-window auto-enable/restore logic is unit-tested in usePerformanceMode.test.js.
  // This only confirms the button is wired to the hook and through it to nv.
  describe('performance mode toggle', () => {
    it('switches nv to lower-resolution rendering and back', async () => {
      vi.stubGlobal('devicePixelRatio', 2); // a HiDPI screen, where performance mode has an effect
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      const button = screen.getByRole('button', { name: 'Toggle performance mode' });
      expect(button).toHaveAttribute('aria-pressed', 'false');

      fireEvent.click(button);
      expect(button).toHaveAttribute('aria-pressed', 'true');
      expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(-1); // ratio 1

      fireEvent.click(button);
      expect(button).toHaveAttribute('aria-pressed', 'false');
      expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(0); // browser ratio
    });
  });

  describe('connectome layer (electrodes)', () => {
    it.each([
      ['Intracranial', makeIntracranialLayer],
      ['Surface EEG', makeSurfaceEegLayer],
    ])(
      'builds and adds a connectome mesh via loadConnectomeAsMesh + addMesh for a %s electrodeLayer',
      async (_label, makeLayer) => {
        const { Niivue } = await import('@niivue/niivue');
        const nvRef = { current: new Niivue() };
        render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeLayer()} />);
        await waitFor(() =>
          expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument()
        );

        const nv = nvRef.current;
        expect(nv.loadConnectomeAsMesh).toHaveBeenCalled();
        expect(nv.addMesh).toHaveBeenCalled();
      }
    );

    // Regression test: on a scene with nothing else loaded yet, React StrictMode mounts, tears
    // down, and mounts again — the teardown (useSharedNiiVueInstance's cleanup) wipes
    // nv.meshes even though electrodeLayer itself never changed. The build effect's old guard
    // only compared electrodeLayer by reference, so it wrongly treated the second mount as
    // "nothing to do," leaving the ImagingControls card showing with an empty 3D scene behind
    // it. See useElectrodeConnectome.js's build effect for the fix.
    it('still has the connectome mesh in the scene after mounting under StrictMode with nothing else loaded', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(
        <StrictMode>
          <NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />
        </StrictMode>
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(nvRef.current.meshes).toHaveLength(1);
    });

    it.each([
      ['Intracranial', makeIntracranialLayer],
      ['Surface EEG', makeSurfaceEegLayer],
    ])('applies the Harmonic mesh shader to a %s electrodeLayer', async (_label, makeLayer) => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeLayer()} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const mesh = nv.addMesh.mock.calls.at(-1)[0];
      expect(nv.setMeshShader).toHaveBeenCalledWith(mesh.id, 'Harmonic');
    });

    it.each([
      ['Intracranial EEG', makeIntracranialLayer],
      ['Surface EEG', makeSurfaceEegLayer],
    ])(
      'renders a card for a %s connectome layer in ImagingControls alongside image volumes',
      async (subtype, makeLayer) => {
        const { Niivue } = await import('@niivue/niivue');
        const nvRef = { current: new Niivue() };
        render(
          <NiiViewer
            nvRef={nvRef}
            layers={[{ type: 'ANAT', url: '/mri.nii' }]}
            electrodeLayer={makeLayer()}
          />
        );
        await waitFor(() =>
          expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument()
        );

        // type and subtype render as separate text nodes (see "renders subtype with a dash
        // prefix" in ImagingControls.test.jsx for the same pattern), so query them separately.
        expect(screen.getByText('ANAT')).toBeInTheDocument();
        expect(screen.getByText('Electrodes')).toBeInTheDocument();
        expect(screen.getByText(`- ${subtype}`)).toBeInTheDocument();
      }
    );

    it.each([
      ['Intracranial', makeIntracranialLayer, [{ first: 0, second: 1, colorValue: 1 }]],
      ['Surface EEG', makeSurfaceEegLayer, []],
    ])(
      'passes %s edges through to loadConnectomeAsMesh unchanged',
      async (_label, makeLayer, expectedEdges) => {
        const { Niivue } = await import('@niivue/niivue');
        const nvRef = { current: new Niivue() };
        render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeLayer()} />);
        await waitFor(() =>
          expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument()
        );

        expect(nvRef.current.loadConnectomeAsMesh).toHaveBeenLastCalledWith(
          expect.objectContaining({ edges: expectedEdges })
        );
      }
    );

    it('never passes the connectome through nv.loadVolumes', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const mriLayer = { type: 'ANAT', url: '/mri.nii' };
      render(
        <NiiViewer nvRef={nvRef} layers={[mriLayer]} electrodeLayer={makeIntracranialLayer()} />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // Compares against the same object reference passed in — syncVolumesAndApplySettings
      // mutates layer objects in place (e.g. colorbarVisible), so a fresh literal here would
      // diverge from the (by-then-mutated) recorded call argument despite being the same data.
      expect(nvRef.current.loadVolumes).toHaveBeenCalledWith([mriLayer]);
    });

    it('rebuilds the mesh when electrodeLayer data changes, without resetting other layers settings or reloading images', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      // Held in a variable and reused across the rerender below — mirrors how PatientView's
      // own image-volumes state keeps the same array reference across EEG voltage updates;
      // only the separately-tracked electrodeLayer prop changes.
      const mriLayers = [{ type: 'ANAT', url: '/mri.nii' }];
      const { rerender } = render(
        <NiiViewer nvRef={nvRef} layers={mriLayers} electrodeLayer={makeIntracranialLayer()} />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // Customize the MRI volume's visibility before the connectome refreshes
      await userEvent.click(screen.getByRole('button', { name: /hide.*anat/i }));

      const nv = nvRef.current;
      nv.loadVolumes.mockClear();
      nv.addMesh.mockClear();
      nv.removeMesh.mockClear();

      // Simulate an EEG voltage update producing a fresh connectome object
      rerender(
        <NiiViewer
          nvRef={nvRef}
          layers={mriLayers}
          electrodeLayer={makeIntracranialLayer({
            nodes: [{ name: 'B1', x: 0, y: 0, z: 0, colorValue: -5, sizeValue: 1 }],
          })}
        />
      );
      await waitFor(() => expect(nv.removeMesh).toHaveBeenCalled());

      expect(nv.addMesh).toHaveBeenCalled(); // rebuilt with the new data
      expect(nv.loadVolumes).not.toHaveBeenCalled(); // images untouched, not re-loaded
      // MRI's visibility change survived the connectome refresh
      expect(screen.getByRole('button', { name: /show.*anat/i })).toBeInTheDocument();
    });

    it('toggling the connectome card visibility sets mesh.opacity directly, not nv.setOpacity', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          electrodeLayer={makeIntracranialLayer()}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const mesh = nv.addMesh.mock.calls.at(-1)[0];
      nv.setOpacity.mockClear();

      await userEvent.click(
        screen.getByRole('button', { name: /hide.*electrodes - intracranial eeg/i })
      );

      expect(mesh.opacity).toBe(0);
      expect(nv.setOpacity).not.toHaveBeenCalled();
    });

    describe('threshold — throttled through requestAnimationFrame', () => {
      // The connectome Threshold control only renders for the ESI layer in Connectome mode
      // (see the isEsiLayer check in ImagingControls.jsx) — the generic intracranial-electrodes
      // connectome has no Threshold control at all, so this exercises the ESI layer instead.
      // Opacity isn't tested here: ImagingControls only renders an Opacity slider for image
      // volumes (`{isImageVolume && (...)}`), so key === 'opacity' can never actually fire for
      // a connectome layer — that branch in applyConnectomeSettingChange is unreachable from
      // the UI, on any layer, not just this one.
      //
      // The nv-side redraw is throttled to one per frame (see applyConnectomeSettingChange in
      // NiiViewer.jsx); rAF is stubbed synchronous for the whole suite (see the top of this
      // describe('NiiViewer', ...) block).
      it('sets mesh node/edge color range from the dragged threshold and calls updateMesh + updateGLVolume', async () => {
        const { Niivue } = await import('@niivue/niivue');
        const nvRef = { current: new Niivue() };
        const esiLayer = makeEsiLayer();
        render(<NiiViewer nvRef={nvRef} layers={[]} esiLayer={esiLayer} />);
        await waitFor(() =>
          expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument()
        );

        const nv = nvRef.current;
        // isEsiVolume defaults to true (volume mode) — switch to connectome mode first, since
        // that's the only mode the generic connectome Threshold branch under test applies to.
        await userEvent.click(screen.getByRole('button', { name: /expand.*layer 1/i }));
        await userEvent.click(screen.getByRole('switch', { name: /layer 1.*volume/i }));
        await waitFor(() => expect(nv.loadConnectomeAsMesh).toHaveBeenCalled());

        const mesh = nv.addMesh.mock.calls.at(-1)[0];
        nv.updateGLVolume.mockClear();

        fireEvent.change(screen.getByLabelText('Layer 1 Threshold minimum'), {
          target: { value: '30' },
        });
        fireEvent.change(screen.getByLabelText('Layer 1 Threshold maximum'), {
          target: { value: '80' },
        });

        expect(mesh.nodeMinColor).toBeCloseTo(0.3);
        expect(mesh.nodeMaxColor).toBeCloseTo(0.8);
        expect(mesh.edgeMin).toBeCloseTo(0.3);
        expect(mesh.edgeMax).toBeCloseTo(0.8);
        expect(mesh.updateMesh).toHaveBeenCalled();
        expect(nv.updateGLVolume).toHaveBeenCalled();
      });
    });

    it('removes the mesh and its card when electrodeLayer becomes null', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { rerender } = render(
        <NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const mesh = nv.addMesh.mock.calls.at(-1)[0];

      rerender(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={null} />);

      expect(nv.removeMesh).toHaveBeenCalledWith(mesh);
      expect(screen.queryByText('Electrodes - Intracranial EEG')).not.toBeInTheDocument();
    });

    it('deleting the connectome card calls nv.removeMesh, not nv.removeVolumeByIndex', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          electrodeLayer={makeIntracranialLayer()}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const mesh = nv.addMesh.mock.calls.at(-1)[0];
      nv.removeVolumeByIndex.mockClear();

      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      await userEvent.click(
        screen.getByRole('button', { name: /close.*electrodes - intracranial eeg/i })
      );

      expect(nv.removeMesh).toHaveBeenCalledWith(mesh);
      expect(nv.removeVolumeByIndex).not.toHaveBeenCalled();
    });

    it('does not resurrect the intracranial card immediately after it is deleted', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      // electrodeLayer is passed as a stable prop, matching how PatientView keeps re-deriving
      // the same object reference between voltage updates — this is what a naive delete would
      // race against, since the layer itself never goes away on its own.
      render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          electrodeLayer={makeIntracranialLayer()}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      await userEvent.click(
        screen.getByRole('button', { name: /close.*electrodes - intracranial eeg/i })
      );

      expect(screen.queryByText('Electrodes - Intracranial EEG')).not.toBeInTheDocument();
    });

    it('clears volumes and meshes from the shared nv instance when the component unmounts', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { unmount } = render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          electrodeLayer={makeIntracranialLayer()}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      expect(nv.volumes.length).toBe(1);
      expect(nv.meshes.length).toBe(1);

      unmount();

      expect(nv.volumes.length).toBe(0);
      expect(nv.meshes.length).toBe(0);
    });

    it('starts with the default view when it opens again, not the view it was left in', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const viewer = <NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />;
      const { unmount } = render(viewer);
      const { scene } = nvRef.current;
      scene.renderAzimuth = 200;
      scene.renderElevation = -40;
      scene.volScaleMultiplier = 3;
      scene.pan2Dxyzmm = [10, 20, 30, 4];
      scene.crosshairPos = [0.1, 0.2, 0.3];
      scene.clipPlaneDepthAziElevs = [[0, 180, 0]];
      unmount();

      render(viewer);
      expect([scene.renderAzimuth, scene.renderElevation]).toEqual([110, 10]);
      expect(scene.volScaleMultiplier).toBe(1);
      expect([...scene.pan2Dxyzmm]).toEqual([0, 0, 0, 1]);
      expect([...scene.crosshairPos]).toEqual([0.5, 0.5, 0.5]);
      expect(scene.clipPlaneDepthAziElevs).toEqual([[2, 0, 0]]);
    });

    it('revokes remaining volume blob urls when the component unmounts', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { unmount } = render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: 'blob:mri' }]}
          electrodeLayer={makeIntracranialLayer()}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      unmount();

      expect(revokeSpy).toHaveBeenCalledWith('blob:mri');
      revokeSpy.mockRestore();
    });

    it('clears stale volumes from nv when layers drops to empty while a connectome keeps the component mounted', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { rerender } = render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          electrodeLayer={makeIntracranialLayer()}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      expect(nv.volumes.length).toBe(1);

      // Imaging-only reset: layers clears but the connectome stays, so the component
      // never unmounts — the early-return branch must clear nv directly instead.
      rerender(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />);

      expect(nv.volumes.length).toBe(0);
      expect(nv.meshes.length).toBe(1); // connectome mesh is untouched by this reset
    });

    it('revokes the stale volume blob url when layers drops to empty while a connectome keeps the component mounted', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { rerender } = render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: 'blob:mri' }]}
          electrodeLayer={makeIntracranialLayer()}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      rerender(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />);

      expect(revokeSpy).toHaveBeenCalledWith('blob:mri');
      revokeSpy.mockRestore();
    });

    it('drops the stale MRI card from ImagingControls on an imaging-only reset, keeping the connectome card', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { rerender } = render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          electrodeLayer={makeIntracranialLayer()}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      expect(screen.getByText('ANAT')).toBeInTheDocument();

      // Same imaging-only reset as above — this time checking the rendered card list,
      // which previously kept showing the MRI card even after its volume was removed.
      rerender(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />);

      expect(screen.queryByText('ANAT')).not.toBeInTheDocument();
      expect(screen.getByText('Electrodes')).toBeInTheDocument();
    });

    it('does not crash when adding an image volume right after mounting with a connectome already present, under StrictMode', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      // StrictMode double-invokes updater functions passed to setState (for purity
      // checking) — this used to duplicate the connectome's settings entry the first time
      // it was merged in (see the comment on the electrodeLayer merge effect), silently
      // misaligning orderedLayers/layerSettings by one. That misalignment only surfaced
      // later, as a crash here when adding an image volume via the internal drop zone —
      // exactly the repro reported: EEG + electrode positions loaded first, then an MRI.
      render(
        <StrictMode>
          <NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={makeIntracranialLayer()} />
        </StrictMode>
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'scan.nii'));
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(screen.getByRole('button', { name: /expand.*scan/i })).toBeInTheDocument();
      expect(screen.getByText('Electrodes')).toBeInTheDocument();
    });
  });

  describe('electrode display mode', () => {
    it('defaults a fresh connectome to None mode — the mesh gets colorValue 0/sizeValue 1 despite voltage-coded input nodes', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const layer = makeIntracranialLayer({
        hasVoltageSnapshot: false, // keeps the auto-select-to-Voltage effect from firing
        nodes: [{ name: 'B1', x: 0, y: 0, z: 0, colorValue: 5, sizeValue: 1, metrics: {} }],
      });
      render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={layer} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const call = nv.loadConnectomeAsMesh.mock.calls.at(-1)[0];
      expect(call.nodes[0]).toMatchObject({ colorValue: 0, sizeValue: 1 });
    });

    it('rebuilds with metric-mapped nodes and that metric’s own max as nodeMaxColor when the dropdown changes', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const layer = makeIntracranialLayer({
        hasVoltageSnapshot: false,
        nodes: [
          {
            name: 'B1',
            x: 0,
            y: 0,
            z: 0,
            colorValue: 5,
            sizeValue: 1,
            metrics: { spike_count: 10 },
          },
        ],
        metricMax: { spike_count: 10 },
        availableMetrics: ['spike_count'],
      });
      render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={layer} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      nv.loadConnectomeAsMesh.mockClear();

      await userEvent.selectOptions(screen.getByLabelText(/electrodeDisplayMode/i), 'spike_count');

      expect(nv.loadConnectomeAsMesh).toHaveBeenCalled();
      const call = nv.loadConnectomeAsMesh.mock.calls.at(-1)[0];
      expect(call.nodes[0]).toMatchObject({ colorValue: 10, sizeValue: 1 }); // 10 / metricMax.spike_count (10)
      expect(call.nodeMaxColor).toBe(10);
    });

    it('uses calMax (not a metric max) for nodeMaxColor once Voltage mode is selected', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const layer = makeIntracranialLayer({
        hasVoltageSnapshot: true,
        calMax: 42,
        metricMax: { spike_count: 10 },
        availableMetrics: ['spike_count'],
      });
      render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={layer} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // hasVoltageSnapshot is already true on mount, so ImagingControls' auto-select effect
      // switches the dropdown to Voltage without any interaction needed.
      const nv = nvRef.current;
      const call = nv.loadConnectomeAsMesh.mock.calls.at(-1)[0];
      expect(call.nodeMaxColor).toBe(42);
    });

    // Regression test for "the Electrodes layer disappears and the 3D render goes black when an
    // ESI volume is generated": generating ESI also delivers a new voltage snapshot, so the
    // Electrodes card's auto-select-to-Voltage effect calls handleSettingChange in the same burst
    // of renders that merges the ESI layer in and re-sorts it above the (pinned-to-bottom)
    // connectome. handleSettingChange's settings commit is deferred to the next animation frame —
    // if it lands as an array built before that re-sort, layerSettings ends up crossed with
    // orderedLayers, the electrode hook reads the ESI layer's settings (electrodeDisplayMode
    // undefined), every node gets size 0, and NiiVue fails to build the empty mesh.
    it('keeps the electrode settings aligned when a display-mode change is still pending as the ESI volume is merged and re-sorted', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const nv = nvRef.current;
      const mriLayers = [{ type: 'ANAT', url: '/mri.nii' }];
      // metrics: {} so a misread display mode yields size-0 nodes (the real symptom) rather
      // than a TypeError from applyElectrodeDisplayMode's metric lookup.
      const nodes = [
        { name: 'B1', x: 0, y: 0, z: 0, colorValue: 1, sizeValue: 1, metrics: {} },
        { name: 'B2', x: 1, y: 0, z: 0, colorValue: 1, sizeValue: 1, metrics: {} },
      ];
      const { rerender } = render(
        <NiiViewer
          nvRef={nvRef}
          layers={mriLayers}
          electrodeLayer={makeIntracranialLayer({ hasVoltageSnapshot: false, nodes })}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // Hold rAF callbacks back instead of running them immediately (this suite's default), so
      // handleSettingChange's deferred commit only lands after the renders below have settled —
      // the same ordering a real browser frame produces.
      const pendingFrames = [];
      vi.stubGlobal('requestAnimationFrame', (cb) => {
        pendingFrames.push(cb);
        return pendingFrames.length;
      });

      // New snapshot (triggers the auto-select to Voltage) and the ESI volume, arriving together.
      rerender(
        <NiiViewer
          nvRef={nvRef}
          layers={mriLayers}
          electrodeLayer={makeIntracranialLayer({ hasVoltageSnapshot: true, calMax: 42, nodes })}
          esiLayer={makeEsiLayer()}
        />
      );
      await waitFor(() => expect(nv.addVolumesFromUrl).toHaveBeenCalled());

      nv.loadConnectomeAsMesh.mockClear();
      act(() => {
        while (pendingFrames.length) pendingFrames.shift()();
      });

      // The pending Voltage selection must land on the Electrodes layer — so its rebuild uses
      // calMax as nodeMaxColor and keeps every node visible, instead of rebuilding empty.
      const electrodeCall = nv.loadConnectomeAsMesh.mock.calls
        .map(([json]) => json)
        .findLast((json) => json.name === 'Electrodes');
      expect(electrodeCall.nodeMaxColor).toBe(42);
      expect(electrodeCall.nodes.every((node) => node.sizeValue > 0)).toBe(true);
    });

    it('does not rebuild the mesh when an unrelated setting (nodeScale) changes', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const layer = makeIntracranialLayer({ hasVoltageSnapshot: false });
      render(<NiiViewer nvRef={nvRef} layers={[]} electrodeLayer={layer} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      nv.loadConnectomeAsMesh.mockClear();
      nv.removeMesh.mockClear();

      const nodeSlider = screen.getByLabelText(/node size slider/i);
      nodeSlider.focus();
      fireEvent.keyDown(nodeSlider, { key: 'ArrowRight' });

      expect(nv.loadConnectomeAsMesh).not.toHaveBeenCalled();
      expect(nv.removeMesh).not.toHaveBeenCalled();
    });
  });

  // onHas3DExtentChange tells PatientView whether this viewer's NiiVue scene has a usable
  // spatial extent — a connectome layer alone (intracranial electrodes / ESI connectome mode)
  // leaves NiiVue's scene extent at zero, which crashes its per-frame sync() if another
  // instance is broadcast-linked to it. See the cross-panel rotation sync effect in PatientView.
  describe('onHas3DExtentChange', () => {
    it('reports false while the scene holds only a connectome layer', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const onHas3DExtentChange = vi.fn();
      render(
        <NiiViewer
          nvRef={nvRef}
          layers={[]}
          electrodeLayer={makeIntracranialLayer()}
          onHas3DExtentChange={onHas3DExtentChange}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(onHas3DExtentChange).toHaveBeenLastCalledWith(false);
    });

    it('reports true once an image volume is present alongside a connectome', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const onHas3DExtentChange = vi.fn();
      render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          electrodeLayer={makeIntracranialLayer()}
          onHas3DExtentChange={onHas3DExtentChange}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(onHas3DExtentChange).toHaveBeenLastCalledWith(true);
    });

    it('drops back to false when the image volume is reset away, leaving only the connectome', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const onHas3DExtentChange = vi.fn();
      const { rerender } = render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          electrodeLayer={makeIntracranialLayer()}
          onHas3DExtentChange={onHas3DExtentChange}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      expect(onHas3DExtentChange).toHaveBeenLastCalledWith(true);

      // Imaging-only reset: layers clears but the connectome keeps the component mounted —
      // the same scenario as the "clears stale volumes" test above, from the extent-reporting side.
      rerender(
        <NiiViewer
          nvRef={nvRef}
          layers={[]}
          electrodeLayer={makeIntracranialLayer()}
          onHas3DExtentChange={onHas3DExtentChange}
        />
      );

      expect(onHas3DExtentChange).toHaveBeenLastCalledWith(false);
    });

    it('reports false on unmount, once nv has actually been cleared — not just left stale at its last value', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const onHas3DExtentChange = vi.fn();
      const { unmount } = render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          onHas3DExtentChange={onHas3DExtentChange}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      expect(onHas3DExtentChange).toHaveBeenLastCalledWith(true);

      unmount();

      expect(onHas3DExtentChange).toHaveBeenLastCalledWith(false);
    });
  });

  describe('mesh layers (loaded from files)', () => {
    it('loads a mesh passed via the layers prop through addMeshesFromUrl, not loadVolumes', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const meshLayer = {
        url: 'blob:cortex',
        name: 'cortex.gii',
        type: 'Mesh',
        subtype: 'cortex',
        kind: 'mesh',
      };
      render(<NiiViewer nvRef={nvRef} layers={[meshLayer]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      expect(nv.addMeshesFromUrl).toHaveBeenCalledWith([
        { url: 'blob:cortex', name: 'cortex.gii' },
      ]);
      expect(nv.loadVolumes).not.toHaveBeenCalled();
    });

    it('loads a mesh dropped into the internal drop zone via addMeshesFromUrl', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'cortex.gii'));
      await waitFor(() => expect(nv.addMeshesFromUrl).toHaveBeenCalled());

      // The blob: url is generated at drop time, so assert on the forwarded name instead.
      expect(nv.addMeshesFromUrl.mock.calls.at(-1)[0][0].name).toBe('cortex.gii');
    });

    it('converts a DICOM file dropped into the internal drop zone via dicomLoader', async () => {
      dicomLoader.mockResolvedValue([{ name: 'converted.nii', data: new ArrayBuffer(8) }]);
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'IM0001.dcm'));
      await waitFor(() => expect(nv.loadVolumes).toHaveBeenCalled());

      expect(dicomLoader).toHaveBeenCalled();
      expect(nv.loadVolumes.mock.calls.at(-1)[0][0].name).toBe('converted.nii');
    });

    it('renders a card for the mesh layer in ImagingControls', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const meshLayer = {
        url: 'blob:cortex',
        name: 'cortex.gii',
        type: 'Mesh',
        subtype: 'cortex',
        kind: 'mesh',
      };
      render(<NiiViewer nvRef={nvRef} layers={[meshLayer]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(screen.getByText('Mesh')).toBeInTheDocument();
      expect(screen.getByText('- cortex')).toBeInTheDocument();
    });

    it('never passes a mesh through nv.loadVolumes even when loaded alongside an image volume', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const mriLayer = { type: 'ANAT', url: '/mri.nii' };
      const meshLayer = {
        url: 'blob:cortex',
        name: 'cortex.gii',
        type: 'Mesh',
        subtype: 'cortex',
        kind: 'mesh',
      };
      render(<NiiViewer nvRef={nvRef} layers={[mriLayer, meshLayer]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const loadedUrls = nv.loadVolumes.mock.calls[0][0].map((l) => l.url);
      expect(loadedUrls).toEqual(['/mri.nii']);
      expect(nv.addMeshesFromUrl).toHaveBeenCalled();
    });

    it('toggling the mesh card visibility sets mesh.opacity directly, not nv.setOpacity', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const meshLayer = {
        url: 'blob:cortex',
        name: 'cortex.gii',
        type: 'Mesh',
        subtype: 'cortex',
        kind: 'mesh',
      };
      render(<NiiViewer nvRef={nvRef} layers={[meshLayer]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const mesh = nv.addMeshesFromUrl.mock.results.at(-1).value;
      const addedMesh = (await mesh)[0];
      nv.setOpacity.mockClear();

      await userEvent.click(screen.getByRole('button', { name: /hide.*mesh - cortex/i }));

      expect(addedMesh.opacity).toBe(0);
      expect(nv.setOpacity).not.toHaveBeenCalled();
    });

    // No opacity or threshold rAF-throttle test here: ImagingControls only renders an Opacity
    // slider for image volumes and a Threshold control for image volumes/the ESI layer (see
    // ImagingControls.jsx's isImageVolume/isEsiLayer gates) — a file-loaded mesh gets neither,
    // so `key === 'opacity'` in applyFileMeshSettingChange can never actually fire from the UI.

    it('deleting a mesh card calls nv.removeMesh, not nv.removeVolumeByIndex', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const meshLayer = {
        url: 'blob:cortex',
        name: 'cortex.gii',
        type: 'Mesh',
        subtype: 'cortex',
        kind: 'mesh',
      };
      render(<NiiViewer nvRef={nvRef} layers={[meshLayer]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      const addedMesh = (await nv.addMeshesFromUrl.mock.results.at(-1).value)[0];
      nv.removeVolumeByIndex.mockClear();

      await userEvent.click(screen.getByRole('button', { name: /expand.*mesh - cortex/i }));
      await userEvent.click(screen.getByRole('button', { name: /close.*mesh - cortex/i }));

      expect(nv.removeMesh).toHaveBeenCalledWith(addedMesh);
      expect(nv.removeVolumeByIndex).not.toHaveBeenCalled();
      expect(screen.queryByText('- cortex')).not.toBeInTheDocument();
    });

    it('keeps the 2D slice buttons disabled for a mesh-only scene (no image volume)', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const meshLayer = {
        url: 'blob:cortex',
        name: 'cortex.gii',
        type: 'Mesh',
        subtype: 'cortex',
        kind: 'mesh',
      };
      render(<NiiViewer nvRef={nvRef} layers={[meshLayer]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // A mesh has no 2D slices, so — like a connectome-only scene — only 3D is available.
      expect(screen.getByRole('button', { name: 'Axial view' })).toBeDisabled();
      expect(screen.getByRole('button', { name: '3D view' })).toBeEnabled();
    });

    it('pins a mesh card below an image-volume card regardless of load order', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const meshLayer = {
        url: 'blob:cortex',
        name: 'cortex.gii',
        type: 'Mesh',
        subtype: 'cortex',
        kind: 'mesh',
      };
      // Mesh listed first in the layers prop — it should still render below the MRI card.
      render(<NiiViewer nvRef={nvRef} layers={[meshLayer, { type: 'ANAT', url: '/mri.nii' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const mriLabel = screen.getByText('ANAT');
      const meshLabel = screen.getByText('Mesh');
      // MRI must come before Mesh in DOM order (fixed layers sink to the bottom).
      expect(
        mriLabel.compareDocumentPosition(meshLabel) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    });

    it('moves a newly dropped image volume above an existing mesh card', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const meshLayer = {
        url: 'blob:cortex',
        name: 'cortex.gii',
        type: 'Mesh',
        subtype: 'cortex',
        kind: 'mesh',
      };
      render(<NiiViewer nvRef={nvRef} layers={[meshLayer]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      // Drop an MRI after the mesh is already present — it appends at the end, then the
      // pin-to-bottom normalization should lift it above the fixed mesh card.
      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['data'], 'brain_T1w.nii.gz'));
      await waitFor(() => expect(screen.getByText('ANAT')).toBeInTheDocument());

      const mriLabel = screen.getByText('ANAT');
      const meshLabel = screen.getByText('Mesh');
      expect(
        mriLabel.compareDocumentPosition(meshLabel) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    });

    it('pins a connectome card below an image-volume card', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(
        <NiiViewer
          nvRef={nvRef}
          layers={[{ type: 'ANAT', url: '/mri.nii' }]}
          electrodeLayer={makeIntracranialLayer()}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const mriLabel = screen.getByText('ANAT');
      const connectomeLabel = screen.getByText('- Intracranial EEG');
      expect(
        mriLabel.compareDocumentPosition(connectomeLabel) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    });
  });

  describe('connectome layers (loaded from .jcon/.json files)', () => {
    const fileConnectomeLayer = {
      url: 'blob:network',
      name: 'network.jcon',
      type: 'Connectome',
      subtype: 'network',
      kind: 'connectome',
    };

    // Renders an empty viewer, then drops `fileName` into its own compact drop zone. Returns nv
    // and the connectome mesh NiiVue built for the file.
    const dropIntoInternalZone = async (fileName) => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['{}'], fileName));
      const nv = nvRef.current;
      await waitFor(() => expect(nv.addMeshesFromUrl).toHaveBeenCalled());
      const [mesh] = await nv.addMeshesFromUrl.mock.results.at(-1).value;
      return { nv, mesh };
    };

    it.each(['network.jcon', 'network.json'])(
      'loads a dropped %s as a connectome card, through the file-mesh load path',
      async (fileName) => {
        const { nv } = await dropIntoInternalZone(fileName);
        // name (with its extension) is what makes NiiVue parse it as a connectome
        expect(nv.addMeshesFromUrl.mock.calls.at(-1)[0][0].name).toBe(fileName);
        expect(nv.loadVolumes).not.toHaveBeenCalled();
        expect(screen.getByText('Connectome')).toBeInTheDocument();
        expect(screen.getByText('- network')).toBeInTheDocument();
      }
    );

    it('loads a connectome passed via the layers prop through addMeshesFromUrl', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[fileConnectomeLayer]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      expect(nv.addMeshesFromUrl).toHaveBeenCalledWith([
        { url: 'blob:network', name: 'network.jcon' },
      ]);
      expect(nv.loadVolumes).not.toHaveBeenCalled();
    });

    it('shows the connectome node/edge size controls, but not the electrode-only node metric', async () => {
      await dropIntoInternalZone('network.jcon');
      await userEvent.click(screen.getByRole('button', { name: /expand.*connectome - network/i }));

      // A file connectome's nodes/edges live in the file, not on the layer, so the sliders
      // must stay usable rather than being greyed out as "no nodes/edges"
      expect(screen.getByRole('slider', { name: /node size slider/i })).not.toHaveAttribute(
        'data-disabled'
      );
      expect(screen.getByRole('slider', { name: /edge size slider/i })).not.toHaveAttribute(
        'data-disabled'
      );
      // Node Metric picks electrode voltages/metrics — meaningless for a file connectome
      expect(screen.queryByRole('combobox', { name: /electrodeDisplayMode/i })).toBeNull();
    });

    it("applies a node size change to the file connectome's own mesh", async () => {
      const { mesh } = await dropIntoInternalZone('network.jcon');
      await userEvent.click(screen.getByRole('button', { name: /expand.*connectome - network/i }));
      mesh.updateMesh.mockClear(); // drop the rebuild from the load-time node/edge size seeding

      fireEvent.keyDown(screen.getByRole('slider', { name: /node size slider/i }), {
        key: 'ArrowRight',
      });

      expect(mesh.nodeScale).not.toBe(4); // moved off DEFAULT_NODE_SCALE
      expect(mesh.updateMesh).toHaveBeenCalled();
    });

    it('hides a file connectome by setting its mesh opacity to 0', async () => {
      const { mesh } = await dropIntoInternalZone('network.jcon');

      await userEvent.click(screen.getByRole('button', { name: /hide.*connectome - network/i }));

      expect(mesh.opacity).toBe(0);
    });

    it('removes the connectome mesh from nv when its card is deleted', async () => {
      const { nv, mesh } = await dropIntoInternalZone('network.jcon');

      await userEvent.click(screen.getByRole('button', { name: /expand.*connectome - network/i }));
      await userEvent.click(screen.getByRole('button', { name: /close.*connectome - network/i }));

      expect(nv.removeMesh).toHaveBeenCalledWith(mesh);
      expect(screen.queryByText('Connectome')).not.toBeInTheDocument();
    });

    it('drops the card and shows a toast naming the file when it fails to load (e.g. invalid JSON)', async () => {
      const { default: toast } = await import('react-hot-toast');
      toast.error.mockClear();
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      // NiiVue's response.json() rejects on a file that isn't valid JSON
      nvRef.current.addMeshesFromUrl.mockRejectedValueOnce(
        new SyntaxError('Unexpected token o in JSON')
      );

      const input = document.querySelector('input[type="file"]');
      await userEvent.upload(input, new File(['not json'], 'broken.jcon'));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('broken.jcon'))
      );
      expect(screen.queryByText('Connectome')).not.toBeInTheDocument();
    });
  });

  describe('compact drop zone', () => {
    it('lists the file types in its label and lets the file picker show every file', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      render(<NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      expect(screen.getByText('Browse or drop volumes / meshes / connectomes')).toBeInTheDocument();
      // no accept list: NiiVue reads far more formats than any list here would name
      expect(document.querySelector('input[type="file"]')).not.toHaveAttribute('accept');
    });
  });
  describe('esi layer', () => {
    it('never calls loadConnectomeAsMesh() when ESI layer is rendered while MRI layer is still loading', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const nv = nvRef.current;
      // Mock nv.loadVolumes that gets hung up on a promise that later can be resolved manually
      let resolveMriLoad;
      nv.loadVolumes = vi.fn().mockImplementation(
        (vols) =>
          new Promise((resolve) => {
            resolveMriLoad = () => {
              nv.volumes = vols;
              resolve();
            };
          })
      );

      // Render mri and esilayer
      const esiLayer = makeEsiLayer();
      render(
        <NiiViewer nvRef={nvRef} layers={[{ type: 'ANAT', url: '/mri.nii' }]} esiLayer={esiLayer} />
      );

      expect(nv.loadConnectomeAsMesh).not.toHaveBeenCalled();
      resolveMriLoad();
      await waitFor(() => expect(nv.loadVolumes).toHaveBeenCalled());

      expect(nv.loadConnectomeAsMesh).not.toHaveBeenCalled();
    });

    it.each([
      ['volume', true],
      ['connectome', false],
    ])('reports it when the ESI card is closed as a %s', async (_mode, isEsiVolume) => {
      const { Niivue } = await import('@niivue/niivue');
      const onEsiLayerDismissed = vi.fn();
      render(
        <NiiViewer
          nvRef={{ current: new Niivue() }}
          layers={[]}
          esiLayer={makeEsiLayer()}
          esiInitialSettings={{ isEsiVolume }}
          onEsiLayerDismissed={onEsiLayerDismissed}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      await userEvent.click(screen.getByRole('button', { name: /expand.*layer 1/i }));
      expect(onEsiLayerDismissed).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: /close.*layer 1/i }));
      expect(onEsiLayerDismissed).toHaveBeenCalledOnce();
    });

    it('does not resurrect the ESI layer as a volume immediately after it is deleted in connectome mode', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const esiLayer = makeEsiLayer();
      render(<NiiViewer nvRef={nvRef} layers={[]} esiLayer={esiLayer} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      // isEsiVolume defaults to true (volume mode) — switch to connectome mode first, matching
      // the bug report ("closing ESI layer in connectome mode...").
      await userEvent.click(screen.getByRole('button', { name: /expand.*layer 1/i }));
      await userEvent.click(screen.getByRole('switch', { name: /layer 1.*volume/i }));
      await waitFor(() => expect(nv.loadConnectomeAsMesh).toHaveBeenCalled());

      nv.addVolumesFromUrl.mockClear();
      nv.loadConnectomeAsMesh.mockClear();

      // Close (delete) the ESI card while in connectome mode.
      await userEvent.click(screen.getByRole('button', { name: /close.*layer 1/i }));

      // Regression: deleting the card removes its layerSettings entry, but esiLayer itself is
      // owned upstream (e.g. by PatientView) and is untouched by the deletion — so useEsiLayer
      // still sees the same non-null esiLayer on the next render. If isEsiVolumeMode's fallback
      // for a missing settings entry ever defaults back to `true` (Volume mode) instead of the
      // last mode actually used, that's enough on its own to make useEsiLayer rebuild the
      // just-deleted layer as a volume — this asserts that doesn't happen.
      expect(nv.addVolumesFromUrl).not.toHaveBeenCalled();
      // Query by the card's name text rather than the expand/collapse button — a resurrected
      // card starts out expanded (not collapsed), so an 'expand...' name query would wrongly
      // pass even if the card came back, since the button it matches would read 'Collapse...'.
      expect(screen.queryByText('Layer 1')).not.toBeInTheDocument();
    });
  });

  // Settings are applied by position, so nv.volumes has to follow the cards
  describe('order of the image volumes', () => {
    const MRI = { type: 'MRI', name: 'mri.nii', url: '/mri.nii' };
    const volumeNames = (nv) => nv.volumes.map((volume) => volume.name);

    it('loads images that arrive after the ESI volume, and puts them before it like their cards', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const esiLayer = makeEsiLayer();
      const { rerender } = render(<NiiViewer nvRef={nvRef} layers={[]} esiLayer={esiLayer} />);
      const nv = nvRef.current;
      await waitFor(() => expect(nv.volumes).toHaveLength(1));
      const layers = [MRI];
      rerender(<NiiViewer nvRef={nvRef} layers={layers} esiLayer={esiLayer} />);
      await waitFor(() => expect(volumeNames(nv)).toEqual(['mri.nii', 'ESI Source Power.nii']));
    });
  });

  describe('imagingView (a scene)', () => {
    const IMAGING_VIEW = {
      sliceType: 'coronal',
      radiologicalConvention: true,
      camera: { azimuth: 200, elevation: -15, zoom: 1.4 },
      crosshair: [12, -30, 8],
      slicePanZoom: [1, 2, 3, 2.5],
      clipPlane: [0.2, 180, 0],
      performanceMode: true,
      canvasExpanded: true,
    };
    const MRI = [{ type: 'MRI', url: '/mri.nii' }];
    const pressed = (name) => screen.getByRole('button', { name }).getAttribute('aria-pressed');

    // Renders with the given props and waits for the files to load
    const setup = async (props) => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const utils = render(<NiiViewer nvRef={nvRef} layers={[]} {...props} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
      await act(async () => {}); // the view is applied right after the spinner goes; let it render
      const rerender = (next) =>
        utils.rerender(<NiiViewer nvRef={nvRef} layers={[]} {...props} {...next} />);
      return { nv: nvRef.current, rerender };
    };

    it('shows the loaded images as the scene has them', async () => {
      const { nv } = await setup({ layers: MRI, imagingView: IMAGING_VIEW });
      expect(nv.setSliceType).toHaveBeenLastCalledWith(1); // coronal
      expect(nv.setRadiologicalConvention).toHaveBeenLastCalledWith(true);
      expect(nv.setRenderAzimuthElevation).toHaveBeenLastCalledWith(200, -15);
      expect(nv.setScale).toHaveBeenLastCalledWith(1.4);
      expect(nv.setPan2Dxyzmm).toHaveBeenLastCalledWith([1, 2, 3, 2.5]);
      expect(nv.setClipPlane).toHaveBeenLastCalledWith([0.2, 180, 0]);
      expect(nv.scene.crosshairPos).toEqual([12, -30, 8]); // mm2frac is mocked as identity
      expect(pressed('Coronal view')).toBe('true');
      expect(pressed('Toggle radiological/neurological convention')).toBe('true');
      expect(pressed('Toggle clip plane')).toBe('true');
      expect(pressed('Toggle performance mode')).toBe('true');
      expect(pressed('Expand canvas')).toBe('true');
    });

    it('turns the clip plane off when the scene has none, and leaves the rest alone', async () => {
      const { nv } = await setup({ layers: MRI, imagingView: {} });
      expect(nv.setClipPlane).toHaveBeenLastCalledWith([2, 0, 0]);
      expect(nv.setRenderAzimuthElevation).toHaveBeenCalledOnce(); // the default view on opening
      expect(nv.setRadiologicalConvention).not.toHaveBeenCalled();
      expect(pressed('Multiplanar view')).toBe('true');
    });

    it("puts the ESI volume at the scene's position, also when the images load after it", async () => {
      const layers = ['a.nii', 'b.nii'].map((name) => ({ type: name, name, url: `/${name}` }));
      const esiLayer = makeEsiLayer({ volume: makeVolumeLayer({ type: 'ESI' }) });
      // The ESI appears before the images
      const { nv, rerender } = await setup({ esiPosition: 2, esiLayer });
      await waitFor(() => expect(nv.volumes).toHaveLength(1));
      rerender({ layers });
      const volumeNames = () => nv.volumes.map((volume) => volume.name);
      const expected = ['a.nii', 'ESI Source Power.nii', 'b.nii'];
      await waitFor(() => expect(volumeNames()).toEqual(expected));
      const cards = screen.getAllByRole('button', { name: /^Expand layer/ });
      expect(cards.map((card) => card.getAttribute('aria-label').split(': ')[1])).toEqual([
        'a.nii',
        'ESI',
        'b.nii',
      ]);
    });

    it('applies the slice type and crosshair to images that load after the electrodes', async () => {
      const props = { imagingView: IMAGING_VIEW, electrodeLayer: makeIntracranialLayer() };
      const { nv, rerender } = await setup(props);
      expect(pressed('3D view')).toBe('true'); // no slices yet
      nv.scene.crosshairPos = null;
      rerender({ layers: MRI });
      await waitFor(() => expect(pressed('Coronal view')).toBe('true'));
      expect(nv.setSliceType).toHaveBeenLastCalledWith(1);
      expect(nv.scene.crosshairPos).toEqual([12, -30, 8]);
    });

    it("keeps the scene's camera and crosshair when its own ESI appears", async () => {
      const { nv, rerender } = await setup({ layers: MRI, imagingView: IMAGING_VIEW });
      rerender({ esiLayer: makeEsiLayer(), isSceneMoment: true });
      await waitFor(() => expect(nv.addVolumesFromUrl).toHaveBeenCalled());
      await act(async () => {});
      expect(nv.scene.crosshairPos).toEqual([12, -30, 8]);
      expect(nv.setRenderAzimuthElevation).toHaveBeenLastCalledWith(200, -15);

      // Another time point moves them to its strongest source, as without a scene
      rerender({
        esiLayer: makeEsiLayer({ maxSourcePowerLocation: [4, 5, 6] }),
        isSceneMoment: false,
      });
      await waitFor(() => expect(nv.scene.crosshairPos).toEqual([4, 5, 6]));
    });

    it('still moves to the strongest source when the scene has no camera or crosshair', async () => {
      const { nv, rerender } = await setup({ layers: MRI, imagingView: { sliceType: 'axial' } });
      rerender({ esiLayer: makeEsiLayer(), isSceneMoment: true });
      await waitFor(() => expect(nv.scene.crosshairPos).toEqual([1, 2, 3]));
    });

    it("doesn't go back to the scene's view once the user changed the view", async () => {
      const { nv, rerender } = await setup({ layers: MRI, imagingView: IMAGING_VIEW });
      fireEvent.pointerDown(document.querySelector('canvas')); // e.g. to rotate or move the crosshair
      nv.scene.crosshairPos = [9, 9, 9];
      nv.setRenderAzimuthElevation.mockClear();
      rerender({ electrodeLayer: makeIntracranialLayer() });
      expect(nv.addMesh).toHaveBeenCalled();
      expect(nv.scene.crosshairPos).toEqual([9, 9, 9]);
      expect(nv.setRenderAzimuthElevation).not.toHaveBeenCalled();
    });
  });

  describe('clickedEegChannelPos', () => {
    it('moves the crosshair to the clicked position and redraws', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { rerender } = render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      rerender(
        <NiiViewer
          nvRef={nvRef}
          layers={[]}
          clickedEegChannelPos={{ pos: { x: 1, y: 2, z: 3 }, clickId: 1 }}
        />
      );

      // mm2frac is mocked as identity (see the Niivue mock above), so crosshairPos lands
      // as the plain [x, y, z] passed in.
      expect(nv.scene.crosshairPos).toEqual([1, 2, 3]);
      expect(nv.updateGLVolume).toHaveBeenCalled();
    });

    it('moves the crosshair again on a repeat click of the same position, via clickId', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { rerender } = render(
        <NiiViewer
          nvRef={nvRef}
          layers={[]}
          clickedEegChannelPos={{ pos: { x: 1, y: 2, z: 3 }, clickId: 1 }}
        />
      );
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      nv.scene.crosshairPos = [9, 9, 9]; // simulate the user dragging the cursor elsewhere
      nv.updateGLVolume.mockClear();

      // Same pos, different clickId — this is the whole reason clickId exists (see
      // EegViewer.jsx's clickEegLabelIdRef comment): without it, an unchanged `pos` value
      // wouldn't necessarily re-trigger this effect.
      rerender(
        <NiiViewer
          nvRef={nvRef}
          layers={[]}
          clickedEegChannelPos={{ pos: { x: 1, y: 2, z: 3 }, clickId: 2 }}
        />
      );

      expect(nv.scene.crosshairPos).toEqual([1, 2, 3]);
      expect(nv.updateGLVolume).toHaveBeenCalled();
    });

    it('does nothing when pos is null (e.g. the clicked channel has no matched position)', async () => {
      const { Niivue } = await import('@niivue/niivue');
      const nvRef = { current: new Niivue() };
      const { rerender } = render(<NiiViewer nvRef={nvRef} layers={[]} />);
      await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());

      const nv = nvRef.current;
      nv.scene.crosshairPos = [9, 9, 9];
      nv.updateGLVolume.mockClear();
      nv.setRenderAzimuthElevation.mockClear();

      rerender(
        <NiiViewer nvRef={nvRef} layers={[]} clickedEegChannelPos={{ pos: null, clickId: 1 }} />
      );

      expect(nv.scene.crosshairPos).toEqual([9, 9, 9]);
      expect(nv.updateGLVolume).not.toHaveBeenCalled();
      expect(nv.setRenderAzimuthElevation).not.toHaveBeenCalled();
    });
  });
});

describe('NiiViewer — getImagingSceneRef (for saving a scene)', () => {
  it("gives the images' files and settings in card order, without layers that have no file", async () => {
    const { Niivue } = await import('@niivue/niivue');
    const nvRef = { current: new Niivue() };
    nvRef.current.scene.crosshairPos = [0.5, 0.5, 0.5];
    const getImagingSceneRef = { current: null };
    const [t1, pet] = ['a_T1w.nii', 'a_pet.nii'].map((name) => new File(['x'], name));
    const layers = [
      { url: 'blob:t1', name: t1.name, type: 'ANAT', files: [t1] },
      { url: 'demo.nii', name: 'demo.nii', type: 'ANAT' },
      {
        url: 'blob:pet',
        name: pet.name,
        type: 'PET',
        files: [pet],
        initialSettings: { opacity: 0.3 },
      },
    ];
    render(<NiiViewer nvRef={nvRef} layers={layers} getImagingSceneRef={getImagingSceneRef} />);
    await act(async () => {});
    const { images } = getImagingSceneRef.current();
    expect(images.map((image) => image.files)).toEqual([[t1], [pet]]);
    expect(images.map((image) => image.settings.opacity)).toEqual([1, 0.3]);
  });

  // Renders with the given props and returns what it hands over
  const getSaved = async (props) => {
    const { Niivue } = await import('@niivue/niivue');
    const nvRef = { current: new Niivue() };
    nvRef.current.scene.crosshairPos = [0.5, 0.5, 0.5];
    const getImagingSceneRef = { current: null };
    render(
      <NiiViewer nvRef={nvRef} layers={[]} {...props} getImagingSceneRef={getImagingSceneRef} />
    );
    await waitFor(() => expect(screen.queryByTestId('loading-spinner')).not.toBeInTheDocument());
    await act(async () => {});
    return { nv: nvRef.current, getScene: getImagingSceneRef.current };
  };
  const makeFileLayer = (name) => ({
    url: name,
    name,
    type: 'ANAT',
    files: [new File(['x'], name)],
  });
  const SAVED_VIEW = {
    sliceType: 'sagittal',
    radiologicalConvention: true,
    camera: { azimuth: 200.123, elevation: -15, zoom: 1.4 },
    crosshair: [12.5, -30, 8],
    slicePanZoom: [1, 2, 3.3, 2.5],
    clipPlane: [0.2, 180, 0],
    performanceMode: true,
    canvasExpanded: true,
  };

  it('gives back the view a scene opened with', async () => {
    const { getScene } = await getSaved({
      layers: [makeFileLayer('t1.nii')],
      imagingView: SAVED_VIEW,
    });
    expect(getScene().imaging).toEqual(SAVED_VIEW);
  });

  it("gives NiiVue's own view, which its hotkeys change too, without a clip plane when off", async () => {
    const { nv, getScene } = await getSaved({ layers: [makeFileLayer('t1.nii')] });
    expect(getScene().imaging).toEqual({
      sliceType: 'multiplanar',
      radiologicalConvention: false,
      camera: { azimuth: 110, elevation: 10, zoom: 1 },
      crosshair: [0.5, 0.5, 0.5],
      slicePanZoom: [0, 0, 0, 1],
      performanceMode: false,
      canvasExpanded: false,
    });
    nv.setSliceType(0);
    nv.setClipPlane([0, 270, 0]);
    expect(getScene().imaging).toMatchObject({ sliceType: 'axial', clipPlane: [0, 270, 0] });
  });

  it('gives no view or layers when the panel is empty', async () => {
    const { getScene } = await getSaved({});
    expect(getScene()).toEqual({ images: [] });
  });

  it("gives the electrodes' and ESI's settings, with the ESI volume's place", async () => {
    const { getScene } = await getSaved({
      layers: ['a.nii', 'b.nii'].map(makeFileLayer),
      electrodeLayer: makeIntracranialLayer(),
      electrodeInitialSettings: { nodeScale: 2 },
      esiLayer: makeEsiLayer(),
      esiInitialSettings: { cal_min: 0.4 },
      esiPosition: 2,
    });
    expect(getScene()).toMatchObject({
      images: [{}, {}],
      electrodes: { visible: true, nodeScale: 2, electrodeDisplayMode: 'none' },
      esi: { isEsiVolume: true, cal_min: 0.4, position: 2 },
    });
  });

  it("leaves the ESI's place out when it's after the images, or not a volume", async () => {
    const layers = [makeFileLayer('a.nii')];
    const last = await getSaved({ layers, esiLayer: makeEsiLayer() });
    expect(last.getScene().esi).not.toHaveProperty('position');
    cleanup();
    const connectome = await getSaved({
      layers,
      esiLayer: makeEsiLayer(),
      esiInitialSettings: { isEsiVolume: false },
    });
    expect(connectome.getScene().esi).toMatchObject({ isEsiVolume: false });
    expect(connectome.getScene().esi).not.toHaveProperty('position');
  });
});
