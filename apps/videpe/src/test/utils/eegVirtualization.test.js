import { describe, it, expect } from 'vitest';
import { computeVirtualRowWindow } from '@/utils/eegVirtualization';

describe('computeVirtualRowWindow', () => {
  it('bounds mounted rows to the visible viewport plus overscan across top, middle, and bottom of a 257-channel recording', () => {
    const top = computeVirtualRowWindow({
      scrollTop: 0,
      viewportHeight: 600,
      rowHeight: 30,
      rowCount: 257,
      overscan: 2,
    });
    expect(top).toEqual({
      startIndex: 0,
      endIndex: 21,
      totalHeight: 257 * 30,
      mountedCount: 22,
    });

    const middle = computeVirtualRowWindow({
      scrollTop: 3000,
      viewportHeight: 600,
      rowHeight: 30,
      rowCount: 257,
      overscan: 2,
    });
    expect(middle).toEqual({
      startIndex: 98,
      endIndex: 121,
      totalHeight: 257 * 30,
      mountedCount: 24,
    });

    const bottom = computeVirtualRowWindow({
      scrollTop: 7110,
      viewportHeight: 600,
      rowHeight: 30,
      rowCount: 257,
      overscan: 2,
    });
    expect(bottom).toEqual({
      startIndex: 235,
      endIndex: 256,
      totalHeight: 257 * 30,
      mountedCount: 22,
    });
  });

  it('clamps stale scrollTop back inside bounds when rowCount shrinks', () => {
    const win = computeVirtualRowWindow({
      scrollTop: 6500,
      viewportHeight: 600,
      rowHeight: 60,
      rowCount: 10,
      overscan: 2,
    });
    expect(win).toEqual({
      startIndex: 0,
      endIndex: 9,
      totalHeight: 600,
      mountedCount: 10,
    });
  });

  it('handles fractional scroll offsets and empty/unmeasured geometry safely', () => {
    const fractional = computeVirtualRowWindow({
      scrollTop: 900,
      viewportHeight: 600,
      rowHeight: 600,
      rowCount: 3,
      overscan: 2,
    });
    expect(fractional).toEqual({
      startIndex: 0,
      endIndex: 2,
      totalHeight: 1800,
      mountedCount: 3,
    });

    expect(
      computeVirtualRowWindow({
        scrollTop: 100,
        viewportHeight: 0,
        rowHeight: 30,
        rowCount: 257,
      })
    ).toEqual({
      startIndex: 0,
      endIndex: -1,
      totalHeight: 0,
      mountedCount: 0,
    });
  });
});
