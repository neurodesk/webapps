import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import toast from 'react-hot-toast';
import { useElectricalSourceImaging } from '@/hooks/useElectricalSourceImaging';
import { parseInverseSolutionFieldtrip } from '@/loaders/parseInverseSolutionFieldtrip';

vi.mock('@/loaders/parseInverseSolutionFieldtrip', () => ({
  parseInverseSolutionFieldtrip: vi.fn(),
}));

vi.mock('react-hot-toast', () => {
  const toastFn = vi.fn();
  toastFn.success = vi.fn();
  toastFn.error = vi.fn();
  return { default: toastFn };
});

describe('useElectricalSourceImaging — async parse cancellation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('aborts an in-flight parse when a newer inverse solution file is loaded and commits only the newer result', async () => {
    const signals = [];
    const resolvers = [];
    parseInverseSolutionFieldtrip.mockImplementation((_file, { signal } = {}) => {
      signals.push(signal);
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    });

    const { result } = renderHook(() =>
      useElectricalSourceImaging({
        channelSnapshot: null,
        channelNames: ['1', '2'],
        channelTypes: ['eeg', 'eeg'],
        esiEnabled: false,
      })
    );

    const fileA = new File(['a'], 'first_eloreta.mat');
    const fileB = new File(['b'], 'second_sloreta.mat');

    let firstPromise;
    let secondPromise;
    act(() => {
      firstPromise = result.current.handleInverseSolutionFile(fileA);
      secondPromise = result.current.handleInverseSolutionFile(fileB);
    });

    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);

    // Resolve the second (current) file first, then let the stale first file resolve late.
    await act(async () => {
      resolvers[1]({
        format: 'FieldTrip',
        inverseSolutionMethod: 'sLORETA',
        inverseSolutionChannelNames: ['1', '2'],
      });
      await secondPromise;
      resolvers[0]({
        format: 'FieldTrip',
        inverseSolutionMethod: 'eLORETA',
        inverseSolutionChannelNames: ['1', '2'],
      });
      await firstPromise;
    });

    expect(result.current.inverseSolutionFileName).toBe('second_sloreta');
    expect(result.current.inverseSolution.inverseSolutionMethod).toBe('sLORETA');
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('Loaded inverse solution from second_sloreta.mat');
  });

  it('aborts an in-flight parse when resetInverseSolution or unmount runs', async () => {
    let capturedSignal = null;
    parseInverseSolutionFieldtrip.mockImplementation((_file, { signal } = {}) => {
      capturedSignal = signal;
      return new Promise(() => {});
    });

    const { result, unmount } = renderHook(() =>
      useElectricalSourceImaging({
        channelSnapshot: null,
        channelNames: ['1', '2'],
        channelTypes: ['eeg', 'eeg'],
        esiEnabled: false,
      })
    );

    act(() => {
      void result.current.handleInverseSolutionFile(new File(['a'], 'pending.mat'));
    });
    expect(capturedSignal.aborted).toBe(false);

    act(() => {
      result.current.resetInverseSolution();
    });
    expect(capturedSignal.aborted).toBe(true);

    // Also verify unmount aborts a fresh in-flight parse.
    act(() => {
      void result.current.handleInverseSolutionFile(new File(['b'], 'pending2.mat'));
    });
    expect(capturedSignal.aborted).toBe(false);
    unmount();
    expect(capturedSignal.aborted).toBe(true);
  });
});
