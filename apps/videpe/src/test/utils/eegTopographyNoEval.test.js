import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildElectrodeMesh } from '@/utils/eegTopographyUtils';

// Shanoir serves VIDEPE with a CSP without 'unsafe-eval' (docker/nginx.conf), so
// the mesh must be built without `new Function`. Kept in its own file because
// incremental-convex-hull caches its orient function per dimension: any earlier
// mesh build in the same file would skip the code path under test.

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

describe('buildElectrodeMesh under a CSP without unsafe-eval', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds the mesh without evaluating strings as code', () => {
    // Mimic the browser: `new Function(...)` throws an EvalError under the CSP
    vi.stubGlobal('Function', function () {
      throw new EvalError("Evaluating a string as JavaScript violates the CSP ('unsafe-eval')");
    });

    let result;
    try {
      result = buildElectrodeMesh(CUBE_ELECTRODES);
    } finally {
      // Restore before asserting, so vitest internals aren't affected by the stub
      vi.unstubAllGlobals();
    }

    expect(result.indices.length).toBe(12 * 3);
  });
});
