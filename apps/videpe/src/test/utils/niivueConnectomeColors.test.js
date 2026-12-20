import { describe, it, expect, vi } from 'vitest';
import { Niivue } from '@niivue/niivue';

// What went wrong: in Firefox, white and light blue connectome nodes turned strong blue. Seen in
// Firefox 162.0.1 (December 2026) with NiiVue 0.69.0; older Firefox versions weren't tested. Chrome
// showed the right colors.
//
// Why: NiiVue keeps positions and colors in one list of decimal numbers (a Float32Array), so it
// stores the 4 bytes of a color (red, green, blue, alpha) as if they were one decimal number. For
// colors with a lot of blue (128 or more), those bytes happen to mean NaN ("not a number"). NiiVue
// then copied the list before drawing. A browser may replace a NaN by its own standard NaN when
// copying, and Firefox did. Read as a color again, that standard NaN is strong blue.
//
// The fix: our NiiVue patch (see patches/) draws from the original list, without the copy.
//
// This test checks that there's no copy, not the colors themselves: the tests run in Node.js, which
// keeps a NaN as it is, so the colors would look right here even with the bug.

describe('NiiVue connectome colors', () => {
  it('uploads the packed vertex colors without copying them', () => {
    const gl = new Proxy(
      { bufferData: vi.fn(), ARRAY_BUFFER: 'ARRAY_BUFFER' },
      { get: (target, key) => target[key] ?? vi.fn(() => ({})) }
    );
    const mesh = Niivue.prototype.loadConnectomeAsMesh.call(
      { gl },
      {
        name: 'electrodes',
        nodeColormap: 'gray',
        nodeColormapNegative: 'gray',
        nodeMinColor: 0,
        nodeMaxColor: 1,
        nodeScale: 1,
        nodes: [{ name: 'A1', x: 0, y: 0, z: 0, colorValue: 1, sizeValue: 1 }],
        edges: [],
      }
    );
    const packVertices = vi.spyOn(mesh, 'generatePosNormClr');
    gl.bufferData.mockClear();

    mesh.updateMesh(gl);

    const [, uploaded] = gl.bufferData.mock.calls.find(([target]) => target === gl.ARRAY_BUFFER);
    expect(uploaded).toBe(packVertices.mock.results[0].value);
  });
});
