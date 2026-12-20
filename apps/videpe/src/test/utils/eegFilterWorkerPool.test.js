import { afterEach, describe, expect, it, vi } from 'vitest';
import { filterRowsInWorkers } from '@/utils/eegFilterWorkerPool';
import { filterRowSamples } from '@/utils/eegFilterWorkerUtils';
import { applyMontageRowFilter, getTukeyWindow } from '@/utils/eegFilters';
import { filterMontageRows } from '@/utils/eegViewerUtils';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('filterRowsInWorkers', () => {
  it('assembles rows in input order when workers finish out of order', async () => {
    const completionOrder = [];

    class FakeWorker {
      postMessage(message) {
        const samples = new Float64Array(message.samples);
        const delay = message.rowIndex === 0 ? 20 : 0;
        setTimeout(() => {
          completionOrder.push(message.rowIndex);
          this.onmessage({
            data: {
              type: 'result',
              rowIndex: message.rowIndex,
              rowId: message.rowId,
              samples,
            },
          });
        }, delay);
      }

      terminate() {}
    }

    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('navigator', { hardwareConcurrency: 3 });

    const jobs = [0, 1, 2].map((index) => ({
      index,
      row: { id: `row-${index}` },
    }));
    const result = await filterRowsInWorkers(jobs, ({ index }) => [index], 100);

    expect(completionOrder).not.toEqual([0, 1, 2]);
    expect([...result.keys()]).toEqual([0, 1, 2]);
    expect([...result.values()].map((samples) => samples[0])).toEqual([0, 1, 2]);
  });

  it('keeps filtered samples associated with their display rows', async () => {
    class FakeWorker {
      postMessage(message) {
        const samples = new Float64Array(message.samples);
        const delay = message.rowIndex === 0 ? 20 : 0;
        setTimeout(() => {
          this.onmessage({
            data: {
              type: 'result',
              rowIndex: message.rowIndex,
              rowId: message.rowId,
              samples,
            },
          });
        }, delay);
      }

      terminate() {}
    }

    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('navigator', { hardwareConcurrency: 3 });

    const channels = [Float32Array.from([11, 12]), Float32Array.from([21, 22])];
    const rows = [
      {
        id: 'later-result',
        channelIndex: 0,
        referenceIndex: null,
        referenceMode: null,
        highPass: 1,
        lowPass: null,
        notch: null,
      },
      {
        id: 'earlier-result',
        channelIndex: 1,
        referenceIndex: null,
        referenceMode: null,
        highPass: 1,
        lowPass: null,
        notch: null,
      },
    ];

    const result = await filterMontageRows(channels, rows, null, 100);

    expect([...result.keys()]).toEqual(['later-result', 'earlier-result']);
    expect(Array.from(result.get('later-result'))).toEqual([11, 12]);
    expect(Array.from(result.get('earlier-result'))).toEqual([21, 22]);
  });

  it('terminates active workers and rejects when the run is aborted', async () => {
    let workerTerminated = false;

    class IdleWorker {
      postMessage() {}

      terminate() {
        workerTerminated = true;
      }
    }

    vi.stubGlobal('Worker', IdleWorker);
    const controller = new AbortController();
    const promise = filterRowsInWorkers([{ index: 0, row: { id: 'row-0' } }], () => [1], 100, {
      signal: controller.signal,
    });
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(workerTerminated).toBe(true);
  });
});

describe('filterMontageRows when a worker fails', () => {
  const FS = 100;
  const channels = [1, 2].map((frequency) =>
    Float32Array.from(
      { length: 5 * FS },
      (_, index) => 10 + Math.sin((2 * Math.PI * frequency * index) / FS)
    )
  );
  const makeRow = (id, channelIndex, highPass) => ({
    id,
    channelIndex,
    referenceIndex: null,
    referenceMode: null,
    highPass,
    lowPass: null,
    notch: null,
  });
  const rows = [makeRow('filtered', 0, 0.5), makeRow('unfiltered', 1, null)];

  // What the original main-thread filtering gives; jsdom has no Worker, so that's what runs here
  const getMainThreadResult = () => filterMontageRows(channels, rows, null, FS);

  it('filters on the main thread when the worker file fails to load', async () => {
    const expected = await getMainThreadResult();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let workerTerminated = false;

    // a file that can't be loaded gives an error event without a message
    class UnloadableWorker {
      postMessage() {
        setTimeout(() => this.onerror({ preventDefault() {} }), 0);
      }

      terminate() {
        workerTerminated = true;
      }
    }
    vi.stubGlobal('Worker', UnloadableWorker);

    const result = await filterMontageRows(channels, rows, null, FS);

    expect(result).toEqual(expected);
    expect(workerTerminated).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('filters on the main thread when a worker cannot be created', async () => {
    const expected = await getMainThreadResult();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    class BlockedWorker {
      constructor() {
        throw new Error('Blocked by the Content Security Policy');
      }
    }
    vi.stubGlobal('Worker', BlockedWorker);

    expect(await filterMontageRows(channels, rows, null, FS)).toEqual(expected);
  });

  it('does not start filtering on the main thread when the run is aborted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    class IdleWorker {
      postMessage() {}

      terminate() {}
    }
    vi.stubGlobal('Worker', IdleWorker);

    const controller = new AbortController();
    const promise = filterMontageRows(channels, rows, null, FS, { signal: controller.signal });
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('filterMontageRows with unfiltered rows, when workers are available', () => {
  const channels = [Float32Array.from([5, 6]), Float32Array.from([1, 2])];
  // channel 0 minus channel 1, without a filter: these rows never go to a worker
  const rows = ['a', 'b', 'c'].map((id) => ({
    id,
    channelIndex: 0,
    referenceIndex: 1,
    referenceMode: null,
    highPass: null,
    lowPass: null,
    notch: null,
  }));

  it('pauses between rows, so the browser can handle other work', async () => {
    const WorkerSpy = vi.fn();
    vi.stubGlobal('Worker', WorkerSpy);
    let otherWorkDone = false;
    setTimeout(() => (otherWorkDone = true), 0);

    // frameBudgetMs 0 pauses after every row
    const result = await filterMontageRows(channels, rows, null, 100, { frameBudgetMs: 0 });

    expect(otherWorkDone).toBe(true);
    expect([...result.keys()]).toEqual(['a', 'b', 'c']);
    expect([...result.values()].map((samples) => Array.from(samples))).toEqual([
      [4, 4],
      [4, 4],
      [4, 4],
    ]);
    expect(WorkerSpy).not.toHaveBeenCalled();
  });

  it('rejects with an AbortError when aborted during a pause', async () => {
    vi.stubGlobal('Worker', vi.fn());
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 0);

    await expect(
      filterMontageRows(channels, rows, null, 100, { signal: controller.signal, frameBudgetMs: 0 })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('filterRowSamples', () => {
  it('matches the existing row filter, including its edge window', () => {
    const fs = 100;
    const samples = Float64Array.from(
      { length: 5 * fs },
      (_, index) => 10 + Math.sin((2 * Math.PI * index) / fs)
    );
    const row = { highPass: 0.5, lowPass: null, notch: null };
    const expected = applyMontageRowFilter(
      samples,
      row,
      fs,
      getTukeyWindow(samples.length + fs, 0.1)
    );

    expect(filterRowSamples(samples, row, fs)).toEqual(expected);
  });
});
