import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, fireEvent, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast'; // the vi.fn mock below
import { EegViewer } from '@/components/EegViewer';
import { EegTopoViewer } from '@/components/EegTopoViewer'; // the vi.fn mock below
import { parseAnyWaveMontage } from '@/loaders/parseMontageAnywave';
import { DEFAULT_GLOBAL_FILTERS } from '@/utils/channelTypes';

// capturedClickHandler stores the 'click' listener attached to u.over inside onCreate,
// so tests can fire a simulated click without a real uPlot instance.
let capturedClickHandler = null;

vi.mock('uplot-react', () => {
  const UplotReactMock = vi.fn(function ({ onCreate }) {
    if (onCreate) {
      // Simulate uPlot calling onCreate with a minimal fake instance
      const fakeUplot = {
        cursor: { left: 100 },
        posToVal: () => 5.0, // real signature is (px, scale) — the fake ignores both
        over: {
          addEventListener: (_event, handler) => {
            capturedClickHandler = handler;
          },
        },
      };
      onCreate(fakeUplot);
    }
    return null;
  });
  return { default: UplotReactMock };
});

// Isolate EegViewer tests from NiiVue's WebGL dependency — stub EegTopoViewer with a
// minimal element that exposes the data and close button tests need.
vi.mock('@/components/EegTopoViewer', () => ({
  EegTopoViewer: vi.fn(function ({
    onClose,
    totalChannels,
    matched,
    voltages,
    isIntracranial,
    customFileName,
  }) {
    return (
      <div data-testid="eeg-topo-viewer">
        <span>
          {matched.length} / {totalChannels} channels mapped
        </span>
        <span data-testid="topo-voltages">{voltages.join(',')}</span>
        <span data-testid="topo-is-intracranial">{String(isIntracranial)}</span>
        <span data-testid="topo-custom-filename">{customFileName ?? ''}</span>
        <button onClick={onClose}>Close topo</button>
      </div>
    );
  }),
}));

// Mutable via vi.hoisted so individual tests can flip themeState.isDarkMode (see the
// montage row color describe block below) — a plain top-level `let` wouldn't be
// initialized yet when this factory runs, since vi.mock is hoisted above imports.
const themeState = vi.hoisted(() => ({ isDarkMode: false }));
vi.mock('@/hooks/useTheme', () => ({
  useTheme: () => ({ isDarkMode: themeState.isDarkMode }),
}));

// EegViewer shows its own loading/success toast while the initial buffer loads, and a
// plain toast() call when the recording type is (re-)detected — stub it out so tests
// don't depend on react-hot-toast's internal store/portal. The real default export is
// itself a callable function with .loading/.success/.dismiss/etc. attached, so the mock
// must be too (a plain object here would make any toast(...) call throw silently inside
// the catch-wrapped promise chain that calls it).
vi.mock('react-hot-toast', () => {
  const toastFn = vi.fn();
  toastFn.loading = vi.fn();
  toastFn.success = vi.fn();
  toastFn.error = vi.fn();
  toastFn.dismiss = vi.fn();
  return { default: toastFn };
});

// Minimal fsaverage_1005.tsv-shaped content (MNE's "label" header, mm-scale here for
// simplicity) whose labels match two of the three test channel names. vi.hoisted, because
// the vi.mock below is hoisted above this file's other top-level code.
const { MOCK_TSV } = vi.hoisted(() => ({
  MOCK_TSV: `label\tx\ty\tz
EEG1\t-29.0\t84.0\t-7.0
EEG2\t29.0\t84.0\t-7.0
Cz\t0.0\t0.0\t88.0
`,
}));

// Replace the bundled fsaverage_1005 template with MOCK_TSV, so these tests control which
// test channels have a position (EEG1, EEG2) and which don't (EEG3). No real template
// contains EEG1–EEG3, so MOCK_TSV is always the best match; the real templates are
// covered by useElectrodeMatching.test.js.
vi.mock('@/assets/electrode_positions/fsaverage_1005.tsv?raw', () => ({ default: MOCK_TSV }));

// The real filterMontageRows, wrapped in a spy so the loading spinner tests can hold a
// filter run in progress — every other test runs the real thing.
vi.mock('@/utils/eegViewerUtils', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, filterMontageRows: vi.fn(actual.filterMontageRows) };
});

// Montage templates the dropdown offers — empty by default; the "file-backed montage
// templates" tests below fill it with their own test template. The real bundled templates
// are covered by useMontageTemplates.test.js.
const montageTemplatesMock = vi.hoisted(() => ({ current: [], lastProps: null }));
vi.mock('@/hooks/useMontageTemplates', () => ({
  useMontageTemplates: (props) => {
    montageTemplatesMock.lastProps = props;
    return montageTemplatesMock.current;
  },
}));

// jsdom does not implement ResizeObserver; use a class so `new` works,
// and fire the callback immediately so plotWidth/plotHeight become non-zero
beforeEach(() => {
  capturedClickHandler = null;
  themeState.isDarkMode = false;
  montageTemplatesMock.current = [];
  global.ResizeObserver = class {
    constructor(callback) {
      this._cb = callback;
    }
    observe() {
      this._cb([{ contentRect: { width: 800, height: 600 } }]);
    }
    disconnect() {}
  };
  global.fetch = vi.fn().mockResolvedValue({ text: () => Promise.resolve(MOCK_TSV) });
  // EegMontageEditor's Apply/OK confirm via window.confirm when the draft has bad/missing
  // rows — default to confirming so montage tests that mark a channel bad still commit.
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  window.confirm.mockRestore();
});

const INITIAL_Y_SCALE = 0.15; // must match the yScale useState default in EegViewer
const AUTO_FIT_Y_SCALE = 7; // the y-scale auto-fitted on load: median of CHANNEL_DATA's per-channel max |v| (4, 7, 10)
const OVERDRAW = 2; // must match the OVERDRAW constant in EegViewer

const channelNames = ['EEG1', 'EEG2', 'EEG3'];

// Underlying "recording" the mock provider serves chunks from — 30 s recording so
// tMax(30) ≥ 20 → windowSize initialises to 20.
const TMAX = 30;
const TIMESTAMPS = [0, 10, 20, 30];
const CHANNEL_DATA = [
  [1, 2, 3, 4], // EEG1
  [4, 5, 6, 7], // EEG2
  [7, 8, 9, 10], // EEG3
];

// Minimal recording provider whose getChunk demultiplexes TIMESTAMPS/CHANNEL_DATA for
// the requested range — mirrors the { channelNames, fs, tMax, getChunk } shape returned
// by loadEegBrainVision.
const makeProvider = (tMax = TMAX) => ({
  channelNames,
  fs: 1,
  tMax,
  getChunk: vi.fn(async (start, end) => {
    const indices = TIMESTAMPS.map((_, i) => i).filter(
      (i) => TIMESTAMPS[i] >= start && TIMESTAMPS[i] <= end
    );
    return {
      timestamps: Float32Array.from(indices.map((i) => TIMESTAMPS[i])),
      channels: CHANNEL_DATA.map((values) => Float32Array.from(indices.map((i) => values[i]))),
    };
  }),
});

// A recording too long to load at once: 1000 s, each channel its own multiple of the time
const makeLongProvider = () => ({
  ...makeProvider(1000),
  getChunk: vi.fn(async (start, end) => {
    const times = Array.from({ length: Math.floor(end - start) }, (_, i) => start + i);
    return {
      timestamps: Float32Array.from(times),
      channels: [1, 2, 6].map((gain) => Float32Array.from(times, (time) => gain * time)),
    };
  }),
});

// Renders the viewer and flushes the initial (async) buffer load so timestamps/channels
// are populated before assertions run.
const renderViewer = async (provider = makeProvider()) => {
  const utils = render(<EegViewer provider={provider} channelNames={provider.channelNames} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return utils;
};

// Helper: get the immediate flex-row container of an input
const containerOf = (input) => input.closest('div');

// Arms the topography toggle, then simulates a plot click — EegTopoViewer only opens once
// both are true (see the topoVisible derivation in EegViewer), so tests that need the window
// open must do the same two-step gesture a real user would.
const enableTopoAndClick = async () => {
  await userEvent.click(screen.getByRole('button', { name: /enable topograph map/i }));
  await act(async () => {
    capturedClickHandler?.();
  });
};

describe('EegViewer — controls presence', () => {
  it('renders the EEG topography toggle button', async () => {
    await renderViewer();
    const input = screen.getByRole('button', { name: /topograph map/i });
    expect(input).toBeInTheDocument();
  });

  it('renders the channel count input', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /number of channels/i });
    expect(input).toBeInTheDocument();
  });

  it('renders visible channels decrease (−) and increase (+) buttons', async () => {
    await renderViewer();
    const label2test = screen.getByText('Channels');
    expect(label2test).toBeInTheDocument();
    // Scoped by name rather than counting all buttons in the container — the stack/unstack
    // toggle lives in this same bordered box (see EegViewer's Channel Controls) alongside these
    const container = within(containerOf(label2test));
    expect(container.getByRole('button', { name: 'Show more channels' })).toBeInTheDocument();
    expect(container.getByRole('button', { name: 'Show fewer channels' })).toBeInTheDocument();
  });

  it('renders visible channel count size input with default value of 20', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /window size/i });
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue(20);
  });

  it('renders the window size input with default value of 20', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /window size/i });
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue(20);
  });

  it('renders the Window Size label and its two buttons', async () => {
    await renderViewer();
    const label = screen.getByText('Window Size (s)');
    expect(label).toBeInTheDocument();
    const buttons = within(containerOf(label)).getAllByRole('button');
    expect(buttons).toHaveLength(2);
  });

  it('renders the shift step input with default value of 5', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /time step/i });
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue(5);
  });

  it('renders the Time Step label and its four buttons', async () => {
    await renderViewer();
    const label = screen.getByText('Time Step (s)');
    expect(label).toBeInTheDocument();
    const buttons = within(containerOf(label)).getAllByRole('button');
    expect(buttons).toHaveLength(4);
  });

  it('renders the Range label and its two buttons', async () => {
    await renderViewer();
    expect(screen.getByText('Range (µV)')).toBeInTheDocument();
    const rangeLabel = screen.getByText('Range (µV)');
    const buttons = within(containerOf(rangeLabel)).getAllByRole('button');
    expect(buttons).toHaveLength(2);
  });
});

describe('EegViewer — window size controls', () => {
  it('increases window size by 10 when + is clicked', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /window size/i });
    const increaseBtn = within(containerOf(input)).getByRole('button', {
      name: 'Increase window size',
    });

    await user.click(increaseBtn);

    expect(input).toHaveValue(30);
  });

  it('decreases window size by 10 when − is clicked', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /window size/i });
    const decreaseBtn = within(containerOf(input)).getByRole('button', {
      name: 'Decrease window size',
    });

    await user.click(decreaseBtn);

    expect(input).toHaveValue(10);
  });

  it('does not decrease window size below 1', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /window size/i });
    const decreaseBtn = within(containerOf(input)).getByRole('button', {
      name: 'Decrease window size',
    });

    // Drive value to 1 via the input, then try to go lower
    fireEvent.change(input, { target: { value: '1' } });
    await user.click(decreaseBtn);

    expect(input).toHaveValue(1);
  });

  it('updates window size when a value is typed into the input', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /window size/i });

    fireEvent.change(input, { target: { value: '30' } });

    expect(input).toHaveValue(30);
  });

  it('rounds window size to 1 decimal place on blur', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /window size/i });

    // "5.75" is 4 chars (fits the tMax=30 window limit); 5.75 × 10 = 57.5 → Math.round = 58 → / 10 = 5.8
    fireEvent.change(input, { target: { value: '5.75' } });
    fireEvent.blur(input);

    expect(input).toHaveValue(5.8);
  });

  it('does not increase window size beyond tMax via the + button', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /window size/i });
    const increaseBtn = within(containerOf(input)).getByRole('button', {
      name: 'Increase window size',
    });

    // Default windowSize=20, tMax=30. First click reaches 30 (the limit), second should stay there.
    await user.click(increaseBtn);
    await user.click(increaseBtn);

    expect(input).toHaveValue(30);
  });

  it('clamps startTime down when + button would push the window end beyond tMax', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();

    // Shift forward to startTime=10 using two > clicks (default step=5).
    // Window is then [10, 30] — right edge exactly touches tMax=30.
    const shiftInput = screen.getByRole('spinbutton', { name: /time step/i });
    const shiftContainer = within(shiftInput.closest('div'));
    const forwardBtn = shiftContainer.getByRole('button', { name: 'Shift forward' });
    await user.click(forwardBtn); // > : startTime 0 → 5
    await user.click(forwardBtn); // > : startTime 5 → 10

    const windowInput = screen.getByRole('spinbutton', { name: /window size/i });
    const increaseBtn = within(containerOf(windowInput)).getByRole('button', {
      name: 'Increase window size',
    });

    UplotReactMock.mockClear();
    await user.click(increaseBtn); // tries windowSize 20→30; without fix startTime stays 10, end=40

    // The x-range end must not exceed tMax=30
    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[1]).toBeLessThanOrEqual(30);
  });

  it('clamps to tMax and rounds to 1 decimal on blur when value exceeds recording length', async () => {
    // tMax has more than one decimal place — the bug was that tMax was used verbatim
    // (e.g. "30.123456") instead of being rounded to 1 decimal ("30.1")
    await renderViewer(makeProvider(30.123456));
    const input = screen.getByRole('spinbutton', { name: /window size/i });

    // "31" is above tMax but fits in the 4-char limit (ceil(30.123456)="31" → length 2+2=4)
    fireEvent.change(input, { target: { value: '31' } });
    fireEvent.blur(input);

    // clamp to tMax=30.123456, then round: Math.round(30.123456 × 10) / 10 = 30.1
    expect(input).toHaveValue(30.1);
  });
});

describe('EegViewer — channel count controls', () => {
  // The +/− buttons step by 10 (the input's own arrows already step by 1). The 3-channel
  // fixture can't show that — every 10-step would hit the 1..3 clamp — so the step tests use a
  // wider recording and start mid-range (15 of 30), leaving room for a full step either way.
  // 30 also stays under the height cap: 600px (ResizeObserver mock) / 12px per lane = 50.
  const WIDE_CHANNEL_COUNT = 30;
  const MID_CHANNEL_COUNT = 15;
  const makeWideProvider = () => {
    const wideChannelNames = Array.from({ length: WIDE_CHANNEL_COUNT }, (_, i) => `EEG${i + 1}`);
    return {
      channelNames: wideChannelNames,
      fs: 1,
      tMax: TMAX,
      getChunk: vi.fn(async (start, end) => {
        const indices = TIMESTAMPS.map((_, i) => i).filter(
          (i) => TIMESTAMPS[i] >= start && TIMESTAMPS[i] <= end
        );
        return {
          timestamps: Float32Array.from(indices.map((i) => TIMESTAMPS[i])),
          // reuse CHANNEL_DATA's three rows round-robin — the values don't matter here
          channels: wideChannelNames.map((_, c) =>
            Float32Array.from(indices.map((i) => CHANNEL_DATA[c % CHANNEL_DATA.length][i]))
          ),
        };
      }),
    };
  };

  it('decreases visible channel count by 10 when − is clicked', async () => {
    const user = userEvent.setup();
    await renderViewer(makeWideProvider());
    const input = screen.getByRole('spinbutton', { name: /number of channels/i });
    const decreaseBtn = within(containerOf(input)).getByRole('button', {
      name: 'Show fewer channels',
    });

    fireEvent.change(input, { target: { value: String(MID_CHANNEL_COUNT) } });
    await user.click(decreaseBtn);

    expect(input).toHaveValue(MID_CHANNEL_COUNT - 10);
  });

  it('increases visible channel count by 10 when + is clicked', async () => {
    const user = userEvent.setup();
    await renderViewer(makeWideProvider());
    const input = screen.getByRole('spinbutton', { name: /number of channels/i });
    const increaseBtn = within(containerOf(input)).getByRole('button', {
      name: 'Show more channels',
    });

    fireEvent.change(input, { target: { value: String(MID_CHANNEL_COUNT) } });
    await user.click(increaseBtn);

    expect(input).toHaveValue(MID_CHANNEL_COUNT + 10);
  });

  it('does not increase channel count above total number of channels', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /number of channels/i });
    const increaseBtn = within(containerOf(input)).getByRole('button', {
      name: 'Show more channels',
    });

    await user.click(increaseBtn);
    await user.click(increaseBtn);
    await user.click(increaseBtn);

    expect(input).toHaveValue(channelNames.length);
  });

  it('does not decrease channel count below 1', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /number of channels/i });
    const decreaseBtn = within(containerOf(input)).getByRole('button', {
      name: 'Show fewer channels',
    });

    fireEvent.change(input, { target: { value: '1' } });
    await user.click(decreaseBtn);

    expect(input).toHaveValue(1);
  });

  it('updates channel count when a value is typed into the input', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /number of channels/i });

    fireEvent.change(input, { target: { value: '2' } });

    expect(input).toHaveValue(2);
  });

  it('rounds visible channel count to nearest integer on blur', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /number of channels/i });

    // 2.5 → Math.round(2.5) = 3
    fireEvent.change(input, { target: { value: '2.5' } });
    fireEvent.blur(input);

    expect(input).toHaveValue(3);
  });
});

describe('EegViewer — start/end navigation', () => {
  const shiftControls = () => {
    const input = screen.getByRole('spinbutton', { name: /time step/i });
    const scope = within(containerOf(input));
    return {
      jumpToStartBtn: scope.getByRole('button', { name: 'Jump to start' }),
      backwardBtn: scope.getByRole('button', { name: 'Shift backward' }),
      forwardBtn: scope.getByRole('button', { name: 'Shift forward' }),
      jumpToEndBtn: scope.getByRole('button', { name: 'Jump to end' }),
    };
  };

  it('|< resets start time to 0', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();
    const { jumpToStartBtn, forwardBtn } = shiftControls();

    await user.click(forwardBtn); // > to move away from 0
    UplotReactMock.mockClear();
    await user.click(jumpToStartBtn); // |<

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(0);
  });

  it('>| sets the window end to the last timestamp of the recording', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();
    const { jumpToEndBtn } = shiftControls();

    UplotReactMock.mockClear();
    await user.click(jumpToEndBtn); // >|

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    // range[1] = startTime + windowSize = (tMax - windowSize) + windowSize = tMax
    expect(range[1]).toBeCloseTo(TMAX, 5);
  });

  it('> shifts start time forward by the default shift step (5)', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();
    const { forwardBtn } = shiftControls();

    UplotReactMock.mockClear();
    await user.click(forwardBtn); // >

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(5);
  });

  it('< shifts start time backward by the default shift step', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();
    const { backwardBtn, forwardBtn } = shiftControls();

    await user.click(forwardBtn); // > to move away from 0
    UplotReactMock.mockClear();
    await user.click(backwardBtn); // <

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(0);
  });

  it('< clamps start time at 0', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();
    const { backwardBtn, forwardBtn } = shiftControls();

    await user.click(forwardBtn); // > advance to 5
    await user.click(backwardBtn); // < back to 0
    await user.click(backwardBtn); // < try to go below 0 — state unchanged, no re-render

    // Last render (from the first < click) had startTime=0
    const lastRange = UplotReactMock.mock.calls.at(-1)[0].options.scales.x.range;
    expect(lastRange[0]).toBe(0);
  });
});

describe('EegViewer — shift step size effect', () => {
  it('changing the shift step changes the jump distance of the > button', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();

    const shiftInput = screen.getByRole('spinbutton', { name: /time step/i });
    fireEvent.change(shiftInput, { target: { value: '10' } });

    const forwardBtn = within(containerOf(shiftInput)).getByRole('button', {
      name: 'Shift forward',
    });
    UplotReactMock.mockClear();
    await user.click(forwardBtn); // >

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(10);
  });
});

describe('EegViewer — shift step controls', () => {
  it('updates shift step when a value is typed into the input', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /time step/i });

    fireEvent.change(input, { target: { value: '5' } });

    expect(input).toHaveValue(5);
  });

  it('does not allow shift step below 1', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /time step/i });

    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.blur(input);

    expect(input).toHaveValue(1);
  });

  it('rounds shift step to 1 decimal place on blur', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /time step/i });

    // 3.25 × 10 = 32.5 → Math.round = 33 → / 10 = 3.3
    fireEvent.change(input, { target: { value: '3.25' } });
    fireEvent.blur(input);

    expect(input).toHaveValue(3.3);
  });
});

describe('EegViewer — plot rendering', () => {
  it('renders one plot per channel when the container has a measured size', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    UplotReactMock.mockClear();

    await renderViewer();

    // Channel plots are memoized so electrode-position matching does not re-render them,
    // and the fixed x-axis strip is memoized so y-range auto-fit does not re-render it:
    // - 3 channel plots × 3 renders (loading, buffer resolved, y-range auto-fit) = 9
    // - 1 fixed x-axis strip × 2 renders (loading, buffer resolved) = 2
    const channelCalls = UplotReactMock.mock.calls.filter((call) => call[0].data.length === 2);
    const xAxisCalls = UplotReactMock.mock.calls.filter((call) => call[0].data.length === 1);
    expect(channelCalls).toHaveLength(3 * channelNames.length);
    expect(xAxisCalls).toHaveLength(2);
  });

  it('renders a label overlay for each channel name', async () => {
    await renderViewer();

    for (const name of channelNames) {
      expect(screen.getByText(name)).toBeTruthy();
    }
  });

  it('all channel plots suppress x-axis ticks/labels/border (labels are shown in the fixed strip instead)', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    UplotReactMock.mockClear();

    await renderViewer();

    // The first N calls are channel plots. Their x-axis is enabled (axes[0].show === true) only
    // so uPlot draws the vertical gridlines — every other visible part (ticks, border, reserved
    // size, labels) is suppressed. The fixed x-axis strip (the next call) shows the real ticks/labels.
    const channelCalls = UplotReactMock.mock.calls.slice(0, channelNames.length);
    for (const call of channelCalls) {
      const axis = call[0].options.axes[0];
      expect(axis.size).toBe(0);
      expect(axis.ticks.show).toBe(false);
      expect(axis.border.show).toBe(false);
      expect(axis.values()).toEqual([]);
    }
  });

  it('there is a vertical snapshot marker line rendered when clicking a plot', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    UplotReactMock.mockClear();

    await renderViewer();

    expect(screen.queryByTestId('snapshot-marker')).not.toBeInTheDocument();

    await act(async () => {
      capturedClickHandler?.();
    });

    expect(screen.getByTestId('snapshot-marker')).toBeInTheDocument();
  });

  it('all channels receive the same initial y-range', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    UplotReactMock.mockClear();

    await renderViewer();

    const channelCalls = UplotReactMock.mock.calls.slice(0, channelNames.length);
    const yRanges = channelCalls.map((call) => call[0].options.scales.y.range);
    yRanges.forEach((range) =>
      expect(range).toEqual([-INITIAL_Y_SCALE * OVERDRAW, INITIAL_Y_SCALE * OVERDRAW])
    );
  });
});

// ── EEG topography wiring ─────────────────────────────────────────────────────

describe('EegViewer — topography wiring', () => {
  it('does not show EegTopoViewer on initial render', async () => {
    await renderViewer();
    expect(screen.queryByTestId('eeg-topo-viewer')).toBeNull();
  });

  it('toggles aria-pressed and label when clicked', async () => {
    await renderViewer();
    const button = screen.getByRole('button', { name: /enable topograph map/i });
    expect(button).toHaveAttribute('aria-pressed', 'false');

    await userEvent.click(button);
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /disable topograph map/i })).toBeInTheDocument();
  });

  it('clicking a channel plot opens EegTopoViewer', async () => {
    await renderViewer();
    await enableTopoAndClick();
    expect(screen.getByTestId('eeg-topo-viewer')).toBeTruthy();
  });

  it('closing EegTopoViewer hides it', async () => {
    await renderViewer();
    // Open
    await enableTopoAndClick();
    // Close
    await userEvent.click(screen.getByText('Close topo'));
    expect(screen.queryByTestId('eeg-topo-viewer')).toBeNull();
  });

  it('passes total channel count to EegTopoViewer', async () => {
    await renderViewer();
    await enableTopoAndClick();
    // MOCK_TSV has 2 labels matching the test channel names (EEG1, EEG2); total is 3
    expect(screen.getByText(/2\s*\/\s*3\s*channels mapped/i)).toBeTruthy();
  });

  it('passes the global filters, channel counts and montage row filter flag to EegTopoViewer for its filter row', async () => {
    await renderViewer();
    await enableTopoAndClick();
    const props = EegTopoViewer.mock.calls.at(-1)[0];
    expect(props.globalFilters).toEqual(DEFAULT_GLOBAL_FILTERS);
    expect(props.channelCountByType).toEqual(expect.objectContaining({ eeg: expect.any(Number) }));
    expect(props.hasMontageRowFilters).toBe(false); // no montage rows yet
  });
});

// ── ESI toggle wiring ──────────────────────────────────────────────────────────

describe('EegViewer — ESI toggle wiring', () => {
  it('is disabled with no inverse solution loaded', async () => {
    await renderViewer();
    const button = screen.getByRole('button', { name: /enable electrical source imaging/i });
    expect(button).toBeDisabled();
  });

  it('is disabled with an inverse solution loaded but a partial channel match', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="my_inverse_solution"
        isEsiChannelMatchGoodForLed={false}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const button = screen.getByRole('button', { name: /enable electrical source imaging/i });
    expect(button).toBeDisabled();
    expect(
      screen.getByTitle(
        'Electrical Source Imaging. Inverse solution channels do not fully match this recording'
      )
    ).toBeInTheDocument();
  });

  it('shows a generic (non-enumerating) title and disables the button when a needed channel is typed SEEG, even with a full name match', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="my_inverse_solution"
        isEsiChannelMatchGoodForLed={false}
        esiNonEegChannelNames={['1', '2']}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const button = screen.getByRole('button', { name: /enable electrical source imaging/i });
    expect(button).toBeDisabled();
    expect(
      screen.getByTitle(
        'Electrical Source Imaging not available when not all required channels have type EEG'
      )
    ).toBeInTheDocument();
    // Deliberately doesn't enumerate the affected channels — a bulk edit can affect hundreds.
    expect(screen.queryByTitle(/1, 2/)).not.toBeInTheDocument();
  });

  it('is enabled once an inverse solution is loaded with a full channel match, and toggles aria-pressed/label when clicked', async () => {
    const provider = makeProvider();
    const onEsiEnabledChange = vi.fn();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="my_inverse_solution"
        isEsiChannelMatchGoodForLed={true}
        esiEnabled={false}
        onEsiEnabledChange={onEsiEnabledChange}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const button = screen.getByRole('button', { name: /enable electrical source imaging/i });
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-pressed', 'false');

    await userEvent.click(button);
    expect(onEsiEnabledChange).toHaveBeenCalledWith(true);
  });

  it('reflects esiEnabled=true via aria-pressed and label', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="my_inverse_solution"
        isEsiChannelMatchGoodForLed={true}
        esiEnabled={true}
        onEsiEnabledChange={() => {}}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const button = screen.getByRole('button', { name: /disable electrical source imaging/i });
    expect(button).toHaveAttribute('aria-pressed', 'true');
  });

  it('is enabled for an intracranial-shaped recording too, as long as the channel match is full — majorityIsSeeg no longer gates this button', async () => {
    const provider = makeIntracranialProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="my_inverse_solution"
        isEsiChannelMatchGoodForLed={true}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const button = screen.getByRole('button', { name: /enable electrical source imaging/i });
    expect(button).toBeEnabled();
  });
});

describe('EegViewer — onChannelTypesChange reporting', () => {
  it('reports one channelSettings type per channelNames index, independent of any click', async () => {
    const provider = makeProvider(); // scalp-shaped fixture
    const onChannelTypesChange = vi.fn();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        onChannelTypesChange={onChannelTypesChange}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onChannelTypesChange).toHaveBeenLastCalledWith(provider.channelNames.map(() => 'eeg'));
  });

  it('reports SEEG types for an intracranial-shaped recording', async () => {
    const provider = makeIntracranialProvider();
    const onChannelTypesChange = vi.fn();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        onChannelTypesChange={onChannelTypesChange}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onChannelTypesChange).toHaveBeenLastCalledWith(provider.channelNames.map(() => 'seeg'));
  });
});

describe('EegViewer — range auto-fit on load', () => {
  it('sets the range to the median of the per-channel max |voltage| once the data loads', async () => {
    await renderViewer();
    // max |v| per channel in CHANNEL_DATA: 4, 7, 10 → median 7
    await waitFor(() => expect(screen.getByRole('spinbutton', { name: /range/i })).toHaveValue(7));
  });

  it('does not re-fit the range when the data is re-filtered later', async () => {
    const provider = makeProvider();
    const { rerender } = await renderViewer(provider);
    const rangeInput = screen.getByRole('spinbutton', { name: /range/i });
    await waitFor(() => expect(rangeInput).toHaveValue(7));

    fireEvent.change(rangeInput, { target: { value: '3' } });
    fireEvent.blur(rangeInput);
    // a new channelNames array rebuilds the display rows, which re-runs the filter pass
    rerender(<EegViewer provider={provider} channelNames={[...provider.channelNames]} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(rangeInput).toHaveValue(3);
  });
});

describe('EegViewer — range controls', () => {
  it('zoom in button halves the plot y-range', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();

    const zoomInBtn = within(containerOf(screen.getByText('Range (µV)'))).getByRole('button', {
      name: 'Zoom in',
    });
    UplotReactMock.mockClear();
    await user.click(zoomInBtn);

    const [yMin, yMax] = UplotReactMock.mock.calls[0][0].options.scales.y.range;
    expect(yMin).toBeCloseTo((-AUTO_FIT_Y_SCALE / 2) * OVERDRAW, 3);
    expect(yMax).toBeCloseTo((AUTO_FIT_Y_SCALE / 2) * OVERDRAW, 3);
  });

  it('zoom out button doubles the plot y-range', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();

    const zoomOutBtn = within(containerOf(screen.getByText('Range (µV)'))).getByRole('button', {
      name: 'Zoom out',
    });
    UplotReactMock.mockClear();
    await user.click(zoomOutBtn);

    const [yMin, yMax] = UplotReactMock.mock.calls[0][0].options.scales.y.range;
    expect(yMin).toBeCloseTo(-AUTO_FIT_Y_SCALE * 2 * OVERDRAW, 3);
    expect(yMax).toBeCloseTo(AUTO_FIT_Y_SCALE * 2 * OVERDRAW, 3);
  });

  it('zoom in rounds plot y-range to nearest 0.001', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();

    // Set range to 0.003 so halving gives 0.0015, which rounds to 0.002 at 3dp
    fireEvent.change(screen.getByRole('spinbutton', { name: /range/i }), {
      target: { value: '0.003' },
    });

    const zoomInBtn = within(containerOf(screen.getByText('Range (µV)'))).getByRole('button', {
      name: 'Zoom in',
    });
    UplotReactMock.mockClear();
    await user.click(zoomInBtn);

    const [yMin, yMax] = UplotReactMock.mock.calls[0][0].options.scales.y.range;
    // 0.003 / 2 = 0.0015 → Math.round(0.0015 × 1000) / 1000 = 2/1000 = 0.002
    expect(yMin).toBe(-0.002 * OVERDRAW);
    expect(yMax).toBe(0.002 * OVERDRAW);
  });

  it('clamps range to Y_MIN (0.001) on blur when 0 is entered', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /range/i });

    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.blur(input);

    expect(input).toHaveValue(0.001);
  });

  it('all channels share the same y-range after range change', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();

    const zoomInBtn = within(containerOf(screen.getByText('Range (µV)'))).getByRole('button', {
      name: 'Zoom in',
    });
    UplotReactMock.mockClear();
    await user.click(zoomInBtn);

    const channelCalls = UplotReactMock.mock.calls.slice(0, channelNames.length);
    const yRanges = channelCalls.map((call) => call[0].options.scales.y.range);
    yRanges.forEach((range) => expect(range).toEqual(yRanges[0]));
  });

  it('does not increase range beyond 99999 via the ZoomOut button', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const rangeInput = screen.getByRole('spinbutton', { name: /range/i });
    const zoomOutBtn = within(containerOf(screen.getByText('Range (µV)'))).getByRole('button', {
      name: 'Zoom out',
    });

    // Set range to 99999 (the 5-digit max), then click ZoomOut — which doubles to 199998 without a cap
    fireEvent.change(rangeInput, { target: { value: '99999' } });
    await user.click(zoomOutBtn);

    expect(rangeInput).toHaveValue(99999);
  });

  it('does not decrease range below Y_MIN (0.001) via the Zoom in button', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const rangeInput = screen.getByRole('spinbutton', { name: /range/i });
    const zoomInBtn = within(containerOf(screen.getByText('Range (µV)'))).getByRole('button', {
      name: 'Zoom in',
    });

    // Set range to 0.001 (Y_MIN), then click Zoom in — which would halve to 0.0005 without a clamp
    fireEvent.change(rangeInput, { target: { value: '0.001' } });
    await user.click(zoomInBtn);

    expect(rangeInput).toHaveValue(0.001);
  });
});

describe('EegViewer — timeline scrubber', () => {
  // Make requestAnimationFrame synchronous so drag callbacks fire immediately in tests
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

  // tMax=30, windowSize=20 (initial), startTime=0 (initial)
  const scrubber = () => screen.getByTestId('timeline-scrubber');
  const thumb = () => screen.getByTestId('timeline-thumb');
  // Found by test id, not role — the keyboard-shortcuts help is a role="tooltip" as well
  const scrubberTooltip = () => screen.queryByTestId('timeline-tooltip');

  const mockScrubberWidth = (el, width = 300) =>
    Object.defineProperty(el, 'offsetWidth', { configurable: true, value: width });

  it('renders the thumb at position 0 with width proportional to windowSize', async () => {
    await renderViewer();
    expect(thumb().style.left).toBe('0%');
    // windowSize=20, tMax=30 → 66.67%
    expect(parseFloat(thumb().style.width)).toBeCloseTo(66.67, 1);
  });

  it('never lets the thumb exceed 100% for a short, non-integer tMax (no horizontal overflow)', async () => {
    // Regression: defaultWindowSize used Math.ceil(tMax), so a non-integer tMax like
    // 6.01171875 (as the synthetic demo recording has) yielded windowSize=7 > tMax, making
    // the thumb wider than the track and overflowing the panel to the right.
    await renderViewer(makeProvider(6.01171875));
    expect(parseFloat(thumb().style.left)).toBe(0);
    // Full recording shown, but the thumb spans at most the whole track — never more.
    expect(parseFloat(thumb().style.width)).toBeLessThanOrEqual(100);
    expect(parseFloat(thumb().style.width)).toBeGreaterThan(99);
  });

  it('initialises the window size input to a clean 1-decimal value for a non-integer tMax', async () => {
    // Regression: the default was the raw tMax float (6.01171875…), overflowing the input's
    // char limit until a blur snapped it to 6. Floor-to-1-decimal makes it clean from the start.
    await renderViewer(makeProvider(6.01171875));
    const input = screen.getByRole('spinbutton', { name: /window size/i });
    expect(input).toHaveValue(6);
  });

  it('clicking the bar jumps start time to the clicked position', async () => {
    await renderViewer();
    vi.spyOn(scrubber(), 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 300,
      top: 0,
      bottom: 12,
      right: 300,
      height: 12,
    });
    // clientX=150 on 300px bar: ratio=0.5 → startTime = max(0, min(10, 0.5×30 − 10)) = 5
    fireEvent.mouseDown(scrubber(), { clientX: 150 });
    // left = 5/30 ≈ 16.67%
    expect(parseFloat(thumb().style.left)).toBeCloseTo(16.67, 1);
  });

  it('shows a time preview outside the current window and hides it over the window', async () => {
    await renderViewer();
    vi.spyOn(scrubber(), 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 300,
      top: 0,
      bottom: 12,
      right: 300,
      height: 12,
    });

    fireEvent.mouseMove(scrubber(), { clientX: 150 });
    expect(scrubberTooltip()).not.toBeInTheDocument();

    // At 250px (25 seconds), the selected window clamps to 10–30 seconds; its midpoint is 20.
    fireEvent.mouseMove(scrubber(), { clientX: 250 });
    expect(scrubberTooltip()).toHaveTextContent('20.0 s');

    fireEvent.mouseDown(scrubber(), { clientX: 250 });
    expect(parseFloat(thumb().style.left)).toBeCloseTo(33.33, 1);
    expect(scrubberTooltip()).not.toBeInTheDocument();
  });

  it('clamps the hovered time window to the recording start', async () => {
    await renderViewer();
    vi.spyOn(scrubber(), 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 300,
      top: 0,
      bottom: 12,
      right: 300,
      height: 12,
    });

    // The window starts at 0–20 s, so hovering at 0 s would sit inside it and show no preview —
    // move it to the end (10–30 s) first.
    fireEvent.mouseDown(scrubber(), { clientX: 300 });
    // At 0px (0 seconds), the selected window clamps to 0–20 seconds; its midpoint is 10.
    fireEvent.mouseMove(scrubber(), { clientX: 0 });
    expect(scrubberTooltip()).toHaveTextContent('10.0 s');
  });

  it('clamps the hovered time window to the recording end', async () => {
    await renderViewer();
    vi.spyOn(scrubber(), 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 300,
      top: 0,
      bottom: 12,
      right: 300,
      height: 12,
    });

    fireEvent.mouseMove(scrubber(), { clientX: 300 });
    expect(scrubberTooltip()).toHaveTextContent('20.0 s');
  });

  it('clears the preview when the pointer leaves the scrubber', async () => {
    await renderViewer();
    vi.spyOn(scrubber(), 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 300,
      top: 0,
      bottom: 12,
      right: 300,
      height: 12,
    });

    fireEvent.mouseMove(scrubber(), { clientX: 300 });
    expect(scrubberTooltip()).toBeInTheDocument();
    fireEvent.mouseLeave(scrubber());
    expect(scrubberTooltip()).not.toBeInTheDocument();
  });

  it('floats the preview above the page instead of inside the scrubber', async () => {
    // Regression: rendered inside the scrubber, a preview near the end stuck out past the panel,
    // added a horizontal scrollbar and shifted the scrubber away from the cursor (jitter loop).
    await renderViewer();
    vi.spyOn(scrubber(), 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 300,
      top: 100,
      bottom: 112,
      right: 300,
      height: 12,
    });

    fireEvent.mouseMove(scrubber(), { clientX: 300 });
    expect(scrubber()).not.toContainElement(scrubberTooltip());
    expect(scrubberTooltip()).toHaveClass('fixed');
    expect(scrubberTooltip().style.top).toBe('96px'); // 4px above the scrubber's top edge
  });

  it('keeps the preview within the scrubber ends', async () => {
    await renderViewer();
    vi.spyOn(scrubber(), 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 300,
      top: 0,
      bottom: 12,
      right: 300,
      height: 12,
    });
    // jsdom lays nothing out, so give the preview a width to clamp with
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(80);

    // Centered on the cursor at 300px, an 80px preview would end at 340px — clamped to end at 300
    fireEvent.mouseMove(scrubber(), { clientX: 300 });
    expect(scrubberTooltip().style.left).toBe('260px');
    widthSpy.mockRestore();
  });

  it('dims the whole-seconds part of the preview', async () => {
    // Long enough recording for a preview past the one-minute mark
    await renderViewer(makeProvider(300));
    vi.spyOn(scrubber(), 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 300,
      top: 0,
      bottom: 12,
      right: 300,
      height: 12,
    });

    fireEvent.mouseMove(scrubber(), { clientX: 150 });
    expect(scrubberTooltip()).toHaveTextContent('2:30 (150 s)');
    expect(within(scrubberTooltip()).getByText('(150 s)')).toHaveClass('opacity-60');
  });

  it('dragging the thumb moves the window forward', async () => {
    await renderViewer();
    mockScrubberWidth(scrubber());
    // startX=0, startTime=0, windowSize=20
    fireEvent.mouseDown(thumb(), { clientX: 0 });
    // move 100px → dt=(100/300)×30=10 → startTime=min(10,10)=10
    act(() => {
      fireEvent.mouseMove(window, { clientX: 100 });
    });
    // left = 10/30 ≈ 33.33%
    expect(parseFloat(thumb().style.left)).toBeCloseTo(33.33, 1);
    act(() => {
      fireEvent.mouseUp(window);
    });
  });

  it('dragging the thumb clamps start time at 0', async () => {
    await renderViewer();
    mockScrubberWidth(scrubber());
    fireEvent.mouseDown(thumb(), { clientX: 100 });
    // move left past 0 → dt negative → clamped to 0
    act(() => {
      fireEvent.mouseMove(window, { clientX: -200 });
    });
    expect(parseFloat(thumb().style.left)).toBe(0);
    act(() => {
      fireEvent.mouseUp(window);
    });
  });

  it('dragging the right handle increases window size', async () => {
    await renderViewer();
    mockScrubberWidth(scrubber());
    // startX=0, startTime=0, windowSize=20
    fireEvent.mouseDown(screen.getByTestId('timeline-resize-right'), { clientX: 0 });
    // move 60px → dt=(60/300)×30=6 → windowSize=min(30,26)=26
    act(() => {
      fireEvent.mouseMove(window, { clientX: 60 });
    });
    // width = 26/30 ≈ 86.67%
    expect(parseFloat(thumb().style.width)).toBeCloseTo(86.67, 1);
    act(() => {
      fireEvent.mouseUp(window);
    });
  });

  it('dragging the left handle shrinks the window from the left', async () => {
    await renderViewer();
    mockScrubberWidth(scrubber());
    // startX=0, startTime=0, windowSize=20
    fireEvent.mouseDown(screen.getByTestId('timeline-resize-left'), { clientX: 0 });
    // move 30px → dt=(30/300)×30=3 → newStart=min(19,3)=3, newWindowSize=20-3=17
    act(() => {
      fireEvent.mouseMove(window, { clientX: 30 });
    });
    expect(parseFloat(thumb().style.left)).toBeCloseTo(10, 1); // 3/30=10%
    expect(parseFloat(thumb().style.width)).toBeCloseTo(56.67, 1); // 17/30≈56.67%
    act(() => {
      fireEvent.mouseUp(window);
    });
  });

  it('dragging the right handle updates the window size input', async () => {
    await renderViewer();
    mockScrubberWidth(scrubber());
    const windowInput = screen.getByRole('spinbutton', { name: /window size/i });

    fireEvent.mouseDown(screen.getByTestId('timeline-resize-right'), { clientX: 0 });
    // move 60px → dt=(60/300)×30=6 → windowSize=min(30,26)=26
    act(() => {
      fireEvent.mouseMove(window, { clientX: 60 });
    });

    expect(windowInput).toHaveValue(26);
    act(() => {
      fireEvent.mouseUp(window);
    });
  });

  it('dragging the left handle updates the window size input', async () => {
    await renderViewer();
    mockScrubberWidth(scrubber());
    const windowInput = screen.getByRole('spinbutton', { name: /window size/i });

    fireEvent.mouseDown(screen.getByTestId('timeline-resize-left'), { clientX: 0 });
    // move 30px → dt=(30/300)×30=3 → newStart=3, newWindowSize=20-3=17
    act(() => {
      fireEvent.mouseMove(window, { clientX: 30 });
    });

    expect(windowInput).toHaveValue(17);
    act(() => {
      fireEvent.mouseUp(window);
    });
  });

  it('dragging the thumb clamps start time at tMax − windowSize', async () => {
    await renderViewer();
    mockScrubberWidth(scrubber());

    fireEvent.mouseDown(thumb(), { clientX: 0 });
    // move far right → dt >> tMax-windowSize → clamped to 10
    act(() => {
      fireEvent.mouseMove(window, { clientX: 600 });
    });

    // left = 10/30 ≈ 33.33%
    expect(parseFloat(thumb().style.left)).toBeCloseTo(33.33, 1);
    act(() => {
      fireEvent.mouseUp(window);
    });
  });

  it('dragging the right handle clamps windowSize at tMax', async () => {
    await renderViewer();
    mockScrubberWidth(scrubber());

    fireEvent.mouseDown(screen.getByTestId('timeline-resize-right'), { clientX: 0 });
    // move far right → windowSize clamped to tMax=30
    act(() => {
      fireEvent.mouseMove(window, { clientX: 600 });
    });

    expect(parseFloat(thumb().style.width)).toBeCloseTo(100, 1);
    act(() => {
      fireEvent.mouseUp(window);
    });
  });

  it('dragging the left handle clamps windowSize to a minimum of 1', async () => {
    await renderViewer();
    mockScrubberWidth(scrubber());

    fireEvent.mouseDown(screen.getByTestId('timeline-resize-left'), { clientX: 0 });
    // move far right → newStart clamped to st+sw-1=19, newWindowSize=20-19=1
    act(() => {
      fireEvent.mouseMove(window, { clientX: 600 });
    });

    expect(parseFloat(thumb().style.width)).toBeCloseTo((1 / 30) * 100, 1);
    act(() => {
      fireEvent.mouseUp(window);
    });
  });

  it('mouseup stops the drag — further moves have no effect', async () => {
    await renderViewer();
    mockScrubberWidth(scrubber());
    fireEvent.mouseDown(thumb(), { clientX: 0 });
    act(() => {
      fireEvent.mouseMove(window, { clientX: 100 });
    }); // startTime → 10
    act(() => {
      fireEvent.mouseUp(window);
    });
    const leftAfterRelease = thumb().style.left;
    act(() => {
      fireEvent.mouseMove(window, { clientX: 200 });
    }); // should have no effect
    expect(thumb().style.left).toBe(leftAfterRelease);
  });
});

describe('EegViewer — shift step capped by window size', () => {
  it('shift step input has max attribute equal to the current window size', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /time step/i });
    // default windowSize = 20
    expect(input).toHaveAttribute('max', '20');
  });

  it('shift step clamps to window size on blur when the typed value exceeds it', async () => {
    await renderViewer();
    const input = screen.getByRole('spinbutton', { name: /time step/i });

    fireEvent.change(input, { target: { value: '25' } }); // 25 > windowSize=20
    fireEvent.blur(input);

    expect(input).toHaveValue(20);
  });

  it('decreasing window size clamps an oversized shift step down to the new window size', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const shiftInput = screen.getByRole('spinbutton', { name: /time step/i });
    const windowInput = screen.getByRole('spinbutton', { name: /window size/i });

    // Set shift step to 15 (valid while window = 20)
    fireEvent.change(shiftInput, { target: { value: '15' } });

    // Decrease window size from 20 to 10 via the − button (step = 10)
    const decreaseWindowBtn = within(containerOf(windowInput)).getByRole('button', {
      name: 'Decrease window size',
    });
    await user.click(decreaseWindowBtn);

    expect(shiftInput).toHaveValue(10);
  });

  it('shift step max attribute updates when window size changes', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const shiftInput = screen.getByRole('spinbutton', { name: /time step/i });
    const windowInput = screen.getByRole('spinbutton', { name: /window size/i });

    const decreaseWindowBtn = within(containerOf(windowInput)).getByRole('button', {
      name: 'Decrease window size',
    });
    await user.click(decreaseWindowBtn); // 20 → 10

    expect(shiftInput).toHaveAttribute('max', '10');
  });
});

describe('EegViewer — keyboard navigation', () => {
  // tMax=30, windowSize=20 (initial), startTime=0 (initial), shiftTimeStepSize=5 (initial)
  const viewer = () => screen.getByTestId('eeg-viewer-container');

  it('renders a keyboard shortcuts hint with a tooltip', async () => {
    await renderViewer();
    expect(screen.getByRole('tooltip')).toHaveTextContent(/keyboard navigation/i);
  });

  it('clicking the viewer background focuses it', async () => {
    await renderViewer();
    fireEvent.mouseDown(viewer());
    expect(viewer()).toHaveFocus();
  });

  it('clicking a button does not move focus to the viewer container', async () => {
    const user = userEvent.setup();
    await renderViewer();
    const zoomInBtn = within(containerOf(screen.getByText('Range (µV)'))).getByRole('button', {
      name: 'Zoom in',
    });

    await user.click(zoomInBtn);

    expect(viewer()).not.toHaveFocus();
  });

  it('ArrowUp halves the range (zoom in)', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    UplotReactMock.mockClear();
    fireEvent.keyDown(viewer(), { key: 'ArrowUp' });

    const [yMin, yMax] = UplotReactMock.mock.calls[0][0].options.scales.y.range;
    expect(yMin).toBeCloseTo((-AUTO_FIT_Y_SCALE / 2) * OVERDRAW, 3);
    expect(yMax).toBeCloseTo((AUTO_FIT_Y_SCALE / 2) * OVERDRAW, 3);
  });

  it('ArrowDown doubles the range (zoom out)', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    UplotReactMock.mockClear();
    fireEvent.keyDown(viewer(), { key: 'ArrowDown' });

    const [yMin, yMax] = UplotReactMock.mock.calls[0][0].options.scales.y.range;
    expect(yMin).toBeCloseTo(-AUTO_FIT_Y_SCALE * 2 * OVERDRAW, 3);
    expect(yMax).toBeCloseTo(AUTO_FIT_Y_SCALE * 2 * OVERDRAW, 3);
  });

  it('ArrowRight pans forward by the shift step', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    UplotReactMock.mockClear();
    fireEvent.keyDown(viewer(), { key: 'ArrowRight' });

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(5);
  });

  it('ArrowLeft pans backward by the shift step', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    fireEvent.keyDown(viewer(), { key: 'ArrowRight' }); // startTime 0 → 5
    UplotReactMock.mockClear();
    fireEvent.keyDown(viewer(), { key: 'ArrowLeft' }); // startTime 5 → 0

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(0);
  });

  it('PageDown jumps forward by one window, clamped to tMax − windowSize', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    UplotReactMock.mockClear();
    fireEvent.keyDown(viewer(), { key: 'PageDown' });

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(10); // min(tMax-windowSize, 0+windowSize) = min(10, 20) = 10
    expect(range[1]).toBe(30);
  });

  it('PageUp jumps backward by one window, clamped at 0', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    fireEvent.keyDown(viewer(), { key: 'PageDown' }); // startTime 0 → 10
    UplotReactMock.mockClear();
    fireEvent.keyDown(viewer(), { key: 'PageUp' }); // startTime 10 → 0

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(0);
  });

  it('Home jumps to the beginning of the recording', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    fireEvent.keyDown(viewer(), { key: 'ArrowRight' }); // startTime 0 → 5
    UplotReactMock.mockClear();
    fireEvent.keyDown(viewer(), { key: 'Home' });

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(0);
  });

  it('End jumps to the end of the recording', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    UplotReactMock.mockClear();
    fireEvent.keyDown(viewer(), { key: 'End' });

    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[1]).toBeCloseTo(TMAX, 5);
  });

  it('does not respond to keyboard shortcuts while an input is focused', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();
    const rangeInput = screen.getByRole('spinbutton', { name: /range/i });

    UplotReactMock.mockClear();
    fireEvent.keyDown(rangeInput, { key: 'ArrowUp' });

    expect(UplotReactMock).not.toHaveBeenCalled();
  });
});

describe('EegViewer — time shift clamping', () => {
  // tMax=30, windowSize=20 → valid startTime range is [0, 10]
  const shiftControls = () => {
    const input = screen.getByRole('spinbutton', { name: /time step/i });
    const scope = within(input.closest('div'));
    return {
      backwardBtn: scope.getByRole('button', { name: 'Shift backward' }),
      forwardBtn: scope.getByRole('button', { name: 'Shift forward' }),
    };
  };

  it('forward shift clamps at tMax − windowSize', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();

    // Set a step large enough to overshoot in one click (25 > tMax−windowSize=10)
    fireEvent.change(screen.getByRole('spinbutton', { name: /time step/i }), {
      target: { value: '25' },
    });

    const { forwardBtn } = shiftControls();
    UplotReactMock.mockClear();
    await user.click(forwardBtn); // >

    // startTime should be clamped at tMax − windowSize = 10, not 25
    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(10);
    expect(range[1]).toBe(30); // startTime + windowSize = 10 + 20
  });

  it('clicking forward when already at tMax − windowSize causes no re-render', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();
    const { forwardBtn } = shiftControls();

    // step=5: two clicks reach the ceiling (0 → 5 → 10 = tMax − windowSize)
    await user.click(forwardBtn);
    await user.click(forwardBtn);

    // Third click: clamped value equals current state → React skips re-render
    UplotReactMock.mockClear();
    await user.click(forwardBtn);
    expect(UplotReactMock).not.toHaveBeenCalled();
  });

  it('backward shift clamps at 0', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const user = userEvent.setup();
    await renderViewer();
    const { backwardBtn, forwardBtn } = shiftControls();

    // Set a step large enough to undershoot in one click from any position
    fireEvent.change(screen.getByRole('spinbutton', { name: /time step/i }), {
      target: { value: '25' },
    });
    await user.click(forwardBtn); // first move forward so < has somewhere to go

    UplotReactMock.mockClear();
    await user.click(backwardBtn); // <

    // startTime should be clamped at 0, not negative
    const range = UplotReactMock.mock.calls[0][0].options.scales.x.range;
    expect(range[0]).toBe(0);
    expect(range[1]).toBe(20); // 0 + windowSize
  });
});

describe('EegViewer — onViewReady callback', () => {
  it('calls onViewReady once the first measurement lands', async () => {
    const onViewReady = vi.fn();
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        onViewReady={onViewReady}
      />
    );

    // ResizeObserver fires synchronously in the mock, so plotWidth > 0 right away —
    // onViewReady fires immediately, independent of the (async) buffer load.
    expect(onViewReady).toHaveBeenCalledTimes(1);

    // Mounting also kicks off some background work (loading electrode positions, loading
    // the EEG buffer) that only finishes after the check above. Wait for it here so it
    // doesn't spill over into whichever test runs next.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  });
});

describe('EegViewer — loading toast', () => {
  beforeEach(async () => {
    const { default: toast } = await import('react-hot-toast');
    toast.loading.mockClear();
    toast.success.mockClear();
    toast.dismiss.mockClear();
  });

  it('shows a loading toast while the initial buffer loads, then a success toast', async () => {
    const { default: toast } = await import('react-hot-toast');
    const provider = makeProvider();
    render(<EegViewer provider={provider} channelNames={provider.channelNames} />);

    // Initial buffer hasn't resolved yet — loading toast shown, success toast not yet.
    expect(toast.loading).toHaveBeenCalledWith('Loading EEG data…', { id: expect.any(String) });
    expect(toast.success).not.toHaveBeenCalled();

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Buffer has loaded — the same toast id is updated to a success message.
    const loadingId = toast.loading.mock.calls[0][1].id;
    expect(toast.success).toHaveBeenCalledWith('EEG data loaded!', { id: loadingId });
  });

  it('dismisses the loading toast on unmount', async () => {
    const { default: toast } = await import('react-hot-toast');
    const provider = makeProvider();
    const { unmount } = render(
      <EegViewer provider={provider} channelNames={provider.channelNames} />
    );

    const loadingId = toast.loading.mock.calls[0][1].id;
    unmount();

    expect(toast.dismiss).toHaveBeenCalledWith(loadingId);
  });
});

describe('EegViewer — loading spinner', () => {
  const spinner = () => screen.queryByTestId('eeg-loading-spinner');

  // A promise plus the function that resolves it, to hold a load or filter run in progress
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  };

  it('shows a spinner while the first buffer loads, and hides it once the traces are drawn', async () => {
    const provider = makeProvider();
    const chunk = deferred();
    const realGetChunk = provider.getChunk.getMockImplementation();
    provider.getChunk.mockImplementationOnce((start, end) =>
      chunk.promise.then(() => realGetChunk(start, end))
    );
    render(<EegViewer provider={provider} channelNames={provider.channelNames} />);

    expect(spinner()).toBeInTheDocument();

    await act(async () => chunk.resolve());
    await waitFor(() => expect(spinner()).not.toBeInTheDocument());
  });

  it('shows a spinner after jumping past the buffered data, until the new buffer is drawn', async () => {
    // 1000 s at 1 Hz: the first buffer (window 20 s + 15 windows of margin) ends at 320 s
    const LONG_TMAX = 1000;
    const times = Array.from({ length: LONG_TMAX }, (_, i) => i);
    const chunk = deferred();
    const getLongChunk = async (start, end) => {
      const inRange = times.filter((t) => t >= start && t <= end);
      return {
        timestamps: Float32Array.from(inRange),
        channels: channelNames.map(() => Float32Array.from(inRange, () => 1)),
      };
    };
    const provider = {
      channelNames,
      fs: 1,
      tMax: LONG_TMAX,
      getChunk: vi
        .fn(getLongChunk)
        .mockImplementationOnce(getLongChunk) // first buffer: loads right away
        .mockImplementationOnce((start, end) => chunk.promise.then(() => getLongChunk(start, end))),
    };
    const user = userEvent.setup();
    await renderViewer(provider);
    expect(spinner()).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Jump to end' }));
    expect(spinner()).toBeInTheDocument();

    // the reload is throttled, so wait until it has actually asked for the new buffer
    await waitFor(() => expect(provider.getChunk).toHaveBeenCalledTimes(2));
    await act(async () => chunk.resolve());
    await waitFor(() => expect(spinner()).not.toBeInTheDocument());
  });

  it('hides the spinner at the very end of a long, high-rate recording', async () => {
    // 10 h at 2048 Hz: Float32 sample times near the end round off by more than a sample,
    // so the spinner must not judge coverage from them. Two samples per chunk stand in for the
    // buffer; their times are rounded the way the loaders' Float32Arrays round them.
    const fs = 2048;
    const tMax = (36000 * fs + 4) / fs;
    const getChunk = vi.fn(async (start, end) => ({
      timestamps: Float32Array.from([start, end - 1 / fs]),
      channels: channelNames.map(() => Float32Array.from([1, 1])),
    }));
    const user = userEvent.setup();
    await renderViewer({ channelNames, fs, tMax, getChunk });

    await user.click(screen.getByRole('button', { name: 'Jump to end' }));

    await waitFor(() => expect(spinner()).not.toBeInTheDocument());
  });

  it('shows a spinner while the traces are re-filtered for a new montage', async () => {
    const { filterMontageRows } = await import('@/utils/eegViewerUtils');
    const user = userEvent.setup();
    await renderViewer();
    expect(spinner()).not.toBeInTheDocument();

    const filterRun = deferred();
    const realFilter = filterMontageRows.getMockImplementation();
    filterMontageRows.mockImplementationOnce((...args) =>
      filterRun.promise.then(() => realFilter(...args))
    );
    await user.selectOptions(screen.getByTestId('montage-template-select'), 'average');
    expect(spinner()).toBeInTheDocument();

    await act(async () => filterRun.resolve());
    await waitFor(() => expect(spinner()).not.toBeInTheDocument());
  });
});

// ── Montage / re-referencing ──────────────────────────────────────────────────
// CHANNEL_DATA per sample: EEG1=[1,2,3,4], EEG2=[4,5,6,7], EEG3=[7,8,9,10].
// Cross-channel mean per sample is [4,5,6,7], so e.g. average-referenced
// EEG1 = [1-4, 2-5, 3-6, 4-7] = [-3,-3,-3,-3].

describe('EegViewer — montage', () => {
  // Referencing used to be a global dropdown in the toolbar; it now lives entirely in the
  // montage editor (per-row), so only the button that opens that editor should remain here.
  it('renders a Montage button and no separate reference dropdown', async () => {
    await renderViewer();
    expect(screen.getByRole('button', { name: 'Montage' })).toBeInTheDocument();
    expect(screen.queryByLabelText(/montage/i)).not.toBeInTheDocument();
  });

  it("shows each channel's raw, unreferenced samples when no montage rows are configured", async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    // mock.calls mixes every channel's uPlot instance plus the fixed x-axis strip (data has
    // no [1] there). Per-row calls always have 2-element data, in channelNames order, so
    // every 3rd one starting at index 0 is EEG1's — take the last for the settled render.
    const perRowCalls = UplotReactMock.mock.calls.filter((c) => c[0].data.length === 2);
    const eeg1Calls = perRowCalls.filter((_, i) => i % channelNames.length === 0);
    const eeg1Data = Array.from(eeg1Calls.at(-1)[0].data[1]);
    expect(eeg1Data).toEqual([1, 2, 3]);
  });
});

describe('eeg plot resize handle', () => {
  const setup = async () => {
    await renderViewer();
    const row = screen.getByTestId('eeg-plot-row');
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({ height: 400 });
    return row;
  };

  it('renders a resize handle', async () => {
    await setup();
    expect(screen.getByTestId('eeg-plot-resize-handle')).toBeInTheDocument();
  });

  // The drag/clamp math itself (raise/lower, floor clamping, stopping after mouseup) is
  // unit-tested directly in useRowResize.test.jsx. This smoke test only confirms
  // EegViewer actually wires a real drag on its own resize handle through to the row's
  // min-height, with its own MIN_PLOT_ROW_HEIGHT floor.
  it('wires drags on its own resize handle through to the plot row min-height', async () => {
    const row = await setup();
    fireEvent.mouseDown(screen.getByTestId('eeg-plot-resize-handle'), { clientY: 0 });
    fireEvent.mouseMove(window, { clientY: 150 });
    fireEvent.mouseUp(window);

    expect(row.style.minHeight).toBe('550px'); // 400 (starting height) + 150 (drag delta)
  });

  it('eegviewer is reset to minHeight when double clicking the resize handle bar', async () => {
    const row = await setup();
    const handle = screen.getByTestId('eeg-plot-resize-handle');
    // drag the handle to (to 700px (400 = 300))
    fireEvent.mouseDown(handle, { clientY: 0 });
    fireEvent.mouseMove(window, { clientY: 300 });
    fireEvent.mouseUp(window);
    // double-click the handle to reset it: two clicks, which a double tap also sends
    fireEvent.click(handle);
    fireEvent.click(handle);
    expect(row.style.minHeight).toBe('350px');
  });
});

describe('EegViewer — topography always uses the common-average reference', () => {
  it('topography voltages are average-referenced, unconditionally (no montage prop to toggle)', async () => {
    await renderViewer();

    // Open the topography viewer at the mocked click timepoint
    await enableTopoAndClick();
    // matched channels are EEG1 (idx0) and EEG2 (idx1); raw values at the clicked sample
    // are EEG1=4, EEG2=7. Cross-channel mean at that sample = (4+7+10)/3 = 7 (all three
    // channels are non-bad by default) → EEG1: 4-7=-3, EEG2: 7-7=0.
    expect(screen.getByTestId('topo-voltages').textContent).toBe('-3,0');
  });

  it('keeps the voltages of the clicked moment after moving far away', async () => {
    // the end of the recording needs another buffer, without the clicked 5 s
    const provider = makeLongProvider();
    await renderViewer(provider);
    await enableTopoAndClick(); // at 5 s: 5, 10, 30 with average 15
    expect(screen.getByTestId('topo-voltages').textContent).toBe('-10,-5');

    fireEvent.keyDown(screen.getByTestId('eeg-viewer-container'), { key: 'End' });
    await waitFor(() => expect(provider.getChunk).toHaveBeenCalledTimes(2));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('topo-voltages').textContent).toBe('-10,-5');
  });
});

// ── Channel-name auto-detection (EEG vs SEEG) ─────────────────────────────────
// channelNames = ['EEG1','EEG2','EEG3'] against MOCK_ELC (labels EEG1, EEG2, Cz):
// electrodeContactShapeRatio = 3/3 = 1.0, but standard1005MatchRatio = 2/3 ≈ 0.67
// (not < 0.3), so this fixture is detected as scalp EEG, not intracranial.

const INTRACRANIAL_CHANNEL_NAMES = ['B1', 'B2', "B'1"]; // primed group — always detected as SEEG

const makeIntracranialProvider = () => ({
  channelNames: INTRACRANIAL_CHANNEL_NAMES,
  fs: 1,
  tMax: TMAX,
  getChunk: vi.fn(async (start, end) => {
    const indices = TIMESTAMPS.map((_, i) => i).filter(
      (i) => TIMESTAMPS[i] >= start && TIMESTAMPS[i] <= end
    );
    return {
      timestamps: Float32Array.from(indices.map((i) => TIMESTAMPS[i])),
      channels: CHANNEL_DATA.map((values) => Float32Array.from(indices.map((i) => values[i]))),
    };
  }),
});

describe('EegViewer — recording type detection', () => {
  // There's no manual EEG/SEEG toggle anymore — intracranial-mode is derived from a
  // majority vote over per-channel channelSettings, which itself is seeded from
  // useElectrodeMatching's channel-name auto-detection the first time each channel is
  // seen. These tests exercise how EegViewer wires that derived state into its children
  // (EegTopoViewer); the detection heuristic itself is unit-tested directly in
  // useElectrodeMatching.test.js.
  beforeEach(async () => {
    const { default: toast } = await import('react-hot-toast');
    toast.mockClear();
  });

  it('disables the topo toggle for an intracranial-shaped recording with no known electrode positions at all', async () => {
    const provider = makeIntracranialProvider();
    render(<EegViewer provider={provider} channelNames={provider.channelNames} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Nothing can ever be mapped without positions — the toggle must stay disabled rather
    // than let the user open a permanently-empty topo window.
    expect(screen.getByRole('button', { name: /topograph map/i })).toBeDisabled();
  });

  it('keeps matched empty for an intracranial-shaped recording whose custom positions do not match any channel, even though fsaverage_1005 was fetched', async () => {
    const provider = makeIntracranialProvider();
    // A position file is loaded (so the topo toggle is enabled), but none of its labels
    // match this recording's channel names — mirrors loading the wrong patient's/montage's
    // position file, as opposed to no file at all (which is covered by the "disables the
    // topo toggle" test above and can no longer reach this code path via the UI).
    const customElectrodes = [{ label: 'X1', x: 0, y: 0, z: 0 }];
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        customElectrodes={customElectrodes}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await enableTopoAndClick();

    // All 3 channels default to type 'seeg' (auto-detected intracranial), so the mesh's
    // "EEG channels mapped" denominator is 0 too, not the recording's total channel count.
    expect(screen.getByText(/0\s*\/\s*0\s*channels mapped/i)).toBeTruthy();
    expect(screen.getByTestId('topo-is-intracranial')).toHaveTextContent('true');
  });

  it('re-derives intracranial-mode from channel-name auto-detection when a new recording is loaded', async () => {
    const scalpProvider = makeProvider(); // scalp-shaped fixture
    const { rerender } = render(
      <EegViewer provider={scalpProvider} channelNames={scalpProvider.channelNames} />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await enableTopoAndClick();
    expect(screen.getByTestId('topo-is-intracranial')).toHaveTextContent('false');

    const intracranialProvider = makeIntracranialProvider();
    rerender(
      <EegViewer provider={intracranialProvider} channelNames={intracranialProvider.channelNames} />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId('topo-is-intracranial')).toHaveTextContent('true')
    );
  });
});

describe('EegViewer — lifted electrode state callback', () => {
  it('calls onElectrodeSnapshotChange with the current mode, matched channels, and voltages', async () => {
    const onElectrodeSnapshotChange = vi.fn();
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        onElectrodeSnapshotChange={onElectrodeSnapshotChange}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onElectrodeSnapshotChange).toHaveBeenCalledWith(
      expect.objectContaining({ isIntracranial: false, voltages: [] })
    );

    onElectrodeSnapshotChange.mockClear();
    await act(async () => {
      capturedClickHandler?.();
    });

    // Always common-average-referenced now (see the topography describe block above):
    // cross-channel mean at this sample = (4+7+10)/3 = 7 → EEG1: 4-7=-3, EEG2: 7-7=0.
    expect(onElectrodeSnapshotChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ isIntracranial: false, voltages: [-3, 0] })
    );
  });
});

describe('EegViewer — customElectrodes prop', () => {
  const CUSTOM_ELECTRODES = [{ label: 'EEG3', x: 1, y: 1, z: 1 }];

  it('uses customElectrodes instead of the standard template when provided', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        customElectrodes={CUSTOM_ELECTRODES}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await enableTopoAndClick();

    // Only EEG3 matches the custom template, vs EEG1+EEG2 in the standard one.
    expect(screen.getByText(/1\s*\/\s*3\s*channels mapped/i)).toBeTruthy();
  });

  it('forwards customElecPosFileName to EegTopoViewer as customFileName', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        customElectrodes={CUSTOM_ELECTRODES}
        customElecPosFileName="my_positions"
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await enableTopoAndClick();

    expect(screen.getByTestId('topo-custom-filename')).toHaveTextContent('my_positions');
  });
});

// PatientView links the rotation of the topography and the images only while both show something
describe('EegViewer — onTopoHasContentChange prop', () => {
  const POSITIONS = [
    { label: 'EEG1', x: 80, y: 0, z: 0 },
    { label: 'EEG2', x: 0, y: 80, z: 0 },
    { label: 'EEG3', x: -80, y: 0, z: 0 },
    { label: 'Cz', x: 0, y: 0, z: 80 },
  ];

  it.each([
    ['true with enough electrodes for the 3D map', POSITIONS, true],
    ['false with fewer than 4 electrodes, where there is no map', POSITIONS.slice(0, 3), false],
  ])('reports %s', async (_, customElectrodes, expected) => {
    const onTopoHasContentChange = vi.fn();
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        customElectrodes={customElectrodes}
        onTopoHasContentChange={onTopoHasContentChange}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await enableTopoAndClick();

    expect(onTopoHasContentChange).toHaveBeenLastCalledWith(expected);
  });
});

describe('EegViewer — persistent electrode position dropzone', () => {
  it('renders a dropzone for electrode positions, inverse solution and montage even while the topography window is closed', async () => {
    await renderViewer();
    expect(screen.queryByTestId('eeg-topo-viewer')).toBeNull();
    expect(
      screen.getByText('Browse or drop electrode positions / inverse solution / montage')
    ).toBeInTheDocument();
  });

  // The zone only hands its files on: the shared intake (useFileIntake, tested on its own) sorts
  // them into electrode positions, inverse solutions, montages, imaging and so on
  it('hands a dropped file to onFiles', async () => {
    const onFiles = vi.fn();
    const provider = makeProvider();
    render(
      <EegViewer provider={provider} channelNames={provider.channelNames} onFiles={onFiles} />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const mtgFile = new File(['<Montage/>'], 'my_montage.mtg');
    const zone = screen
      .getByText('Browse or drop electrode positions / inverse solution / montage')
      .closest('div[class]');
    fireEvent.drop(zone, { dataTransfer: { files: [mtgFile] } });

    await waitFor(() =>
      expect(onFiles).toHaveBeenCalledWith([{ file: mtgFile, path: 'my_montage.mtg' }])
    );
  });

  it('hands a picked file to onFiles', async () => {
    const onFiles = vi.fn();
    const provider = makeProvider();
    render(
      <EegViewer provider={provider} channelNames={provider.channelNames} onFiles={onFiles} />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const file = new File(['# ASA electrode file'], 'custom.elc');
    const input = document.querySelector('input[type="file"]');
    await userEvent.upload(input, file);

    await waitFor(() => expect(onFiles).toHaveBeenCalledWith([{ file, path: 'custom.elc' }]));
  });

  // StatusLed's own props→color/title mapping is unit-tested directly in
  // StatusLed.test.jsx. These tests are a different axis: do they verify EegViewer computes
  // the right matchCount/totalCount/isGoodMatch for a given channel/template scenario —
  // color is kept as the observable proof that the MIN_STANDARD_MATCH_COUNT_FOR_LED
  // threshold was actually crossed (or not), not just that a number was rendered.
  it('shows the electrode position LED with the fsaverage_1005 match count, colored red, when the match is below the minimum threshold', async () => {
    await renderViewer();

    expect(screen.getByText('Electrode Position')).toBeInTheDocument();
    // MOCK_TSV matches 2 of the 3 test channel names — well under the 19 required for a
    // usable topography, so the count is shown but the LED reads red, not blue.
    const led = screen.getByTitle(
      'Using default fsaverage 10-05 (FreeSurfer) template (2/3 channels matched)'
    );
    expect(led).toBeInTheDocument();
    expect(led.querySelector('span')).toHaveClass('bg-red-600/50');
    expect(screen.getByText('Inverse Solution')).toBeInTheDocument();
    expect(screen.getByTitle('No inverse solution loaded')).toBeInTheDocument();
  });

  it('shows the electrode position LED with a 0-match count, colored red, when the standard template matches no channels', async () => {
    const provider = makeProvider();
    // No trailing digits — doesn't parse as an electrode-contact shape (unlike e.g.
    // "NoMatch1"), so this stays detected as scalp EEG rather than accidentally SEEG.
    provider.channelNames = ['Marker', 'Trigger'];
    render(<EegViewer provider={provider} channelNames={provider.channelNames} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const led = screen.getByTitle(
      'Using default fsaverage 10-05 (FreeSurfer) template (0/2 channels matched)'
    );
    expect(led).toBeInTheDocument();
    expect(led.querySelector('span')).toHaveClass('bg-red-600/50');
  });

  // Real high-density recordings (e.g. the demo dataset) can share only a handful of
  // labels (like "Cz") with the fsaverage_1005 template out of 200+ channels — a
  // technically non-empty match too sparse to be a usable topography.
  it('shows the electrode position LED as not auto-matched (red) when only a small minority of channels match the standard template', async () => {
    const provider = makeProvider();
    provider.channelNames = ['Cz', 'X1', 'X2']; // MOCK_TSV only matches "Cz" — 1/3, and 1 < 19
    render(<EegViewer provider={provider} channelNames={provider.channelNames} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const led = screen.getByTitle(
      'Using default fsaverage 10-05 (FreeSurfer) template (1/3 channels matched)'
    );
    expect(led).toBeInTheDocument();
    expect(led.querySelector('span')).toHaveClass('bg-red-600/50');
  });

  it('shows the electrode position LED as auto-matched (blue) when the standard template match meets the minimum threshold', async () => {
    // The 19 classic 10-20 names: none are in MOCK_TSV, so the real bundled standard_1020
    // template is the best match, at exactly the 19 the LED needs
    const manyChannelNames = [
      'Fp1',
      'Fp2',
      'F7',
      'F3',
      'Fz',
      'F4',
      'F8',
      'T7',
      'C3',
      'Cz',
      'C4',
      'T8',
      'P7',
      'P3',
      'Pz',
      'P4',
      'P8',
      'O1',
      'O2',
    ];
    const provider = {
      channelNames: manyChannelNames,
      fs: 1,
      tMax: TMAX,
      getChunk: vi.fn(async (start, end) => {
        const indices = TIMESTAMPS.map((_, i) => i).filter(
          (i) => TIMESTAMPS[i] >= start && TIMESTAMPS[i] <= end
        );
        return {
          timestamps: Float32Array.from(indices.map((i) => TIMESTAMPS[i])),
          channels: manyChannelNames.map(() => Float32Array.from(indices.map(() => 0))),
        };
      }),
    };
    render(<EegViewer provider={provider} channelNames={provider.channelNames} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const led = screen.getByTitle('Using default Standard 10-20 template (19/19 channels matched)');
    expect(led).toBeInTheDocument();
    expect(led.querySelector('span')).toHaveClass('bg-blue-500');
  });

  it('shows the electrode position filename in the status LED once customElecPosFileName is provided', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        customElecPosFileName="my_positions"
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // customElectrodes isn't passed here, so the match count is 0/3 — this test only
    // verifies the filename surfaces in the title, not match quality (see the dedicated
    // amber/green match-quality tests below).
    expect(screen.getByTitle('Custom: my_positions (0/3 channels matched)')).toBeInTheDocument();
    expect(screen.getByTitle('No inverse solution loaded')).toBeInTheDocument();
  });

  it('shows the electrode position LED as green when a custom file matches at least 90% of channels', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        customElecPosFileName="my_positions"
        customElectrodes={[
          { label: 'EEG1', x: 0, y: 0, z: 0 },
          { label: 'EEG2', x: 1, y: 1, z: 1 },
          { label: 'EEG3', x: 2, y: 2, z: 2 },
        ]}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const led = screen.getByTitle('Custom: my_positions (3/3 channels matched)');
    expect(led).toBeInTheDocument();
    expect(led.querySelector('span')).toHaveClass('bg-green-500');
  });

  it('shows the electrode position LED as amber when a custom file matches fewer than 90% of channels — likely the wrong file', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        customElecPosFileName="my_positions"
        customElectrodes={[{ label: 'EEG1', x: 0, y: 0, z: 0 }]}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const led = screen.getByTitle('Custom: my_positions (1/3 channels matched)');
    expect(led).toBeInTheDocument();
    expect(led.querySelector('span')).toHaveClass('bg-amber-500');
  });

  it('shows the electrode position LED match count for a custom file even for an intracranial-shaped recording, where the standard template never applies', async () => {
    const provider = makeIntracranialProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        customElecPosFileName="my_positions"
        customElectrodes={[
          { label: 'B1', x: 0, y: 0, z: 0 },
          { label: 'B2', x: 1, y: 1, z: 1 },
        ]}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 2/3 intracranial channels matched — below the 90% custom-match bar, so amber.
    const led = screen.getByTitle('Custom: my_positions (2/3 channels matched)');
    expect(led).toBeInTheDocument();
    expect(led.querySelector('span')).toHaveClass('bg-amber-500');
  });

  it('shows the inverse solution filename in the status LED once inverseSolutionFileName is provided', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="my_inverse_solution"
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Without esiChannelMatchCount/TotalCount passed, no match info — green, no count suffix.
    const led = screen.getByTitle('my_inverse_solution');
    expect(led).toBeInTheDocument();
    expect(led.querySelector('span')).toHaveClass('bg-green-500');
    expect(
      screen.getByTitle(
        'Using default fsaverage 10-05 (FreeSurfer) template (2/3 channels matched)'
      )
    ).toBeInTheDocument();
  });

  it('shows the inverse solution LED green with a match count when every model channel matches', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="my_inverse_solution"
        esiChannelMatchCount={3}
        esiChannelTotalCount={3}
        isEsiChannelMatchGoodForLed={true}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const led = screen.getByTitle('Custom: my_inverse_solution (3/3 channels matched)');
    expect(led).toBeInTheDocument();
    expect(led.querySelector('span')).toHaveClass('bg-green-500');
  });

  it('shows the inverse solution LED amber when only some of the model channels match', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="my_inverse_solution"
        esiChannelMatchCount={2}
        esiChannelTotalCount={3}
        isEsiChannelMatchGoodForLed={false}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const led = screen.getByTitle('Custom: my_inverse_solution (2/3 channels matched)');
    expect(led).toBeInTheDocument();
    expect(led.querySelector('span')).toHaveClass('bg-amber-500');
  });

  it('does not grey out the inverse solution LED for a majority-SEEG recording — reflects the channel match instead', async () => {
    // A majority-SEEG recording can still have a full, correctly-typed match for the
    // channels the model actually needs (see findNonEegChannelsAmongNeeded) — majority alone
    // must not grey the LED out the way it used to.
    const provider = makeIntracranialProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="my_inverse_solution"
        esiChannelMatchCount={3}
        esiChannelTotalCount={3}
        isEsiChannelMatchGoodForLed={true}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const led = screen
      .getByTitle('Custom: my_inverse_solution (3/3 channels matched)')
      .querySelector('span');
    expect(led).toHaveClass('bg-green-500');
    expect(
      screen.queryByTitle('Inverse Solution is not applicable for SEEG recordings')
    ).not.toBeInTheDocument();
  });

  it('hands all files of a mixed drop to onFiles in one call, imaging included, without an error', async () => {
    const { default: toast } = await import('react-hot-toast');
    toast.error.mockClear();
    const onFiles = vi.fn();
    const provider = makeProvider();
    render(
      <EegViewer provider={provider} channelNames={provider.channelNames} onFiles={onFiles} />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // fireEvent.drop (not userEvent.upload): a drop bypasses the input's `accept` filter, like
    // a real OS drag, so the imaging file reaches the zone
    const elcFile = new File(['# ASA electrode file'], 'positions.elc');
    const matFile = new File(['binary'], 'sub-19_inversefilters.mat');
    const niiFile = new File(['binary'], 'sub-01_T1w.nii');
    const zone = screen
      .getByText('Browse or drop electrode positions / inverse solution / montage')
      .closest('div[class]');
    fireEvent.drop(zone, { dataTransfer: { files: [elcFile, matFile, niiFile] } });

    await waitFor(() =>
      expect(onFiles).toHaveBeenCalledWith([
        { file: elcFile, path: 'positions.elc' },
        { file: matFile, path: 'sub-19_inversefilters.mat' },
        { file: niiFile, path: 'sub-01_T1w.nii' },
      ])
    );
    expect(onFiles).toHaveBeenCalledOnce();
    expect(toast.error).not.toHaveBeenCalled();
  });
});

// hoveredLedHighlight only ever tracks one of 'electrodePosition' | 'inverseSolution' | null —
// these tests drive it through the toggle wrapper divs' onMouseEnter/onMouseLeave (rather than
// asserting the state variable directly, which isn't exposed) and observe it through the LED's
// dot class, the same way a user would perceive it.
describe('EegViewer — hovering a disabled toggle highlights the LED that explains why', () => {
  it('highlights the Electrode Position LED red while hovering the disabled topo toggle, and reverts on unhover', async () => {
    const provider = makeIntracranialProvider();
    render(<EegViewer provider={provider} channelNames={provider.channelNames} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const topoButton = screen.getByRole('button', { name: /topograph map/i });
    expect(topoButton).toBeDisabled();
    const led = screen.getByTitle('No electrode position loaded').querySelector('span');
    expect(led).toHaveClass('bg-red-600/50');

    // The handler lives on the toggle's wrapper div, not the (disabled) button itself.
    await userEvent.hover(topoButton.parentElement);
    expect(led).toHaveClass('bg-red-600');
    expect(led).not.toHaveClass('bg-red-600/50');

    await userEvent.unhover(topoButton.parentElement);
    expect(led).toHaveClass('bg-red-600/50');
  });

  it('highlights the Electrode Position LED red while hovering the disabled 3D-render toggle', async () => {
    const provider = makeIntracranialProvider();
    render(<EegViewer provider={provider} channelNames={provider.channelNames} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const renderButton = screen.getByRole('button', { name: /3d electrode rendering/i });
    expect(renderButton).toBeDisabled();
    const led = screen.getByTitle('No electrode position loaded').querySelector('span');

    await userEvent.hover(renderButton.parentElement);
    expect(led).toHaveClass('bg-red-600');

    await userEvent.unhover(renderButton.parentElement);
    expect(led).toHaveClass('bg-red-600/50');
  });

  it('highlights the Inverse Solution LED red while hovering the disabled ESI toggle, leaving the Electrode Position LED untouched', async () => {
    await renderViewer();

    const esiButton = screen.getByRole('button', { name: /electrical source imaging/i });
    expect(esiButton).toBeDisabled();
    const inverseLed = screen.getByTitle('No inverse solution loaded').querySelector('span');
    // Default renderViewer() scenario: fsaverage_1005 matches 2/3 channels — below threshold,
    // so this LED is already red on its own merits, unrelated to any hover.
    const electrodeLed = screen
      .getByTitle('Using default fsaverage 10-05 (FreeSurfer) template (2/3 channels matched)')
      .querySelector('span');

    await userEvent.hover(esiButton.parentElement);
    expect(inverseLed).toHaveClass('bg-red-600');
    expect(inverseLed).not.toHaveClass('bg-red-600/50');
    // Only the LED matching the hovered toggle's reason lights up — a highlight isn't
    // broadcast to every red LED on screen.
    expect(electrodeLed).toHaveClass('bg-red-600/50');
    expect(electrodeLed).not.toHaveClass('bg-red-600');

    await userEvent.unhover(esiButton.parentElement);
    expect(inverseLed).toHaveClass('bg-red-600/50');
  });

  it('does not turn the Inverse Solution LED red for the disabled ESI toggle when it is already amber for a different reason (a poor channel match)', async () => {
    // highlighted only ever affects StatusLed's red (off) branch (see its own doc comment)
    // — an amber LED (file loaded, poor match) must stay amber when the disabled ESI
    // toggle is hovered, not get forced red.
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="my_inverse_solution"
        esiChannelMatchCount={1}
        esiChannelTotalCount={2}
        isEsiChannelMatchGoodForLed={false}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const esiButton = screen.getByRole('button', { name: /electrical source imaging/i });
    expect(esiButton).toBeDisabled();
    const led = screen
      .getByTitle('Custom: my_inverse_solution (1/2 channels matched)')
      .querySelector('span');
    expect(led).toHaveClass('bg-amber-500');

    await userEvent.hover(esiButton.parentElement);
    expect(led).toHaveClass('bg-amber-500');
  });
});

describe('EegViewer — bad channel filtering', () => {
  it('hides a channel from the waveform view once marked bad and applied', async () => {
    await renderViewer();
    channelNames.forEach((name) => expect(screen.getByText(name)).toBeTruthy());

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-bad-EEG2'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(screen.getByText('EEG1')).toBeTruthy();
    expect(screen.queryByText('EEG2')).toBeNull();
    expect(screen.getByText('EEG3')).toBeTruthy();
  });

  it("still shows the remaining channels' own data after a bad channel is hidden", async () => {
    // Within the default 20s window, EEG3's values are [7,8,9] — distinct from EEG1's
    // [1,2,3] and EEG2's [4,5,6]. If hiding EEG2 shifted the remaining rows' indices
    // instead of preserving each row's original index, EEG3 would render EEG2's data.
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-bad-EEG2'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    // Search from the most recent render backward, so a stale call from before the
    // commit can't hide a regression in the post-commit render.
    const eeg3Call = [...UplotReactMock.mock.calls]
      .reverse()
      .find((call) => call[0].data?.[1]?.includes(7));
    expect(eeg3Call).toBeTruthy();
    expect(Array.from(eeg3Call[0].data[1])).toEqual([7, 8, 9]);
  });
});

describe('EegViewer — bad channels excluded from topography/connectome/ESI', () => {
  it("excludes a bad channel's electrode from the topography match count and voltages", async () => {
    const provider = makeProvider();
    render(<EegViewer provider={provider} channelNames={provider.channelNames} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-bad-EEG1'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    await enableTopoAndClick();

    // MOCK_TSV matches EEG1 and EEG2 (Cz has no corresponding channel) — with EEG1 bad,
    // only EEG2's electrode remains, and the average reference now excludes EEG1 too:
    // (7+10)/2 = 8.5 → EEG2: 7-8.5 = -1.5.
    expect(screen.getByText('1 / 3 channels mapped')).toBeTruthy();
    expect(screen.getByTestId('topo-voltages').textContent).toBe('-1.5');
  });

  it("zeroes a bad channel's voltage in the all-channel snapshot fed to ESI, without dropping it from the array", async () => {
    const onChannelSnapshotChange = vi.fn();
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        onChannelSnapshotChange={onChannelSnapshotChange}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-bad-EEG1'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    onChannelSnapshotChange.mockClear();
    await act(async () => {
      capturedClickHandler?.();
    });

    // EEG1 is bad → zeroed, not dropped (the array stays channelNames-aligned for ESI's
    // inverse-solution model). Average reference excludes EEG1: (7+10)/2 = 8.5 →
    // EEG2: 7-8.5=-1.5, EEG3: 10-8.5=1.5.
    expect(onChannelSnapshotChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ voltages: [0, -1.5, 1.5] })
    );
  });
});

describe('EegViewer — 3D mesh only includes EEG-typed channels', () => {
  it("excludes a channel retyped to SEEG from the mesh's matched electrodes and voltages", async () => {
    await renderViewer();
    await enableTopoAndClick();

    // MOCK_TSV matches EEG1 and EEG2 (EEG3 has no template position) — both default to
    // type 'eeg', so both feed the mesh.
    expect(screen.getByText('2 / 3 channels mapped')).toBeTruthy();
    expect(screen.getByTestId('topo-voltages').textContent).toBe('-3,0');

    // Retype EEG1 to SEEG — like marking a channel bad, this removes it from the average of the
    // EEG channels, and from what the scalp mesh is built from.
    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.selectOptions(screen.getByTestId('channel-type-EEG1'), 'seeg');
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    // Only EEG2 (still typed eeg) remains, now minus the average of EEG2 and EEG3 (1.5 higher
    // than the average of all three). Denominator drops to 2 (EEG2+EEG3, the
    // now-eeg-typed channels), not 3 — EEG1 no longer counts once it's retyped away from eeg.
    expect(screen.getByText('1 / 2 channels mapped')).toBeTruthy();
    expect(screen.getByTestId('topo-voltages').textContent).toBe('-1.5');
  });
});

// ── Montage row wiring ──────────────────────────────────────────────────────
// CHANNEL_DATA per sample, within the default 20s window: EEG1=[1,2,3], EEG2=[4,5,6].

describe('EegViewer — montage row wiring', () => {
  it('falls back to the plain non-bad channel list when no montage rows are configured', async () => {
    await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    channelNames.forEach((name) => expect(screen.getByText(name)).toBeTruthy());
  });

  it('displays only the configured montage rows once any are added, instead of the full channel list', async () => {
    await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-select-EEG1'));
    await userEvent.click(screen.getByTestId('add-selected-button'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(screen.getByText('EEG1')).toBeTruthy();
    expect(screen.queryByText('EEG2')).toBeNull();
    expect(screen.queryByText('EEG3')).toBeNull();
  });

  it('names a bipolar montage row "channel - reference" and plots channel-minus-reference data', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const { container } = await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-select-EEG1'));
    await userEvent.click(screen.getByTestId('add-selected-button'));

    const referenceSelect = container.querySelector('[data-testid^="reference-"]');
    await userEvent.selectOptions(referenceSelect, 'EEG2');
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(screen.getByText('EEG1 - EEG2')).toBeTruthy();

    // EEG1=[1,2,3], EEG2=[4,5,6] → EEG1 - EEG2 = [-3,-3,-3]
    const rowCall = [...UplotReactMock.mock.calls]
      .reverse()
      .find((call) => call[0].data?.[1]?.length === 3);
    expect(rowCall).toBeTruthy();
    expect(Array.from(rowCall[0].data[1])).toEqual([-3, -3, -3]);
  });

  it('does not display a montage row whose source channel is bad', async () => {
    await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-select-EEG1'));
    await userEvent.click(screen.getByTestId('add-selected-button'));
    await userEvent.click(screen.getByTestId('channel-bad-EEG1'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(screen.queryByText('EEG1')).toBeNull();
  });

  it('does not display a montage row whose reference channel is bad', async () => {
    const { container } = await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-select-EEG1'));
    await userEvent.click(screen.getByTestId('add-selected-button'));

    const referenceSelect = container.querySelector('[data-testid^="reference-"]');
    await userEvent.selectOptions(referenceSelect, 'EEG2');
    await userEvent.click(screen.getByTestId('channel-bad-EEG2'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(screen.queryByText('EEG1 - EEG2')).toBeNull();
    expect(screen.queryByText('EEG1')).toBeNull();
  });
});

describe('EegViewer — montage template dropdown', () => {
  const dropdownOptions = () =>
    Array.from(screen.getByTestId('montage-template-select').options).map((o) => o.value);

  it('asks for the templates that fit this recording', async () => {
    await renderViewer();

    expect(montageTemplatesMock.lastProps).toEqual({
      channelNames,
      standardTemplateId: 'fsaverage_1005', // MOCK_TSV stands in for this template
      detectedIsSeeg: false,
    });
  });

  it('does not offer CAR for an SEEG recording', async () => {
    await renderViewer(makeIntracranialProvider());

    expect(dropdownOptions()).toEqual(['none', 'custom']);
  });

  // An average-referenced montage can still be built in the editor — the dropdown then has
  // to be able to show it, or it would read "No montage" for a montage that isn't.
  it('still shows CAR for an SEEG recording while that is the active montage', async () => {
    await renderViewer(makeIntracranialProvider());

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.selectOptions(screen.getByTestId('add-by-type-select'), 'seeg');
    await userEvent.click(screen.getByTestId('add-by-type-button'));
    await userEvent.selectOptions(screen.getByTestId('bulk-reference-select'), 'average');
    await userEvent.click(screen.getByTestId('bulk-reference-apply-button'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(screen.getByTestId('montage-template-select')).toHaveValue('average');
  });

  it('defaults to "No montage", with "Custom montage" disabled before any montage has been built', async () => {
    await renderViewer();

    expect(screen.getByTestId('montage-template-select')).toHaveValue('none');
    // the closed dropdown shows only this text, so it has to say what the dropdown is for
    expect(screen.getByRole('option', { name: 'No montage' }).selected).toBe(true);
    const options = Array.from(screen.getByTestId('montage-template-select').options).map(
      (option) => option.value
    );
    expect(options).toEqual(['none', 'custom', 'average']);
    // listed so it can be found, but there's nothing to restore yet — and it says so
    expect(screen.getByRole('option', { name: 'Custom montage (none set)' })).toBeDisabled();
  });

  it('disables the template select while the montage editor is open, and re-enables it once closed', async () => {
    await renderViewer();

    expect(screen.getByTestId('montage-template-select')).not.toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    expect(screen.getByTestId('montage-template-select')).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(screen.getByTestId('montage-template-select')).not.toBeDisabled();
  });

  it('replaces the waveform rows with one average-referenced row per channel when "Common Average Reference" is picked', async () => {
    await renderViewer();

    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'average');

    channelNames.forEach((name) => expect(screen.getByText(`${name} - Avg`)).toBeTruthy());
  });

  it('falls back to the plain channel list when "None" is picked after "Common Average Reference"', async () => {
    await renderViewer();

    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'average');
    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'none');

    channelNames.forEach((name) => expect(screen.getByText(name)).toBeTruthy());
  });

  it('enables "Custom montage" once a hand-built montage is applied via the editor, and restores it after switching to a template', async () => {
    await renderViewer();
    // change montage
    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-select-EEG1'));
    await userEvent.click(screen.getByTestId('add-selected-button'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
    // confirm change by reading channel names
    expect(screen.getByText('EEG1')).toBeTruthy();
    expect(screen.queryByText('EEG2')).toBeNull();
    expect(screen.getByTestId('montage-template-select')).toHaveValue('custom');
    expect(screen.getByRole('option', { name: 'Custom montage' })).toBeEnabled();
    // set to average and confirm channel names
    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'average');
    channelNames.forEach((name) => expect(screen.getByText(`${name} - Avg`)).toBeTruthy());
    // change back to previously set montage and confirm again it is restored
    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'custom');
    expect(screen.getByText('EEG1')).toBeTruthy();
    expect(screen.queryByText('EEG2')).toBeNull();
  });
});

describe('EegViewer — file-backed montage templates', () => {
  // EEG1 referential (no reference), EEG2 bipolar against EEG1 — exercises both the
  // "just the channel name" and "channel - reference" display-row naming paths.
  const TEMPLATE_MTG_TEXT = `<!DOCTYPE AnyWaveMontage>
<Montage>
	<Channel name="EEG1">
		<type>SEEG</type>
		<reference></reference>
		<color>red</color>
	</Channel>
	<Channel name="EEG2">
		<type>EEG</type>
		<reference>EEG1</reference>
		<color></color>
	</Channel>
</Montage>`;

  // Same shape as a bundled template in useMontageTemplates: { id, name, rows, channelTypes }
  const makeTemplate = (mtgText) => ({
    id: 'test-template',
    name: 'Test Template',
    ...parseAnyWaveMontage(mtgText),
  });

  beforeEach(() => {
    montageTemplatesMock.current = [makeTemplate(TEMPLATE_MTG_TEXT)];
  });

  // A scene names its template by id (see useEegFileIntake's handleMontageTemplate)
  it('applies the template a scene names, and says so when this recording has none by that id', async () => {
    const { default: toast } = await import('react-hot-toast');
    toast.mockClear();
    const provider = makeProvider();
    const viewer = (templateId) => (
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={{ templateId }}
      />
    );
    const { rerender } = render(viewer('test-template'));
    await act(async () => {});
    expect(screen.getByTestId('montage-template-select')).toHaveValue('test-template');
    expect(toast).not.toHaveBeenCalledWith(
      expect.stringMatching(/isn't available/),
      expect.anything()
    );

    rerender(viewer('other-template'));
    expect(toast).toHaveBeenCalledWith(
      expect.stringMatching(/other-template.*isn't available/),
      expect.anything()
    );
    expect(screen.getByTestId('montage-template-select')).toHaveValue('test-template');
  });

  it('applies Common Average Reference for a scene that names it', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={{ templateId: 'average' }}
      />
    );
    await act(async () => {});
    expect(screen.getByTestId('montage-template-select')).toHaveValue('average');
  });

  it('gives a scene the name of the template in use', async () => {
    const provider = makeProvider();
    const getEegSceneRef = { current: null };
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        getEegSceneRef={getEegSceneRef}
      />
    );
    await act(async () => {});
    expect(getEegSceneRef.current().montage).toBeNull();
    for (const template of ['test-template', 'average']) {
      await userEvent.selectOptions(screen.getByTestId('montage-template-select'), template);
      expect(getEegSceneRef.current().montage).toEqual({ template });
    }
  });

  const optionValues = () =>
    Array.from(screen.getByTestId('montage-template-select').options).map((o) => o.value);

  it('lists the bundled templates in the dropdown, keyed by id', async () => {
    await renderViewer();

    expect(optionValues()).toContain('test-template');
    expect(screen.getByText('Test Template')).toBeTruthy();
  });

  it("applies a file-backed template's rows to the live waveform and patches channel types", async () => {
    await renderViewer();

    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'test-template');

    expect(screen.getByText('EEG1')).toBeTruthy();
    expect(screen.getByText('EEG2 - EEG1')).toBeTruthy();
    expect(screen.queryByText('EEG3')).toBeNull();

    // channel types (SEEG/EEG) patched — verify via the editor's channel-selection pane
    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    expect(screen.getByTestId('channel-type-EEG1')).toHaveValue('seeg');
    expect(screen.getByTestId('channel-type-EEG2')).toHaveValue('eeg');
  });

  it("shows the template's 10-20 names after the channel names while it is selected", async () => {
    montageTemplatesMock.current = [
      { ...makeTemplate(TEMPLATE_MTG_TEXT), channelToTenTwenty: { EEG1: 'Fp1', EEG2: 'F7' } },
    ];
    await renderViewer();

    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'test-template');
    expect(screen.getByText('EEG1 (Fp1)')).toBeTruthy();
    expect(screen.getByText('EEG2 (F7) - EEG1 (Fp1)')).toBeTruthy();

    // CAR is not a 10-20 template, so the plain names come back
    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'average');
    expect(screen.queryByText(/\(Fp1\)/)).toBeNull();
  });

  it('keeps showing the template selected once applied, since the loaded rows do exactly match it', async () => {
    await renderViewer();

    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'test-template');

    expect(screen.getByTestId('montage-template-select')).toHaveValue('test-template');
  });

  it('warns via toast when a template names a channel not present in this recording, and still applies the rows that do match', async () => {
    const { default: toast } = await import('react-hot-toast');
    toast.mockClear();
    montageTemplatesMock.current = [
      makeTemplate(`<!DOCTYPE AnyWaveMontage>
<Montage>
	<Channel name="EEG1">
		<type>EEG</type>
		<reference>EEG9</reference>
		<color></color>
	</Channel>
</Montage>`),
    ];

    await renderViewer();

    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'test-template');

    expect(toast).toHaveBeenCalledWith(
      expect.stringContaining('EEG9'),
      expect.objectContaining({ icon: '⚠️' })
    );
    // the row itself is dropped from the display since its reference channel doesn't exist
    expect(screen.queryByText('EEG1 - EEG9')).toBeNull();
  });
});

// The time position and topography a scene opens its recording with (see getRecordingView)
describe("EegViewer — a scene's recording view", () => {
  const renderWithView = async (
    recordingView,
    provider = makeProvider(),
    droppedMontage = null,
    props = {}
  ) => {
    render(
      <EegViewer
        {...props}
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={droppedMontage}
        recordingView={{
          startTime: null,
          windowSize: null,
          snapshotTime: null,
          topographyEnabled: false,
          ...recordingView,
        }}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const topographyToggle = () => screen.getByRole('button', { name: /topograph map/i });

  it('opens at its window, with the snapshot marker and the topography', async () => {
    await renderWithView({
      startTime: 5,
      windowSize: 10,
      snapshotTime: 10,
      topographyEnabled: true,
    });
    expect(screen.getByDisplayValue('10')).toBeInTheDocument(); // the window size input
    expect(screen.getByTestId('snapshot-marker')).toBeInTheDocument();
    expect(topographyToggle()).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps the defaults for what the scene leaves out', async () => {
    await renderWithView({});
    expect(screen.getByDisplayValue('20')).toBeInTheDocument();
    expect(screen.queryByTestId('snapshot-marker')).not.toBeInTheDocument();
    expect(topographyToggle()).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps its range instead of fitting it to the data', async () => {
    await renderWithView({ range: 4.321 });
    expect(screen.getByLabelText('Range (µV)')).toHaveValue(4.321);
  });

  it('fits the range to the data when the scene has none', async () => {
    await renderWithView({});
    expect(screen.getByLabelText('Range (µV)')).toHaveValue(AUTO_FIT_Y_SCALE);
  });

  it('pans by its time step', async () => {
    await renderWithView({ timeStep: 3 });
    expect(screen.getByLabelText(/time step/i)).toHaveValue(3);
  });

  it('shows its number of channels', async () => {
    await renderWithView({ visibleChannelCount: 2 });
    expect(screen.getByLabelText('Number of channels displayed')).toHaveValue(2);
  });

  describe('scrolled to its first visible channel', () => {
    const scrollArea = () => screen.getByText('EEG1').closest('.overflow-y-auto');
    // The plot area is 600 px high in these tests
    const VIEW = { visibleChannelCount: 1, firstVisibleChannel: 2 };
    const showMoreChannels = () =>
      userEvent.click(screen.getByRole('button', { name: 'Show more channels' })); // all 3

    it('starts with that channel at the top', async () => {
      await renderWithView(VIEW);
      expect(scrollArea().scrollTop).toBe(600);
    });

    it('can start halfway a channel', async () => {
      await renderWithView({ ...VIEW, firstVisibleChannel: 2.5 });
      expect(scrollArea().scrollTop).toBe(900);
    });

    it('stays there when the channels get another height', async () => {
      await renderWithView(VIEW);
      await showMoreChannels();
      expect(scrollArea().scrollTop).toBe(200);
    });

    it('leaves the scroll position alone once the user takes over', async () => {
      await renderWithView(VIEW);
      fireEvent.wheel(scrollArea());
      scrollArea().scrollTop = 50;
      await showMoreChannels();
      expect(scrollArea().scrollTop).toBe(50);
    });
  });

  it('opens the topography window at its place and on its tab', async () => {
    const topographyWindow = { x: 10, y: 20, width: 30, height: 40, maximized: false };
    await renderWithView({
      snapshotTime: 10,
      topographyEnabled: true,
      topographyWindow,
      topographyTab: 'matrix',
      topographyCamera: { azimuth: 30, elevation: 60, zoom: 1.3 },
    });
    expect(EegTopoViewer.mock.lastCall[0]).toMatchObject({
      openingLayout: topographyWindow,
      openingTab: 'matrix',
      openingZoom: 1.3,
    });
  });

  describe('getEegSceneRef (for saving a scene)', () => {
    const getSaved = async (view) => {
      const getEegSceneRef = { current: null };
      await renderWithView(view, makeProvider(), null, { getEegSceneRef });
      return getEegSceneRef.current();
    };

    it('gives the view it was opened with', async () => {
      const view = {
        startTime: 5,
        windowSize: 10,
        timeStep: 3,
        snapshotTime: 10,
        range: 4.321,
        visibleChannelCount: 1,
        firstVisibleChannel: 2.5,
        stacked: false,
        badChannels: ['EEG3'],
        globalFilters: { eeg: { highPass: 0.1, notch: 0.3, notchHarmonics: true } },
      };
      const { recording, topography } = await getSaved(view);
      expect(recording).toEqual(view);
      expect(topography).toEqual({ enabled: false });
    });

    it('gives the montage and channel types it was opened with', async () => {
      const getEegSceneRef = { current: null };
      const rows = [
        { channel: 'EEG1', reference: 'EEG2', color: 'red', highPass: 0.1, lowPass: 0.4 },
        { channel: 'EEG2', reference: null, color: null, highPass: 0.2, lowPass: 0.4 },
      ].map((row) => ({ ...row, notch: null }));
      const montage = { fileName: 'a.mtg', rows, channelTypes: { EEG1: 'eeg', EEG2: 'other' } };
      const view = { channelTypes: { EEG3: 'seeg' }, globalFilters: { eeg: { lowPass: 0.4 } } };
      await renderWithView(view, makeProvider(), montage, { getEegSceneRef });
      const saved = getEegSceneRef.current();
      expect(parseAnyWaveMontage(saved.montage.text)).toEqual({
        rows,
        channelTypes: montage.channelTypes,
      });
      expect(saved.recording.channelTypes).toEqual({ EEG3: 'seeg' });
    });

    it("adds the topography window's own part while it is open", async () => {
      const getEegSceneRef = { current: null };
      const view = { snapshotTime: 10, topographyEnabled: true };
      await renderWithView(view, makeProvider(), null, { getEegSceneRef });
      // what the real EegTopoViewer hands over
      EegTopoViewer.mock.lastCall[0].getTopographySceneRef.current = () => ({ tab: 'matrix' });
      expect(getEegSceneRef.current().topography).toEqual({ enabled: true, tab: 'matrix' });
    });

    it('leaves out the scroll position of stacked channels, which have none', async () => {
      const { recording } = await getSaved({ stacked: true });
      expect(recording.stacked).toBe(true);
      expect(recording.firstVisibleChannel).toBeUndefined();
    });
  });

  it('opens stacked when the scene says so', async () => {
    await renderWithView({ stacked: true });
    expect(screen.getByRole('button', { name: 'Unstack EEG Plots' })).toBeInTheDocument();
    expect(screen.getByTitle(/Stacked EEG\/Montage channels/i)).toBeInTheDocument();
  });

  it('opens with its bad channels left out', async () => {
    await renderWithView({ badChannels: ['EEG2'] });
    expect(screen.getByText('EEG1')).toBeInTheDocument();
    expect(screen.queryByText('EEG2')).not.toBeInTheDocument();
  });

  it("opens with its channel types, which go before the montage's", async () => {
    const onChannelTypesChange = vi.fn();
    const rows = ['EEG1', 'EEG2'].map((channel) => ({ channel, reference: null, color: null }));
    const montage = { fileName: 'a.mtg', rows, channelTypes: { EEG1: 'eeg', EEG2: 'other' } };
    await renderWithView({ channelTypes: { EEG1: 'seeg' } }, makeProvider(), montage, {
      onChannelTypesChange,
    });
    expect(onChannelTypesChange).toHaveBeenLastCalledWith(['seeg', 'other', 'eeg']);
  });

  describe('global filters', () => {
    const globalFilters = { eeg: { highPass: 0.1, notch: 0.3, notchHarmonics: true } }; // fs is 1
    // All rows share one low-pass, which would become the global one without a scene
    const montage = {
      fileName: 'scene.mtg',
      rows: ['EEG1', 'EEG2'].map((channel) => ({
        channel,
        reference: null,
        color: null,
        highPass: 0.1,
        lowPass: 0.4,
        notch: 0.3,
      })),
      channelTypes: { EEG1: 'eeg', EEG2: 'eeg' },
    };
    const openGlobalFilters = () =>
      userEvent.click(screen.getByRole('button', { name: 'Filters' }));

    it('opens with its global filters', async () => {
      await renderWithView({ globalFilters });
      await openGlobalFilters();
      expect(screen.getByTestId('global-highPass-eeg')).toHaveValue(0.1);
      expect(screen.getByTestId('global-lowPass-eeg')).toHaveValue(null);
      expect(screen.getByTestId('global-notch-eeg')).toHaveValue(0.3);
      expect(screen.getByTestId('global-notchHarmonics-eeg')).toBeChecked();
    });

    it("keeps them when the scene's montage has filters too", async () => {
      await renderWithView({ globalFilters }, makeProvider(), montage);
      expect(screen.queryByText('EEG3')).not.toBeInTheDocument(); // the montage is applied
      await openGlobalFilters();
      expect(screen.getByTestId('global-highPass-eeg')).toHaveValue(0.1);
      expect(screen.getByTestId('global-lowPass-eeg')).toHaveValue(null); // the rows' own
    });

    it("takes them from the scene's montage when the scene has none", async () => {
      await renderWithView({}, makeProvider(), montage);
      await openGlobalFilters();
      expect(screen.getByTestId('global-lowPass-eeg')).toHaveValue(0.4);
    });
  });

  it('shows a snapshot of a time far outside the window', async () => {
    const provider = makeLongProvider();
    await renderWithView(
      { startTime: 0, windowSize: 10, snapshotTime: 900, topographyEnabled: true },
      provider
    );
    // at 900 s: 900, 1800, 5400 with average 2700
    await waitFor(() => expect(screen.getByTestId('topo-voltages').textContent).toBe('-1800,-900'));
    expect(screen.queryByTestId('snapshot-marker')).not.toBeInTheDocument();
  });

  it('leaves out a snapshot time after the end of the recording', async () => {
    await renderWithView({ snapshotTime: TMAX + 1, topographyEnabled: true });
    expect(screen.queryByTestId('topo-voltages')).not.toBeInTheDocument();
  });
});

// A montage file dropped in a dropzone (see useEegFileIntake) arrives as the droppedMontage
// prop — already parsed, but still in the file's own channel spelling.
describe('EegViewer — dropped montage files', () => {
  // Written in lowercase to check it's converted to the recording's spelling (EEG1, EEG2)
  const MTG_TEXT = `<!DOCTYPE AnyWaveMontage>
<Montage>
	<Channel name="eeg1">
		<type>SEEG</type>
		<reference></reference>
		<color></color>
	</Channel>
	<Channel name="eeg2">
		<type>EEG</type>
		<reference>eeg1</reference>
		<color></color>
	</Channel>
</Montage>`;

  const makeDroppedMontage = (fileName = 'my_montage.mtg') => ({
    fileName,
    ...parseAnyWaveMontage(MTG_TEXT),
  });

  const flush = () =>
    act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

  it('applies a montage that was dropped before the viewer mounted', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={makeDroppedMontage()}
      />
    );
    await flush();

    expect(screen.getByText('EEG1')).toBeTruthy();
    expect(screen.getByText('EEG2 - EEG1')).toBeTruthy();
    expect(screen.queryByText('EEG3')).toBeNull();

    // channel types from the file are patched in too
    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    expect(screen.getByTestId('channel-type-EEG1')).toHaveValue('seeg');
  });

  it("keeps a channel's current type when the montage has none for it", async () => {
    const provider = makeProvider();
    const viewer = (droppedMontage) => (
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={droppedMontage}
      />
    );
    const { rerender } = render(viewer(null));
    await flush();
    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.selectOptions(screen.getByTestId('channel-type-EEG1'), 'other');
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    const withoutTypes = MTG_TEXT.replaceAll(/<type>.*<\/type>/g, '');
    rerender(viewer({ fileName: 'no_types.mtg', ...parseAnyWaveMontage(withoutTypes) }));
    expect(screen.getByText('EEG2 - EEG1')).toBeTruthy(); // the montage is applied

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    expect(screen.getByTestId('channel-type-EEG1')).toHaveValue('other'); // set by the user
    expect(screen.getByTestId('channel-type-EEG2')).toHaveValue('eeg'); // the default
  });

  it('applies a new montage dropped while the viewer is open', async () => {
    const provider = makeProvider();
    const { rerender } = render(
      <EegViewer provider={provider} channelNames={provider.channelNames} />
    );
    await flush();
    expect(screen.getByText('EEG3')).toBeTruthy();

    rerender(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={makeDroppedMontage()}
      />
    );

    expect(screen.getByText('EEG2 - EEG1')).toBeTruthy();
    expect(screen.queryByText('EEG3')).toBeNull();
  });

  // The messages of all toasts shown after dropping a montage with these [channel, reference] rows
  const getToastsForRows = async (rows) => {
    toast.mockClear();
    const provider = makeProvider();
    const droppedMontage = {
      fileName: 'my_montage.mtg',
      rows: rows.map(([channel, reference]) => ({ channel, reference, color: null })),
      channelTypes: {},
    };
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={droppedMontage}
      />
    );
    await flush();
    return toast.mock.calls.map(([message]) => message);
  };

  it.each([
    ['average', 'Avg'],
    ['median', 'Med'],
  ])('does not warn that the reference "%s" is a missing channel', async (reference, label) => {
    const messages = await getToastsForRows([['EEG1', reference]]);
    expect(screen.getByText(`EEG1 - ${label}`)).toBeTruthy();
    expect(messages.join()).not.toMatch(/recording is missing/i);
  });

  it('warns about channels and references that really are missing, without "average"', async () => {
    const messages = await getToastsForRows([
      ['EEG1', 'average'],
      ['Fp1', 'average'],
      ['EEG2', 'Cz'],
    ]);
    const warning = messages.find((message) => /recording is missing/i.test(message));
    expect(warning).toContain('missing 2 channels');
    expect(warning).toContain('(Fp1, Cz)');
  });

  it('does not re-apply the same dropped montage over a later edit', async () => {
    const provider = makeProvider();
    const droppedMontage = makeDroppedMontage();
    const { rerender } = render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={droppedMontage}
      />
    );
    await flush();

    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'average');
    rerender(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={droppedMontage}
      />
    );

    channelNames.forEach((name) => expect(screen.getByText(`${name} - Avg`)).toBeTruthy());
  });
});

// A loaded montage's filters that are shared by every row of a channel type become that type's
// global filters (see extractGlobalFilters). Cutoffs stay below the test recording's Nyquist
// (fs = 1 → 0.5 Hz), so the filtering they switch on stays stable.
// Montages saved in the recording itself (TRC files, see loadEegTrc) arrive on the provider —
// in the file's own spelling, written in lowercase here to check they're converted.
describe("EegViewer — the recording's own montages", () => {
  const row = (channel, reference = null) => ({
    channel,
    reference,
    color: null,
    highPass: null,
    lowPass: null,
    notch: null,
  });
  const RECORDING_MONTAGES = [
    { name: 'Bipolar', rows: [row('eeg1'), row('eeg2', 'eeg1')], channelTypes: {} },
    { name: 'Only EEG3', rows: [row('eeg3')], channelTypes: {} },
  ];
  const makeTrcProvider = () => ({ ...makeProvider(), montages: RECORDING_MONTAGES });

  // a montage file dropped with the recording (see useEegFileIntake): EEG3 - EEG1
  const DROPPED_MONTAGE = {
    fileName: 'my_montage.mtg',
    rows: [row('EEG3', 'EEG1')],
    channelTypes: {},
  };

  const flush = () =>
    act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

  it("applies none of the recording's montages on load — they may not fit the recording", async () => {
    await renderViewer(makeTrcProvider());

    expect(screen.getByTestId('montage-template-select')).toHaveValue('none');
    channelNames.forEach((name) => expect(screen.getByText(name)).toBeTruthy());
  });

  it("lists all of the recording's montages in the dropdown, grouped under 'From recording'", async () => {
    await renderViewer(makeTrcProvider());

    const group = screen.getByRole('group', { name: 'From recording' });
    const values = Array.from(group.querySelectorAll('option')).map((o) => o.value);
    expect(values).toEqual(['recording-montage-0', 'recording-montage-1']);
  });

  it("applies another of the recording's montages picked in the dropdown", async () => {
    await renderViewer(makeTrcProvider());

    await userEvent.selectOptions(
      screen.getByTestId('montage-template-select'),
      'recording-montage-1'
    );

    expect(screen.getByText('EEG3')).toBeTruthy();
    expect(screen.queryByText('EEG1')).toBeNull();
    expect(screen.getByTestId('montage-template-select')).toHaveValue('recording-montage-1');
  });

  it("applies a montage file dropped with the recording, and keeps the recording's own in the dropdown", async () => {
    const provider = makeTrcProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={DROPPED_MONTAGE}
      />
    );
    await flush();

    expect(screen.getByText('EEG3 - EEG1')).toBeTruthy();
    expect(screen.queryByText('EEG2')).toBeNull();
    expect(screen.getByRole('group', { name: 'From recording' })).toBeTruthy();
  });

  it("shows no 'From recording' group for a recording without montages", async () => {
    await renderViewer();

    expect(screen.queryByRole('group', { name: 'From recording' })).toBeNull();
  });
});

describe('EegViewer — global filters from a loaded montage', () => {
  // EEG1 and EEG2 (both EEG) share high-pass 0.1 and low-pass 0.4; neither has a notch
  const FILTERS_MTG_TEXT = `<!DOCTYPE AnyWaveMontage>
<Montage>
	<Channel name="EEG1">
		<type>EEG</type>
		<reference></reference>
		<color></color>
		<filters highPass="0.1" lowPass="0.4" notch="0"/>
	</Channel>
	<Channel name="EEG2">
		<type>EEG</type>
		<reference>EEG1</reference>
		<color></color>
		<filters highPass="0.1" lowPass="0.4" notch="0"/>
	</Channel>
</Montage>`;

  const droppedMontage = (text = FILTERS_MTG_TEXT) => ({
    fileName: 'filters.mtg',
    ...parseAnyWaveMontage(text),
  });

  const flush = () =>
    act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

  // Opens the Global Filters window and returns eeg's three inputs
  const openGlobalFilters = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    return {
      highPass: screen.getByTestId('global-highPass-eeg'),
      lowPass: screen.getByTestId('global-lowPass-eeg'),
      notch: screen.getByTestId('global-notch-eeg'),
    };
  };

  // Sets eeg's global low-pass through the Global Filters window, like a user would
  const setGlobalLowPass = async (value) => {
    const { lowPass } = await openGlobalFilters();
    await userEvent.type(lowPass, value);
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
  };

  it('sets the shared filters of a dropped montage as global filters', async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={droppedMontage()}
      />
    );
    await flush();

    const { highPass, lowPass, notch } = await openGlobalFilters();
    expect(highPass).toHaveValue(0.1);
    expect(lowPass).toHaveValue(0.4);
    expect(notch).toHaveValue(null);
  });

  it("clears those filters from the dropped montage's rows, which then follow the global ones", async () => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={droppedMontage()}
      />
    );
    await flush();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    const highPassInputs = screen.getAllByTestId(/^montage-highpass-/);
    expect(highPassInputs).toHaveLength(2);
    highPassInputs.forEach((input) => {
      expect(input).toHaveValue(null);
      expect(input).toHaveAttribute('placeholder', '0.1');
    });
  });

  it("keeps the global filters the dropped montage doesn't set", async () => {
    // only high-pass is set in this file; low-pass is off on both rows
    const highPassOnly = FILTERS_MTG_TEXT.replaceAll('lowPass="0.4"', 'lowPass="-1"');
    const provider = makeProvider();
    const { rerender } = render(
      <EegViewer provider={provider} channelNames={provider.channelNames} />
    );
    await flush();
    await setGlobalLowPass('0.3');

    rerender(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        droppedMontage={droppedMontage(highPassOnly)}
      />
    );

    const { highPass, lowPass } = await openGlobalFilters();
    expect(highPass).toHaveValue(0.1);
    expect(lowPass).toHaveValue(0.3);
  });

  // The bundled templates have no filters in their files: picking one mustn't reset the
  // global filters the user set
  it('keeps the global filters when a montage template without filters is picked', async () => {
    montageTemplatesMock.current = [
      {
        id: 'test-template',
        name: 'Test Template',
        ...parseAnyWaveMontage(FILTERS_MTG_TEXT.replaceAll(/\s*<filters [^>]*\/>/g, '')),
      },
    ];
    await renderViewer();
    await setGlobalLowPass('0.3');

    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'test-template');

    const { lowPass } = await openGlobalFilters();
    expect(lowPass).toHaveValue(0.3);
  });

  it("sets the global filters from a montage loaded in the editor once it's confirmed with OK", async () => {
    await renderViewer();
    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.upload(
      screen.getByTestId('montage-file-input'),
      new File([FILTERS_MTG_TEXT], 'filters.mtg')
    );
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    const { highPass, lowPass } = await openGlobalFilters();
    expect(highPass).toHaveValue(0.1);
    expect(lowPass).toHaveValue(0.4);
  });
});

// ── Montage row color wiring ────────────────────────────────────────────────

describe('EegViewer — montage row color wiring', () => {
  it('uses the light-mode default stroke color when a montage row has no color set', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    UplotReactMock.mockClear();
    await renderViewer();

    const call = UplotReactMock.mock.calls[0][0];
    expect(call.options.series[1].stroke).toBe('rgba(0, 0, 0, 0.8)');
  });

  it('uses the dark-mode default stroke color when a montage row has no color set', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    themeState.isDarkMode = true;
    UplotReactMock.mockClear();
    await renderViewer();

    const call = UplotReactMock.mock.calls[0][0];
    expect(call.options.series[1].stroke).toBe('rgba(255, 255, 255, 0.8)');
  });

  it("uses a montage row's selected color as its plotted line color, overriding the theme default", async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const { container } = await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-select-EEG1'));
    await userEvent.click(screen.getByTestId('add-selected-button'));

    const colorSelect = container.querySelector('[data-testid^="color-"]');
    await userEvent.selectOptions(colorSelect, 'red');
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    const rowCall = [...UplotReactMock.mock.calls]
      .reverse()
      .find((call) => call[0].options?.series?.[1]?.stroke === 'red');
    expect(rowCall).toBeTruthy();
  });
});

// ── Stack/unstack toggle ─────────────────────────────────────────────────────

// Latest UplotReact call whose options carry the stacked flag (series[0] is always the
// x-series placeholder, so a genuine stacked call always has stacked-mode's series/hooks shape)
const latestStackedCall = (calls) =>
  [...calls].reverse().find((call) => call[0].options?.hooks?.setSeries);

describe('EegViewer — stack/unstack toggle', () => {
  it('renders unpressed and enabled by default, with more than one displayed channel', async () => {
    await renderViewer();
    const toggle = screen.getByRole('button', { name: 'Stack EEG Plots' });
    expect(toggle).toBeInTheDocument();
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
  });

  it('disables the toggle once bad-channel edits leave only one channel displayed', async () => {
    await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-bad-EEG2'));
    await userEvent.click(screen.getByTestId('channel-bad-EEG3'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(screen.getByRole('button', { name: 'Stack EEG Plots' })).toBeDisabled();
  });

  it('switches to a single overlaid plot with a "Stacked" label, replacing the per-channel rows', async () => {
    await renderViewer();
    channelNames.forEach((name) => expect(screen.getByText(name)).toBeTruthy());
    expect(screen.queryByTitle(/Stacked EEG\/Montage channels/i)).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Stack EEG Plots' }));

    channelNames.forEach((name) => expect(screen.queryByText(name)).toBeNull());
    const label = screen.getByTitle(/Stacked EEG\/Montage channels/i);
    expect(label).toHaveTextContent('Stacked');
    const toggle = screen.getByRole('button', { name: 'Unstack EEG Plots' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
  });

  it('passes one uPlot series per channel to the stacked plot instead of one uPlot instance per row', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Stack EEG Plots' }));

    const stackedCall = latestStackedCall(UplotReactMock.mock.calls);
    expect(stackedCall).toBeTruthy();
    // [0] is the x-series placeholder, one entry per channel after that
    expect(stackedCall[0].options.series).toHaveLength(channelNames.length + 1);
  });

  it('switches back to the per-row view when toggled again', async () => {
    await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Stack EEG Plots' }));
    await userEvent.click(screen.getByRole('button', { name: 'Unstack EEG Plots' }));

    channelNames.forEach((name) => expect(screen.getByText(name)).toBeTruthy());
    expect(screen.queryByTitle(/Stacked EEG\/Montage channels/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Stack EEG Plots' })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
  });

  it('disables the channel-count controls while stacked', async () => {
    await renderViewer();

    await userEvent.click(screen.getByRole('button', { name: 'Stack EEG Plots' }));

    expect(screen.getByRole('button', { name: 'Show more channels' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Show fewer channels' })).toBeDisabled();
    expect(screen.getByRole('spinbutton', { name: /number of channels/i })).toBeDisabled();
  });

  it('auto-unstacks and disables the toggle if bad-channel edits leave only one channel while stacked', async () => {
    await renderViewer();
    await userEvent.click(screen.getByRole('button', { name: 'Stack EEG Plots' }));
    expect(screen.getByTitle(/Stacked EEG\/Montage channels/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Montage' }));
    await userEvent.click(screen.getByTestId('channel-bad-EEG2'));
    await userEvent.click(screen.getByTestId('channel-bad-EEG3'));
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(screen.queryByTitle(/Stacked EEG\/Montage channels/i)).toBeNull();
    expect(screen.getByText('EEG1')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stack EEG Plots' })).toBeDisabled();
  });

  it("shows the hovered channel's name in place of the label, and reverts on unfocus", async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();
    await userEvent.click(screen.getByRole('button', { name: 'Stack EEG Plots' }));

    const setSeries = latestStackedCall(UplotReactMock.mock.calls)[0].options.hooks.setSeries[0];
    // uPlot's series index is 1-based (0 is the x-series) — 2 is EEG2
    await act(async () => setSeries(null, 2));
    expect(screen.getByTitle(/Stacked EEG\/Montage channels/i)).toHaveTextContent('EEG2');

    await act(async () => setSeries(null, null));
    expect(screen.getByTitle(/Stacked EEG\/Montage channels/i)).toHaveTextContent('Stacked');
  });

  it("brightens only the focused series' stroke, leaving the others faded", async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    await renderViewer();
    await userEvent.click(screen.getByRole('button', { name: 'Stack EEG Plots' }));

    const { series, hooks } = latestStackedCall(UplotReactMock.mock.calls)[0].options;
    await act(async () => hooks.setSeries[0](null, 2)); // focus EEG2 (series index 2)

    expect(series[1].stroke()).not.toBe('rgba(0, 0, 0, 0.8)'); // EEG1 — still faded
    expect(series[2].stroke()).toBe('rgba(0, 0, 0, 0.8)'); // EEG2 — focused, full opacity
    expect(series[3].stroke()).not.toBe('rgba(0, 0, 0, 0.8)'); // EEG3 — still faded
  });
});

describe('EegViewer — clicking a channel label moves the NiiVue cursor', () => {
  // MOCK_TSV (see top of file) matches EEG1 (-29, 84, -7) and EEG2 (29, 84, -7); EEG3 has
  // no match. With no montage set, buildMontageDisplayRows falls back to one row per
  // channel, so each row's own channel position is what a click should resolve to.
  const renderWithClickHandler = async (onChannelPositionClick) => {
    const provider = makeProvider();
    render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        onChannelPositionClick={onChannelPositionClick}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it('calls onChannelPositionClick with the matched channel position on click', async () => {
    const onChannelPositionClick = vi.fn();
    await renderWithClickHandler(onChannelPositionClick);

    await userEvent.click(screen.getByText('EEG1'));

    expect(onChannelPositionClick).toHaveBeenCalledOnce();
    // getRowCrosshairPosition's no-reference branch returns the matched electrode's `pos`
    // as-is (which also carries `label`, unlike the bipolar branch's plain {x,y,z}) — only
    // the coordinates matter to the NiiVue crosshair effect that consumes this.
    expect(onChannelPositionClick).toHaveBeenCalledWith({
      pos: expect.objectContaining({ x: -29, y: 84, z: -7 }),
      clickId: 1,
    });
  });

  it('does not call onChannelPositionClick for a channel with no matched position', async () => {
    const onChannelPositionClick = vi.fn();
    await renderWithClickHandler(onChannelPositionClick);

    const label = screen.getByText('EEG3'); // not in MOCK_TSV
    expect(label).toHaveClass('cursor-not-allowed');
    await userEvent.click(label);

    expect(onChannelPositionClick).not.toHaveBeenCalled();
  });

  it('shows a pointer cursor and an actionable tooltip for a channel with a matched position', async () => {
    const onChannelPositionClick = vi.fn();
    await renderWithClickHandler(onChannelPositionClick);

    const label = screen.getByText('EEG1');
    expect(label).toHaveClass('cursor-pointer');
    expect(label).toHaveAttribute(
      'title',
      "EEG1 — click to move the 3D cursor to this electrode's position"
    );
  });

  it('increments clickId on every click, even for the same channel', async () => {
    const onChannelPositionClick = vi.fn();
    await renderWithClickHandler(onChannelPositionClick);

    await userEvent.click(screen.getByText('EEG1'));
    await userEvent.click(screen.getByText('EEG1'));

    expect(onChannelPositionClick).toHaveBeenNthCalledWith(1, {
      pos: expect.objectContaining({ x: -29, y: 84, z: -7 }),
      clickId: 1,
    });
    expect(onChannelPositionClick).toHaveBeenNthCalledWith(2, {
      pos: expect.objectContaining({ x: -29, y: 84, z: -7 }),
      clickId: 2,
    });
  });
});

describe('EegViewer — Filters and Montage buttons show when they are in effect', () => {
  it('marks the Filters button inactive by default, and active once a global filter is applied', async () => {
    await renderViewer();
    const filtersButton = screen.getByRole('button', { name: 'Filters' });
    expect(filtersButton).toHaveAttribute('data-active', 'false');

    await userEvent.click(filtersButton);
    await userEvent.type(screen.getByTestId('global-highPass-eeg'), '1');
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(filtersButton).toHaveAttribute('data-active', 'true');
  });

  it('marks the Montage button inactive with no montage, and active once a template is picked', async () => {
    await renderViewer();
    const montageButton = screen.getByRole('button', { name: 'Montage' });
    expect(montageButton).toHaveAttribute('data-active', 'false');

    await userEvent.selectOptions(screen.getByTestId('montage-template-select'), 'average');

    expect(montageButton).toHaveAttribute('data-active', 'true');
  });
});

describe('EegViewer — 257-channel virtualization and memoization', () => {
  const CHANNEL_COUNT_257 = 257;
  const make257ChannelProvider = () => {
    const names = Array.from({ length: CHANNEL_COUNT_257 }, (_, i) => `E${i + 1}`);
    return {
      channelNames: names,
      fs: 1,
      tMax: TMAX,
      getChunk: vi.fn(async (start, end) => {
        const indices = TIMESTAMPS.map((_, i) => i).filter(
          (i) => TIMESTAMPS[i] >= start && TIMESTAMPS[i] <= end
        );
        return {
          timestamps: Float32Array.from(indices.map((i) => TIMESTAMPS[i])),
          channels: names.map((_, c) =>
            Float32Array.from(indices.map((i) => CHANNEL_DATA[c % CHANNEL_DATA.length][i]))
          ),
        };
      }),
    };
  };

  it('mounts only the visible viewport plus overscan rows for a 257-channel recording and preserves full scroll height', async () => {
    const provider = make257ChannelProvider();
    const { container } = await renderViewer(provider);

    // 600px viewport / 20 default visible channels = 30px per row; 257 * 30 = 7710px track.
    // With 2 overscan rows below the 20 visible rows: indices 0..21 (22 rows mounted, not 257).
    expect(screen.getByText('E1')).toBeInTheDocument();
    expect(screen.getByText('E22')).toBeInTheDocument();
    expect(screen.queryByText('E23')).not.toBeInTheDocument();
    expect(screen.queryByText('E257')).not.toBeInTheDocument();

    const scrollArea = container.querySelector('.overflow-y-auto');
    expect(scrollArea.firstElementChild.style.height).toBe(`${CHANNEL_COUNT_257 * 30}px`);
  });

  it('updates mounted rows smoothly when scrolling down a 257-channel recording while keeping mounted count bounded', async () => {
    const provider = make257ChannelProvider();
    const { container } = await renderViewer(provider);
    const scrollArea = container.querySelector('.overflow-y-auto');

    // Scroll to row index 100 (100 * 30px = 3000px): visible rows 100..119 + overscan 98..121 (24 rows).
    fireEvent.scroll(scrollArea, { target: { scrollTop: 3000 } });

    expect(screen.queryByText('E1')).not.toBeInTheDocument();
    expect(screen.queryByText('E98')).not.toBeInTheDocument();
    expect(screen.getByText('E99')).toBeInTheDocument(); // 0-based index 98
    expect(screen.getByText('E122')).toBeInTheDocument(); // 0-based index 121
    expect(screen.queryByText('E123')).not.toBeInTheDocument();
  });

  it('does not re-render channel plots when toggling ESI or clicking to move the snapshot marker', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const provider = make257ChannelProvider();
    const { rerender } = render(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="sub-01_meth-eloreta"
        isEsiChannelMatchGoodForLed={true}
        esiEnabled={false}
        onEsiEnabledChange={() => {}}
        onChannelPositionClick={() => {}}
      />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    UplotReactMock.mockClear();

    // Simulate PatientView toggling esiEnabled and passing fresh inline callbacks
    rerender(
      <EegViewer
        provider={provider}
        channelNames={provider.channelNames}
        inverseSolutionFileName="sub-01_meth-eloreta"
        isEsiChannelMatchGoodForLed={true}
        esiEnabled={true}
        onEsiEnabledChange={() => {}}
        onChannelPositionClick={() => {}}
      />
    );
    expect(UplotReactMock).not.toHaveBeenCalled();

    // Clicking the trace moves the snapshot marker without touching any channel plot
    await act(async () => {
      capturedClickHandler?.();
    });
    expect(screen.getByTestId('snapshot-marker')).toBeInTheDocument();
    expect(UplotReactMock).not.toHaveBeenCalled();
  });

  it('preserves non-size uPlot option references when only plotHeight changes so uplot-react resizes in place', async () => {
    const { default: UplotReactMock } = await import('uplot-react');
    const provider = make257ChannelProvider();
    await renderViewer(provider);

    const beforeCalls = UplotReactMock.mock.calls.filter((call) => call[0].data.length === 2);
    const e1Before = beforeCalls[beforeCalls.length - 22][0].options;

    UplotReactMock.mockClear();
    const visibleInput = screen.getByRole('spinbutton', { name: /number of channels/i });
    fireEvent.change(visibleInput, { target: { value: '10' } });

    const afterCalls = UplotReactMock.mock.calls.filter((call) => call[0].data.length === 2);
    expect(afterCalls.length).toBeLessThanOrEqual(12); // 10 visible + 2 overscan
    const e1After = afterCalls[0][0].options;
    expect(e1After.height).not.toBe(e1Before.height);
    expect(e1After.cursor).toBe(e1Before.cursor);
    expect(e1After.scales).toBe(e1Before.scales);
    expect(e1After.axes).toBe(e1Before.axes);
    expect(e1After.series).toBe(e1Before.series);
    expect(e1After.legend).toBe(e1Before.legend);
    expect(e1After.padding).toBe(e1Before.padding);
  });

  it('resyncs mounted rows after scrolling, stacking (which resets scrollTop to 0), and unstacking', async () => {
    const provider = make257ChannelProvider();
    const { container } = await renderViewer(provider);
    const scrollArea = container.querySelector('.overflow-y-auto');

    // Scroll far down so E1 is unmounted and E105 is visible
    fireEvent.scroll(scrollArea, { target: { scrollTop: 3000 } });
    expect(screen.queryByText('E1')).not.toBeInTheDocument();
    expect(screen.getByText('E105')).toBeInTheDocument();

    // Toggle stacked mode and simulate the browser resetting scrollTop to 0
    const stackButton = screen.getByRole('button', { name: /stack eeg plots/i });
    await userEvent.click(stackButton);
    scrollArea.scrollTop = 0;

    // Unstack without firing a scroll event: top rows must re-mount immediately (never blank)
    await userEvent.click(screen.getByRole('button', { name: /unstack eeg plots/i }));
    expect(screen.getByText('E1')).toBeInTheDocument();
    expect(screen.queryByText('E105')).not.toBeInTheDocument();
  });

  it('resyncs mounted rows when row height shrinks after scrolling', async () => {
    const provider = make257ChannelProvider();
    const { container } = await renderViewer(provider);
    const scrollArea = container.querySelector('.overflow-y-auto');

    // Scroll to 300px (at 30px/row that is row 10: mounted 8..31)
    fireEvent.scroll(scrollArea, { target: { scrollTop: 300 } });
    expect(screen.getByText('E11')).toBeInTheDocument();
    expect(screen.queryByText('E55')).not.toBeInTheDocument();

    // Increase visibleChannelCount to 60 (rowHeight shrinks from 30px to 10px):
    // at scrollTop=300px, visible rows shift to 30..89, so E55 must mount immediately.
    const visibleInput = screen.getByRole('spinbutton', { name: /number of channels/i });
    fireEvent.change(visibleInput, { target: { value: '60' } });
    expect(screen.getByText('E55')).toBeInTheDocument();
  });
});
