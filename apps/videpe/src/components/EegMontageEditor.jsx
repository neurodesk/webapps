import { useRef, useMemo, useState, useCallback } from 'react';
import toast from 'react-hot-toast';
import { SplitPane, COLUMN_BREAKPOINT } from '@/components/SplitPane';
import { useTheme } from '@/hooks/useTheme';
import { TrafficLightButtons } from '@/components/TrafficLightButtons';
import { WindowResizeHandles } from '@/components/WindowResizeHandles';
import { useFloatingWindow } from '@/hooks/useFloatingWindow';
import {
  compareChannelNamesNaturally,
  buildSeegBipolarReferences,
  remapMontageToRecording,
} from '@/utils/eegViewerUtils';
import { parseMontageText } from '@/loaders/parseMontageText';
import { toAnyWaveMontage } from '@/loaders/toMontageAnyWave';
import { downloadTextFile } from '@/utils/fileDownload';
import { AVERAGE_REFERENCE_TYPES, TYPE_LIST, TYPE_ORDER } from '@/utils/channelTypes';
import { cn } from '@/utils/utils';
import {
  Plus,
  X,
  Check,
  MoveUp,
  MoveDown,
  ArrowUpAZ,
  ArrowDownAZ,
  ArrowUpWideNarrow,
  ArrowDownWideNarrow,
} from 'lucide-react';
import { extractGlobalFilters } from '../utils/eegFilters';

// ─── Window sizing constants ────────────────────────────────────────────────
// Default position and default/minimum window size in px
const WINDOW_LAYOUT = {
  defaultPosition: { x: 300, y: 100 },
  defaultSize: { width: 1020, height: 600 },
  minSize: { width: 600, height: 450 },
};
// Side by side the channel list needs less room than the montage rows; stacked on a narrow
// screen (see SplitPane) both get half the height
const DEFAULT_SPLIT_PERCENT = 27;
const STACKED_SPLIT_PERCENT = 50;

// ─── EEG Montage settings ────────────────────────────────────────
// Preset options offered by each row's Color <select>. A loaded montage file (AnyWave) can
// carry any CSS color keyword, not just these — see the color <select> below, which injects
// an extra option for a row's current color when it isn't one of these presets.
const PRESET_COLORS = [
  'red',
  'blue',
  'green',
  'yellow',
  'cyan',
  'magenta',
  'crimson',
  'steelblue',
  'seagreen',
  'darkgoldenrod',
  'chocolate',
  'mediumpurple',
];

// ─── Shared styling settings ────────────────────────────────────────
// Shared title styling — keeps panes titles visually consistent, with the same height (TrafficLightButtons are 16px tall).
const PANEL_TITLE_CLASS = 'h-5 flex items-center text-xs font-medium leading-none text-heading';
// Shared Channel column sizing for both row lists' header and rows — flex-1 so it fills
// leftover width, min-w so it stops shrinking there and the other columns scroll instead.
const CHANNEL_NAME_COL_CLASS = 'flex-1 min-w-8';
// Shared column-width classes for every other column that carries a bulk "set all as"
// control inline in its header (see channelSelectionPane/montageSelectionPane below) — the
// header cell and each row's own control both use the exact same class, so the two can
// never drift out of alignment the way independently-picked widths did before.
const CHANNEL_POS_COL_CLASS = 'w-8 pl-2 pr-1 shrink-0 text-center';
const CHANNEL_TYPE_COL_CLASS = 'w-16 shrink-0';
const CHANNEL_BAD_COL_CLASS = 'w-9 shrink-0';
// Montage pane's read-only Type column (channel type, looked up live — not bulk-editable
// like TYPE_COL_CLASS above, which is the channel-selection pane's editable Type column).
const MONTAGE_TYPE_COL_CLASS = 'w-13 shrink-0';
const REF_COL_CLASS = 'w-18 shrink-0';
const COLOR_COL_CLASS = 'w-20 shrink-0';
const FILTER_COL_CLASS = 'w-14 shrink-0';
// Per-row filter inputs — placeholder shows the global value, greyed so it reads as inherited
const FILTER_INPUT_CLASS = 'text-xs bg-surface placeholder:text-foreground/30';
const CLEAR_COL_CLASS = 'w-4 shrink-0';

export function EegMontageEditor({
  matched,
  onClose,
  isStandardElectrodes = true,
  standardTemplateLabel, // display name of the best-matching built-in template — always passed by EegViewer
  channelNames,
  customFileName = null, // filename (no extension) of the loaded custom positions file — owned by PatientView, passed down
  channelSettings, // Record<channelname, {type, bad}> — live state owned by EegViewer/useChannelSettings
  onApplyChannelSettings, // (Record<name, {type, bad}>) => void — commits the draft on Apply/OK
  montageChannels, // Array<{id, channel, reference, color}> — live state owned by EegViewer/useMontageChannels
  onApplyMontageChannels, // (Array<{id, channel, reference, color}>) => void — commits the draft on Apply/OK
  onApplyGlobalFilters, // (Record<type, {highPass, lowPass, notch, notchHarmonics}>) => void — commits the draft on Apply/OK, only when Load set one
  fs, // sampling frequency of the loaded EEG recording
  globalFilters, // Record<type, {highPass, lowPass, notch}> — live global filters owned by EegViewer. Shown as placeholders until Load sets a draft
}) {
  const { isDarkMode } = useTheme();
  const channelDividerColor = isDarkMode ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.05)';
  const nyquist = fs / 2;

  // Builds a fresh montage row for `name` — shared by the three "add row(s)" actions below
  // plus Load. No `type` field: a row's type is always looked up live from
  // draftChannelSettings[row.channel] at render time, so it stays in sync with later edits.
  // `overrides` lets Load seed reference/color from a parsed file; every other caller omits
  // it (or, via .map(makeMontageRow), passes the ignored numeric index), so the `??`
  // fallbacks apply unchanged.
  const makeMontageRow = useCallback(
    (name, overrides = {}) => ({
      id: crypto.randomUUID(),
      channel: name,
      reference: overrides.reference ?? null,
      color: overrides.color ?? null,
      highPass: overrides.highPass ?? null,
      lowPass: overrides.lowPass ?? null,
      notch: overrides.notch ?? null,
    }),
    []
  );

  // Draft channelSettings/montageChannels/globalFilters — this component remounts fresh every time it's
  // opened (EegViewer conditionally renders it), so seeding draft state from the live props
  // here naturally re-snapshots on every open with no extra reset effect needed. Row edits
  // and Load only ever touch these drafts; nothing reaches the live state in EegViewer until
  // Apply/OK explicitly commits it.
  //
  // draftChannelSettings — per recording channel (the channel-selection pane), keyed by name:
  //   { [channelName]: { type: 'eeg' | 'seeg' | 'other', bad: boolean } }
  //   A channel's type and bad flag live here, not on the montage rows, so every row that
  //   uses the channel follows it.
  //
  // draftMontageChannels — the ordered montage rows (the montage settings pane), one per
  // displayed trace; several rows may share a channel:
  //   [{ id, channel, reference, color, highPass, lowPass, notch }]
  //   - id: unique per row (crypto.randomUUID), so rows sharing a channel stay distinct
  //   - channel: the channel name plotted on this row
  //   - reference: another channel name, 'average' / 'median', or null (no reference)
  //   - color: a CSS color, or null for the theme default
  //   - highPass / lowPass / notch: Hz, or null to follow the global filter of the
  //     channel's type (see resolveRowFilters)
  //
  // draftGlobalFilters — the global filters per channel type, or null:
  //   { [type]: { highPass, lowPass, notch, notchHarmonics } } | null
  //   Only Load sets it, when a loaded file's rows of one type share a filter (see
  //   extractGlobalFilters); the Global Filters window stays where they're edited by hand.
  //   Unlike the other two drafts it starts as null instead of a copy of the live value, so
  //   Apply/OK only commits global filters this window changed itself. A copy would also be
  //   committed when nothing was loaded, undoing whatever the Global Filters window applied
  //   while this window was open.
  //
  // shownGlobalFilters — what the rows' greyed placeholders and Save use: the draft once Load
  // set one, otherwise the live global filters (so changes from the Global Filters window
  // show up here straight away).
  const [draftChannelSettings, setDraftChannelSettings] = useState(() => channelSettings);
  const [draftMontageChannels, setDraftMontageChannels] = useState(() => montageChannels);
  const [draftGlobalFilters, setDraftGlobalFilters] = useState(null);
  const shownGlobalFilters = draftGlobalFilters ?? globalFilters;

  const setDraftChannelType = useCallback((name, type) => {
    setDraftChannelSettings((prev) => ({ ...prev, [name]: { ...prev[name], type } }));
  }, []);

  const setDraftChannelBad = useCallback((name, bad) => {
    setDraftChannelSettings((prev) => ({ ...prev, [name]: { ...prev[name], bad } }));
  }, []);

  // Keyed by row id, not channel name — a channel can now have several montage rows
  // (duplicates are allowed, see handleAddSelectedChannels/handleAddByType below), so
  // matching by channel name would edit every one of that channel's rows at once.
  const setDraftMontageRowReference = useCallback((id, reference) => {
    setDraftMontageChannels((prev) =>
      prev.map((row) => (row.id === id ? { ...row, reference } : row))
    );
  }, []);

  const setDraftMontageRowColor = useCallback((id, color) => {
    setDraftMontageChannels((prev) => prev.map((row) => (row.id === id ? { ...row, color } : row)));
  }, []);

  const setDraftMontageRowHighPass = useCallback((id, highPass) => {
    setDraftMontageChannels((prev) =>
      prev.map((row) => (row.id === id ? { ...row, highPass } : row))
    );
  }, []);

  const setDraftMontageRowLowPass = useCallback((id, lowPass) => {
    setDraftMontageChannels((prev) =>
      prev.map((row) => (row.id === id ? { ...row, lowPass } : row))
    );
  }, []);

  const setDraftMontageRowNotch = useCallback((id, notch) => {
    setDraftMontageChannels((prev) => prev.map((row) => (row.id === id ? { ...row, notch } : row)));
  }, []);

  // Channels checked in the channel-selection pane, pending "+ Add selected" — purely
  // ephemeral editor UI state, not part of either draft and never committed on Apply/OK.
  const [selectedChannels, setSelectedChannels] = useState(() => new Set());
  const toggleChannelSelected = useCallback((name) => {
    setSelectedChannels((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);
  // Clears the channel selection when empty space in the channel-selection pane is clicked
  // (the list background, its header, or the settings card below). The target check means a
  // click that started on a channel row/control and bubbled up doesn't undo its own handler.
  const handleChannelPaneBackgroundClick = useCallback((e) => {
    if (e.target === e.currentTarget) setSelectedChannels(new Set());
  }, []);

  // Adds one new montage row per currently-selected channel, then clears the selection so
  // the next pick starts fresh. Rows aren't deduped against existing ones — a channel can
  // end up with several rows (e.g. two different bipolar derivations).
  const handleAddSelectedChannels = useCallback(() => {
    setDraftMontageChannels((prev) => [
      ...prev,
      ...channelNames.filter((name) => selectedChannels.has(name)).map(makeMontageRow),
    ]);
    setSelectedChannels(new Set());
  }, [channelNames, selectedChannels, makeMontageRow]);

  // Selected value for the "Add by type" control below — adds a montage row for every
  // channel currently set (in the draft) to the picked type, regardless of selection.
  const [addByType, setAddByType] = useState('eeg');
  const handleAddByType = useCallback(() => {
    setDraftMontageChannels((prev) => [
      ...prev,
      ...channelNames
        .filter((name) => (draftChannelSettings[name]?.type ?? 'eeg') === addByType)
        .map(makeMontageRow),
    ]);
  }, [channelNames, draftChannelSettings, addByType, makeMontageRow]);

  const handleAddAll = useCallback(() => {
    setDraftMontageChannels((prev) => [...prev, ...channelNames.map(makeMontageRow)]);
  }, [channelNames, makeMontageRow]);

  // Rows checked for Move Up/Down below, keyed by row id (not channel name, so two rows
  // sharing a channel select independently). Declared before handleClearAllMontageRows/
  // handleRemoveMontageRow below since they reference its setter — React Compiler couldn't
  // preserve those handlers' memoization with a forward reference.
  const [selectedMontageRows, setSelectedMontageRows] = useState(() => new Set());
  const toggleMontageRowSelected = useCallback((id) => {
    setSelectedMontageRows((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  // Anywhere on a row toggles its selection, so the whole row is one big target rather
  // than just the channel name. Clicks landing on the row's own controls are ignored —
  // those have their own jobs (edit the reference/color, remove the row) and shouldn't
  // also flip selection as a side effect.
  const handleMontageRowClick = useCallback(
    (e, id) => {
      if (e.target.closest('button, input, select, textarea')) return;
      toggleMontageRowSelected(id);
    },
    [toggleMontageRowSelected]
  );
  // Clears the montage row selection when empty space in the montage pane is clicked (the
  // row list background, its header, the settings row below, or the add-row controls
  // column). The target check means a click that started on a row/control and bubbled up
  // doesn't undo that row's own click-to-select handler.
  const handleMontagePaneBackgroundClick = useCallback((e) => {
    if (e.target === e.currentTarget) setSelectedMontageRows(new Set());
  }, []);

  // Removes every montage row — the reverse of Add all/Add selected/Add by type.
  const handleClearAllMontageRows = useCallback(() => {
    setDraftMontageChannels([]);
    setSelectedMontageRows(new Set());
  }, []);

  // Removes a single row, keyed by id since channel names can repeat across rows.
  const handleRemoveMontageRow = useCallback((id) => {
    setDraftMontageChannels((prev) => prev.filter((row) => row.id !== id));
    setSelectedMontageRows((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  // Moves every selected row up one slot. Scanning left-to-right and swapping a selected
  // row with its predecessor only when that predecessor isn't also selected handles several
  // separately-selected rows in one pass without them fighting each other.
  const handleMoveSelectedUp = useCallback(() => {
    setDraftMontageChannels((prev) => {
      const next = [...prev];
      for (let i = 1; i < next.length; i++) {
        if (selectedMontageRows.has(next[i].id) && !selectedMontageRows.has(next[i - 1].id)) {
          [next[i - 1], next[i]] = [next[i], next[i - 1]];
        }
      }
      return next;
    });
  }, [selectedMontageRows]);

  // Mirror of handleMoveSelectedUp, scanning right-to-left.
  const handleMoveSelectedDown = useCallback(() => {
    setDraftMontageChannels((prev) => {
      const next = [...prev];
      for (let i = next.length - 2; i >= 0; i--) {
        if (selectedMontageRows.has(next[i].id) && !selectedMontageRows.has(next[i + 1].id)) {
          [next[i], next[i + 1]] = [next[i + 1], next[i]];
        }
      }
      return next;
    });
  }, [selectedMontageRows]);

  // Sorts by channel name, flipping ascending/descending on each click. Uses
  // compareChannelNamesNaturally (not plain localeCompare) so contact numbers sort
  // numerically — "E9" before "E99"/"E100" — instead of lexicographically.
  const [nameSortDescending, setNameSortDescending] = useState(false);
  const handleSortByName = useCallback(() => {
    setDraftMontageChannels((prev) =>
      [...prev].sort((a, b) => {
        const diff = compareChannelNamesNaturally(a.channel, b.channel);
        return nameSortDescending ? -diff : diff;
      })
    );
    setNameSortDescending((prev) => !prev);
  }, [nameSortDescending]);

  // Sorts by type (TYPE_ORDER: eeg, seeg, other), then name within each group, also
  // flipping direction on each click. Reads type live from draftChannelSettings, same as
  // the Channel Type column (see channelType below) — a row has no type field of its own.
  const [typeSortDescending, setTypeSortDescending] = useState(false);
  const handleSortByType = useCallback(() => {
    setDraftMontageChannels((prev) =>
      [...prev].sort((a, b) => {
        const typeA = draftChannelSettings[a.channel]?.type ?? 'eeg';
        const typeB = draftChannelSettings[b.channel]?.type ?? 'eeg';
        const typeOrderDiff = TYPE_ORDER.indexOf(typeA) - TYPE_ORDER.indexOf(typeB);
        const diff =
          typeOrderDiff !== 0 ? typeOrderDiff : compareChannelNamesNaturally(a.channel, b.channel);
        return typeSortDescending ? -diff : diff;
      })
    );
    setTypeSortDescending((prev) => !prev);
  }, [typeSortDescending, draftChannelSettings]);

  // Loads a montage file (AnyWave XML or Cartool text) and replaces the draft montage rows
  // wholesale, same as Add ALL/Clear all. Converted to the recording's spelling first, so a
  // file written with Fp1 works on a recording with FP1.
  const handleLoadMontageFile = useCallback(
    async (e) => {
      const file = e.target.files?.[0];
      e.target.value = ''; // reset so the same file can be re-selected
      if (!file) return;

      try {
        const { rows, channelTypes } = remapMontageToRecording(
          parseMontageText(await file.text()),
          channelNames
        );
        // AnyWave files carry a per-channel type alongside each row; patch those in first, so
        // the global filters below are grouped by the file's types. Cartool files have no type
        // info, so channelTypes is {} for them and this loop is a no-op, leaving existing types
        // untouched.
        const nextDraftChannelSettings = { ...draftChannelSettings };
        for (const [name, type] of Object.entries(channelTypes)) {
          nextDraftChannelSettings[name] = { ...nextDraftChannelSettings[name], type };
        }

        // Extract the global filters from the montage rows and update the rows and global filters accordingly
        const { clearedRows, extractedGlobalFilters } = extractGlobalFilters(
          rows,
          nextDraftChannelSettings
        );
        setDraftChannelSettings(nextDraftChannelSettings);

        // Set the draft montage channels
        const nextDraftMontageChannels = clearedRows.map((row) =>
          makeMontageRow(row.channel, {
            reference: row.reference,
            color: row.color,
            highPass: row.highPass,
            lowPass: row.lowPass,
            notch: row.notch,
          })
        );
        setDraftMontageChannels(nextDraftMontageChannels);

        // Merge the extracted global filters per type into the ones shown now. Only when the
        // file had any: a file without them leaves the draft null, so Apply/OK leaves the
        // live global filters alone.
        if (Object.keys(extractedGlobalFilters).length > 0) {
          const nextDraftGlobalFilters = { ...shownGlobalFilters };
          for (const [type, typeFilters] of Object.entries(extractedGlobalFilters)) {
            nextDraftGlobalFilters[type] = { ...shownGlobalFilters[type], ...typeFilters };
          }
          setDraftGlobalFilters(nextDraftGlobalFilters);
        }
      } catch (err) {
        // Parse failure (unrecognized/invalid content): surface it and leave the draft as
        // it was — returning here means none of the setDraft* calls above ever run, so there's
        // nothing to roll back.
        toast.error(`Error loading montage file:\n${err.message}`);
      }
    },
    [makeMontageRow, channelNames, draftChannelSettings, shownGlobalFilters]
  );

  // Exports the current draft as AnyWave XML, regardless of whether it was built by hand
  // or loaded from either supported file format — Save always emits this one format.
  const handleSaveMontage = useCallback(() => {
    const xml = toAnyWaveMontage(draftMontageChannels, draftChannelSettings, shownGlobalFilters);
    downloadTextFile(xml, 'montage.mtg', 'text/xml');
  }, [draftMontageChannels, draftChannelSettings, shownGlobalFilters]);

  // The live channelSettings/montageChannels props only ever change via a prior Apply/OK (or
  // the seeding effects in useChannelSettings/useMontageChannels) — never by draft edits — so
  // comparing against them directly doubles as "has either draft diverged from what was last
  // applied", no separate snapshot needed. Split into two so handleCreateSeegBipolar below can
  // warn specifically about unsaved montage-row edits, without also firing on an unrelated
  // channel-settings edit (e.g. a bad-channel checkbox) that Create SEEG Bipolar wouldn't touch.
  const isChannelSettingsModified = useMemo(
    () => JSON.stringify(draftChannelSettings) !== JSON.stringify(channelSettings),
    [draftChannelSettings, channelSettings]
  );
  const isMontageModified = useMemo(
    () => JSON.stringify(draftMontageChannels) !== JSON.stringify(montageChannels),
    [draftMontageChannels, montageChannels]
  );
  // A set global-filters draft always counts as a change: it's only set by Load and cleared
  // again once applied
  const isModified = isChannelSettingsModified || isMontageModified || draftGlobalFilters !== null;

  // Live preview of what "Create SEEG Bipolar" would build, recomputed as channelNames/
  // draftChannelSettings change. Drives the button's disabled state (nothing to pair => no
  // references at all) and is reused directly by handleCreateSeegBipolar below, so clicking
  // doesn't need to recompute it.
  const seegBipolarPreview = useMemo(
    () => buildSeegBipolarReferences(channelNames, draftChannelSettings),
    [channelNames, draftChannelSettings]
  );

  // Non-null while the "Keep monopolar electrodes?" prompt is open, holding the already-
  // computed seegBipolarPreview so its Yes/No buttons can commit without recomputing.
  const [pendingSeegBipolarBuild, setPendingSeegBipolarBuild] = useState(null);

  // Turns one SEEG-bipolar build (references + monopolar, from buildSeegBipolarReferences)
  // into the new montage draft — replacing it wholesale, same as Clear all. Only SEEG channels
  // get rows; EEG/Other channels are left for the user to add separately (+ Add selected/Add by
  // Type/Add ALL) — this button's job is purely the SEEG bipolar chain, nothing else. Takes
  // `keepMonopolar` as a parameter (rather than reading state) so it can be called two ways:
  // directly when there's nothing to ask about, or from the Yes/No prompt once answered.
  const commitSeegBipolarMontage = useCallback(
    (build, keepMonopolar) => {
      // Named predicate instead of two chained .filter() calls, so the "which channels survive"
      // logic reads as one decision instead of two separate passes over the array.
      function keepChannel(name) {
        const isSeeg = (draftChannelSettings[name]?.type ?? 'eeg') === 'seeg';
        if (!isSeeg) return false; // this button only ever touches SEEG channels
        return build.references.has(name) || keepMonopolar; // paired, or kept unpaired by choice
      }

      const rows = channelNames
        .filter(keepChannel)
        // build.references.get(name) is that channel's paired partner if it has one, else
        // undefined — ?? null normalizes a kept monopolar row's reference to null.
        .map((name) => makeMontageRow(name, { reference: build.references.get(name) ?? null }));

      setDraftMontageChannels(rows); // replaces the whole draft — any existing EEG/Other/SEEG rows are gone
      setSelectedMontageRows(new Set()); // old row ids are gone (fresh uuids), so drop stale selection
      setPendingSeegBipolarBuild(null); // close the prompt, if it was open
    },
    [channelNames, draftChannelSettings, makeMontageRow]
  );

  // Entry point for the "Create SEEG Bipolar" button. Clears the montage and rebuilds it as a
  // bipolar chain (contact N referenced to N+1 within its own electrode group — see
  // buildSeegBipolarReferences). SEEG contacts with no next-in-group partner ("monopolar") are
  // asked about once, for all of them together, instead of once per contact.
  const handleCreateSeegBipolar = useCallback(() => {
    const replaceConfirmMessage =
      'This will replace the current montage rows with a new SEEG bipolar montage. Continue?';
    // Bail out entirely if there are unsaved montage-row edits and the user doesn't confirm.
    if (isMontageModified && !window.confirm(replaceConfirmMessage)) return;

    // Something has no next-in-group partner — ask once, for all of them together, instead of
    // committing yet. The Yes/No prompt (rendered near the bottom of this component) calls
    // commitSeegBipolarMontage itself once the user answers.
    if (seegBipolarPreview.monopolar.length > 0) {
      setPendingSeegBipolarBuild(seegBipolarPreview);
      return;
    }

    // Every SEEG contact found a partner (or there are none) — nothing to ask, commit directly.
    // `true` for keepMonopolar is a no-op here since build.monopolar is empty.
    commitSeegBipolarMontage(seegBipolarPreview, true);
  }, [isMontageModified, seegBipolarPreview, commitSeegBipolarMontage]);

  // Same bad/missing checks the row list uses for its own styling (see isChannelBad etc. in
  // montageSelectionPane below) — reused here to warn before committing a montage that can't
  // actually be displayed correctly.
  const getRowIssues = useCallback(
    (row) => {
      const issues = [];
      const isChannelMissing = !channelNames.includes(row.channel);
      if (isChannelMissing) issues.push(`'${row.channel}' is not a channel in this recording`);
      else if (draftChannelSettings[row.channel]?.bad)
        issues.push(`'${row.channel}' is marked as a bad channel`);
      const isReferenceMissing =
        Boolean(row.reference) &&
        row.reference !== 'average' &&
        row.reference !== 'median' &&
        !channelNames.includes(row.reference);
      if (isReferenceMissing)
        issues.push(`its reference '${row.reference}' is not a channel in this recording`);
      else if (row.reference && draftChannelSettings[row.reference]?.bad)
        issues.push(`its reference '${row.reference}' is marked as a bad channel`);
      return issues;
    },
    [channelNames, draftChannelSettings]
  );

  // Apply/OK confirms with the user before committing a draft where a row's channel or
  // reference is bad or missing — those rows can't be displayed correctly, but the user may
  // still want to proceed (e.g. a known-noisy channel they'll exclude from display later).
  const okToApply = useCallback(() => {
    const problems = draftMontageChannels
      .map((row) => ({ row, issues: getRowIssues(row) }))
      .filter(({ issues }) => issues.length > 0);
    if (problems.length === 0) return true;
    const summary = problems
      .map(({ row, issues }) => `- ${row.channel}: ${issues.join(', ')}`)
      .join('\n');
    return window.confirm(
      `${problems.length} montage ${problems.length > 1 ? 'rows have' : 'row has'} a bad or missing channel/reference:\n\n${summary}\n\nApply anyway?`
    );
  }, [draftMontageChannels, getRowIssues]);

  const handleApply = useCallback(() => {
    if (!okToApply()) return false;
    onApplyChannelSettings(draftChannelSettings);
    onApplyMontageChannels(draftMontageChannels);
    // Only Load sets a global-filters draft; without one, the live global filters are left
    // alone. Once committed, the draft goes back to null, so a second Apply doesn't commit
    // it again over changes made in the Global Filters window in between.
    if (draftGlobalFilters) {
      onApplyGlobalFilters(draftGlobalFilters);
      setDraftGlobalFilters(null);
    }
    return true;
  }, [
    okToApply,
    draftChannelSettings,
    onApplyChannelSettings,
    draftMontageChannels,
    onApplyMontageChannels,
    draftGlobalFilters,
    onApplyGlobalFilters,
  ]);

  const handleOk = useCallback(() => {
    if (handleApply()) onClose();
  }, [handleApply, onClose]);

  // isAlLBad tracks if all channels are set to bad and flips the 'Check all Bad/Good' settings button accordingly
  const isAllBad = useMemo(
    () => channelNames.every((name) => draftChannelSettings[name]?.bad),
    [channelNames, draftChannelSettings]
  );
  // When 'Check all Good/Bad'button is flipped this function handles the draft settings changes
  const handleFlipBadChannels = () => {
    channelNames.forEach((name) => setDraftChannelBad(name, !isAllBad));
  };

  // Selected value for the "Set all as [type]" bulk control below
  const [bulkType, setBulkType] = useState('eeg');
  const handleSetAllType = () => {
    channelNames.forEach((name) => setDraftChannelType(name, bulkType));
  };

  const [bulkReference, setBulkReference] = useState('');
  const handleSetAllReference = () => {
    draftMontageChannels.forEach((row) => setDraftMontageRowReference(row.id, bulkReference));
  };

  const [bulkColor, setBulkColor] = useState('');
  const handleSetAllColor = () => {
    draftMontageChannels.forEach((row) => setDraftMontageRowColor(row.id, bulkColor || null));
  };

  // Bulk "set all as" filter controls — each of the three applies independently (its own
  // checkmark button, inline under its column header), not as one combined action. A blank
  // field clears that one setting (off) for every row, matching bulkColor's always-overwrite
  // behavior above. Each typed value is clamped to [0, nyquist], mirroring the per-row
  // inputs' own bounds.
  const [bulkHighPass, setBulkHighPass] = useState('');
  const [bulkLowPass, setBulkLowPass] = useState('');
  const [bulkNotch, setBulkNotch] = useState('');
  const clampBulkFilterValue = (value) =>
    value === '' ? null : Math.min(nyquist, Math.max(0, Number(value)));
  const handleSetAllHighPass = () => {
    const highPass = clampBulkFilterValue(bulkHighPass);
    draftMontageChannels.forEach((row) => setDraftMontageRowHighPass(row.id, highPass));
  };
  const handleSetAllLowPass = () => {
    const lowPass = clampBulkFilterValue(bulkLowPass);
    draftMontageChannels.forEach((row) => setDraftMontageRowLowPass(row.id, lowPass));
  };
  const handleSetAllNotch = () => {
    const notch = clampBulkFilterValue(bulkNotch);
    draftMontageChannels.forEach((row) => setDraftMontageRowNotch(row.id, notch));
  };

  // ─── Refs ───────────────────────────────────────────────────────────────────
  const fileInputRef = useRef(null);

  // ─── State ──────────────────────────────────────────────────────────────────
  // Floating window position, size and maximize state, with title bar drag and edge resize
  const { isMaximized, toggleMaximize, windowProps, handleDragStart, handleResizeStart } =
    useFloatingWindow(WINDOW_LAYOUT);
  // Whether SplitPane's two panes are currently swapped — used to flip the montage pane's
  // own internal add-row-controls/row-list layout so the controls stay on the outer edge.
  const [isPanesSwapped, setIsPanesSwapped] = useState(false);
  // Picked once on open, from the same breakpoint at which SplitPane stacks the panes
  const [defaultSplitPercent] = useState(() =>
    window.innerWidth < COLUMN_BREAKPOINT ? STACKED_SPLIT_PERCENT : DEFAULT_SPLIT_PERCENT
  );

  // Channel name → matched electrode label, for the Pos checkbox's hover tooltip below.
  // A Map (not a Set of names) so each row's tooltip can name which electrode it matched,
  // not just whether it matched.
  const matchedElectrodeByName = useMemo(
    () => new Map(matched.map((m) => [m.name, m.pos.label])),
    [matched]
  );

  // Shared <option> list for every montage row's Reference select — every row offers the
  // same full n/a, average, med channel list, so this is built once per channelNames/bad-status
  // change instead of once per row per render (was O(rows × channels) <option> elements every
  // render). Each bad channel's own <option> is tinted text-alert directly — coloring lived on
  // the <select> itself, which cascaded that color onto every option in the dropdown, not just
  // the bad one.
  const referenceOptions = useMemo(
    () => [
      // every option sets its own colour, so a select tinted red for a missing reference
      // (see the per-row Reference select) doesn't pass that red on to them
      <option key="none" value="" className="text-foreground">
        — n/a —
      </option>,
      <option key="average" value="average" className="text-foreground">
        Average
      </option>,
      <option key="median" value="median" className="text-foreground">
        Median
      </option>,
      ...channelNames.map((refName) => (
        <option
          key={refName}
          value={refName}
          className={draftChannelSettings[refName]?.bad ? 'text-alert' : 'text-foreground'}
        >
          {refName}
        </option>
      )),
    ],
    [channelNames, draftChannelSettings]
  );

  // The same list without Average and Median, for rows with a channel of a type that can't use
  // them (Other)
  const referenceOptionsWithoutAverage = useMemo(
    () => referenceOptions.filter(({ key }) => key !== 'average' && key !== 'median'),
    [referenceOptions]
  );

  // Shared <option> list for the bulk "Set all Colors" select — the per-row Color select
  // below builds its own list so it can also inject the row's current non-preset color.
  // Each option's text is tinted to match the color it applies, so the picked shade is
  // visible before the row is committed.
  const colorOptions = PRESET_COLORS.map((color) => (
    <option key={color} value={color} style={{ color }}>
      {color[0].toUpperCase() + color.slice(1)}
    </option>
  ));

  // Human-readable name of the electrode position source, for the Pos tooltip text below.
  const electrodePositionSourceLabel = isStandardElectrodes
    ? `the ${standardTemplateLabel} template`
    : customFileName
      ? `"${customFileName}"`
      : 'the loaded electrode position file';

  // ─── Channel Selection Pane ──────────────────────────────────────────────────────
  const channelSelectionPane = (
    <div className="h-full flex flex-col bg-surface">
      {/* Header + scrollable list — bg-background, so the padding leaves the
          surrounding bg-surface visible as a border around this section. flex-1 min-h-0
          claims all remaining height above the fixed-height settings section below. */}
      <div className="flex-1 min-h-0 flex flex-col pl-2 pt-2 bg-background">
        {/* Header + rows share one horizontal-scroll wrapper (w-max/min-w-full inner) so
            Channel stays a fixed width and visible, while Pos/Type/Bad scroll out of view
            together instead of squeezing when the pane is narrow. */}
        <div className="flex-1 min-h-0 overflow-x-auto">
          <div className="h-full flex flex-col w-max min-w-full">
            <div
              className="flex-1 min-h-0 pb-4 overflow-y-auto"
              data-testid="channel-list"
              onClick={handleChannelPaneBackgroundClick}
            >
              {/* Column headers — sticky inside the row scroll container, so the scrollbar
                  shrinks both by the same amount and they can't drift out of alignment. */}
              <div
                className="sticky top-0 z-10 flex items-end gap-2 px-1 py-1 text-xs font-medium text-heading border-b-2 border-border bg-background"
                onClick={handleChannelPaneBackgroundClick}
              >
                <span className={cn(CHANNEL_NAME_COL_CLASS, 'cursor-default')}>Channel</span>
                <span
                  className={cn(CHANNEL_POS_COL_CLASS, 'cursor-default')}
                  title="Electrode Position Match"
                >
                  Pos
                </span>
                {/* Channel Type — bulk "set all as" lives inline: pick a type, click the
                  checkmark to apply it to every channel (see handleSetAllType). */}
                <div
                  className={cn(CHANNEL_TYPE_COL_CLASS, 'flex flex-col gap-0.5')}
                  title="Channel Type"
                >
                  <span className="cursor-default">Type</span>
                  <div className="flex items-center gap-1">
                    <select
                      className="flex-1 min-w-0 text-xs font-normal text-foreground border border-border rounded bg-surface"
                      data-testid="bulk-type-select"
                      value={bulkType}
                      onChange={(e) => setBulkType(e.target.value)}
                    >
                      {Object.entries(TYPE_LIST).map(([typeValue, typeLabel]) => (
                        <option key={typeValue} value={typeValue}>
                          {typeLabel}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="button size-dot"
                      data-testid="bulk-type-apply-button"
                      title="Set every channel to this type"
                      onClick={handleSetAllType}
                    >
                      <Check size={10} />
                    </button>
                  </div>
                </div>
                {/* Bad — checking this marks every channel bad, unchecking marks every channel
                  good; auto-checks itself once every channel is already bad (see isAllBad/
                  handleFlipBadChannels), independent of the "set all as" pattern above since
                  there's no value to pick — it's a pure toggle. */}
                <div
                  className={cn(CHANNEL_BAD_COL_CLASS, 'flex flex-col items-center gap-0.5')}
                  title="Bad channel"
                >
                  <span className="cursor-default">Bad</span>
                  <input
                    type="checkbox"
                    className="accent-alert"
                    data-testid="bulk-bad-checkbox"
                    checked={isAllBad}
                    onChange={handleFlipBadChannels}
                    title={
                      isAllBad
                        ? 'Uncheck to mark every channel good'
                        : 'Check to mark every channel bad'
                    }
                  />
                </div>
              </div>
              {channelNames.map((name) => {
                // take channel settings from draftChannelSetting (if exist) or default (type: 'eeg', bad: false)
                const settings = draftChannelSettings[name] ?? { type: 'eeg', bad: false };
                const matchedElectrode = matchedElectrodeByName.get(name);
                const posTooltip = matchedElectrode
                  ? `Matched to electrode "${matchedElectrode}" in ${electrodePositionSourceLabel}`
                  : `No match for "${name}" in ${electrodePositionSourceLabel}`;
                return (
                  <div
                    key={name}
                    style={{
                      overflow: 'visible',
                      borderBottom: `1px solid ${channelDividerColor}`,
                    }}
                    className={cn(
                      'relative flex items-center gap-2 px-1 py-0.5',
                      settings.bad ? (isDarkMode ? 'bg-alert/20' : 'bg-alert/30') : '',
                      selectedChannels.has(name) && (isDarkMode ? 'bg-primary/15' : 'bg-primary/20')
                    )}
                  >
                    {/* Channel name — click to select/deselect for "+ Add selected" in the
                        montage settings pane. */}
                    <span
                      className={cn(
                        CHANNEL_NAME_COL_CLASS,
                        'truncate text-sm cursor-pointer select-none',
                        settings.bad && 'text-alert'
                      )}
                      data-testid={`channel-select-${name}`}
                      title="Click to select for adding to the montage"
                      onClick={() => toggleChannelSelected(name)}
                    >
                      {name}
                    </span>
                    {/* Electrode Position Match */}
                    <div className={CHANNEL_POS_COL_CLASS}>
                      <input
                        type="checkbox"
                        className="text-xs rounded accent-border opacity-60 cursor-help"
                        data-testid={`channel-pos-${name}`}
                        title={posTooltip}
                        checked={Boolean(matchedElectrode)}
                        disabled={true}
                      ></input>
                    </div>
                    {/* Channel Type — same TYPE_COL_CLASS width as the bulk header select
                        above, so the two columns stay aligned. */}
                    <select
                      className={cn(
                        CHANNEL_TYPE_COL_CLASS,
                        'text-xs border border-border rounded bg-surface'
                      )}
                      data-testid={`channel-type-${name}`}
                      value={settings.type}
                      onChange={(e) => setDraftChannelType(name, e.target.value)}
                    >
                      {Object.entries(TYPE_LIST).map(([typeValue, typeLabel]) => (
                        <option key={typeValue} value={typeValue}>
                          {typeLabel}
                        </option>
                      ))}
                    </select>
                    {/* Bad Channel — same BAD_COL_CLASS width as the bulk header checkbox
                        above, so the two columns stay aligned. */}
                    <div className={cn(CHANNEL_BAD_COL_CLASS, 'flex justify-center')}>
                      <input
                        type="checkbox"
                        className="accent-alert"
                        data-testid={`channel-bad-${name}`}
                        checked={settings.bad}
                        onChange={(e) => setDraftChannelBad(name, e.target.checked)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
  // ─── Montage Selection Pane ──────────────────────────────────────────────────────
  // Two sections: a narrow column to build rows (from the channel-selection pane's
  // selection, or by type), and the row list itself. Montage rows are never auto-seeded
  // (see useMontageChannels), so this is the only way rows get created.
  //
  // Kept as its own const (rather than inlined in montageSelectionPane below) so it can be
  // positioned on either side via the order classes applied where it's rendered — when
  // SplitPane's panes are swapped, this column flips to the opposite side so it stays on
  // the window's outer edge instead of jumping next to the divider.

  // ─── Ad montage row controls
  const addRowControls = (
    <div
      className={cn(
        'w-25 h-full items-center justify-center flex flex-col gap-6 p-2 bg-surface',
        isPanesSwapped ? 'order-2 border-l border-border' : 'order-1 border-r border-border'
      )}
      onClick={handleMontagePaneBackgroundClick}
    >
      {/* Add button */}
      <button
        type="button"
        className="button size-icon"
        data-testid="add-selected-button"
        disabled={selectedChannels.size === 0}
        onClick={handleAddSelectedChannels}
        title={
          selectedChannels.size === 0
            ? 'Add selected channels to Montage (first select channel(s) on the left!)'
            : 'Add selected channels to Montage'
        }
      >
        <Plus size={40} />
      </button>
      {/* Add ALL button */}
      <div className="flex flex-col gap-2 pt-6 border-t border-border">
        <button
          type="button"
          className="button"
          data-testid="add-all-button"
          onClick={handleAddAll}
          title="Add all channels"
        >
          Add ALL
        </button>
        {/* Outlined, unlike the filled Add buttons — same style as the Global Filters
            window's Clear all, so clearing reads as a secondary action */}
        <button
          type="button"
          className="button button-outline"
          data-testid="clear-all-button"
          onClick={handleClearAllMontageRows}
          disabled={draftMontageChannels.length === 0}
          title={
            draftMontageChannels.length === 0
              ? 'No montage rows to clear'
              : 'Remove all montage rows'
          }
        >
          Clear ALL
        </button>
      </div>
      {/* Add bye type button + select */}
      <div className="flex flex-col gap-2 pt-6 border-t border-border">
        <button
          type="button"
          className="button"
          data-testid="add-by-type-button"
          onClick={handleAddByType}
          title="Add all channels with the selected type below"
        >
          Add by Type
        </button>
        <select
          className="text-xs border border-border rounded bg-surface"
          data-testid="add-by-type-select"
          value={addByType}
          onChange={(e) => setAddByType(e.target.value)}
          title="Channels with selected type can be added using the 'Add by type' button"
        >
          {Object.entries(TYPE_LIST).map(([typeValue, typeLabel]) => (
            <option key={typeValue} value={typeValue}>
              {typeLabel}
            </option>
          ))}
        </select>
      </div>
      {/* Create SEEG Bipolar button — replaces the entire montage (see commitSeegBipolarMontage/
          handleCreateSeegBipolar). Disabled when no SEEG group has a pairable contact. */}
      <div className="flex flex-col gap-2 pt-6 border-t border-border">
        <button
          type="button"
          className="button leading-tight"
          data-testid="create-seeg-bipolar-button"
          disabled={seegBipolarPreview.references.size === 0}
          onClick={handleCreateSeegBipolar}
          title={
            seegBipolarPreview.references.size === 0
              ? 'Requires at least two consecutively-numbered SEEG channels in the same SEEG electrode group (e.g. "B1" and "B2")'
              : 'Create a SEEG bipolar montage (Channel: N ; Ref: N+1) for every electrode group'
          }
        >
          Create SEEG Bipolar
        </button>
      </div>
    </div>
  );

  // ─── Montage rows + settings
  const montageSelectionPane = (
    <div className="h-full flex bg-surface">
      {addRowControls}
      {/* Header + scrollable row list — bg-background, so the padding leaves the
          surrounding bg-surface visible as a border around this section. */}
      <div
        className={cn(
          'flex-1 min-w-0 min-h-0 flex flex-col pt-2 bg-background',
          isPanesSwapped ? 'order-1' : 'order-2'
        )}
      >
        {/* Header + rows share one horizontal-scroll wrapper (w-max/min-w-full inner) so
            Channel stays a fixed width and visible, while Type/Ref/Color scroll out of view
            together instead of squeezing when the pane is narrow. */}
        <div className="flex-1 min-h-0 overflow-x-auto">
          <div className="h-full flex flex-col w-max min-w-full">
            <div
              className="flex-1 min-h-0 pb-4 overflow-y-auto"
              data-testid="montage-row-list"
              onClick={handleMontagePaneBackgroundClick}
            >
              {/* Column headers — sticky inside the row scroll container, so the scrollbar
                  shrinks both by the same amount and they can't drift out of alignment. */}
              <div
                className="sticky top-0 z-10 flex items-end gap-2 pl-3 pr-1 py-1 text-xs font-medium text-heading border-b-2 border-border bg-background"
                onClick={handleMontagePaneBackgroundClick}
              >
                {/* <span> has no real `disabled` attribute — it's guarded here instead by
                    only wiring onClick/cursor-pointer when there's something to sort. */}
                <span
                  className={cn(
                    CHANNEL_NAME_COL_CLASS,
                    'flex items-center gap-1',
                    draftMontageChannels.length === 0
                      ? 'opacity-40 cursor-default'
                      : 'cursor-pointer'
                  )}
                  title={`Montage Channel - Click to sort rows by channel name (${nameSortDescending ? 'descending' : 'ascending'})`}
                  data-testid="sort-by-name-button"
                  onClick={draftMontageChannels.length === 0 ? undefined : handleSortByName} // spans can't be disabled to we need to disable the onclick instead
                >
                  Channel {nameSortDescending ? <ArrowDownAZ size={15} /> : <ArrowUpAZ size={15} />}
                </span>
                <span
                  className={cn(
                    MONTAGE_TYPE_COL_CLASS,
                    'flex items-center justify-center gap-1',
                    draftMontageChannels.length === 0
                      ? 'opacity-40 cursor-default'
                      : 'cursor-pointer'
                  )}
                  title={`Channel Type - Click to sort rows by channel type (${typeSortDescending ? 'descending' : 'ascending'})`}
                  data-testid="sort-by-type-button"
                  onClick={draftMontageChannels.length === 0 ? undefined : handleSortByType} // spans can't be disabled to we need to disable the onclick instead
                >
                  Type
                  {typeSortDescending ? (
                    <ArrowDownWideNarrow size={15} />
                  ) : (
                    <ArrowUpWideNarrow size={15} />
                  )}
                </span>
                {/* Reference — bulk "set all as" lives inline: pick a reference, click the
                  checkmark to apply it to every montage row (see handleSetAllReference). */}
                <div
                  className={cn(
                    REF_COL_CLASS,
                    'flex flex-col gap-0.5',
                    draftMontageChannels.length === 0 && 'opacity-40'
                  )}
                  title="Reference Channel"
                >
                  <span className="text-center cursor-default">Ref</span>
                  <div className="flex items-center gap-1">
                    <select
                      className="flex-1 min-w-0 text-xs font-normal text-foreground border border-border rounded bg-surface"
                      data-testid="bulk-reference-select"
                      disabled={draftMontageChannels.length === 0}
                      value={bulkReference}
                      onChange={(e) => setBulkReference(e.target.value)}
                    >
                      {referenceOptions}
                    </select>
                    <button
                      type="button"
                      className="button size-dot"
                      data-testid="bulk-reference-apply-button"
                      title="Set every row to this reference"
                      disabled={draftMontageChannels.length === 0}
                      onClick={handleSetAllReference}
                    >
                      <Check size={10} />
                    </button>
                  </div>
                </div>
                {/* Color — same inline bulk-apply pattern as Reference (see handleSetAllColor). */}
                <div
                  className={cn(
                    COLOR_COL_CLASS,
                    'flex flex-col gap-0.5',
                    draftMontageChannels.length === 0 && 'opacity-40'
                  )}
                  title="Montage Channel Color"
                >
                  <span className="cursor-default">Color</span>
                  <div className="flex items-center gap-1">
                    <select
                      className="flex-1 min-w-0 text-xs font-normal text-foreground border border-border rounded bg-surface"
                      data-testid="bulk-color-select"
                      disabled={draftMontageChannels.length === 0}
                      value={bulkColor}
                      onChange={(e) => setBulkColor(e.target.value)}
                    >
                      <option value="">Default</option>
                      {colorOptions}
                    </select>
                    <button
                      type="button"
                      className="button size-dot"
                      data-testid="bulk-color-apply-button"
                      title="Set every row to this color"
                      disabled={draftMontageChannels.length === 0}
                      onClick={handleSetAllColor}
                    >
                      <Check size={10} />
                    </button>
                  </div>
                </div>
                {/* High Pass / Low Pass / Notch — each applies independently: pick a value in
                  that column and click its own checkmark (see handleSetAllHighPass/LowPass/
                  Notch). A blank field clears that one setting (off) for every row, matching
                  bulkColor's always-overwrite behavior above. */}
                {/* High Pass filter header with set all controls */}
                <div
                  className={cn(
                    FILTER_COL_CLASS,
                    'flex flex-col gap-0.5',
                    draftMontageChannels.length === 0 && 'opacity-40'
                  )}
                  title="High Pass filter frequency"
                >
                  <span className="text-center cursor-default">High Pass</span>
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      placeholder="Hz"
                      aria-label="Set all rows' High Pass filter frequency"
                      className="flex-1 min-w-0 text-xs font-normal text-foreground border border-border rounded bg-surface"
                      data-testid="bulk-highpass-input"
                      disabled={draftMontageChannels.length === 0}
                      min={0}
                      max={nyquist}
                      step="any"
                      value={bulkHighPass}
                      onChange={(e) => setBulkHighPass(e.target.value)}
                    />
                    <button
                      type="button"
                      className="button size-dot"
                      data-testid="bulk-highpass-apply-button"
                      title="Set every row's High Pass to this value"
                      disabled={draftMontageChannels.length === 0}
                      onClick={handleSetAllHighPass}
                    >
                      <Check size={10} />
                    </button>
                  </div>
                </div>
                {/* Low Pass filter header with set all controls */}
                <div
                  className={cn(
                    FILTER_COL_CLASS,
                    'flex flex-col gap-0.5',
                    draftMontageChannels.length === 0 && 'opacity-40'
                  )}
                  title="Low Pass filter frequency"
                >
                  <span className="text-center cursor-default">Low Pass</span>
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      placeholder="Hz"
                      aria-label="Set all rows' Low Pass filter frequency"
                      className="flex-1 min-w-0 text-xs font-normal text-foreground border border-border rounded bg-surface"
                      data-testid="bulk-lowpass-input"
                      disabled={draftMontageChannels.length === 0}
                      min={0}
                      max={nyquist}
                      step="any"
                      value={bulkLowPass}
                      onChange={(e) => setBulkLowPass(e.target.value)}
                    />
                    <button
                      type="button"
                      className="button size-dot"
                      data-testid="bulk-lowpass-apply-button"
                      title="Set every row's Low Pass to this value"
                      disabled={draftMontageChannels.length === 0}
                      onClick={handleSetAllLowPass}
                    >
                      <Check size={10} />
                    </button>
                  </div>
                </div>
                {/* Notch filter header with set all controls */}
                <div
                  className={cn(
                    FILTER_COL_CLASS,
                    'flex flex-col gap-0.5',
                    draftMontageChannels.length === 0 && 'opacity-40'
                  )}
                  title="Notch filter frequency"
                >
                  <span className="text-center cursor-default">Notch</span>
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      placeholder="Hz"
                      aria-label="Set all rows' Notch filter frequency"
                      className="flex-1 min-w-0 text-xs font-normal text-foreground border border-border rounded bg-surface"
                      data-testid="bulk-notch-input"
                      disabled={draftMontageChannels.length === 0}
                      min={0}
                      max={nyquist}
                      step="any"
                      value={bulkNotch}
                      onChange={(e) => setBulkNotch(e.target.value)}
                    />
                    <button
                      type="button"
                      className="button size-dot"
                      data-testid="bulk-notch-apply-button"
                      title="Set every row's Notch to this value"
                      disabled={draftMontageChannels.length === 0}
                      onClick={handleSetAllNotch}
                    >
                      <Check size={10} />
                    </button>
                  </div>
                </div>
                {/* Clear column header — replaces the old standalone "Clear all" footer
                  button; aligned with each row's own Remove (×) button below via
                  CLEAR_COL_CLASS. */}
                <div className={cn(CLEAR_COL_CLASS, 'flex flex-col items-center gap-0.5')}>
                  <button
                    type="button"
                    className="shrink-0 w-4 h-4 flex items-center justify-center disabled:opacity-40 text-heading hover:text-alert cursor-pointer"
                    data-testid="clear-all-header-button"
                    title={
                      draftMontageChannels.length === 0
                        ? 'No montage rows to clear'
                        : 'Remove all montage rows'
                    }
                    disabled={draftMontageChannels.length === 0}
                    onClick={handleClearAllMontageRows}
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>
              {draftMontageChannels.length === 0 && (
                <p className="max-w-sm text-xs text-heading pl-3 pr-1 py-2">
                  {`No montage rows yet — select channel(s) in the Channel Selection pane (${isPanesSwapped ? 'right' : 'left'})
              and use the + / Add buttons to add them to the montage row list (${isPanesSwapped ? 'left' : 'right'}).`}
                </p>
              )}
              {draftMontageChannels.map((row) => {
                // A row is "bad" if either its source channel or its reference channel (for
                // bipolar rows) is marked bad — either one means the row can't be displayed.
                // Tracked separately so the channel name and reference select can each be
                // flagged individually, instead of both turning text-alert whenever either is bad.
                const isChannelBad = draftChannelSettings[row.channel]?.bad;
                const isReferenceBad = row.reference && draftChannelSettings[row.reference]?.bad;
                const isRowBad = isChannelBad || isReferenceBad;
                // "Missing" (channel/reference not in this recording, only possible via a
                // loaded file) is unfixable when it's the row's own channel — nothing about
                // the row can be edited to recover it, so it's greyed out and its Reference/
                // Color controls disabled (Remove still works). A missing reference alone
                // (channel is fine) stays interactive, since picking a different reference from
                // the select is literally the fix.
                const isChannelMissing = !channelNames.includes(row.channel);
                const isReferenceMissing =
                  Boolean(row.reference) &&
                  row.reference !== 'average' &&
                  row.reference !== 'median' &&
                  !channelNames.includes(row.reference);
                const channelType = isChannelMissing
                  ? null
                  : (draftChannelSettings[row.channel]?.type ?? 'eeg');
                // A row with a channel of type Other is drawn without the average or median (see
                // buildMontageDisplayRows), so it shows n/a. The row itself keeps its setting: it
                // applies again when the channel gets another type
                const canUseAverage = !channelType || AVERAGE_REFERENCE_TYPES.includes(channelType);
                const isAverageIgnored =
                  !canUseAverage && (row.reference === 'average' || row.reference === 'median');
                const typeFilters = channelType ? shownGlobalFilters?.[channelType] : undefined;
                // The type's notch harmonics apply to this row whenever it has a notch, its own
                // or the global one — rows have no harmonics setting of their own
                const notchHarmonicsApply =
                  typeFilters?.notchHarmonics === true && (row.notch ?? typeFilters?.notch) != null;
                // One status tint for every row that can't be drawn: error (red) when something
                // is missing — data to fix — over alert (orange) when it's bad — the user's own
                // choice. Same strengths for both, so only the hue tells them apart.
                const isRowMissing = isChannelMissing || isReferenceMissing;
                const statusTint = isRowMissing ? 'bg-error' : isRowBad ? 'bg-alert' : null;
                return (
                  <div
                    key={row.id}
                    style={{
                      overflow: 'visible',
                      borderBottom: `1px solid ${channelDividerColor}`,
                    }}
                    className={cn(
                      // isolate keeps the stripe's -z-10 inside the row
                      'relative isolate flex items-center gap-2 pl-3 pr-1 py-0.5 cursor-pointer select-none',
                      // The background is only for status — the row's own colour is the stripe
                      // below. Full class names (not built from statusTint) so Tailwind finds them
                      statusTint === 'bg-error' && (isDarkMode ? 'bg-error/20' : 'bg-error/30'),
                      statusTint === 'bg-alert' && (isDarkMode ? 'bg-alert/20' : 'bg-alert/30'),
                      isChannelMissing && 'opacity-50',
                      // Selected for Move Up/Down. Outline, not ring: a ring is painted with the
                      // background, under the stripe
                      selectedMontageRows.has(row.id) &&
                        'outline-2 -outline-offset-2 outline-primary'
                    )}
                    title="Click row to select for Move Up/Down"
                    onClick={(e) => handleMontageRowClick(e, row.id)}
                  >
                    {/* Row colour stripe, in the left padding so rows line up; -z-10 keeps it
                        under the selection outline */}
                    {row.color && (
                      <span
                        className="absolute left-0 inset-y-0 w-[6px] -z-10"
                        style={{ backgroundColor: row.color }}
                        data-testid={`color-stripe-${row.id}`}
                      />
                    )}
                    {/* Channel name */}
                    <span
                      className={cn(
                        CHANNEL_NAME_COL_CLASS,
                        'truncate text-sm',
                        isChannelBad && 'text-alert',
                        isChannelMissing && 'text-error'
                      )}
                      title={
                        isChannelMissing
                          ? 'Channel not found in this recording'
                          : isChannelBad
                            ? 'Channel marked as bad'
                            : undefined
                      }
                      data-testid={`montage-channel-${row.id}`}
                    >
                      {row.channel}
                    </span>
                    {/* Channel Type — looked up live from draftChannelSettings (see channelType
                        above), so it tracks edits made afterward in the channel-selection pane
                        rather than freezing whatever the type was when the row was added. A
                        missing channel has no draftChannelSettings entry to read a type from. */}
                    <span
                      className={cn(MONTAGE_TYPE_COL_CLASS, 'text-center truncate text-sm')}
                      data-testid={`montage-type-${row.id}`}
                    >
                      {channelType ? TYPE_LIST[channelType] : '—'}
                    </span>
                    {/* Reference Channel — 
                        Disabled when the row's own channel name is missing (see isChannelMissing above).
                        When a channel is referenced that isn't in the current recording (only reachable
                        via a loaded montage file), gets its own injected option so it can display this 
                        this channel as missing (instead of falling back to blank "— n/a —"). a missing 
                        reference alone is fixable by picking another one.
                        A missing reference also colours the <select> itself red (border, ring and
                        text): a closed select shows its selected option in its own colour, so the
                        option's red alone is only seen once the dropdown is opened. The other
                        options set their own colour (see referenceOptions), so the red doesn't
                        cascade onto them. */}
                    <select
                      className={cn(
                        REF_COL_CLASS,
                        'text-xs border border-border rounded bg-surface cursor-default',
                        isReferenceMissing && 'border-error ring-1 ring-error text-error'
                      )}
                      title={
                        isReferenceMissing
                          ? 'Reference channel not found in this recording'
                          : isReferenceBad
                            ? 'Reference channel marked bad'
                            : !canUseAverage
                              ? `Average and Median aren't available for channels of type ${TYPE_LIST[channelType]}`
                              : undefined
                      }
                      data-testid={`reference-${row.id}`}
                      value={isAverageIgnored ? '' : (row.reference ?? '')}
                      disabled={isChannelMissing}
                      onChange={(e) => setDraftMontageRowReference(row.id, e.target.value)}
                    >
                      {isReferenceMissing && (
                        <option value={row.reference} className="text-error">
                          {row.reference} (missing)
                        </option>
                      )}
                      {canUseAverage ? referenceOptions : referenceOptionsWithoutAverage}
                    </select>
                    {/* Channel Color — "Default" (color: null) follows the theme (white in
                        dark mode, black in light mode) wherever it's actually plotted; this
                        editor doesn't need to know which, so the option's value/label stay
                        theme-independent unlike the old scheme where "Default" was literally
                        stored as 'white' or 'black'. */}
                    <select
                      className={cn(
                        COLOR_COL_CLASS,
                        'text-xs border border-border rounded bg-surface cursor-default'
                      )}
                      data-testid={`color-${row.id}`}
                      value={row.color ?? ''}
                      disabled={isChannelMissing}
                      onChange={(e) => setDraftMontageRowColor(row.id, e.target.value || null)}
                    >
                      <option value="">Default</option>
                      {/* A loaded file (AnyWave) can carry any CSS color keyword, not just the
                          presets below — inject it as an extra option so the select shows the
                          row's actual color instead of falling back to blank/unselected. */}
                      {row.color && !PRESET_COLORS.includes(row.color) && (
                        <option value={row.color} style={{ color: row.color }}>
                          {row.color[0].toUpperCase() + row.color.slice(1)}
                        </option>
                      )}
                      {colorOptions}
                    </select>

                    {/* Channel HPF */}
                    <input
                      data-testid={`montage-highpass-${row.id}`}
                      type="number"
                      placeholder={typeFilters?.highPass ?? undefined}
                      value={row.highPass ?? ''}
                      disabled={isChannelMissing}
                      min={0}
                      max={Number.isFinite(row.lowPass) ? Math.min(row.lowPass, nyquist) : nyquist} // High pass cannot be higher than low pass
                      step={'any'}
                      onChange={(e) =>
                        setDraftMontageRowHighPass(
                          row.id,
                          e.target.value ? Number(e.target.value) : null
                        )
                      }
                      onBlur={() => {
                        if (!Number.isFinite(row.highPass)) return;
                        const upperBound = Number.isFinite(row.lowPass)
                          ? Math.min(nyquist, row.lowPass)
                          : nyquist; // highpass must be lower than nyquist but als lower than row.lowPass
                        const clamped = Math.min(row.highPass, upperBound);
                        if (clamped !== row.highPass) setDraftMontageRowHighPass(row.id, clamped);
                      }}
                      aria-label="High Pass filter frequency"
                      className={cn(FILTER_COL_CLASS, FILTER_INPUT_CLASS)}
                    />
                    {/* Channel LPF */}
                    <input
                      data-testid={`montage-lowpass-${row.id}`}
                      type="number"
                      placeholder={typeFilters?.lowPass ?? undefined}
                      value={row.lowPass ?? ''}
                      disabled={isChannelMissing}
                      min={Number.isFinite(row.highPass) ? row.highPass : 0} // lowPass can never be lower than high pass
                      max={nyquist}
                      step={'any'}
                      onChange={(e) =>
                        setDraftMontageRowLowPass(
                          row.id,
                          e.target.value ? Number(e.target.value) : null
                        )
                      }
                      onBlur={() => {
                        if (!Number.isFinite(row.lowPass)) return;
                        const lowerBound = Number.isFinite(row.highPass) ? row.highPass : 0;
                        const clamped = Math.min(Math.max(lowerBound, row.lowPass), nyquist);
                        if (clamped !== row.lowPass) setDraftMontageRowLowPass(row.id, clamped);
                      }}
                      aria-label="Low Pass filter frequency"
                      className={cn(FILTER_COL_CLASS, FILTER_INPUT_CLASS)}
                    />
                    {/* Channel Notch — a "+h" after the global value, and a tooltip, when the
                        type also notches the harmonics (set in the Global EEG Filters window) */}
                    <input
                      data-testid={`montage-notch-${row.id}`}
                      type="number"
                      placeholder={
                        typeFilters?.notch == null
                          ? undefined
                          : `${typeFilters.notch}${notchHarmonicsApply ? '+h' : ''}`
                      }
                      title={
                        notchHarmonicsApply
                          ? 'Also notches the 2nd and 3rd harmonic (set per type in Global EEG Filters)'
                          : undefined
                      }
                      value={row.notch ?? ''}
                      disabled={isChannelMissing}
                      min={0} // lowPass can never be lower than high pass
                      max={nyquist}
                      step={'any'}
                      onChange={(e) =>
                        setDraftMontageRowNotch(
                          row.id,
                          e.target.value ? Number(e.target.value) : null
                        )
                      }
                      onBlur={() => {
                        if (!Number.isFinite(row.notch)) return;
                        const lowerBound = 0;
                        const clamped = Math.min(Math.max(lowerBound, row.notch), nyquist);
                        if (clamped !== row.notch) setDraftMontageRowNotch(row.id, clamped);
                      }}
                      aria-label="Notch filter frequency"
                      className={cn(FILTER_COL_CLASS, FILTER_INPUT_CLASS)}
                    />

                    {/* Remove row */}
                    <button
                      type="button"
                      className={cn(
                        CLEAR_COL_CLASS,
                        'flex items-center justify-center text-heading hover:text-alert cursor-pointer'
                      )}
                      data-testid={`remove-row-${row.id}`}
                      title={`Remove ${row.channel} from the montage`}
                      onClick={() => handleRemoveMontageRow(row.id)}
                    >
                      <X size={14} />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
        {/* Montage Settings — Load/Save on the left, Move Up/Down pinned to the right edge
            (ml-auto) since they act on row selection rather than the list as a whole, like
            Load/Save do. */}
        <div
          className="shrink-0 flex flex-col p-2 border-t border-border bg-surface"
          onClick={handleMontagePaneBackgroundClick}
        >
          {/* Scrolls horizontally as one unit when the pane is too narrow. */}
          <div className="overflow-x-auto">
            <div className="flex items-center gap-2 py-2 w-max min-w-full">
              {/* File group — Load replaces all draft rows wholesale (grouped conceptually
                  with Clear, both whole-list-replacing); Save always exports AnyWave format
                  regardless of the montage's origin. Both .mtg formats share the same file
                  extension, so format detection happens by content-sniffing in
                  parseMontageText, not via the file input's accept filter. */}
              {/* Load montage button */}
              <button
                type="button"
                className="button whitespace-nowrap"
                data-testid="load-montage-button"
                onClick={() => fileInputRef.current?.click()}
                title="Load a montage from an AnyWave or Cartool .mtg file (replaces all current rows)"
              >
                Load
              </button>
              {/* Save montage button */}
              <button
                type="button"
                className="button whitespace-nowrap"
                data-testid="save-montage-button"
                disabled={draftMontageChannels.length === 0}
                onClick={handleSaveMontage}
                title="Save the current montage as an AnyWave .mtg file"
              >
                Save
              </button>
              <input
                id="videpe-montage-file-input"
                ref={fileInputRef}
                type="file"
                accept=".mtg"
                hidden
                data-neurodesk-input="metadata"
                data-testid="montage-file-input"
                onChange={handleLoadMontageFile}
              />
              {/* Move group — acts on whichever row(s) are selected (click a row's channel
                  name above to select it); disabled with none selected since there's nothing
                  to move. overflow-hidden + p-1 clips the buttons' :hover scale so it can't
                  escape into the scrollable toolbar's width and flicker the scrollbar. */}
              <div className="flex items-center gap-2 shrink-0 ml-auto overflow-hidden p-1">
                <button
                  type="button"
                  className="button size-icon"
                  data-testid="move-up-button"
                  disabled={selectedMontageRows.size === 0}
                  onClick={handleMoveSelectedUp}
                  title={
                    selectedMontageRows.size === 0
                      ? 'Select montage row(s) first'
                      : 'Move selected row(s) up'
                  }
                >
                  <MoveUp size={20} />
                </button>
                <button
                  type="button"
                  className="button size-icon"
                  data-testid="move-down-button"
                  disabled={selectedMontageRows.size === 0}
                  onClick={handleMoveSelectedDown}
                  title={
                    selectedMontageRows.size === 0
                      ? 'Select montage row(s) first'
                      : 'Move selected row(s) down'
                  }
                >
                  <MoveDown size={20} />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  // ─── Render ─────────────────────────────────────────────────────────────────
  return (
    <div {...windowProps}>
      {/* Title bar — drag handle; explicit bg-surface so NiiVue's black canvas doesn't bleed through */}
      <div
        data-testid="montage-title-bar"
        className="flex items-center justify-between px-2 py-1 border-b border-border cursor-grab select-none touch-none shrink-0 bg-surface"
        onMouseDown={handleDragStart}
        onTouchStart={handleDragStart}
      >
        <span className="text-sm font-medium text-heading">
          {isModified ? 'Montage Editor *' : 'Montage Editor'}
        </span>
        <TrafficLightButtons
          onMaximize={toggleMaximize}
          isMaximized={isMaximized}
          onClose={onClose}
        />
      </div>

      {/* Resize handles — hidden while maximized since the window already fills the screen.
          Drawn above the montage rows and the z-10 column headers at the edges. */}
      {!isMaximized && (
        <WindowResizeHandles testIdPrefix="montage" onResizeStart={handleResizeStart} />
      )}
      {/* px-1.5: empty strips as wide as the side handles, so they don't cover the panes' scrollbars */}
      <div
        data-testid="montage-editor-body"
        className={`flex-1 min-h-0 flex flex-col ${isMaximized ? '' : 'px-1.5 pointer-coarse:px-3'}`}
      >
        <SplitPane
          leftLabel={<span className={PANEL_TITLE_CLASS}>Channel Selection</span>}
          rightLabel={<span className={PANEL_TITLE_CLASS}>Montage Settings</span>}
          onSwapChange={setIsPanesSwapped}
          left={channelSelectionPane}
          right={montageSelectionPane}
          defaultSplitPercent={defaultSplitPercent}
        />
      </div>

      {/* Footer — Apply/OK commit the draft to EegViewer's live channelSettings; Cancel (and
          the title bar's red X, via onClose) discard it by simply closing without committing. */}
      <div className="shrink-0 flex items-center justify-end gap-2 px-3 py-2 border-t border-border bg-surface">
        <button type="button" className="button" onClick={handleOk}>
          OK
        </button>
        <button type="button" className="button button-outline" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className={cn('button', !isModified && 'button-outline')}
          onClick={handleApply}
        >
          Apply
        </button>
      </div>

      {/* "Keep monopolar electrodes?" prompt — shown by handleCreateSeegBipolar when at least
          one SEEG contact had no next-in-group partner to pair with. "No" (drop them) is the
          recommended choice, so it's styled as the primary button and autofocused: since a
          focused <button> activates on Enter, pressing Enter here picks "No" without the user
          needing to click. Positioned absolute within this (already fixed-positioned) window
          container, so it overlays just this editor rather than the whole viewport. */}
      {pendingSeegBipolarBuild && (
        <div
          className="absolute inset-0 z-[60] flex items-center justify-center bg-black/40"
          data-testid="keep-monopolar-prompt"
        >
          <div className="flex flex-col gap-3 p-4 max-w-xs rounded-lg border border-border bg-surface shadow-lg">
            <div className="flex flex-col gap-1">
              <p className="text-sm font-medium text-heading">Keep monopolar electrodes?</p>
              <p className="text-xs text-heading">
                Keep contacts without adjacent channels as unreferenced ("monopolar") instead of
                bipolar.
              </p>
              <p className="text-xs font-bold text-heading">Not recommended.</p>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="button button-outline"
                data-testid="keep-monopolar-yes"
                onClick={() => commitSeegBipolarMontage(pendingSeegBipolarBuild, true)}
              >
                Yes
              </button>
              <button
                type="button"
                autoFocus
                className="button"
                data-testid="keep-monopolar-no"
                onClick={() => commitSeegBipolarMontage(pendingSeegBipolarBuild, false)}
              >
                No
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
