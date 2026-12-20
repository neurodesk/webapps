import { useMemo, useEffect, useState } from 'react';

import { loadBufferAround } from '@/loaders/eegBuffer';
import { getReferenceChannelsByType } from '@/utils/channelTypes';
import { filterChannelsAtSample } from '@/utils/eegFilters';

/**
 * Derives the per-electrode and per-channel voltage snapshots at the clicked topography
 * timepoint, filtered with the global filters of each channel's type (see
 * filterChannelsAtSample — montage rows' own filters don't apply here) and then referenced to
 * the common average of the good (non-bad) channels of its own type (only that one time point is filtered and
 * referenced, not the whole buffer) — and lifts both upward so PatientView can build the intracranial
 * connectome layer (fires regardless of whether the topography window is open) and drive
 * Electrical Source Imaging.
 * The snapshot stays that of the clicked moment when the user moves to another part of the
 * recording: it's computed from the buffer that held the moment, not from the current one. For a
 * moment the buffer doesn't hold (a scene's, outside its window) the data around it is loaded.
 * Unlike the montage editor's per-row references, this referencing isn't user-selectable —
 * topography/connectome/ESI always need the common-average reference, so it's unconditional.
 *
 * @param {Object} params
 * @param {Array<Float32Array|number[]>|null} params.channels - the raw (un-referenced)
 *   channel buffer for the currently visible window, or `null` before it's loaded.
 * @param {boolean[]} params.badChannelFlags - one bad flag per channelNames index; bad
 *   channels are left out of the common average. Must keep a stable identity (memoize it):
 *   a change re-fires onChannelSnapshotChange.
 * @param {Record<string, {highPass: number|null, lowPass: number|null, notch: number|null}>} params.globalFilters -
 *   the global filters per channel type, applied before referencing.
 * @param {number|null} params.topoTimepoint - the timestamp (seconds) the user last
 *   clicked in the channel plots, or `null` before any click.
 * @param {number[]|null} params.timestamps - sample timestamps for the current buffer,
 *   used to convert `topoTimepoint` into a sample index.
 * @param {number|null} params.bufferStart - start of the current buffer's time range in seconds,
 *   used with bufferEnd to tell whether the buffer holds `topoTimepoint`.
 * @param {number|null} params.bufferEnd - end of that range.
 * @param {Object} params.provider - the recording ({ channelNames, fs, tMax, getChunk }): its
 *   sampling rate is used for the same conversion, getChunk to load a moment outside the buffer.
 * @param {Array<{channelIdx:number}>} params.matched - electrode-to-channel matches (from
 *   useElectrodeMatching); only matched channels contribute to `topoVoltages`.
 * @param {string[]} params.channelNames - all channel names, used for the lifted
 *   per-channel snapshot (which isn't limited to position-matched channels).
 * @param {(string|undefined)[]} params.channelTypes - one channelSettings type
 *   ('eeg'|'seeg'|'other'|undefined) per channelNames index — decides which channels are
 *   averaged together and which filters apply, and lets ESI reject a channel
 *   the inverse solution needs but that isn't itself typed EEG, even if the name matches.
 * @param {boolean} params.isIntracranial - whether the majority of channels are currently
 *   typed SEEG (see EegViewer.jsx's majorityIsSeeg); passed through unchanged to both
 *   lifted snapshots.
 * @param {(snapshot: {isIntracranial: boolean, matched: Array, voltages: number[]}) => void} params.onElectrodeSnapshotChange
 *   Called whenever the electrode-matched voltage snapshot changes, so PatientView can
 *   rebuild the intracranial 3D connectome layer.
 * @param {(snapshot: {timepoint: number, isIntracranial: boolean, channelNames: string[], channelTypes: Array, voltages: number[]}) => void} params.onChannelSnapshotChange
 *   Called when the user clicks a new topography timepoint (once its data has loaded), or when
 *   the channel types, bad channels or global filters change, so PatientView/ESI can recompute
 *   source power from the full per-channel snapshot — not on buffer refreshes.
 * @returns {Object} The filtered, average-referenced voltage snapshots:
 *   - `topoVoltages` (number[]) — one voltage per position-matched electrode at
 *     `topoTimepoint`, `[]` when there's nothing to show yet (no click, or its data is loading).
 *   - `topoVoltagesByChannel` (number[]) — one voltage per channel (not position-gated)
 *     at `topoTimepoint`, `[]` when there's nothing to show yet.
 */
export function useTimepointSnapshot({
  channels,
  badChannelFlags,
  globalFilters,
  topoTimepoint,
  timestamps,
  bufferStart,
  bufferEnd,
  provider,
  matched,
  channelNames,
  channelTypes,
  isIntracranial,
  onElectrodeSnapshotChange,
  onChannelSnapshotChange,
}) {
  const { fs } = provider;

  // The buffer that held the clicked moment, kept until another moment is clicked: the current
  // buffer is replaced when the user moves away. Kept whole rather than as voltages, so changed
  // filters, types and bad channels still apply. Set during render, so no render ever shows the
  // voltages of another moment.
  const [snapshotBuffer, setSnapshotBuffer] = useState(null); // { timepoint, channels, timestamps }
  const isSnapshotCurrent = snapshotBuffer !== null && snapshotBuffer.timepoint === topoTimepoint;
  // Nothing to do before the first buffer has loaded, as it may hold the moment
  const needsSnapshot =
    topoTimepoint !== null && !isSnapshotCurrent && Boolean(channels && timestamps?.length);
  const halfSample = 0.5 / fs; // a click at the very end can round to just outside the range
  const isInBuffer =
    topoTimepoint >= bufferStart - halfSample && topoTimepoint <= bufferEnd + halfSample;
  if (needsSnapshot && isInBuffer) {
    setSnapshotBuffer({ timepoint: topoTimepoint, channels, timestamps });
  }

  // A moment outside the buffer: load the data around it
  const needsLoad = needsSnapshot && !isInBuffer;
  useEffect(() => {
    if (!needsLoad) return undefined;
    const controller = new AbortController();
    loadBufferAround(provider, topoTimepoint, controller.signal)
      .then((loaded) => {
        // another moment was clicked meanwhile, or there's no data at this one
        if (controller.signal.aborted || !loaded.timestamps.length) return;
        setSnapshotBuffer({
          timepoint: topoTimepoint,
          channels: loaded.channels,
          timestamps: loaded.timestamps,
        });
      })
      .catch((error) => {
        // a cancelled load ends in an AbortError on purpose, so ignore it; re-throw real errors
        if (error.name !== 'AbortError') throw error;
      });
    return () => controller.abort();
  }, [needsLoad, provider, topoTimepoint]);

  const snapshotChannels = isSnapshotCurrent ? snapshotBuffer.channels : null;
  const snapshotTimestamps = isSnapshotCurrent ? snapshotBuffer.timestamps : null;

  // Extract one filtered, average-referenced voltage per channel (not just position-matched
  // ones) at the clicked timepoint — drives the intracranial matrix, which has no position-file gate.
  const topoVoltagesByChannel = useMemo(() => {
    if (!snapshotChannels) return [];
    const sampleIndex = Math.round((topoTimepoint - snapshotTimestamps[0]) * fs);
    return snapshotVoltagesAt(
      snapshotChannels,
      Math.max(0, Math.min(snapshotTimestamps.length - 1, sampleIndex)),
      channelTypes,
      globalFilters,
      badChannelFlags,
      fs
    );
  }, [
    topoTimepoint,
    snapshotChannels,
    snapshotTimestamps,
    channelTypes,
    globalFilters,
    badChannelFlags,
    fs,
  ]);

  // Extract one voltage per matched channel at the same timepoint — drives the scalp mesh
  // and the intracranial 3D connectome (both need real x/y/z positions).
  const topoVoltages = useMemo(() => {
    if (!topoVoltagesByChannel.length || !matched.length) return [];
    return matched.map((m) => topoVoltagesByChannel[m.channelIdx] ?? 0);
  }, [topoVoltagesByChannel, matched]);

  // Lift the live electrode/voltage state up so PatientView can build the
  // intracranial connectome layer for the Neuroimaging pane — fires regardless of
  // whether the topography window itself is open, since the connectome auto-shows.
  useEffect(() => {
    onElectrodeSnapshotChange?.({ isIntracranial, matched, voltages: topoVoltages });
  }, [isIntracranial, matched, topoVoltages, onElectrodeSnapshotChange]);

  // Lift all-channel voltages for ESI — fires when topoTimepoint changes (i.e. on user
  // clicks) or the settings that change the values (types, bad channels, filters), NOT on
  // buffer refreshes: those would cause rapid cascading re-renders that supersede
  // EegTopoViewer's async mesh load and leave it stuck loading. The kept snapshotBuffer
  // ensures that, as topoVoltagesByChannel doesn't depend on the current buffer.
  useEffect(() => {
    if (!topoVoltagesByChannel.length) return; // no click yet, or its data is still loading
    onChannelSnapshotChange?.({
      timepoint: topoTimepoint,
      isIntracranial,
      channelNames,
      channelTypes,
      voltages: topoVoltagesByChannel,
    });
  }, [
    topoTimepoint,
    topoVoltagesByChannel,
    isIntracranial,
    channelNames,
    channelTypes,
    onChannelSnapshotChange,
  ]);

  return { topoVoltages, topoVoltagesByChannel };
}

// One voltage per channel at `sampleIndex`: filtered with its type's global filters, then
// referenced to the average of the good channels of its own type at that sample, so an ECG or
// SEEG channel doesn't shift the EEG channels. Filtering first and
// referencing after gives the same result as the other way round, since both are linear.
// Only this one time point is referenced (a few hundred subtractions) instead of the whole buffer.
// Channels of a type without an average (Other, or one without good channels, see
// getReferenceChannelsByType) keep their filtered voltage.
// A missing channel/sample gives 0 before referencing (see filterChannelsAtSample).
function snapshotVoltagesAt(
  channels,
  sampleIndex,
  channelTypes,
  globalFilters,
  badChannelFlags,
  fs
) {
  const filtered = filterChannelsAtSample(channels, sampleIndex, channelTypes, globalFilters, fs);
  const averageByType = Object.fromEntries(
    Object.entries(getReferenceChannelsByType(channelTypes, badChannelFlags)).map(
      ([type, indices]) => [
        type,
        indices.reduce((sum, index) => sum + filtered[index], 0) / indices.length,
      ]
    )
  );
  return filtered.map((value, index) => value - (averageByType[channelTypes[index] ?? 'eeg'] ?? 0));
}
