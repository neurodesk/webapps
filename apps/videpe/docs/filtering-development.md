# Filtering: how it works in the code

This guide is for developers working on VIDEPE's EEG filtering. For how to use the filters, and the details a methods section needs, see [filtering.md](filtering.md). This guide explains how the filters are designed, where each setting comes from, how the global filters and a montage row's own filters combine, and why it works this way.

## Overview

Filters are set per **row**: one trace in the EEG viewer. Without a montage, there is one row per (non-bad) channel. With a montage, each row is a montage row: a channel, optionally minus a reference (another channel, or the average or median), so `Fp1 − F7` is one row. Several montage rows can use the same channel.

Each row can have three filters: a high-pass, a low-pass and a mains notch. Each is a frequency in Hz, or `null` for off. Per channel type, the notch can also remove the 2nd and 3rd mains harmonic (see [Notch harmonics](#notch-harmonics)).

The values come from two places:

| Setting             | Where it's set                         | Applies to                                                             | Stored in                                                                                                              |
| ------------------- | -------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Global filters      | Filters button → Global Filters window | Every row of a channel type, and the topography, 3D connectome and ESI | `globalFilters` state in `EegViewer`                                                                                   |
| A row's own filters | Montage Editor, per montage row        | That one row's trace only                                              | `highPass` / `lowPass` / `notch` on each row of the `montageChannels` state in `EegViewer` (from `useMontageChannels`) |

The global filters are the standard way to filter. A row's own filters can be used if the user wants to set custom settings per row, e.g. a different high-pass on an ECG row with stronger baseline drift than others. A row's own filters only change that row's trace, not the topography, connectome or ESI (see [Filtering for the topography, connectome and ESI](#filtering-for-the-topography-connectome-and-esi)).

### Drafts

Neither the Global Filters window nor the Montage Editor edits the live state directly. Each one copies the current settings into a draft when it opens, edits only that draft, and commits it to the live state on Apply or OK:

| Window         | Live state (in `EegViewer`)                           | Draft                                                                | Committed by                                                               |
| -------------- | ----------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Global Filters | `globalFilters`                                       | `draftGlobalFilters`                                                 | `onApplyGlobalFilters`                                                     |
| Montage Editor | `montageChannels`, `channelSettings`, `globalFilters` | `draftMontageChannels`, `draftChannelSettings`, `draftGlobalFilters` | `onApplyMontageChannels`, `onApplyChannelSettings`, `onApplyGlobalFilters` |

- **Apply** commits the draft and keeps the window open; **OK** commits and closes; **Cancel** (or the red close button) closes without committing.
- **A fresh draft on every open.** `EegViewer` only renders a window while it's open, so it remounts each time and seeds its draft from the current live state. No reset logic is needed.
- **Unsaved changes are marked.** While a draft differs from the live state, the window's title gets a `*` and Apply is highlighted.
- **Everything in the window is part of the draft,** including the bulk "set all" controls, Clear all and Reset to global. "Reset to global" is a pending flag in the Global Filters window that only clears the rows' own filters (through `onApplyMontageChannels`) on Apply/OK.
- **The two windows don't share a draft.** That's why "Reset to global" is disabled while the Montage Editor is open: the editor's own draft, committed later, would overwrite the reset.
- **The montage editor reads the draft type.** Its placeholders and its AnyWave save use the type from `draftChannelSettings`, so they follow a type change before it's applied. The global filters it shows are the live ones, though, not an unapplied draft in the Global Filters window, until a Load recognises global filters in a file (see the next point).
- **The montage editor's global-filter draft starts empty.** Unlike its other two drafts, `draftGlobalFilters` is `null` until Load recognises global filters in a file (see [How the settings influence each other](#how-the-settings-influence-each-other)). Only then does Apply/OK commit global filters, after which the draft is `null` again. So the montage editor never commits an unchanged copy over global filters that were applied in the Global Filters window while it was open. Once Load has set the draft, though, the last window to apply wins.

## How a row's filters are resolved

`resolveRowFilters(row, globalFilters[type])` in `src/utils/eegFilters.js` decides the effective value of each filter:

- **A row's own value wins.** Any number, including 0, overrides the global value.
- **`null` on the row means "follow global".** The row then gets the global value of its channel type, which may itself be `null` (off).
- **Each field is resolved on its own.** A row with only its own high-pass still follows the global low-pass and notch.
- **Notch harmonics always come from the type.** Rows have no harmonics setting of their own, so a row's own notch also gets its type's `notchHarmonics`.

Rules that decide which global filters a row gets:

- **The type comes from the row's channel.** A bipolar row `Fp1 − F3` uses `Fp1`'s type, not the reference's.
- **A channel without a type counts as `eeg`.** This is the same fallback used everywhere else.
- **Without a montage, every channel follows global.** Each non-bad channel gets one row, and nothing overrides the global filters.

`buildMontageDisplayRows` (`src/utils/eegViewerUtils.js`) calls the resolver, so the display rows carry the effective values. Filtering and the active-state check only ever look at those resolved values.

## Global filters per channel type

- **Only one global set per type.** The types are those in `TYPE_LIST` (`src/utils/channelTypes.js`): currently `eeg`, `seeg` and `other`. `DEFAULT_GLOBAL_FILTERS` has every filter off for every type.
- **New types appear automatically.** `DEFAULT_GLOBAL_FILTERS`, the Global Filters window and the montage editor's type options are all built from `TYPE_LIST`, so a type added there needs no other changes.
- **Types without channels are dimmed, not disabled.** The window shows a channel count per type (`countChannelsByType`). A type with 0 channels is dimmed, because its filter has no effect, but stays editable so its filters can be set before channels are switched to that type.

## Filter design

Coefficients come from the [fili](https://github.com/markert/fili.js) library and are applied in `filterBothDirections`. That uses its own filter loop (`filterOneDirection`) instead of fili's `filtfilt`, because it's faster; the tests check that both give exactly the same values.

| Filter    | Design                                    | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| High-pass | 4th-order Butterworth (2 biquads)         | Butterworth is maximally flat and has no ripple. The order builds up as follows: fili's `order: 2` cascades 2 biquads, each a 2nd-order section, so the design is 4th order (24 dB/octave); `filtfilt` runs it forward and backward, doubling the attenuation to an effective 8th order (48 dB/octave). This follows MNE's IIR default (a 4th-order design applied zero-phase); FieldTrip defaults to a 6th-order design. A higher order would give a steeper slope at the cost of more compute and more ringing around sharp transients |
| Low-pass  | 4th-order Butterworth (2 biquads)         | Same as high-pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Notch     | Butterworth bandstop, 1 biquad, `BW: 0.1` | In fili, extra bandstop sections widen the stopband instead of steepening it (4 sections spanned ~20–120 Hz around 50 Hz). One narrow section is ~3 Hz wide at −3 dB around 50 Hz. `BW` is the stopband width in octaves, so 0.1 octave is ~3.5 Hz at 50 Hz and widens with the notch frequency                                                                                                                                                                                                                                          |

Further decisions:

- **No separate band-pass design.** High-pass, low-pass and notch are independent linear filters, so `buildFilterSections` just concatenates their sections into one cascade. The order doesn't change the result.
- **Zero-phase.** The cascade runs forward and backward (`filtfilt`), so waveforms aren't shifted in time. This squares the magnitude response: the attenuation in dB doubles, and the cutoff lies at about −6 dB instead of −3 dB.
- **Edge handling.** `filtfilt` has no padding of its own, and the buffer edges would ring. `applyMontageRowFilter` therefore zero-pads each row by 1 second (split before and after) and multiplies it with a Tukey window (`alpha = 0.1`) before filtering, which softens the jump at the edges. The padding is removed afterwards.
- **No filter, no work.** A row whose filters are all `null` is returned unchanged, without building a window.

### Notch harmonics

Mains noise usually also shows up at 2 and 3 times its frequency (100 and 150 Hz for 50 Hz mains). With `notchHarmonics` on, `buildFilterSections` adds a bandstop section at 2f and 3f, with the same design as the notch itself.

- **Per channel type, off by default.** The user turns it on deliberately in the Global Filters window ("Notch Harmonics" column). Per type, because SEEG users who look at high-frequency oscillations (ripples, 80–250 Hz) usually want 100 and 150 Hz left intact, while EEG users usually want them removed.
- **No per-row setting.** A row follows its type, also with its own notch. With one place to set it, the Global Filters window and the Montage Editor can't disagree.
- **Only below Nyquist.** A harmonic at or above fs / 2 is skipped, because fili's coefficients are unstable there. At fs = 256 Hz, a 50 Hz notch only adds 100 Hz.
- **Wider at higher frequencies.** `BW: 0.1` is in octaves, so the harmonic notches are ~7 Hz wide at 100 Hz and ~10 Hz at 150 Hz. That's fine for mains harmonics, which wander more than the fundamental.
- **Also above the low-pass.** A 4th-order low-pass at 70 Hz only damps 100 Hz by about 25 dB with `filtfilt`, which isn't always enough for strong mains noise, so the harmonics are notched regardless of the low-pass.
- **No longer settling margin needed.** The harmonics are higher than the notch, so they settle faster; `getSettlingSampleCount` only looks at the notch itself.

## Where filtering runs in the pipeline

Per buffered stretch of the recording, `EegViewer` runs:

1. **Reference.** Each row's signal is derived first: the channel minus its reference channel, or minus the average or median of the non-bad channels of its type.
2. **Filter.** `filterMontageRows` filters every display row's full buffer. In browsers with Web Worker support, it sends filtered rows to a bounded worker pool and assembles results by their original display-row index, so workers finishing out of order cannot change trace order. Each worker filters a row independently; the row's reference is derived first on the main thread. A newer run cancels the previous one, and until the current run finishes, the previous result stays on screen. Without Web Worker support, or when a worker fails, the pauseable main-thread implementation filters all rows instead.
3. **Downsample.** The filtered signal is downsampled for the current viewport. Panning, zooming and resizing only redo this step, never the filtering.

Filtering re-runs when the data, the display rows or the reference series change. Because the resolved filter values are part of the display rows, changing a global filter or a row's own filter re-filters too.

### Number of workers

`getWorkerCount` (`src/utils/eegFilterWorkerPool.js`) starts at most 4 workers (`MAX_FILTER_WORKERS`), and never more than the number of filtered rows or the computer's cores minus one, which keeps a core free for the main thread. A computer with 1 or 2 cores therefore uses 1 worker, and one with 4 cores uses 3.

The limit of 4 is based on these timings, with a high-pass, low-pass and notch on every row:

| Workers | 32 channels, 256 Hz, 310 s | 128 channels, 1000 Hz, 262 s |
| ------- | -------------------------- | ---------------------------- |
| None    | 149 ms                     | 1725 ms                      |
| 1       | 160 ms                     | 1230 ms                      |
| 2       | 113 ms                     | 812 ms                       |
| 3       | 104 ms                     | 718 ms                       |
| 4       | 107 ms                     | 718 ms                       |
| 6       | 120 ms                     | 743 ms                       |
| 8       | 141 ms                     | 750 ms                       |
| 11      | 154 ms                     | 797 ms                       |

"None" is the main-thread implementation, including its pauses. Most of the gain comes from the second worker, and above 4 both recordings get slower again: every worker has to start and load the filter code on each run. More workers also take more memory: each one holds its own copy of a row and its own taper window.

These are medians of 5 runs on one laptop (Intel i5-1345U, 2 fast and 8 slower cores), measured in Node with a simplified copy of the worker pool, so they show the trend rather than exact times in the browser. A computer with more fast cores may gain more from extra workers; this hasn't been measured.

## Filtering for the topography, connectome and ESI

The topography (3D mesh and matrix), the 3D connectome and ESI need one voltage per channel at the clicked time point, not traces. `useTimepointSnapshot` computes these with `filterChannelsAtSample` (`src/utils/eegFilters.js`), separately from the montage rows above.

### Global filters only

Each channel is filtered with the global filters of its type. A montage row's own filters don't apply, for three reasons:

- **These views don't use a montage.** They work per channel, always with the common average reference, so there is no montage row to take filters from.
- **A channel can be in several montage rows,** e.g. once with and once without a reference, each with different filters. There is no clear choice which one to use.
- **The map must be filtered the same way everywhere.** If a few channels had their own high-pass, the map and the common average would mix differently filtered signals and could distort the spatial pattern. Global filters are the same for every channel of a type by design.

The UI tells the user, so a montage with its own filters doesn't silently differ from the map (see [Showing that filters are active](#showing-that-filters-are-active)).

### Only a segment around the clicked time point

Filtering every channel's full buffer would double the filtering work on every buffer load, even when no one looks at the map. Instead, `filterChannelsAtSample` filters only a segment around the clicked sample, which takes milliseconds:

- **Segment length.** `getSettlingSampleCount` gives the samples needed on each side: `max(1 s, 5 / lowest cutoff)`, so 10 s for a 0.5 Hz high-pass. A filter's edge transient decays at a rate proportional to its cutoff (about 2.4 × fc for the 4th-order Butterworth), so the lowest cutoff takes longest. 5 / fc lets even a large DC offset, which the segment edge turns into a step, decay to well below a microvolt. The notch's narrow band decays slower than 5 / f suggests, so the minimum is 1 s.
- **The Tukey window isn't enough.** It removes the sudden jump at the edge, which keeps the low-pass and notch quiet. But the resulting ramp is still slow change, which a high-pass responds to with a transient. Only distance from the edge helps against that. With a 0.5 Hz high-pass and a 1000 µV offset, the error at the clicked sample is 85 µV with a 1 s margin and 0.001 µV with 10 s.
- **Cut short at the buffer edges.** When the segment reaches both edges, it is the full buffer, so the result is exactly the same as filtering the trace.
- **A cutoff of 0** gives an infinite margin, which is capped at the buffer, so the full buffer is filtered.
- **Types without filters are skipped,** returning the raw value without slicing.

### Filter first, then reference

The common average is taken after filtering, from the filtered values of the good (non-bad) channels of the same type at that one sample. Both steps are linear, so this gives the same result as filtering referenced data. The snapshot can't reuse the montage rows' average series (`referenceSeries`), because that is the average of the raw channels, not of the filtered ones. The average series is therefore only computed for montage rows with the Avg reference (`getNeededReferenceSeries`).

### When it updates

- **The topography** updates whenever its inputs change, including a new buffer.
- **ESI** (through `onChannelSnapshotChange`) updates on a click, and when the global filters, the bad channels or the channel types change, but not on a buffer refresh alone. That would cause rapid re-renders that interrupt the topography's mesh loading.

## Input rules

Both windows clamp the same way, on blur rather than on every keystroke, so typing `100` isn't cut off at `1` first:

- **High-pass:** between 0 and its own low-pass (or the Nyquist frequency when the low-pass is off).
- **Low-pass:** between its own high-pass (or 0) and the Nyquist frequency.
- **Notch:** between 0 and the Nyquist frequency.
- **An empty field is `null` (off),** never clamped to 0.
- **Notch Harmonics checkbox:** disabled while that type has no notch, since there's nothing to add harmonics to. It keeps its state, so it applies again once a notch is set.

The bulk "set all" control above each column in the Global Filters window clamps per type, against that type's own other filters. An empty bulk field turns that filter off for every type.

0 is a valid value and counts as "on", because only `null` means off. A 0 Hz low-pass is therefore applied, even though it isn't useful. Making 0 mean off is an open decision.

## How the settings influence each other

| Action                                           | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change a global filter                           | Every row of that type without its own value for that filter follows. Rows with their own value don't change. The topography, connectome and ESI always follow.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Give a row its own value                         | Only that row's trace and that filter change. Its other filters still follow global. The topography, connectome and ESI don't change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Change a channel's type                          | All rows of that channel switch to the new type's global filters. In the montage editor, the placeholders follow the draft type right away.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Clear all (Global Filters window)                | All global filters off, in the draft. The rows' own filters stay.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Reset to global (Global Filters window)          | Clears every montage row's own filters on Apply/OK, so all rows follow global. Disabled while the montage editor is open, because its draft would overwrite the reset.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Turn on notch harmonics (Global Filters window)  | Every row of that type with a notch (its own or global) also notches 2f and 3f, and so do the topography, connectome and ESI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Save an AnyWave montage                          | Writes each row's **effective** filters (own or global), so the file filters the same as the viewer. The notch harmonics aren't saved: the format has a single notch frequency.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Load an AnyWave montage                          | Per channel type and per filter, a value that every row of that type shares becomes the type's **global** filter, and those rows follow it (`extractGlobalFilters`). A value that differs between rows stays as the rows' **own** filter. Off values (`-1` for high/low-pass, `0` for notch) become `null`, and a filter that's off on every row leaves the global filter as it was, because "off" can't be told apart from "no filters in the file". Dropped or launched files set the global filters right away; Load in the montage editor sets them on Apply/OK. Notch harmonics aren't in the file, so they stay as they were. |
| Load a Cartool montage or pick a preset template | Rows have no filters of their own, so they follow global.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Two consequences to be aware of:

- **A saved and reloaded montage follows global again, mostly.** Saving bakes the global values into the file, and loading lifts the values that all rows of a type share back into the global filters. A row that had its own value only stays like that when its value differs from the other rows of its type. A filter that was off globally but set on some rows comes back as those rows' own value.
- **Loading changes the global filters for every row of that type,** also rows of that type in a montage that isn't shown. That's the point: the file's filters are meant as the global filters.
- **The montage editor shows what a row inherits.** An empty filter field shows the global value for the row's type as a greyed placeholder.

## Showing that filters are active

- **The Filters button** is filled when at least one displayed row is filtered (`hasActiveFilters` on the resolved display rows), and outlined otherwise. So a row's own filter lights it up even when every global filter is off, and a global filter for a type without channels doesn't.
- **The Montage button** is filled when a montage is set.
- **The Global Filters window** lists how many montage rows have their own filters, with "Reset to global" next to it, so the user can see why the Filters button is lit when the global values are empty.
- **The topography window** has a filter row on both tabs, e.g. "Global Filters: EEG 0.5–40 Hz, notch 50 Hz + harmonics | SEEG unfiltered" (`formatFilterSummary`). It lists only types with channels, in the clinical band notation. When montage rows have their own filters, a red "Montage row filters not applied" note appears, and its tooltip points the user to the Global Filters window. This covers the case where someone sets filters only in the Montage Editor and expects the map to match the traces.
- **The Montage Editor** marks a row whose notch also removes the harmonics with "+h" after the global notch placeholder (e.g. "50+h"), and a tooltip that says where it's set.

## Code

| What                                                                      | Where                                                                   |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Coefficients, cascade, filtfilt, Tukey window                             | `src/utils/eegFilters.js`                                               |
| `resolveRowFilters`, `hasActiveFilters`                                   | `src/utils/eegFilters.js`                                               |
| `filterChannelsAtSample`, `getSettlingSampleCount`, `formatFilterSummary` | `src/utils/eegFilters.js`                                               |
| Filtered, average-referenced snapshot for topography/connectome/ESI       | `src/hooks/useTimepointSnapshot.js`                                     |
| Filter row in the topography window                                       | `src/components/EegTopoViewer.jsx`                                      |
| `TYPE_LIST`, `DEFAULT_GLOBAL_FILTERS`, `countChannelsByType`              | `src/utils/channelTypes.js`                                             |
| `buildMontageDisplayRows`, `filterMontageRows`                            | `src/utils/eegViewerUtils.js`                                           |
| Worker pool: `filterRowsInWorkers`, `getWorkerCount`                      | `src/utils/eegFilterWorkerPool.js`                                      |
| Filtering one row in a worker: `filterRowSamples`                         | `src/utils/eegFilterWorkerUtils.js`                                     |
| The worker itself and its messages                                        | `src/workers/eegFilter.worker.js`                                       |
| Global Filters window                                                     | `src/components/EegGlobalFiltersEditor.jsx`                             |
| Per-row filters, placeholders, AnyWave save                               | `src/components/EegMontageEditor.jsx`                                   |
| AnyWave read/write                                                        | `src/loaders/parseMontageAnywave.js`, `src/loaders/toMontageAnyWave.js` |
