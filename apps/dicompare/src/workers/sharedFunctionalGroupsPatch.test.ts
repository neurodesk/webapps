import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SHARED_FUNCTIONAL_GROUPS_PATCH } from './sharedFunctionalGroupsPatch';

function runEnhancedPatchInPyodide(patchSource: string): Record<string, unknown>[] {
  const pyodideEntry = resolve(process.cwd(), 'node_modules/pyodide/pyodide.mjs');
  const script = [
    `import { pathToFileURL } from 'node:url';`,
    `const { loadPyodide } = await import(pathToFileURL(process.env.PYODIDE_ENTRY).href);`,
    `const py = await loadPyodide();`,
    `py.runPython(process.env.PY_HARNESS);`,
    `py.runPython(process.env.PY_PATCH);`,
    `py.runPython(process.env.PY_PATCH);`,
    `process.stdout.write(py.runPython(process.env.PY_CHECK));`,
  ].join('\n');
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PYODIDE_ENTRY: pyodideEntry,
      PY_HARNESS: SYNTHETIC_HARNESS,
      PY_PATCH: patchSource,
      PY_CHECK: RUN_ENHANCED_CHECK,
    },
    timeout: 30000,
  });
  return JSON.parse(stdout);
}

const SYNTHETIC_HARNESS = `
import sys, types

class _FakeSequence(list):
    pass

class _FakeMultiValue(list):
    pass

class _FakeTag:
    def __init__(self, group, element):
        self.group = group
        self.element = element
    def __eq__(self, other):
        return ((self.group << 16) | self.element) == other

class _FakeElement:
    def __init__(self, keyword, value, group=0x0008, element=0x0001):
        self.keyword = keyword
        self.value = value
        self.tag = _FakeTag(group, element)

class _FakeDataset:
    def __init__(self, mapping, elements=None):
        self._mapping = dict(mapping)
        self._elements = elements if elements is not None else [
            _FakeElement(k, v) for k, v in mapping.items()
        ]
        for k, v in mapping.items():
            setattr(self, k, v)
    def dir(self):
        return list(self._mapping.keys())
    def get(self, key, default=None):
        return self._mapping.get(key, default)
    def __iter__(self):
        return iter(self._elements)

def _flatten_first_wins(obj, out):
    for k, v in obj.items():
        if isinstance(v, dict):
            _flatten_first_wins(v, out)
        elif isinstance(v, list) and v and all(isinstance(x, dict) for x in v):
            for entry in v:
                _flatten_first_wins(entry, out)
        elif k not in out and v is not None:
            out[k] = v

# Minimal pydicom + dicompare.io.dicom stub reproducing upstream 0.12.0 behaviour.
pydicom_mod = types.ModuleType('pydicom')
pydicom_seq = types.ModuleType('pydicom.sequence')
pydicom_seq.Sequence = _FakeSequence
pydicom_mv = types.ModuleType('pydicom.multival')
pydicom_mv.MultiValue = _FakeMultiValue
pydicom_mod.sequence = pydicom_seq
pydicom_mod.multival = pydicom_mv
sys.modules['pydicom'] = pydicom_mod
sys.modules['pydicom.sequence'] = pydicom_seq
sys.modules['pydicom.multival'] = pydicom_mv

dc_pkg = types.ModuleType('dicompare')
dc_io = types.ModuleType('dicompare.io')
dc_dicom = types.ModuleType('dicompare.io.dicom')

def _process_dicom_element(el, recurses=0, skip_pixel_data=True):
    return el.value

def _process_dicom_metadata(merged):
    flat = {}
    _flatten_first_wins(merged, flat)
    if 'EffectiveEchoTime' in flat and 'EchoTime' not in flat:
        flat['EchoTime'] = flat['EffectiveEchoTime']
    return flat

def _orig_extract_shared_functional_groups(shared_seq):
    result = {}
    if hasattr(shared_seq, 'MRReceiveCoilSequence') and shared_seq.MRReceiveCoilSequence:
        coil = shared_seq.MRReceiveCoilSequence[0]
        if hasattr(coil, 'ReceiveCoilName'):
            result['ReceiveCoilName'] = str(coil.ReceiveCoilName)
    return result

def _orig_process_enhanced_dicom(ds, skip_pixel_data=True):
    return []

dc_dicom._process_dicom_element = _process_dicom_element
dc_dicom._process_dicom_metadata = _process_dicom_metadata
dc_dicom._extract_shared_functional_groups = _orig_extract_shared_functional_groups
dc_dicom._process_enhanced_dicom = _orig_process_enhanced_dicom
dc_io.dicom = dc_dicom
dc_pkg.io = dc_io
sys.modules['dicompare'] = dc_pkg
sys.modules['dicompare.io'] = dc_io
sys.modules['dicompare.io.dicom'] = dc_dicom
`;

const RUN_ENHANCED_CHECK = `
import json, dicompare.io.dicom as _d

shared = _FakeDataset({
    'MRTimingAndRelatedParametersSequence': _FakeSequence([
        _FakeDataset({'RepetitionTime': 500.0, 'FlipAngle': 52.0}),
    ]),
    'MREchoSequence': _FakeSequence([
        _FakeDataset({'EffectiveEchoTime': 30.0}),
    ]),
    'PixelMeasuresSequence': _FakeSequence([
        _FakeDataset({
            'SliceThickness': 2.4,
            'PixelSpacing': _FakeMultiValue([2.0, 2.0]),
        }),
    ]),
    'MRReceiveCoilSequence': _FakeSequence([
        _FakeDataset({'ReceiveCoilName': 'Head_32'}),
    ]),
})

frame0 = _FakeDataset({
    'FrameContentSequence': _FakeSequence([
        _FakeDataset({'InStackPositionNumber': 1}),
    ]),
})
frame1 = _FakeDataset({
    'MREchoSequence': _FakeSequence([
        _FakeDataset({'EffectiveEchoTime': 60.0}),
    ]),
    'FrameContentSequence': _FakeSequence([
        _FakeDataset({'InStackPositionNumber': 2}),
    ]),
})

ds = _FakeDataset(
    {
        'Modality': 'MR',
        'Manufacturer': 'Siemens',
        'SharedFunctionalGroupsSequence': _FakeSequence([shared]),
        'PerFrameFunctionalGroupsSequence': _FakeSequence([frame0, frame1]),
    },
    elements=[
        _FakeElement('Modality', 'MR'),
        _FakeElement('Manufacturer', 'Siemens'),
        _FakeElement('SharedFunctionalGroupsSequence', _FakeSequence([shared])),
        _FakeElement('PerFrameFunctionalGroupsSequence', _FakeSequence([frame0, frame1])),
        _FakeElement('PixelData', b'raw', group=0x7FE0, element=0x0010),
    ],
)

rows = _d._process_enhanced_dicom(ds, skip_pixel_data=True)
json.dumps([
    {k: (list(v) if isinstance(v, tuple) else v) for k, v in row.items()}
    for row in rows
])
`;

describe('Enhanced DICOM SharedFunctionalGroupsSequence worker patch', () => {
  it('extracts shared acquisition parameters on a synthetic enhanced MR dataset while letting per-frame values win', () => {
    const rows = runEnhancedPatchInPyodide(SHARED_FUNCTIONAL_GROUPS_PATCH);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      Modality: 'MR',
      Manufacturer: 'Siemens',
      RepetitionTime: 500,
      FlipAngle: 52,
      EchoTime: 30,
      SliceThickness: 2.4,
      PixelSpacing: [2, 2],
      ReceiveCoilName: 'Head_32',
      InStackPositionNumber: 1,
      FrameIndex: 0,
    });
    expect(rows[0].PixelData).toBeUndefined();
    // Per-frame MREchoSequence (60 ms) overrides shared MREchoSequence (30 ms).
    expect(rows[1]).toMatchObject({
      RepetitionTime: 500,
      FlipAngle: 52,
      EchoTime: 60,
      SliceThickness: 2.4,
      ReceiveCoilName: 'Head_32',
      InStackPositionNumber: 2,
      FrameIndex: 1,
    });
  }, 30000);

  it('wires the same patch into both pyodide.worker.ts and the standalone embed dicompare-worker.js', () => {
    const appWorker = readFileSync(resolve(process.cwd(), 'src/workers/pyodide.worker.ts'), 'utf8');
    const embedWorker = readFileSync(resolve(process.cwd(), 'public/embed/dicompare-worker.js'), 'utf8');

    expect(appWorker).toContain('await pyodide.runPythonAsync(SHARED_FUNCTIONAL_GROUPS_PATCH)');
    const embedPatchMatch = /(if not getattr\(_dc_dicom, '_neurodesk_shared_fg_patched', False\):[\s\S]*?_dc_dicom\._neurodesk_shared_fg_patched = True)/.exec(embedWorker);
    expect(embedPatchMatch).not.toBeNull();

    const embedPatch = [
      'import dicompare.io.dicom as _dc_dicom',
      'import pydicom as _pydicom',
      'from pydicom.multival import MultiValue as _MultiValue',
      embedPatchMatch![1],
    ].join('\n');
    const rows = runEnhancedPatchInPyodide(embedPatch);
    expect(rows[0].RepetitionTime).toBe(500);
    expect(rows[1].EchoTime).toBe(60);
  }, 30000);
});
