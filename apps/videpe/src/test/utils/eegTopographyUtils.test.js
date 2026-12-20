import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseElectrodePositionElc } from '@/loaders/parseElectrodePositionElc';
import { parseElectrodePositionTsv } from '@/loaders/parseElectrodePositionTsv';
import { findDuplicateChannelNames, matchChannelsToPositions } from '@/utils/eegTopographyUtils';

// Minimal valid .elc with 3 fiducials + 2 electrodes
const MINIMAL_ELC = `# ASA electrode file
ReferenceLabel	avg
UnitPosition	mm
NumberPositions=	5
Positions
-86.0 -20.0 -48.0
86.0 -20.0 -48.0
0.0 87.0 -40.0
-29.0 84.0 -7.0
29.0 84.0 -7.0
Labels
LPA
RPA
Nz
Fp1
Fp2
`;

// Minimal valid BIDS-style electrodes.tsv with 3 fiducials + 2 electrodes
const MINIMAL_TSV = `name	x	y	z
LPA	-86.0	-20.0	-48.0
RPA	86.0	-20.0	-48.0
Nz	0.0	87.0	-40.0
Fp1	-29.0	84.0	-7.0
Fp2	29.0	84.0	-7.0
`;

describe('parseElectrodePositionElc', () => {
  it('returns the correct number of electrodes (fiducials excluded)', () => {
    const { electrodes } = parseElectrodePositionElc(MINIMAL_ELC);
    expect(electrodes.length).toBe(2);
  });

  it('parses electrode labels correctly', () => {
    const { electrodes } = parseElectrodePositionElc(MINIMAL_ELC);
    expect(electrodes[0].label).toBe('Fp1');
    expect(electrodes[1].label).toBe('Fp2');
  });

  it('parses electrode xyz coordinates correctly', () => {
    const { electrodes } = parseElectrodePositionElc(MINIMAL_ELC);
    expect(electrodes[0].x).toBeCloseTo(-29.0);
    expect(electrodes[0].y).toBeCloseTo(84.0);
    expect(electrodes[0].z).toBeCloseTo(-7.0);
  });

  it('detects all three standard fiducials', () => {
    const { fiducials } = parseElectrodePositionElc(MINIMAL_ELC);
    expect(fiducials.LPA).toBeDefined();
    expect(fiducials.RPA).toBeDefined();
    expect(fiducials.Nz).toBeDefined();
  });

  it('parses fiducial coordinates correctly', () => {
    const { fiducials } = parseElectrodePositionElc(MINIMAL_ELC);
    expect(fiducials.LPA.x).toBeCloseTo(-86.0);
    expect(fiducials.LPA.y).toBeCloseTo(-20.0);
    expect(fiducials.LPA.z).toBeCloseTo(-48.0);
  });

  it('reports hasFiducials true when all three are present', () => {
    const { hasFiducials } = parseElectrodePositionElc(MINIMAL_ELC);
    expect(hasFiducials).toBe(true);
  });

  it('reports hasFiducials false when fiducials are missing', () => {
    const noFids = MINIMAL_ELC.replace('LPA', 'Fp3').replace('RPA', 'Fp4').replace('Nz', 'Fp5');
    const { hasFiducials } = parseElectrodePositionElc(noFids);
    expect(hasFiducials).toBe(false);
  });

  it('converts cm to mm', () => {
    const cmElc = MINIMAL_ELC.replace('UnitPosition\tmm', 'UnitPosition\tcm');
    const { electrodes } = parseElectrodePositionElc(cmElc);
    expect(electrodes[0].x).toBeCloseTo(-290.0); // -29.0 cm × 10
  });

  it('returns empty arrays for empty input', () => {
    const { electrodes, fiducials, hasFiducials } = parseElectrodePositionElc('');
    expect(electrodes).toEqual([]);
    expect(fiducials).toEqual({});
    expect(hasFiducials).toBe(false);
  });

  it('skips lines with missing or non-numeric coordinates', () => {
    const bad = MINIMAL_ELC.replace('-29.0 84.0 -7.0', 'n/a n/a n/a');
    const { electrodes } = parseElectrodePositionElc(bad);
    expect(electrodes.length).toBe(1); // only Fp2 survives
  });

  // When UnitPosition is absent, the old behavior blindly assumed mm — wrong for a file
  // whose coordinates are actually in meters. Infer from range instead, same heuristic
  // as the tsv parser (see parseElectrodePositionTsv.js's METER_SCALE_RANGE_THRESHOLD).
  it('auto-detects meter-scale coordinates and converts to mm when UnitPosition is not declared', () => {
    const noUnitElc = `# ASA electrode file
ReferenceLabel	avg
NumberPositions=	5
Positions
-0.0860761 -0.0199897 -0.0479860
0.0857939 -0.0200093 -0.0480310
0.0000083 0.0868110 -0.0399830
-0.0294367 0.0839171 -0.0069900
0.0301123 0.0882470 -0.0017130
Labels
LPA
RPA
Nz
Fp1
Fp2
`;
    const { electrodes, fiducials } = parseElectrodePositionElc(noUnitElc);
    expect(electrodes[0].x).toBeCloseTo(-29.4367, 3);
    expect(fiducials.LPA.x).toBeCloseTo(-86.0761, 3);
  });

  it('assumes mm when UnitPosition is not declared and coordinates are already mm-scale', () => {
    const noUnitElc = MINIMAL_ELC.replace('UnitPosition\tmm\n', '');
    const { electrodes } = parseElectrodePositionElc(noUnitElc);
    expect(electrodes[0].x).toBeCloseTo(-29.0);
  });

  it('auto-detects centimeter-scale coordinates and converts to mm when UnitPosition is not declared', () => {
    const noUnitElc = `# ASA electrode file
ReferenceLabel	avg
NumberPositions=	5
Positions
-8.60761 -1.99897 -4.79860
8.57939 -2.00093 -4.80310
0.00083 8.68110 -3.99830
-2.94367 8.39171 -0.69900
3.01123 8.82470 -0.17130
Labels
LPA
RPA
Nz
Fp1
Fp2
`;
    const { electrodes, fiducials } = parseElectrodePositionElc(noUnitElc);
    expect(electrodes[0].x).toBeCloseTo(-29.4367, 3);
    expect(fiducials.LPA.x).toBeCloseTo(-86.0761, 3);
  });
});

// ---------------------------------------------------------------------------
// parseElectrodePositionTsv
// ---------------------------------------------------------------------------

describe('parseElectrodePositionTsv', () => {
  it('returns the correct number of electrodes (fiducials excluded)', () => {
    const { electrodes } = parseElectrodePositionTsv(MINIMAL_TSV);
    expect(electrodes.length).toBe(2);
  });

  it('parses electrode labels correctly', () => {
    const { electrodes } = parseElectrodePositionTsv(MINIMAL_TSV);
    expect(electrodes[0].label).toBe('Fp1');
    expect(electrodes[1].label).toBe('Fp2');
  });

  it('parses electrode xyz coordinates correctly', () => {
    const { electrodes } = parseElectrodePositionTsv(MINIMAL_TSV);
    expect(electrodes[0].x).toBeCloseTo(-29.0);
    expect(electrodes[0].y).toBeCloseTo(84.0);
    expect(electrodes[0].z).toBeCloseTo(-7.0);
  });

  it('detects all three standard fiducials', () => {
    const { fiducials } = parseElectrodePositionTsv(MINIMAL_TSV);
    expect(fiducials.LPA).toBeDefined();
    expect(fiducials.RPA).toBeDefined();
    expect(fiducials.Nz).toBeDefined();
  });

  it('parses fiducial coordinates correctly', () => {
    const { fiducials } = parseElectrodePositionTsv(MINIMAL_TSV);
    expect(fiducials.LPA.x).toBeCloseTo(-86.0);
    expect(fiducials.LPA.y).toBeCloseTo(-20.0);
    expect(fiducials.LPA.z).toBeCloseTo(-48.0);
  });

  it('matches fiducial labels case-insensitively', () => {
    const lower = MINIMAL_TSV.replace('LPA', 'lpa').replace('RPA', 'rpa').replace('Nz', 'nz');
    const { fiducials } = parseElectrodePositionTsv(lower);
    expect(fiducials.LPA).toBeDefined();
    expect(fiducials.RPA).toBeDefined();
    expect(fiducials.Nz).toBeDefined();
  });

  it('reports hasFiducials true when all three are present', () => {
    const { hasFiducials } = parseElectrodePositionTsv(MINIMAL_TSV);
    expect(hasFiducials).toBe(true);
  });

  it('reports hasFiducials false when fiducials are missing', () => {
    const noFids = MINIMAL_TSV.replace('LPA', 'Fp3').replace('RPA', 'Fp4').replace('Nz', 'Fp5');
    const { hasFiducials } = parseElectrodePositionTsv(noFids);
    expect(hasFiducials).toBe(false);
  });

  it('finds columns regardless of header order or extra columns', () => {
    const reordered = `type	z	name	y	x
EEG	-7.0	Fp1	84.0	-29.0`;
    const { electrodes } = parseElectrodePositionTsv(reordered);
    expect(electrodes[0]).toMatchObject({ label: 'Fp1', x: -29.0, y: 84.0, z: -7.0 });
  });

  it('returns empty arrays for empty input', () => {
    const { electrodes, fiducials, hasFiducials } = parseElectrodePositionTsv('');
    expect(electrodes).toEqual([]);
    expect(fiducials).toEqual({});
    expect(hasFiducials).toBe(false);
  });

  it('skips rows with missing or non-numeric coordinates', () => {
    const bad = MINIMAL_TSV.replace('-29.0\t84.0\t-7.0', 'n/a\tn/a\tn/a');
    const { electrodes } = parseElectrodePositionTsv(bad);
    expect(electrodes.length).toBe(1); // only Fp2 survives
  });

  it('ignores a trailing blank line', () => {
    const { electrodes } = parseElectrodePositionTsv(MINIMAL_TSV);
    expect(electrodes.every((el) => el.label)).toBe(true); // no spurious blank-line entry
  });
});

// ---------------------------------------------------------------------------
// matchChannelsToPositions
// ---------------------------------------------------------------------------

const ELECTRODES = [
  { label: 'Fp1', x: -29, y: 84, z: -7 },
  { label: 'Fp2', x: 29, y: 84, z: -7 },
  { label: 'Cz', x: 0, y: 0, z: 88 },
];

describe('findDuplicateChannelNames', () => {
  it('returns empty when every name is unique', () => {
    expect(findDuplicateChannelNames(['1', '2', '3'])).toEqual([]);
  });

  it('reports a name that appears more than once', () => {
    expect(findDuplicateChannelNames(['1', '2', '1'])).toEqual(['1']);
  });

  it('matches using the same normalization as electrode-position matching', () => {
    // "EEG 1-Ref" and "1" normalize to the same name.
    expect(findDuplicateChannelNames(['EEG 1-Ref', '1'])).toEqual(['1']);
  });
  it('does not collapse sEEG-style names that share a leading word before the space', () => {
    // The space here is part of the label (hemisphere + region), not a reference suffix —
    // must not be truncated down to "r" for both.
    expect(findDuplicateChannelNames(['R latOrbG1', 'R Fpole'])).toEqual([]);
  });
  it('does not collapse sEEG-style names that share a leading word before an underscore', () => {
    // Same shape as the space-separated case above, but some recordings use "_" instead
    // of a literal space between the hemisphere/region prefix and the label.
    expect(findDuplicateChannelNames(['R_latOrbG1', 'R_Fpole'])).toEqual([]);
  });

  it('does not report the same duplicate more than once for 3+ occurrences', () => {
    expect(findDuplicateChannelNames(['1', '1', '1'])).toEqual(['1']);
  });

  it('reports multiple distinct duplicates', () => {
    expect(findDuplicateChannelNames(['1', '2', '1', '2', '3'])).toEqual(['1', '2']);
  });
});

describe('matchChannelsToPositions', () => {
  it('matches exact labels (case-insensitive)', () => {
    const { matched } = matchChannelsToPositions(['fp1', 'FP2', 'CZ'], ELECTRODES);
    expect(matched).toHaveLength(3);
  });

  it('strips "EEG " prefix before matching', () => {
    const { matched } = matchChannelsToPositions(['EEG Fp1'], ELECTRODES);
    expect(matched).toHaveLength(1);
    expect(matched[0].pos.label).toBe('Fp1');
  });

  it('strips "-Ref" suffix before matching', () => {
    const { matched } = matchChannelsToPositions(['Fp1-Ref', 'Fp2-Ref'], ELECTRODES);
    expect(matched).toHaveLength(2);
  });

  it('strips "-A1" style suffix before matching', () => {
    const { matched } = matchChannelsToPositions(['Cz-A1'], ELECTRODES);
    expect(matched).toHaveLength(1);
  });

  it('preserves channelIdx from the input array', () => {
    const { matched } = matchChannelsToPositions(['noise', 'Cz', 'Fp2'], ELECTRODES);
    const czMatch = matched.find((m) => m.name === 'Cz');
    expect(czMatch.channelIdx).toBe(1);
  });

  it('puts unmatched channel names in unmatchedNames', () => {
    const { unmatchedNames } = matchChannelsToPositions(['1', '3', 'Fp1'], ELECTRODES);
    expect(unmatchedNames).toContain('1');
    expect(unmatchedNames).toContain('3');
    expect(unmatchedNames).not.toContain('Fp1');
  });

  it('returns empty matched array when no channels match', () => {
    const { matched } = matchChannelsToPositions(['1', '2', '3'], ELECTRODES);
    expect(matched).toHaveLength(0);
  });

  it('matched entries carry the original channel name', () => {
    const { matched } = matchChannelsToPositions(['EEG Fp1'], ELECTRODES);
    expect(matched[0].name).toBe('EEG Fp1');
  });
});

// ---------------------------------------------------------------------------
// buildElectrodeMesh / gaussianRBF / nearestNeighbour / inverseDistanceWeighting / interpolateMeshVoltages
// ---------------------------------------------------------------------------

import {
  buildElectrodeMesh,
  gaussianRBF,
  nearestNeighbour,
  inverseDistanceWeighting,
  interpolateMeshVoltages,
} from '@/utils/eegTopographyUtils';

// 8 corners of a cube — guaranteed non-coplanar, convex hull gives 12 triangles
const CUBE_ELECTRODES = [
  { label: 'A', x: 1, y: 1, z: 1 },
  { label: 'B', x: -1, y: 1, z: 1 },
  { label: 'C', x: 1, y: -1, z: 1 },
  { label: 'D', x: -1, y: -1, z: 1 },
  { label: 'E', x: 1, y: 1, z: -1 },
  { label: 'F', x: -1, y: 1, z: -1 },
  { label: 'G', x: 1, y: -1, z: -1 },
  { label: 'H', x: -1, y: -1, z: -1 },
];

describe('buildElectrodeMesh', () => {
  it('returns a Float32Array with 3 floats per electrode', () => {
    const { vertices } = buildElectrodeMesh(CUBE_ELECTRODES);
    expect(vertices).toBeInstanceOf(Float32Array);
    expect(vertices.length).toBe(CUBE_ELECTRODES.length * 3);
  });

  it('returns a Uint32Array for indices with length divisible by 3', () => {
    const { indices } = buildElectrodeMesh(CUBE_ELECTRODES);
    expect(indices).toBeInstanceOf(Uint32Array);
    expect(indices.length % 3).toBe(0);
  });

  it('all face indices are within the valid vertex range', () => {
    const { indices } = buildElectrodeMesh(CUBE_ELECTRODES);
    for (const idx of indices) {
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(CUBE_ELECTRODES.length);
    }
  });

  it('vertex coordinates match the input electrode positions', () => {
    const { vertices } = buildElectrodeMesh(CUBE_ELECTRODES);
    expect(Array.from(vertices)).toEqual(CUBE_ELECTRODES.flatMap(({ x, y, z }) => [x, y, z]));
  });

  it('triangulates electrode positions projected onto the estimated sphere', () => {
    const electrodes = [
      { label: 'A', x: 0, y: 0, z: 0 },
      { label: 'B', x: 4, y: 0, z: 0 },
      { label: 'C', x: 0, y: 4, z: 0 },
      { label: 'D', x: 0, y: 0, z: 4 },
      { label: 'E', x: 1, y: 0.6, z: 0.7 },
    ];

    const { indices } = buildElectrodeMesh(electrodes);
    expect(new Set(indices).size).toBe(electrodes.length);
  });

  it('requires at least four electrodes', () => {
    expect(() => buildElectrodeMesh(CUBE_ELECTRODES.slice(0, 3))).toThrow(
      'At least four electrodes are required.'
    );
  });

  it('rejects electrodes that all lie in one plane, like a flat layout', () => {
    const flat = CUBE_ELECTRODES.map((electrode) => ({ ...electrode, z: 0 }));
    expect(() => buildElectrodeMesh(flat)).toThrow('All electrodes lie in one plane.');
  });

  it('rejects electrodes with no spatial extent', () => {
    const electrodes = Array.from({ length: 4 }, (_, i) => ({
      label: `E${i}`,
      x: 1,
      y: 1,
      z: 1,
    }));

    expect(() => buildElectrodeMesh(electrodes)).toThrow(
      'Electrode coordinates have near-zero spatial extent.'
    );
  });

  it('rejects an electrode at the estimated sphere centre', () => {
    // The cube is symmetric around the origin, so adding an electrode there keeps the
    // centroid at the origin — that electrode has no direction to project along
    const electrodes = [...CUBE_ELECTRODES, { label: 'O', x: 0, y: 0, z: 0 }];

    expect(() => buildElectrodeMesh(electrodes)).toThrow(
      'An electrode lies at the estimated sphere centre.'
    );
  });

  describe('missing-electrode warning', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('does not warn when every electrode is part of the mesh', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      buildElectrodeMesh(CUBE_ELECTRODES);
      expect(warn).not.toHaveBeenCalled();
    });

    it('warns with the labels of electrodes left out of the mesh', () => {
      // A2 sits exactly on A, so both project to the same point on the sphere
      // and the hull can only use one of them
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      buildElectrodeMesh([...CUBE_ELECTRODES, { label: 'A2', x: 1, y: 1, z: 1 }]);

      expect(warn).toHaveBeenCalledTimes(1);
      const [message, missingLabels] = warn.mock.calls[0];
      expect(message).toContain('1 electrode(s) not part of the mesh');
      expect(missingLabels).toHaveLength(1);
      expect(['A', 'A2']).toContain(missingLabels[0]);
    });
  });
});

describe('gaussianRBF', () => {
  it('returns the electrode voltage when query point coincides with it', () => {
    const val = gaussianRBF([10, 0, 0], [[10, 0, 0]], [5.0], 30);
    expect(val).toBeCloseTo(5.0);
  });

  it('returns the average for two equidistant electrodes', () => {
    const val = gaussianRBF(
      [0, 0, 0],
      [
        [-1, 0, 0],
        [1, 0, 0],
      ],
      [2, 4],
      30
    );
    expect(val).toBeCloseTo(3.0);
  });

  it('nearby electrode dominates over a far one', () => {
    // close electrode has voltage +10, far electrode has voltage -10
    const val = gaussianRBF(
      [0, 0, 0],
      [
        [1, 0, 0],
        [200, 0, 0],
      ],
      [10, -10],
      30
    );
    expect(val).toBeGreaterThan(0);
  });

  it('returns 0 for an empty electrode list', () => {
    const val = gaussianRBF([0, 0, 0], [], [], 30);
    expect(val).toBe(0);
  });
});

describe('nearestNeighbour', () => {
  it('returns the voltage of the closest electrode', () => {
    // the closest one sits in the middle of the list, so neither first nor last wins by accident
    const val = nearestNeighbour(
      [0, 0, 0],
      [
        [5, 0, 0],
        [0, 1, 0],
        [0, 0, -3],
      ],
      [10, 20, 30]
    );
    expect(val).toBe(20);
  });

  it('returns the electrode voltage when the query coincides with it', () => {
    const val = nearestNeighbour(
      [10, 0, 0],
      [
        [20, 0, 0],
        [10, 0, 0],
      ],
      [-5, 5]
    );
    expect(val).toBe(5);
  });

  it('returns NaN for an empty electrode list', () => {
    expect(nearestNeighbour([0, 0, 0], [], [])).toBeNaN();
  });
});

describe('inverseDistanceWeighting', () => {
  it('returns the electrode voltage when the query coincides with it', () => {
    const val = inverseDistanceWeighting(
      [10, 0, 0],
      [
        [10, 0, 0],
        [20, 0, 0],
      ],
      [5, -5]
    );
    expect(val).toBe(5);
  });

  it('weights the nearest electrodes by inverse squared distance', () => {
    const val = inverseDistanceWeighting(
      [0, 0, 0],
      [
        [1, 0, 0],
        [2, 0, 0],
      ],
      [10, 0]
    );
    expect(val).toBeCloseTo(8);
  });

  it('uses only the requested number of nearest electrodes', () => {
    const val = inverseDistanceWeighting(
      [0, 0, 0],
      [
        [1, 0, 0],
        [2, 0, 0],
        [3, 0, 0],
      ],
      [10, 0, -100],
      2
    );
    expect(val).toBeCloseTo(8);
  });
});

describe('interpolateMeshVoltages', () => {
  it('returns a Float32Array with one value per electrode', () => {
    const matched = [{ pos: CUBE_ELECTRODES[0] }];
    const out = interpolateMeshVoltages(CUBE_ELECTRODES, matched, [1.0]);
    expect(out).toBeInstanceOf(Float32Array);
    expect(out.length).toBe(CUBE_ELECTRODES.length);
  });

  it('vertex at a matched electrode position gets exactly that voltage', () => {
    const matched = [{ pos: CUBE_ELECTRODES[0] }];
    const out = interpolateMeshVoltages(CUBE_ELECTRODES, matched, [10]);
    expect(out[0]).toBe(10);
  });

  it('interpolates unmatched vertices using inverse-distance weighting', () => {
    const electrodes = [
      { label: 'A', x: 1, y: 0, z: 0 },
      { label: 'B', x: 2, y: 0, z: 0 },
      { label: 'C', x: 0, y: 0, z: 0 },
    ];
    const matched = [{ pos: electrodes[0] }, { pos: electrodes[1] }];

    const out = interpolateMeshVoltages(electrodes, matched, [10, 0]);

    expect(out[2]).toBeCloseTo(8);
  });

  describe('method argument', () => {
    // A and B are matched (10 and 0); C is unmatched, 1 mm from A and 2 mm from B.
    // Each method gives C a different value, so the tests prove which one was picked.
    const LINE_ELECTRODES = [
      { label: 'A', x: 1, y: 0, z: 0 },
      { label: 'B', x: 2, y: 0, z: 0 },
      { label: 'C', x: 0, y: 0, z: 0 },
    ];
    const LINE_MATCHED = [{ pos: LINE_ELECTRODES[0] }, { pos: LINE_ELECTRODES[1] }];
    const LINE_VOLTAGES = [10, 0];

    it('uses inverse-distance weighting for method "idw"', () => {
      // p = 2 (set in interpolateMeshVoltages) → weights 1 and 1/4 → (10 * 1) / 1.25
      const out = interpolateMeshVoltages(LINE_ELECTRODES, LINE_MATCHED, LINE_VOLTAGES, 'idw');
      expect(out[2]).toBeCloseTo(8);
    });

    it('uses Gaussian RBF for method "rbf"', () => {
      const out = interpolateMeshVoltages(LINE_ELECTRODES, LINE_MATCHED, LINE_VOLTAGES, 'rbf');
      // squared distances 1 and 4, sigma 30 (set in interpolateMeshVoltages) → 2σ² = 1800
      const wA = Math.exp(-1 / 1800);
      const wB = Math.exp(-4 / 1800);
      expect(out[2]).toBeCloseTo((10 * wA) / (wA + wB));
    });

    it('copies the nearest matched voltage for method "nearest"', () => {
      const out = interpolateMeshVoltages(LINE_ELECTRODES, LINE_MATCHED, LINE_VOLTAGES, 'nearest');
      expect(out[2]).toBe(10);
    });

    it('keeps matched vertices exact regardless of method', () => {
      for (const method of ['idw', 'rbf', 'nearest']) {
        const out = interpolateMeshVoltages(LINE_ELECTRODES, LINE_MATCHED, LINE_VOLTAGES, method);
        expect(out[0]).toBe(10);
        expect(out[1]).toBe(0);
      }
    });

    it('throws for an unknown method', () => {
      expect(() =>
        interpolateMeshVoltages(LINE_ELECTRODES, LINE_MATCHED, LINE_VOLTAGES, 'kriging')
      ).toThrow('Unknown interpolation method: kriging');
    });
  });

  it('keeps matched electrode voltages exact when a nearby matched electrode differs', () => {
    // A and B are opposite corners of a 2-unit cube edge, so both sample voltages
    // must pass through without interpolation.
    const matched = [{ pos: CUBE_ELECTRODES[0] }, { pos: CUBE_ELECTRODES[1] }]; // A, B
    const out = interpolateMeshVoltages(CUBE_ELECTRODES, matched, [100, 0]);
    expect(out[0]).toBe(100);
    expect(out[1]).toBe(0);
  });

  it('returns NaN for unmatched vertices when there are no samples to interpolate', () => {
    const out = interpolateMeshVoltages(CUBE_ELECTRODES, [], []);
    expect(Array.from(out).every(Number.isNaN)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// buildElectrodeMarkers
// ---------------------------------------------------------------------------

import { buildElectrodeMarkers } from '@/utils/eegTopographyUtils';

describe('buildElectrodeMarkers', () => {
  it('returns one marker per template electrode', () => {
    const matched = [{ pos: ELECTRODES[0] }];
    const markers = buildElectrodeMarkers(ELECTRODES, matched, [5]);
    expect(markers).toHaveLength(ELECTRODES.length);
  });

  it('carries the label and position through from the template', () => {
    const markers = buildElectrodeMarkers(ELECTRODES, [], []);
    expect(markers[0]).toMatchObject({ label: 'Fp1', x: -29, y: 84, z: -7 });
  });

  it('flags matched electrodes as isMatched with their real voltage', () => {
    const matched = [{ pos: ELECTRODES[1] }]; // Fp2
    const markers = buildElectrodeMarkers(ELECTRODES, matched, [7.5]);
    const fp2 = markers.find((m) => m.label === 'Fp2');
    expect(fp2.isMatched).toBe(true);
    expect(fp2.value).toBeCloseTo(7.5);
  });

  it('flags unmatched electrodes as isMatched: false with value 0', () => {
    const matched = [{ pos: ELECTRODES[1] }]; // Fp2 only
    const markers = buildElectrodeMarkers(ELECTRODES, matched, [7.5]);
    const fp1 = markers.find((m) => m.label === 'Fp1');
    expect(fp1.isMatched).toBe(false);
    expect(fp1.value).toBe(0);
  });

  it('returns all unmatched when no channels are matched', () => {
    const markers = buildElectrodeMarkers(ELECTRODES, [], []);
    expect(markers.every((m) => m.isMatched === false)).toBe(true);
  });

  it('preserves voltage sign for matched electrodes', () => {
    const matched = [{ pos: ELECTRODES[2] }]; // Cz
    const markers = buildElectrodeMarkers(ELECTRODES, matched, [-12.3]);
    const cz = markers.find((m) => m.label === 'Cz');
    expect(cz.value).toBeCloseTo(-12.3);
  });
});

// ---------------------------------------------------------------------------
// buildElectrodeMatrix / buildIntracranialConnectome / buildElectrodeLayer
// ---------------------------------------------------------------------------

import {
  buildElectrodeMatrix,
  buildIntracranialConnectome,
  buildSurfaceEegConnectome,
  buildElectrodeLayer,
  applyElectrodeDisplayMode,
  splitChannelsByType,
  chunkContactsIntoLines,
  chunkArrayIntoLines,
  MATRIX_LINE_WIDTH,
} from '@/utils/eegTopographyUtils';
import { ELECTRODE_LAYER_URL } from '@/utils/NiiViewer.utils';

describe('buildElectrodeMatrix', () => {
  it('groups channels by electrode group, sorted by number-within-group ascending', () => {
    const channelNames = ['B2', 'B1', "B'1", 'T1'];
    const { groups } = buildElectrodeMatrix(channelNames, [0, 0, 0, 0]);
    const b = groups.find((g) => g.group === 'B');
    expect(b.contacts.map((c) => c.numberInGroup)).toEqual([1, 2]);
  });

  it('separates groups, including primed groups, from their base letter', () => {
    const channelNames = ['B1', "B'1", 'T1'];
    const { groups } = buildElectrodeMatrix(channelNames, [0, 0, 0]);
    expect(groups.map((g) => g.group).sort()).toEqual(['B', "B'", 'T']);
  });

  it('attaches the voltage and channelIdx for each contact', () => {
    const channelNames = ['B1', 'B2'];
    const { groups } = buildElectrodeMatrix(channelNames, [5, -3]);
    const b = groups.find((g) => g.group === 'B');
    expect(b.contacts).toEqual([
      { numberInGroup: 1, channelIdx: 0, voltage: 5 },
      { numberInGroup: 2, channelIdx: 1, voltage: -3 },
    ]);
  });

  it('displays the group exactly as it appears in the channel names, not lowercased', () => {
    const channelNames = ['E1', 'E2'];
    const { groups } = buildElectrodeMatrix(channelNames, [0, 0]);
    expect(groups.map((g) => g.group)).toEqual(['E']);
  });

  it('groups channels case-insensitively even when casing is inconsistent, using the first-seen casing to display', () => {
    const channelNames = ['E1', 'e2'];
    const { groups } = buildElectrodeMatrix(channelNames, [0, 0]);
    expect(groups).toHaveLength(1);
    expect(groups[0].group).toBe('E');
    expect(groups[0].contacts.map((c) => c.numberInGroup)).toEqual([1, 2]);
  });

  it('puts channels that do not fit the group+number pattern into ungrouped, not a row', () => {
    const channelNames = ['B1', 'ECG', 'Status'];
    const { groups, ungrouped } = buildElectrodeMatrix(channelNames, [0, 5, -2]);
    expect(groups).toHaveLength(1);
    expect(ungrouped).toEqual([
      { channelIdx: 1, name: 'ECG', voltage: 5 },
      { channelIdx: 2, name: 'Status', voltage: -2 },
    ]);
  });

  it('puts a genuine digit-less electrode (e.g. "Cz") into ungrouped too, same as a non-electrode channel', () => {
    const channelNames = ['Fp1', 'Cz'];
    const { groups, ungrouped } = buildElectrodeMatrix(channelNames, [1, 2]);
    expect(groups.map((g) => g.group)).toEqual(['Fp']);
    expect(ungrouped).toEqual([{ channelIdx: 1, name: 'Cz', voltage: 2 }]);
  });

  it('returns no groups and no ungrouped entries for an empty channel list', () => {
    const { groups, ungrouped } = buildElectrodeMatrix([], []);
    expect(groups).toHaveLength(0);
    expect(ungrouped).toHaveLength(0);
  });
});

describe('splitChannelsByType', () => {
  it('buckets channels by their channelSettings type, keeping names/voltages aligned', () => {
    const { eeg, seeg, other } = splitChannelsByType(
      ['Fp1', 'B1', 'ECG'],
      [1, 2, 3],
      ['eeg', 'seeg', 'other']
    );
    expect(eeg).toEqual({ names: ['Fp1'], voltages: [1] });
    expect(seeg).toEqual({ names: ['B1'], voltages: [2] });
    expect(other).toEqual({ names: ['ECG'], voltages: [3] });
  });

  it('buckets an undefined or unrecognized type as other', () => {
    const { eeg, seeg, other } = splitChannelsByType(['A1', 'A2'], [1, 2], [undefined, 'bogus']);
    expect(eeg.names).toEqual([]);
    expect(seeg.names).toEqual([]);
    expect(other.names).toEqual(['A1', 'A2']);
  });

  it('defaults a missing voltage to 0', () => {
    const { eeg } = splitChannelsByType(['Fp1'], [], ['eeg']);
    expect(eeg.voltages).toEqual([0]);
  });
});

describe('chunkContactsIntoLines', () => {
  const contactsUpTo = (n) =>
    Array.from({ length: n }, (_, i) => ({ numberInGroup: i + 1, channelIdx: i, voltage: 0 }));

  it('returns a single line when the max number fits within the line width', () => {
    const lines = chunkContactsIntoLines(contactsUpTo(5), 5, MATRIX_LINE_WIDTH);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ start: 1, end: 5 });
    expect(lines[0].contacts).toHaveLength(5);
  });

  it('wraps into multiple lines once the max number exceeds the line width', () => {
    const lines = chunkContactsIntoLines(contactsUpTo(20), 20, 16);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ start: 1, end: 16 });
    expect(lines[1]).toMatchObject({ start: 17, end: 20 }); // trimmed to the true max, not padded to 32
    expect(lines[0].contacts.map((c) => c.numberInGroup)).toEqual(
      Array.from({ length: 16 }, (_, i) => i + 1)
    );
    expect(lines[1].contacts.map((c) => c.numberInGroup)).toEqual([17, 18, 19, 20]);
  });

  it('shares the same window boundaries for a group smaller than the section-wide max, producing gap lines', () => {
    // A group with 4 contacts in a section whose widest group has 20: still gets 2 lines
    // (matching every other group's line count), with the second line entirely empty.
    const lines = chunkContactsIntoLines(contactsUpTo(4), 20, 16);
    expect(lines).toHaveLength(2);
    expect(lines[1].contacts).toHaveLength(0);
  });

  it('leaves gaps in a line for missing numbers instead of collapsing them', () => {
    const contacts = [
      { numberInGroup: 1, channelIdx: 0, voltage: 0 },
      { numberInGroup: 3, channelIdx: 1, voltage: 0 }, // number 2 missing
    ];
    const lines = chunkContactsIntoLines(contacts, 3, 16);
    expect(lines).toHaveLength(1);
    expect(lines[0].contacts.map((c) => c.numberInGroup)).toEqual([1, 3]);
  });
});

describe('chunkArrayIntoLines', () => {
  it('returns a single line when the array fits within the line width', () => {
    const lines = chunkArrayIntoLines(['a', 'b', 'c'], 16);
    expect(lines).toEqual([['a', 'b', 'c']]);
  });

  it('wraps into multiple lines once the array exceeds the line width, in order', () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    const lines = chunkArrayIntoLines(items, 16);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual(Array.from({ length: 16 }, (_, i) => i));
    expect(lines[1]).toEqual([16, 17, 18, 19]);
  });

  it('returns an empty array for an empty input', () => {
    expect(chunkArrayIntoLines([], 16)).toEqual([]);
  });
});

describe('buildIntracranialConnectome', () => {
  const POS = (i) => ({ label: `c${i}`, x: i, y: i, z: i });
  const matchedFor = (names) =>
    names.map((name, channelIdx) => ({ channelIdx, name, pos: POS(channelIdx) }));

  it('returns one node per matched contact, carrying position and voltage', () => {
    const matched = matchedFor(['B1', 'B2']);
    const { nodes } = buildIntracranialConnectome(matched, [5, -3]);
    expect(nodes).toHaveLength(2);
    expect(nodes[0]).toMatchObject({ name: 'B1', x: 0, y: 0, z: 0, colorValue: 5 });
    expect(nodes[1]).toMatchObject({ name: 'B2', x: 1, y: 1, z: 1, colorValue: -3 });
  });

  it('connects consecutive contacts within the same group', () => {
    const matched = matchedFor(['B1', 'B2', 'B3']);
    const { edges } = buildIntracranialConnectome(matched, [0, 0, 0]);
    expect(edges).toEqual([
      { first: 0, second: 1, colorValue: 1 },
      { first: 1, second: 2, colorValue: 1 },
    ]);
  });

  it('skips gaps instead of connecting across a missing contact number', () => {
    const matched = matchedFor(['B1', 'B2', 'B4']); // B3 missing
    const { edges } = buildIntracranialConnectome(matched, [0, 0, 0]);
    expect(edges).toHaveLength(2);
    expect(edges.map((e) => [e.first, e.second])).toEqual([
      [0, 1], // B1-B2
      [1, 2], // B2-B4 (the surviving next contact after the gap)
    ]);
  });

  it('never connects contacts from different groups', () => {
    const matched = matchedFor(['B1', 'T1']);
    const { edges } = buildIntracranialConnectome(matched, [0, 0]);
    expect(edges).toHaveLength(0);
  });

  it('produces no edges for a single-contact group', () => {
    const matched = matchedFor(['B1']);
    const { edges } = buildIntracranialConnectome(matched, [0]);
    expect(edges).toHaveLength(0);
  });

  it('sets edge colorValue to a fixed value regardless of endpoint voltages', () => {
    const matched = matchedFor(['B1', 'B2']);
    const { edges } = buildIntracranialConnectome(matched, [10, -4]);
    expect(edges[0].colorValue).toBe(1);
  });

  it('carries metrics through from the matched position entry onto the node', () => {
    const matched = [
      {
        channelIdx: 0,
        name: 'B1',
        pos: { label: 'B1', x: 0, y: 0, z: 0, metrics: { spike_count: 12 } },
      },
      { channelIdx: 1, name: 'B2', pos: { label: 'B2', x: 1, y: 1, z: 1 } }, // no metrics column
    ];
    const { nodes } = buildIntracranialConnectome(matched, [0, 0]);
    expect(nodes[0].metrics).toEqual({ spike_count: 12 });
    expect(nodes[1].metrics).toEqual({}); // defaults to an empty object, not undefined
  });
});

describe('buildSurfaceEegConnectome', () => {
  const matchedFor = (names) =>
    names.map((name, channelIdx) => ({
      channelIdx,
      name,
      pos: { label: `c${channelIdx}`, x: channelIdx, y: channelIdx, z: channelIdx },
    }));

  it('returns one node per matched contact, carrying position and voltage', () => {
    const matched = matchedFor(['Fp1', 'Fp2']);
    const { nodes } = buildSurfaceEegConnectome(matched, [5, -3]);
    expect(nodes).toHaveLength(2);
    expect(nodes[0]).toMatchObject({ name: 'Fp1', x: 0, y: 0, z: 0, colorValue: 5, sizeValue: 1 });
    expect(nodes[1]).toMatchObject({ name: 'Fp2', x: 1, y: 1, z: 1, colorValue: -3, sizeValue: 1 });
  });

  it('never produces edges', () => {
    const matched = matchedFor(['Fp1', 'Fp2']);
    const { edges } = buildSurfaceEegConnectome(matched, [0, 0]);
    expect(edges).toEqual([]);
  });

  it('carries metrics through from the matched position entry onto the node', () => {
    const matched = [
      {
        channelIdx: 0,
        name: 'Fp1',
        pos: { label: 'Fp1', x: 0, y: 0, z: 0, metrics: { spike_count: 7 } },
      },
    ];
    const { nodes } = buildSurfaceEegConnectome(matched, [0]);
    expect(nodes[0].metrics).toEqual({ spike_count: 7 });
  });
});

describe('buildElectrodeLayer', () => {
  // Each matched entry now carries its own `type` (set by EegViewer from channelSettings) —
  // buildElectrodeLayer splits on that instead of a single whole-recording isIntracranial flag.
  const seegMatched = [
    { channelIdx: 0, name: 'B1', pos: { label: 'B1', x: 0, y: 0, z: 0 }, type: 'seeg' },
    { channelIdx: 1, name: 'B2', pos: { label: 'B2', x: 1, y: 1, z: 1 }, type: 'seeg' },
  ];
  const eegMatched = [
    { channelIdx: 0, name: 'Fp1', pos: { label: 'Fp1', x: 0, y: 0, z: 0 }, type: 'eeg' },
    { channelIdx: 1, name: 'Fp2', pos: { label: 'Fp2', x: 1, y: 1, z: 1 }, type: 'eeg' },
  ];

  it('returns null when there are no matched (positioned) channels yet', () => {
    expect(buildElectrodeLayer({ matched: [], voltages: [] })).toBeNull();
  });

  it('returns a well-formed intracranial connectome (nodes+edges) volume entry when every matched channel is seeg', () => {
    const volume = buildElectrodeLayer({ matched: seegMatched, voltages: [10, -4] });
    expect(volume).toMatchObject({
      url: ELECTRODE_LAYER_URL,
      kind: 'connectome',
      subtype: 'Intracranial EEG',
    });
    expect(volume.nodes).toHaveLength(2);
    expect(volume.edges).toHaveLength(1);
  });

  it('returns a well-formed surfaceEEG connectome (only nodes) volume entry when every matched channel is eeg', () => {
    const volume = buildElectrodeLayer({ matched: eegMatched, voltages: [10, -4] });
    expect(volume).toMatchObject({
      url: ELECTRODE_LAYER_URL,
      kind: 'connectome',
      subtype: 'Surface EEG',
    });
    expect(volume.nodes).toHaveLength(2);
    expect(volume.edges).toHaveLength(0);
  });

  it('splits a mixed seeg/eeg matched set into shaft-connected nodes and plain nodes, seeg first', () => {
    const matched = [...seegMatched, ...eegMatched];
    const volume = buildElectrodeLayer({ matched, voltages: [10, -4, 5, -5] });
    expect(volume.subtype).toBe('Intracranial & Surface EEG');
    expect(volume.nodes).toHaveLength(4);
    // seeg nodes occupy indices 0-1, so the one shaft edge between them stays valid.
    expect(volume.nodes.map((n) => n.name)).toEqual(['B1', 'B2', 'Fp1', 'Fp2']);
    expect(volume.edges).toEqual([{ first: 0, second: 1, colorValue: 1 }]);
  });

  it('drops a matched channel whose type is neither seeg nor eeg (e.g. "other")', () => {
    const matched = [...seegMatched, { ...eegMatched[0], type: 'other' }];
    const volume = buildElectrodeLayer({ matched, voltages: [10, -4, 5] });
    expect(volume.nodes).toHaveLength(2);
    expect(volume.nodes.map((n) => n.name)).toEqual(['B1', 'B2']);
  });

  it('sets calMax to the maximum absolute voltage across the full matched set', () => {
    const volume = buildElectrodeLayer({ matched: seegMatched, voltages: [10, -25] });
    expect(volume.calMax).toBe(25);
  });

  it('collects the sorted union of metric names across seeg and eeg nodes into availableMetrics', () => {
    const matched = [
      {
        channelIdx: 0,
        name: 'B1',
        pos: { label: 'B1', x: 0, y: 0, z: 0, metrics: { spike_count: 5, hfo_rate: 1 } },
        type: 'seeg',
      },
      {
        channelIdx: 1,
        name: 'Fp1',
        pos: { label: 'Fp1', x: 1, y: 1, z: 1, metrics: { spike_count: 3 } },
        type: 'eeg',
      },
    ];
    const volume = buildElectrodeLayer({ matched, voltages: [10, -4] });
    expect(volume.availableMetrics).toEqual(['hfo_rate', 'spike_count']); // sorted, de-duplicated
  });

  it('returns an empty availableMetrics/metricMax when no electrode carries any metric', () => {
    const volume = buildElectrodeLayer({ matched: seegMatched, voltages: [10, -4] });
    expect(volume.availableMetrics).toEqual([]);
    expect(volume.metricMax).toEqual({});
  });

  it('computes metricMax as the absolute-value maximum across nodes, treating a missing value as 0', () => {
    const matched = [
      {
        channelIdx: 0,
        name: 'B1',
        pos: { label: 'B1', x: 0, y: 0, z: 0, metrics: { spike_count: -8 } },
        type: 'seeg',
      },
      {
        channelIdx: 1,
        name: 'B2',
        pos: { label: 'B2', x: 1, y: 1, z: 1, metrics: {} },
        type: 'seeg',
      }, // no spike_count for this contact
    ];
    const volume = buildElectrodeLayer({ matched, voltages: [0, 0] });
    expect(volume.metricMax).toEqual({ spike_count: 8 }); // abs(-8), not dragged down by the missing 0
  });

  it('floors metricMax at 1e-6 to avoid division by zero downstream, same as calMax', () => {
    const matched = [
      {
        channelIdx: 0,
        name: 'B1',
        pos: { label: 'B1', x: 0, y: 0, z: 0, metrics: { spike_count: 0 } },
        type: 'seeg',
      },
    ];
    const volume = buildElectrodeLayer({ matched, voltages: [0] });
    expect(volume.metricMax.spike_count).toBe(1e-6);
  });

  it('sets hasVoltageSnapshot true when voltages is non-empty, false when empty', () => {
    expect(
      buildElectrodeLayer({ matched: seegMatched, voltages: [10, -4] }).hasVoltageSnapshot
    ).toBe(true);
    expect(buildElectrodeLayer({ matched: seegMatched, voltages: [] }).hasVoltageSnapshot).toBe(
      false
    );
  });
});

describe('applyElectrodeDisplayMode', () => {
  const nodes = [
    {
      name: 'B1',
      x: 0,
      y: 0,
      z: 0,
      colorValue: 5,
      sizeValue: 1,
      metrics: { spike_count: 8, hfo_rate: 2 },
    },
    { name: 'B2', x: 1, y: 1, z: 1, colorValue: -3, sizeValue: 1, metrics: { spike_count: 4 } }, // no hfo_rate
  ];
  const metricMax = { spike_count: 8, hfo_rate: 2 };

  it('keeps colorValue as the original voltage and sizes it relative to the snapshot\'s max |voltage| for "voltage" mode', () => {
    const result = applyElectrodeDisplayMode(nodes, 'voltage', metricMax);
    expect(result[0]).toMatchObject({ colorValue: 5, sizeValue: 1 }); // |5|/5
    expect(result[1]).toMatchObject({ colorValue: -3, sizeValue: 0.6 }); // |-3|/5
  });

  it('normalises voltage sizeValue by magnitude, so the most negative node still gets the largest size', () => {
    const negativeHeavy = [
      { name: 'A', x: 0, y: 0, z: 0, colorValue: -10, sizeValue: 1, metrics: {} },
      { name: 'B', x: 0, y: 0, z: 0, colorValue: 5, sizeValue: 1, metrics: {} },
    ];
    const result = applyElectrodeDisplayMode(negativeHeavy, 'voltage', metricMax);
    expect(result[0]).toMatchObject({ colorValue: -10, sizeValue: 1 }); // |-10|/10
    expect(result[1]).toMatchObject({ colorValue: 5, sizeValue: 0.5 }); // |5|/10
  });

  it('sets sizeValue to 0 for all nodes in "voltage" mode when every voltage is 0, instead of dividing by 0', () => {
    const allZero = [{ name: 'A', x: 0, y: 0, z: 0, colorValue: 0, sizeValue: 1, metrics: {} }];
    const result = applyElectrodeDisplayMode(allZero, 'voltage', metricMax);
    expect(result[0]).toMatchObject({ colorValue: 0, sizeValue: 0 });
  });

  it('handles an empty nodes array for "voltage" mode without throwing', () => {
    expect(applyElectrodeDisplayMode([], 'voltage', metricMax)).toEqual([]);
  });

  it('resets colorValue to 0 and sizeValue to 1 for "none" mode', () => {
    const result = applyElectrodeDisplayMode(nodes, 'none', metricMax);
    expect(result[0]).toMatchObject({ colorValue: 0, sizeValue: 1 });
    expect(result[1]).toMatchObject({ colorValue: 0, sizeValue: 1 });
  });

  it('does not mutate the input nodes', () => {
    applyElectrodeDisplayMode(nodes, 'none', metricMax);
    applyElectrodeDisplayMode(nodes, 'spike_count', metricMax);
    applyElectrodeDisplayMode(nodes, 'voltage', metricMax);
    expect(nodes[0]).toMatchObject({ colorValue: 5, sizeValue: 1 }); // still voltage-coded
  });

  it('preserves position and name fields alongside the recomputed colorValue/sizeValue', () => {
    const result = applyElectrodeDisplayMode(nodes, 'none', metricMax);
    expect(result[0]).toMatchObject({ name: 'B1', x: 0, y: 0, z: 0 });
  });

  it('sets colorValue to the raw metric value and sizeValue normalised 0-1 by metricMax for a metric mode', () => {
    const result = applyElectrodeDisplayMode(nodes, 'spike_count', metricMax);
    expect(result[0]).toMatchObject({ colorValue: 8, sizeValue: 1 }); // 8/8
    expect(result[1]).toMatchObject({ colorValue: 4, sizeValue: 0.5 }); // 4/8
  });

  it('defaults a node missing the selected metric to colorValue 0, sizeValue 0, not an error', () => {
    const result = applyElectrodeDisplayMode(nodes, 'hfo_rate', metricMax);
    expect(result[1]).toMatchObject({ colorValue: 0, sizeValue: 0 }); // B2 has no hfo_rate
  });

  it('degrades gracefully for a mode name matching no known metric, instead of throwing', () => {
    const result = applyElectrodeDisplayMode(nodes, 'unknown_mode', metricMax);
    expect(result[0]).toMatchObject({ colorValue: 0, sizeValue: 0 });
  });
});
