# Electrical Source Imaging (ESI)

ESI estimates where in the brain the EEG at one moment comes from. This page explains how to show it in VIDEPE, how to read the result, and how to describe it in a paper.

VIDEPE doesn't create the inverse solution. You make it beforehand, for example in [FieldTrip](https://www.fieldtriptoolbox.org/), and VIDEPE applies it to the moment you click.

**Using FieldTrip? Add the channel names yourself.** FieldTrip doesn't automatically put them in `elec.label`, and without them VIDEPE can't load the file. See [Making the inverse solution file](#making-the-inverse-solution-file).

**ESI only works with scalp EEG for now.** All channels the inverse solution needs must have the type EEG. An inverse solution made for SEEG can't be used yet. Developers can read [what that would need](eeg-viewer.md#what-esi-for-seeg-would-need).

To try it without your own files, click **EEG Demo**: it comes with an eLORETA inverse solution.

## Showing the sources

1. Load a scalp EEG recording, and the patient's MRI if you have it.
2. Drop the inverse solution (`.mat`) on VIDEPE. Below the EEG, the light next to **Inverse Solution** turns green when all its channels are in the recording. Hover over it to see how many match.
3. Click the **Electrical Source Imaging** button on the left of the EEG.
4. Click a moment in the EEG. The sources appear in the neuroimaging viewer, and the crosshair jumps to the strongest one.

The sources are updated when you click another moment, or when you change the global filters, the bad channels or the channel types.

## Reading the result

The colours show the **source power** at the one sample you clicked, not an average over time. VIDEPE shows it in two ways, which you switch between with **Volume** on the layer's card:

- **Volume** (the default): a 3D heatmap over the MRI.
- **Connectome** (Volume off): a sphere per source, which is larger and brighter when the source is stronger.

Keep these points in mind:

- **The scale is relative.** 100% is the strongest source at that moment, so it changes with every click. You can't compare the colours of two moments.
- **There's always a strongest source**, also when you click on noise. A clear spot doesn't prove that there's a real source.
- **Weaker sources are hidden.** At first, only sources of at least 40% of the maximum are shown. Lower the **Threshold** on the layer's card to see more, for example to check for a second spot.
- **The crosshair marks one point of the grid.** The result can't be more precise than the distance between the sources in your file, often several millimetres, and the real uncertainty is larger.

## How it's calculated

1. Each channel is filtered with the global filters of its type. See [filtering.md](filtering.md). Filters of single montage rows aren't used.
2. The average of all good EEG channels is subtracted. ESI always does this, whichever montage you're looking at.
3. The inverse solution turns the channel values into a strength in three directions (x, y and z) for every source.
4. The power of a source is the sum of the squares of these three strengths.

VIDEPE doesn't correct for noise, depth or a baseline. If you want that, it has to be part of the inverse solution.

With filters on, don't use a moment at the very start or end of a recording, because [filtered signal fades out there](filtering.md#the-start-and-end-of-a-recording). This matters most for short recordings, such as an averaged spike. Filter those before you average them, and leave VIDEPE's filters off.

### Bad channels

Bad channels don't count in the average. If the inverse solution needs a bad channel, VIDEPE uses 0 µV for it, as if it measured exactly the average. This keeps its noise out, but **it can still change the result**, mostly near that electrode or when several channels are bad. For results you want to report, make an inverse solution without the bad channels.

### ECG and other non-EEG channels

**Set channels that aren't scalp EEG, such as ECG, to type Other before you use ESI.** You do this in the [Montage Editor](montage-editor.md#setting-up-the-channels). VIDEPE doesn't recognize these channels by itself: as long as they have type EEG, they count in the average, and a large ECG can shift it by a lot.

### Example for a methods section

Replace the details with your own. The version you use is shown at the bottom of VIDEPE:

> Electrical source imaging was performed at the peak of the averaged spike. The inverse solution (eLORETA, 6 mm grid) was computed in FieldTrip and applied in VIDEPE (version 1.0.0; Buil et al., 2026) to the average-referenced EEG. Source power was calculated as the sum of the squared dipole moments in three orthogonal directions.

Also mention the head model, the number of electrodes, any bad channels and the filters. For the full reference, see [How to cite VIDEPE](../README.md#how-to-cite-videpe).

## Making the inverse solution file

VIDEPE reads a MATLAB file with a struct called `inverse_filters`:

| Field        | Content                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| `pos`        | Position of every source (x, y, z), **in mm** and in the same space as the MRI                                     |
| `inside`     | For every source, 1 if it's inside the brain and 0 if it isn't. Only sources inside are used                       |
| `filter`     | For every source inside, a matrix of 3 rows (x, y, z) by the number of channels. Empty for the others              |
| `elec.label` | Channel names, **in the same order as the columns of `filter`**. VIDEPE can't detect a wrong order, so check this! |

With the result of FieldTrip's `ft_sourceanalysis`, calculated with `keepfilter = 'yes'`, this looks like the code below. **Don't skip the line with `elec.label`**: FieldTrip doesn't add it for you.

```matlab
source = ft_convert_units(source, 'mm');

inverse_filters = [];
inverse_filters.pos        = source.pos;
inverse_filters.inside     = source.inside;
inverse_filters.filter     = source.avg.filter;
inverse_filters.elec.label = labels; % your channel names, in the order of the filter's columns

save('sub-01_desc-eloreta_inversefilters.mat', 'inverse_filters', '-v7');
```

- **Save it with `-v7`.** VIDEPE can't read files saved with `-v7.3`.
- **Use a regular 3D grid of sources**, with the same distance between neighbours in all directions. VIDEPE doesn't warn you about other layouts. Sources on the cortical surface are drawn **in the wrong place** as a volume, so switch **Volume** off for those.
- **Every source needs three directions.** Solutions with one fixed direction per source can't be loaded.
- **Use the channel names of the recording.** Capitals, a leading `EEG ` and anything after a dash don't matter: `EEG Fp1-Ref` matches `Fp1`. Every channel in the file must be in the recording, but the recording can have more.
- **Make it for average-referenced EEG**, as that's what VIDEPE applies it to.
- **End the file name with `_inversefilters.mat`**, so VIDEPE selects it when you drop a [BIDS](https://bids.neuroimaging.io/) dataset. If the name also has the method between underscores or dashes, such as `desc-eloreta`, VIDEPE shows it on the layer's card. It knows MNE, wMNE, dSPM, LORETA, sLORETA, eLORETA, LAURA and LCMV.

## When something isn't right

| What you see                                                   | What to do                                                                                                                                                                           |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The ESI button is disabled and the light is red                | No inverse solution is loaded.                                                                                                                                                       |
| The ESI button is disabled and the light is amber              | Some channels of the inverse solution aren't in the recording, or don't have the type EEG. Hover over the light to see which of the two. You can change types in the Montage Editor. |
| ESI is on, but nothing appears                                 | Click a moment in the EEG. Also check that the layer isn't hidden, and that its opacity and threshold aren't at an extreme.                                                          |
| The sources are outside the brain, or far too small or large   | `pos` isn't in mm, or isn't in the same space as the MRI. For example, it's in MNI space while the MRI is the patient's own.                                                         |
| The volume looks scattered or has gaps                         | The sources aren't on a regular grid. Switch **Volume** off.                                                                                                                         |
| **does not contain an inverse_filters struct**                 | The variable in the file has another name. Rename it to `inverse_filters` and save it again.                                                                                         |
| **has a missing/empty 'elec.label' array**                     | The file has no channel names, as FieldTrip doesn't add them automatically. Add them as shown in [Making the inverse solution file](#making-the-inverse-solution-file).              |
| **Matlab v7.3 MAT-files are not supported**                    | Save the file again with `-v7`.                                                                                                                                                      |
| **Cannot read properties of undefined** when you load the file | The sources probably don't have three directions each.                                                                                                                               |
