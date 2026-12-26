/**
 * QsmInputSet (upstream FileIOController) bucket logic: categorization, the single-file and mutual-exclusivity rules,
 * reordering and moving. Pure apart from the DOM-backed list rendering, which these paths skip.
 */

import { jest } from '@jest/globals';
import { QsmInputSet } from './QsmInputSet.js';

const file = name => ({ name });
const names = bucket => bucket.map(e => e.name);

function controller() {
  const callbacks = {
    onFilesChanged: jest.fn(), onMagnitudeFilesChanged: jest.fn(), onPhaseFilesChanged: jest.fn(),
  };
  return { io: new QsmInputSet(callbacks), callbacks };
}

describe('phase sidecars for the scientific engine', () => {
  test('keeps acquisition metadata paired with phase buffers in their current order', async () => {
    const { io } = controller();
    const first = { EchoTime: 0.01, B0_dir: [0, 1, 0], Manufacturer: 'Siemens' };
    const second = { EchoTime: 0.02, MagneticFieldStrength: 3 };
    io.buckets.phase = [{ name: 'echo-2_phase.nii.gz' }, { name: 'echo-1_phase.nii' }];
    io.buckets.json = [
      { file: { name: 'echo-1_phase.json', text: async () => JSON.stringify(first) } },
      { file: { name: 'echo-2_phase.JSON', text: async () => JSON.stringify(second) } },
    ];
    expect(await io.getPhaseSidecars()).toEqual([second, first]);
  });

  test('leaves missing or unreadable sidecars empty without shifting another echo', async () => {
    const { io } = controller();
    io.buckets.phase = [{ name: 'missing.nii' }, { name: 'broken.nii' }, { name: 'good.nii' }];
    io.buckets.json = [
      { file: { name: 'broken.json', text: async () => '{' } },
      { file: { name: 'good.json', text: async () => '{"EchoTime":0.03}' } },
    ];
    expect(await io.getPhaseSidecars()).toEqual([{}, {}, { EchoTime: 0.03 }]);
  });
});

describe('categorizeFile', () => {
  const { io } = controller();
  const cat = (name, metadata) => io.categorizeFile(file(name), metadata);

  test.each([
    ['sub-01_echo-1_part-phase_MEGRE.nii.gz', 'phase'],
    ['sub-01_echo-1_part-mag_MEGRE.nii.gz', 'magnitude'],
    ['gre_e2_ph.nii', 'phase'],
    ['gre_e2.phase.nii', 'phase'],
    ['totalfield.nii.gz', 'totalField'],
    ['B0.nii', 'totalField'],
    ['field_map.nii.gz', 'totalField'],
    ['localfield.nii', 'localField'],
    ['chi_map.nii.gz', 'localField'],
    ['magnitude_e1.nii', 'magnitude'],
    ['anatomy.nii.gz', 'extra'],
  ])('%s -> %s', (name, bucket) => {
    expect(cat(name)).toBe(bucket);
  });

  test('sidecars and non-NIfTI files', () => {
    expect(cat('gre_e1.JSON')).toBe('json');
    expect(cat('notes.txt')).toBe('extra');
    expect(cat('phase.dcm')).toBe('extra');
  });

  test('metadata wins over the filename', () => {
    expect(cat('phase.nii', { ImageType: ['ORIGINAL', 'PRIMARY', 'M'] })).toBe('magnitude');
    expect(cat('mag.nii', { ImageType: ['ORIGINAL', 'PRIMARY', 'P'] })).toBe('phase');
  });

  test('"phase" must be a separate token', () => {
    // "phaseimage" in a protocol name is not a phase marker on its own.
    expect(cat('MGE_phaseimage_lowres.nii')).not.toBe('phase');
    expect(cat('sub-01_phasecontrast.nii')).toBe('extra');
  });
});

describe('bucket rules', () => {
  test('totalField and localField hold one file; a second moves the first to extra', () => {
    const { io } = controller();
    io._addToBucket('totalField', { name: 'a.nii' });
    io._addToBucket('totalField', { name: 'b.nii' });
    expect(names(io.buckets.totalField)).toEqual(['b.nii']);
    expect(names(io.buckets.extra)).toEqual(['a.nii']);
  });

  test.each([
    ['phase', ['totalField', 'localField']],
    ['totalField', ['phase', 'localField']],
    ['localField', ['phase', 'totalField']],
  ])('adding to %s clears the other primary buckets into extra', (target, others) => {
    const { io } = controller();
    io.buckets.phase = [{ name: 'p1.nii' }, { name: 'p2.nii' }];
    io.buckets.totalField = [{ name: 't.nii' }];
    io.buckets.localField = [{ name: 'l.nii' }];
    io.buckets.magnitude = [{ name: 'm.nii' }];
    const before = { phase: names(io.buckets.phase), totalField: ['t.nii'], localField: ['l.nii'] };

    io._enforceExclusivity(target);

    for (const other of others) expect(io.buckets[other]).toEqual([]);
    expect(names(io.buckets[target])).toEqual(before[target]);
    expect(names(io.buckets.extra).sort()).toEqual(others.flatMap(o => before[o]).sort());
    expect(names(io.buckets.magnitude)).toEqual(['m.nii']);
  });

  test('magnitude and json never trigger exclusivity', () => {
    const { io } = controller();
    io.buckets.phase = [{ name: 'p.nii' }];
    io.buckets.totalField = [{ name: 't.nii' }];
    io._enforceExclusivity('magnitude');
    io._enforceExclusivity('json');
    expect(io.buckets.phase).toHaveLength(1);
    expect(io.buckets.totalField).toHaveLength(1);
  });

  test('the input mode follows the buckets', () => {
    const { io } = controller();
    expect(io.getInputMode()).toBe('raw');
    io._addToBucket('totalField', { name: 't.nii' });
    expect(io.getInputMode()).toBe('totalField');
    io._addToBucket('localField', { name: 'l.nii' });
    expect(io.getInputMode()).toBe('localField');
    expect(io.buckets.totalField).toEqual([]);
  });

  test('raw data is valid only with matching, non-zero magnitude and phase counts', () => {
    const { io } = controller();
    expect(io.hasValidData()).toBe(false);
    io.buckets.magnitude = [{ name: 'm1' }, { name: 'm2' }];
    io.buckets.phase = [{ name: 'p1' }];
    expect(io.hasValidData()).toBe(false);
    io.buckets.phase.push({ name: 'p2' });
    expect(io.hasValidData()).toBe(true);
  });
});

describe('addFiles', () => {
  test('sorts each bucket in natural order and fires the callbacks once', async () => {
    const { io, callbacks } = controller();
    await io.addFiles(['mag_e10.nii', 'mag_e2.nii', 'mag_e1.nii'].map(file));
    expect(names(io.buckets.magnitude)).toEqual(['mag_e1.nii', 'mag_e2.nii', 'mag_e10.nii']);
    expect(callbacks.onMagnitudeFilesChanged).toHaveBeenCalledTimes(1);
    expect(callbacks.onFilesChanged).toHaveBeenCalledWith('buckets', null);
  });

  test('takes echo time (ms) and number from a matching sidecar', async () => {
    const { io } = controller();
    await io.addFiles([
      file('gre_e2_ph.nii'),
      { name: 'gre_e2_ph.json', text: async () => JSON.stringify({ EchoTime: 0.0125, EchoNumber: 2 }) },
    ]);
    expect(io.buckets.phase[0]).toMatchObject({ echoTime: 12.5, echoNumber: 2 });
    expect(names(io.buckets.json)).toEqual(['gre_e2_ph.json']);
  });

  test('reports an unreadable sidecar and still adds the image', async () => {
    const updateOutput = jest.fn();
    const io = new QsmInputSet({ updateOutput });
    await io.addFiles([file('gre_ph.nii'), { name: 'gre_ph.json', text: async () => '{oops' }]);
    expect(updateOutput).toHaveBeenCalledWith(expect.stringContaining('Could not read sidecar gre_ph.json'));
    expect(names(io.buckets.phase)).toEqual(['gre_ph.nii']);
  });
});

describe('reorderFile', () => {
  function withMagnitudes() {
    const c = controller();
    c.io.buckets.magnitude = ['a', 'b', 'c', 'd'].map(name => ({ name }));
    return c;
  }

  test('moves an entry to the new position', () => {
    const { io, callbacks } = withMagnitudes();
    io.reorderFile('magnitude', 0, 2);
    expect(names(io.buckets.magnitude)).toEqual(['b', 'c', 'a', 'd']);
    io.reorderFile('magnitude', 3, 0);
    expect(names(io.buckets.magnitude)).toEqual(['d', 'b', 'c', 'a']);
    expect(callbacks.onMagnitudeFilesChanged).toHaveBeenCalledTimes(2);
  });

  test('clamps the target index', () => {
    const { io } = withMagnitudes();
    io.reorderFile('magnitude', 1, 99);
    expect(names(io.buckets.magnitude)).toEqual(['a', 'c', 'd', 'b']);
    io.reorderFile('magnitude', 2, -5);
    expect(names(io.buckets.magnitude)).toEqual(['d', 'a', 'c', 'b']);
  });

  test('ignores an out-of-range source, an unknown bucket, or a no-op move', () => {
    const { io, callbacks } = withMagnitudes();
    io.reorderFile('magnitude', 4, 0);
    io.reorderFile('magnitude', -1, 0);
    io.reorderFile('nonexistent', 0, 1);
    io.reorderFile('magnitude', 2, 2);
    expect(names(io.buckets.magnitude)).toEqual(['a', 'b', 'c', 'd']);
    expect(callbacks.onFilesChanged).not.toHaveBeenCalled();
  });
});

describe('moveFile and removeFile', () => {
  test('moving into phase applies exclusivity and sorts the target', () => {
    const { io } = controller();
    io.buckets.extra = [{ name: 'z_ph.nii' }];
    io.buckets.phase = [{ name: 'a_ph.nii' }];
    io.buckets.totalField = [{ name: 'total.nii' }];
    io.moveFile('extra', 0, 'phase');
    expect(names(io.buckets.phase)).toEqual(['a_ph.nii', 'z_ph.nii']);
    expect(names(io.buckets.extra)).toEqual(['total.nii']);
  });

  test('moving into a single-file bucket displaces its occupant', () => {
    const { io } = controller();
    io.buckets.extra = [{ name: 'new.nii' }];
    io.buckets.localField = [{ name: 'old.nii' }];
    io.moveFile('extra', 0, 'localField');
    expect(names(io.buckets.localField)).toEqual(['new.nii']);
    expect(names(io.buckets.extra)).toEqual(['old.nii']);
  });

  test('removeFile drops the entry and ignores bad indices', () => {
    const { io } = controller();
    io.buckets.magnitude = [{ name: 'a' }, { name: 'b' }];
    io.removeFile('magnitude', 5);
    io.removeFile('magnitude', 0);
    expect(names(io.buckets.magnitude)).toEqual(['b']);
  });
});

describe('sidecar echo-time ordering and validation', () => {
  const jsonFile = (name, obj) => ({ name, text: async () => JSON.stringify(obj) });

  test('sorts magnitude and phase buckets by sidecar EchoTime even when filenames are scrambled', async () => {
    const { io } = controller();
    await io.addFiles([
      file('scan_a_mag.nii.gz'), jsonFile('scan_a_mag.json', { EchoTime: 0.06702 }),
      file('scan_b_mag.nii.gz'), jsonFile('scan_b_mag.json', { EchoTime: 0.03154 }),
      file('scan_c_mag.nii.gz'), jsonFile('scan_c_mag.json', { EchoTime: 0.04928 }),
      file('scan_d_mag.nii.gz'), jsonFile('scan_d_mag.json', { EchoTime: 0.0138 }),
      file('scan_a_phase.nii.gz'), jsonFile('scan_a_phase.json', { EchoTime: 0.06702 }),
      file('scan_b_phase.nii.gz'), jsonFile('scan_b_phase.json', { EchoTime: 0.03154 }),
      file('scan_c_phase.nii.gz'), jsonFile('scan_c_phase.json', { EchoTime: 0.04928 }),
      file('scan_d_phase.nii.gz'), jsonFile('scan_d_phase.json', { EchoTime: 0.0138 }),
    ]);

    expect(names(io.buckets.magnitude)).toEqual([
      'scan_d_mag.nii.gz', 'scan_b_mag.nii.gz', 'scan_c_mag.nii.gz', 'scan_a_mag.nii.gz',
    ]);
    expect(names(io.buckets.phase)).toEqual([
      'scan_d_phase.nii.gz', 'scan_b_phase.nii.gz', 'scan_c_phase.nii.gz', 'scan_a_phase.nii.gz',
    ]);
    expect(io.validateEchoOrder([13.8, 31.54, 49.28, 67.02])).toBeNull();
  });

  test('setFilesFromDicom keeps echo-time order instead of reverting to filename sort', () => {
    const { io } = controller();
    io.setFilesFromDicom(
      [{ name: 'ser_a_mag.nii', echoTime: 30, echoNumber: 2 }, { name: 'ser_z_mag.nii', echoTime: 10, echoNumber: 1 }],
      [{ name: 'ser_a_ph.nii', echoTime: 30, echoNumber: 2 }, { name: 'ser_z_ph.nii', echoTime: 10, echoNumber: 1 }],
      [],
    );
    expect(names(io.buckets.magnitude)).toEqual(['ser_z_mag.nii', 'ser_a_mag.nii']);
    expect(names(io.buckets.phase)).toEqual(['ser_z_ph.nii', 'ser_a_ph.nii']);
  });

  test('validateEchoOrder refuses mismatched manual reordering or edited echo times while allowing unannotated files', () => {
    const { io } = controller();
    io.buckets.magnitude = [
      { name: 'scan_a_mag.nii', echoTime: 67.02 },
      { name: 'scan_d_mag.nii', echoTime: 13.8 },
    ];
    io.buckets.phase = [
      { name: 'scan_a_ph.nii', echoTime: 67.02 },
      { name: 'scan_d_ph.nii', echoTime: 13.8 },
    ];
    expect(io.validateEchoOrder([13.8, 67.02])).toMatch(/Echo time mismatch.*scan_a_mag\.nii.*67\.02 ms.*13\.80 ms/);

    // Reordering only phase breaks magnitude-phase pairing.
    io.buckets.phase.reverse();
    expect(io.validateEchoOrder([13.8, 67.02])).toMatch(/Echo pairing mismatch/);

    // Ordinary files without sidecar echo times remain allowed.
    io.buckets.magnitude = [{ name: 'mag1.nii' }, { name: 'mag2.nii' }];
    io.buckets.phase = [{ name: 'ph1.nii' }, { name: 'ph2.nii' }];
    expect(io.validateEchoOrder([5, 10])).toBeNull();
  });

  test('incomplete sidecars keep magnitude and phase sorted by name and refuse mismatched annotated echoes', async () => {
    // Phase-only sidecars on scrambled names must not sort phase by TE while magnitude sorts by name.
    const { io } = controller();
    await io.addFiles([
      file('scan_a_mag.nii.gz'),
      file('scan_b_mag.nii.gz'),
      file('scan_c_mag.nii.gz'),
      file('scan_d_mag.nii.gz'),
      file('scan_a_phase.nii.gz'), jsonFile('scan_a_phase.json', { EchoTime: 0.02 }),
      file('scan_b_phase.nii.gz'), jsonFile('scan_b_phase.json', { EchoTime: 0.01 }),
      file('scan_c_phase.nii.gz'), jsonFile('scan_c_phase.json', { EchoTime: 0.015 }),
      file('scan_d_phase.nii.gz'), jsonFile('scan_d_phase.json', { EchoTime: 0.005 }),
    ]);
    expect(names(io.buckets.magnitude)).toEqual([
      'scan_a_mag.nii.gz', 'scan_b_mag.nii.gz', 'scan_c_mag.nii.gz', 'scan_d_mag.nii.gz',
    ]);
    expect(names(io.buckets.phase)).toEqual([
      'scan_a_phase.nii.gz', 'scan_b_phase.nii.gz', 'scan_c_phase.nii.gz', 'scan_d_phase.nii.gz',
    ]);
    expect(io.validateEchoOrder([5, 10, 15, 20])).toMatch(/Echo time mismatch in phase.*scan_a_phase\.nii\.gz/);

    // Missing sidecar on echo 1 with typed echo times still checks the annotated echoes.
    const { io: partial } = controller();
    await partial.addFiles([
      file('scan_a_mag.nii.gz'), jsonFile('scan_a_mag.json', { EchoTime: 0.067 }),
      file('scan_b_mag.nii.gz'), jsonFile('scan_b_mag.json', { EchoTime: 0.0315 }),
      file('scan_c_mag.nii.gz'), jsonFile('scan_c_mag.json', { EchoTime: 0.0492 }),
      file('scan_d_mag.nii.gz'),
      file('scan_a_phase.nii.gz'), jsonFile('scan_a_phase.json', { EchoTime: 0.067 }),
      file('scan_b_phase.nii.gz'), jsonFile('scan_b_phase.json', { EchoTime: 0.0315 }),
      file('scan_c_phase.nii.gz'), jsonFile('scan_c_phase.json', { EchoTime: 0.0492 }),
      file('scan_d_phase.nii.gz'),
    ]);
    expect(partial.validateEchoOrder([13.8, 31.5, 49.2, 67])).toMatch(/Echo time mismatch.*scan_a_mag\.nii\.gz.*remove the JSON sidecar/);

    // Ordered filenames with phase-only sidecars continue to pass.
    const { io: ordered } = controller();
    await ordered.addFiles([
      file('sub-01_echo-1_mag.nii.gz'),
      file('sub-01_echo-2_mag.nii.gz'),
      file('sub-01_echo-1_phase.nii.gz'), jsonFile('sub-01_echo-1_phase.json', { EchoTime: 0.005 }),
      file('sub-01_echo-2_phase.nii.gz'), jsonFile('sub-01_echo-2_phase.json', { EchoTime: 0.01 }),
    ]);
    expect(ordered.validateEchoOrder([5, 10])).toBeNull();
  });

  test('removing JSON sidecars clears cached echoTime so typed echo times can override wrong sidecars', async () => {
    const { io } = controller();
    await io.addFiles([
      file('sub-01_echo-1_mag.nii.gz'), jsonFile('sub-01_echo-1_mag.json', { EchoTime: 0.0138 }),
      file('sub-01_echo-2_mag.nii.gz'), jsonFile('sub-01_echo-2_mag.json', { EchoTime: 0.0138 }),
      file('sub-01_echo-1_phase.nii.gz'), jsonFile('sub-01_echo-1_phase.json', { EchoTime: 0.0138 }),
      file('sub-01_echo-2_phase.nii.gz'), jsonFile('sub-01_echo-2_phase.json', { EchoTime: 0.0138 }),
    ]);
    expect(io.validateEchoOrder([13.8, 31.54])).toMatch(/remove the JSON sidecar/);

    while (io.buckets.json.length > 0) {
      io.removeFile('json', 0);
    }
    expect(io.buckets.magnitude.every(e => e.echoTime === undefined)).toBe(true);
    expect(io.buckets.phase.every(e => e.echoTime === undefined)).toBe(true);
    expect(io.validateEchoOrder([13.8, 31.54])).toBeNull();
  });

  test('removing a magnitude or phase file preserves a hand-made echo order', async () => {
    const { io } = controller();
    await io.addFiles([
      file('a_mag.nii'), file('b_mag.nii'), file('c_mag.nii'), file('d_mag.nii'),
      file('a_phase.nii'), file('b_phase.nii'), file('c_phase.nii'), file('d_phase.nii'),
    ]);
    for (const bucket of ['magnitude', 'phase']) {
      io.reorderFile(bucket, 3, 0);
      io.reorderFile(bucket, 1, 3);
    }
    expect(names(io.buckets.magnitude)).toEqual(['d_mag.nii', 'b_mag.nii', 'c_mag.nii', 'a_mag.nii']);

    io.removeFile('magnitude', 3);
    expect(names(io.buckets.magnitude)).toEqual(['d_mag.nii', 'b_mag.nii', 'c_mag.nii']);
    expect(names(io.buckets.phase)).toEqual(['d_phase.nii', 'b_phase.nii', 'c_phase.nii', 'a_phase.nii']);

    io.removeFile('phase', 3);
    expect(names(io.buckets.phase)).toEqual(['d_phase.nii', 'b_phase.nii', 'c_phase.nii']);
  });

  test('removing a JSON sidecar clears echoTime without discarding a hand-made order, while re-sorting untouched buckets', async () => {
    const { io } = controller();
    await io.addFiles([
      file('scan_a_mag.nii.gz'), jsonFile('scan_a_mag.json', { EchoTime: 0.02 }),
      file('scan_b_mag.nii.gz'), jsonFile('scan_b_mag.json', { EchoTime: 0.01 }),
      file('scan_a_phase.nii.gz'), jsonFile('scan_a_phase.json', { EchoTime: 0.02 }),
      file('scan_b_phase.nii.gz'), jsonFile('scan_b_phase.json', { EchoTime: 0.01 }),
    ]);
    // Both buckets start TE-sorted: [scan_b, scan_a]. Manually flip magnitude only to [scan_a, scan_b].
    io.reorderFile('magnitude', 1, 0);
    expect(names(io.buckets.magnitude)).toEqual(['scan_a_mag.nii.gz', 'scan_b_mag.nii.gz']);

    // Removing a JSON clears its cached echoTime; magnitude keeps manual order while phase falls back to filename order.
    const idx = io.buckets.json.findIndex(entry => entry.name === 'scan_a_mag.json');
    io.removeFile('json', idx);
    expect(io.buckets.magnitude.find(entry => entry.name === 'scan_a_mag.nii.gz').echoTime).toBeUndefined();
    expect(names(io.buckets.magnitude)).toEqual(['scan_a_mag.nii.gz', 'scan_b_mag.nii.gz']);
    expect(names(io.buckets.phase)).toEqual(['scan_a_phase.nii.gz', 'scan_b_phase.nii.gz']);

    // Manually reorder phase to [scan_b, scan_a], then remove all remaining JSONs: manual order stays intact.
    io.reorderFile('phase', 1, 0);
    while (io.buckets.json.length > 0) {
      io.removeFile('json', 0);
    }
    expect(names(io.buckets.phase)).toEqual(['scan_b_phase.nii.gz', 'scan_a_phase.nii.gz']);
    expect(io.buckets.phase.every(entry => entry.echoTime === undefined)).toBe(true);

    // Adding new files or clearing resets manual-order tracking.
    await io.addFiles([file('scan_c_phase.nii.gz')]);
    expect(names(io.buckets.phase)).toEqual(['scan_a_phase.nii.gz', 'scan_b_phase.nii.gz', 'scan_c_phase.nii.gz']);
  });
});
