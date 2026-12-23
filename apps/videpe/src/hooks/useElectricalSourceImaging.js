import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { parseInverseSolutionFieldtrip } from '../loaders/parseInverseSolutionFieldtrip';
import {
  electricalSourceImaging,
  matchChannelsToInverseSolution,
  findNonEegChannelsAmongNeeded,
} from '../utils/electricalSourceImagingUtils';

/**
 * Owns the inverse-solution file and the Electrical Source Imaging (ESI) layer derived
 * from it. ESI only applies to scalp EEG under a common-average reference — that
 * referencing is now unconditional (see useTimepointSnapshot.js/eegViewerUtils.js, which
 * always average-reference the good channels for topography/connectome/ESI), so this hook
 * no longer needs to force or warn about any montage selection; it only gates `esiLayer`
 * on `esiEnabled` and the recording being scalp EEG.
 *
 * @param {Object} params
 * @param {object|null} params.channelSnapshot
 *   The latest per-channel voltage snapshot lifted out of EegViewer (captured on each
 *   topography click, already average-referenced from good channels only). Fed into the
 *   ESI computation alongside the inverse solution to produce `esiLayer`.
 * @param {string[]} params.channelNames
 *   The recording's full channel-name list — available as soon as a recording loads,
 *   independent of any plot click. Used only to drive the Inverse Solution status LED's
 *   match count against the loaded file's own channels; the actual `esiLayer` computation
 *   matches per-click against `channelSnapshot.channelNames` instead (see
 *   electricalSourceImagingUtils.js's matchVoltagesToInverseSolution).
 * @param {(string|undefined)[]} params.channelTypes
 *   One channelSettings type per channelNames index, reported independent of any plot
 *   click (see EegViewer.jsx's onChannelTypesChange) — lets `isEsiChannelMatchGoodForLed`
 *   catch a needed channel that isn't itself typed EEG immediately after a montage-editor
 *   edit, not just after the next topo click refreshes channelSnapshot.
 * @param {boolean} params.esiEnabled
 *   Whether the ESI toggle in EegViewer is currently on. `esiLayer` is only computed
 *   while this is true — mirrors PatientView's electrodeRenderEnabled gating of
 *   electrodeLayer.
 * @returns {Object} The current ESI state, plus the functions needed to drive it:
 *   - `inverseSolution` (object|null) — the parsed FieldTrip inverse-solution data, or
 *     `null` if none has been loaded.
 *   - `inverseSolutionFile` (File|null) — the loaded inverse-solution file.
 *   - `inverseSolutionFileName` (string|null) — the filename (without extension) of the
 *     loaded inverse-solution file, or `null` if none.
 *   - `esiChannelMatchCount`/`esiChannelTotalCount` (number|undefined) — how many of the
 *     inverse solution's own channels have a same-named match in `channelNames`, paired
 *     with the model's total channel count. `undefined` when there's no file loaded yet
 *     (nothing to match against).
 *   - `isEsiChannelMatchGoodForLed` (boolean) — true only for a *full* match (every one of
 *     the model's channels found) with all of them typed EEG — unlike Electrode
 *     Position, a partial match (or a wrong-typed channel) here means ESI can't compute at
 *     all, not just degrade.
 *   - `esiNonEegChannelNames` (string[]) — which of the model's own channel names are
 *     matched by name but disqualified because that channel isn't itself typed EEG. `[]`
 *     when there's no such problem. Lets the UI explain *why* isEsiChannelMatchGoodForLed
 *     is false instead of just showing a match count that can't distinguish "wrong type"
 *     from "genuinely absent".
 *   - `esiLayer` (object|null) — the computed ESI source-power layer
 *     ({ sourcePowerConnectomes, sourcePowerVolume }), or `null` when there's nothing to
 *     show (no inverse solution, no channel data yet, a needed channel isn't typed EEG, a
 *     partial channel match, or `esiEnabled` is false).
 *   - `handleInverseSolutionFile` (file: File) => Promise<void> — parses and activates
 *     a single inverse-solution (.mat) file.
 *   - `resetInverseSolution` () => void — clears the inverse solution and its filename.
 */
export function useElectricalSourceImaging({
  channelSnapshot,
  channelNames,
  channelTypes,
  esiEnabled,
}) {
  const [inverseSolution, setInverseSolution] = useState(null);
  const [inverseSolutionFile, setInverseSolutionFile] = useState(null);
  const inverseSolutionFileName = inverseSolutionFile?.name.replace(/\.[^.]+$/, '') ?? null;
  const parseControllerRef = useRef(null);

  useEffect(() => {
    return () => {
      parseControllerRef.current?.abort();
      parseControllerRef.current = null;
    };
  }, []);

  // matchCount/totalCount are name-only; isGoodMatch also requires every needed
  // channel to be typed EEG, so the LED/ESI toggle never show "fully matched" for a case that would still
  // make esiLayer come back null. nonEegChannelNames is exposed too, so the UI can explain
  // *why* rather than just showing a lower-quality match count.
  const esiChannelMatch = useMemo(() => {
    if (!inverseSolution || !channelNames?.length) return null;
    const nameMatch = matchChannelsToInverseSolution(
      channelNames,
      inverseSolution.inverseSolutionChannelNames
    );
    const nonEegChannelNames = findNonEegChannelsAmongNeeded(
      channelNames,
      channelTypes,
      inverseSolution.inverseSolutionChannelNames
    );
    return {
      ...nameMatch,
      isGoodMatch: nameMatch.isGoodMatch && nonEegChannelNames.length === 0,
      nonEegChannelNames,
    };
  }, [inverseSolution, channelNames, channelTypes]);

  /**
   * Parses one inverse-solution file and, if parsing succeeds, makes it the active
   * inverse solution (replacing whatever was active before, if anything). Shows a toast
   * confirming success or reporting a parse error, plus two conditional warnings: one if a
   * channel the model needs isn't itself typed EEG (ESI has no effect until that channel's
   * type reads as EEG), and one if the recording has a duplicate channel name the model
   * needs (ESI can never compute for that case — see matchChannelsToInverseSolution).
   *
   * @param {File} file - the dropped/selected inverse-solution (.mat, FieldTrip) file.
   * @returns {Promise<void>} Resolves once parsing finishes and state/toasts have been
   *   updated. Doesn't return a value — callers read the result back via this hook's
   *   `inverseSolution`/`inverseSolutionFileName` return values, not via this promise.
   */
  const handleInverseSolutionFile = useCallback(
    async (file) => {
      parseControllerRef.current?.abort();
      const controller = new AbortController();
      parseControllerRef.current = controller;

      try {
        const parsedInverseSolution = await parseInverseSolutionFieldtrip(file, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        setInverseSolution(parsedInverseSolution);
        setInverseSolutionFile(file);
        // Confirm the load — same reasoning as electrode positions: the compact dropzone
        // gives no visible feedback of its own that the file was accepted.
        toast.success(`Loaded inverse solution from ${file.name}`);

        // ESI only applies to scalp EEG — the file is still stored (and will take effect
        // automatically once the needed channel's type reads as EEG), but tell the user it
        // has no effect right now rather than let them wonder why nothing happened.
        // channelNames/channelTypes are independent of any plot click, so this fires
        // immediately rather than waiting on a prior snapshot. Deliberately scoped to just
        // the model's own channels (not the recording's overall majority type) — see
        // findNonEegChannelsAmongNeeded. Deliberately generic rather than naming the affected
        // channel(s) — a bulk edit (e.g. "Set all as SEEG") can affect hundreds of them.
        const nonEegChannelNames = channelNames?.length
          ? findNonEegChannelsAmongNeeded(
              channelNames,
              channelTypes,
              parsedInverseSolution.inverseSolutionChannelNames
            )
          : [];
        if (nonEegChannelNames.length > 0) {
          toast(
            'Electrical Source Imaging is not available — not all required channels have type EEG',
            {
              icon: '⚠️',
            }
          );
        }

        // A duplicate channel name (e.g. a SEEG and an EEG channel sharing a name) makes
        // ESI unable to compute at all for that channel, silently — surface it explicitly
        // rather than let the toggle just sit disabled with no explanation. Computed fresh
        // from the just-parsed file rather than the memoized esiChannelMatch below, which
        // still reflects the *previous* inverseSolution state at this point in the callback.
        if (channelNames?.length) {
          const { duplicateChannelNames } = matchChannelsToInverseSolution(
            channelNames,
            parsedInverseSolution.inverseSolutionChannelNames
          );
          if (duplicateChannelNames.length > 0) {
            toast.error(
              `Electrical Source Imaging can't compute — this recording has more than one channel named ${duplicateChannelNames.join(', ')}`
            );
          }
        }
      } catch (err) {
        if (controller.signal.aborted || err?.name === 'AbortError') return;
        toast.error(err.message);
      } finally {
        if (parseControllerRef.current === controller) {
          parseControllerRef.current = null;
        }
      }
    },
    [channelNames, channelTypes]
  );

  const esiLayer = useMemo(
    () => (esiEnabled ? electricalSourceImaging(inverseSolution, channelSnapshot) : null),
    [inverseSolution, channelSnapshot, esiEnabled]
  ); // ESI source power — { sourcePowerConnectomes, sourcePowerVolume } | null | [] — electricalSourceImaging itself returns null for a needed-channel-isn't-EEG/missing-channel/missing-data case

  /**
   * Clears the loaded inverse solution and its filename — returning this hook's state to
   * what it was before any inverse-solution file was loaded.
   *
   * @returns {void} No return value — this only produces the state reset as a side effect.
   */
  const resetInverseSolution = useCallback(() => {
    parseControllerRef.current?.abort();
    parseControllerRef.current = null;
    setInverseSolution(null);
    setInverseSolutionFile(null);
  }, []);

  return {
    inverseSolution,
    inverseSolutionFile,
    inverseSolutionFileName,
    esiChannelMatchCount: esiChannelMatch?.matchCount,
    esiChannelTotalCount: esiChannelMatch?.totalCount,
    isEsiChannelMatchGoodForLed: esiChannelMatch?.isGoodMatch ?? false,
    esiNonEegChannelNames: esiChannelMatch?.nonEegChannelNames ?? [],
    esiLayer,
    handleInverseSolutionFile,
    resetInverseSolution,
  };
}
