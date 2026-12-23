import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { detectAndLoadEEG } from '@/loaders/eegFormatRegistry';
import { parseElectrodePositionFile } from '@/loaders/parseElectrodePositionFile';
import { parseElectrodePositionTsv } from '@/loaders/parseElectrodePositionTsv';
import { parseInverseSolutionFieldtrip } from '@/loaders/parseInverseSolutionFieldtrip';
import {
  electricalSourceImaging,
  matchChannelsToInverseSolution,
} from '@/utils/electricalSourceImagingUtils';
import { matchChannelsToPositions } from '@/utils/eegTopographyUtils';
import { detectIsIntracranial } from '@/utils/intracranialDetection';
import fsaverage1005Tsv from '@/assets/electrode_positions/fsaverage_1005.tsv?raw';

const FSAVERAGE_ELECTRODES = parseElectrodePositionTsv(fsaverage1005Tsv).electrodes;

function filesFor(context, role) {
  const files = context.inputs[role];
  if (!files) return [];
  if (!Array.isArray(files)) throw new Error(`${role} must contain uploaded files`);
  return files;
}

async function inspect(context) {
  const { signal, progress } = context;
  signal.throwIfAborted();

  const eegFiles = filesFor(context, 'eeg');
  if (!eegFiles.length) throw new Error('At least one EEG recording file is required.');

  progress({ message: 'Loading EEG recording', value: 0.15 });
  const provider = await detectAndLoadEEG(eegFiles);
  signal.throwIfAborted();

  const requestedTime = Number(context.parameters?.timeSeconds ?? 0.5);
  const sampleTime =
    Number.isFinite(requestedTime) && requestedTime >= 0
      ? Math.min(requestedTime, provider.tMax)
      : Math.min(0.5, provider.tMax);

  const windowRadius = Math.max(2 / provider.fs, 0.01);
  const chunkStart = Math.max(0, sampleTime - windowRadius);
  const chunkEnd = Math.min(provider.tMax, sampleTime + windowRadius);
  const chunk = await provider.getChunk(chunkStart, chunkEnd, signal);
  signal.throwIfAborted();

  let sampleIndex = 0;
  let bestDelta = Infinity;
  for (let i = 0; i < chunk.timestamps.length; i++) {
    const delta = Math.abs(chunk.timestamps[i] - sampleTime);
    if (delta < bestDelta) {
      bestDelta = delta;
      sampleIndex = i;
    }
  }
  const actualTimeSeconds = Number(chunk.timestamps[sampleIndex] ?? sampleTime);
  const rawVoltages = chunk.channels.map((ch) => Number(ch[sampleIndex] ?? 0));

  // Common-average reference across all channels (matching VIDEPE's ESI calculation).
  const meanVoltage =
    rawVoltages.length > 0
      ? rawVoltages.reduce((sum, value) => sum + value, 0) / rawVoltages.length
      : 0;
  const carVoltages = rawVoltages.map((value) => value - meanVoltage);

  const isIntracranial = detectIsIntracranial(provider.channelNames, FSAVERAGE_ELECTRODES);
  const electrodeFiles = filesFor(context, 'electrodes');
  let electrodeSummary = null;
  if (electrodeFiles.length > 0) {
    progress({ message: 'Parsing electrode coordinates', value: 0.4 });
    const parsed = await parseElectrodePositionFile(electrodeFiles[0]);
    signal.throwIfAborted();
    const matched = matchChannelsToPositions(provider.channelNames, parsed.electrodes);
    electrodeSummary = {
      fileName: electrodeFiles[0].name,
      totalElectrodes: parsed.electrodes.length,
      matchedToRecording: matched.length,
      isIntracranial,
    };
  }

  const inverseFiles = filesFor(context, 'inverse');
  const imageFiles = filesFor(context, 'images');
  const artifacts = [];
  let esiSummary = null;

  if (inverseFiles.length > 0) {
    progress({ message: 'Parsing inverse solution matrix', value: 0.6 });
    const inverseSolution = await parseInverseSolutionFieldtrip(inverseFiles[0], { signal });
    signal.throwIfAborted();

    const channelTypes = provider.channelNames.map(() => (isIntracranial ? 'seeg' : 'eeg'));
    const { matchedCount, totalCount } = matchChannelsToInverseSolution(
      provider.channelNames,
      inverseSolution.inverseSolutionChannelNames
    );

    progress({ message: 'Computing electrical source imaging power', value: 0.8 });
    const esiResult = electricalSourceImaging(inverseSolution, {
      isIntracranial,
      channelNames: provider.channelNames,
      channelTypes,
      voltages: carVoltages,
    });
    signal.throwIfAborted();

    if (esiResult && !Array.isArray(esiResult)) {
      const peakLocationMm = esiResult.maxSourcePowerLocation;
      const volume = esiResult.sourcePowerVolume;
      esiSummary = {
        fileName: inverseFiles[0].name,
        method: inverseSolution.inverseSolutionMethod ?? null,
        insideSources: inverseSolution.nInsideSources,
        matchedChannels: matchedCount,
        requiredChannels: totalCount,
        peakLocationMm,
        peakPower: volume.boundMax,
      };
      artifacts.push({
        role: 'esi',
        file: new File([volume.bytes], 'esi-power.nii', { type: 'application/octet-stream' }),
      });
    } else {
      esiSummary = {
        fileName: inverseFiles[0].name,
        method: inverseSolution.inverseSolutionMethod ?? null,
        insideSources: inverseSolution.nInsideSources,
        matchedChannels: matchedCount,
        requiredChannels: totalCount,
        applied: false,
      };
    }
  }

  const report = {
    app: 'videpe',
    recording: {
      files: eegFiles.map((file) => file.name),
      channelCount: provider.channelNames.length,
      samplingRateHz: provider.fs,
      durationSeconds: provider.tMax,
      sampledTimeSeconds: actualTimeSeconds,
    },
    electrodes: electrodeSummary,
    esi: esiSummary,
    images: imageFiles.map((file) => ({ name: file.name, bytes: file.size })),
  };

  artifacts.unshift({
    role: 'summary',
    file: new File([JSON.stringify(report, null, 2)], 'videpe-summary.json', {
      type: 'application/json',
    }),
  });

  progress({ message: 'Inspection complete', value: 1 });
  return {
    artifacts,
    provenance: { engine: 'videpe' },
    summary: {
      channelCount: provider.channelNames.length,
      samplingRateHz: provider.fs,
      durationSeconds: provider.tMax,
      matchedElectrodes: electrodeSummary?.matchedToRecording ?? 0,
      esiComputed: Boolean(esiSummary?.peakLocationMm),
      imageCount: imageFiles.length,
    },
  };
}

registerAppAutomation({
  app: 'videpe',
  operations: { inspect },
});
