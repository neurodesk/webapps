# Electrode Positions

## fsaverage_1005.tsv

This file is sourced from [MNE-Python](https://mne.tools/), an open-source Python package for processing MEG and EEG data.

- **Licence:** [BSD 3-Clause](https://opensource.org/licenses/BSD-3-Clause)
- **Software DOI:** [10.5281/zenodo.592483](https://doi.org/10.5281/zenodo.592483)

### Changes from the original

- Added `T1` and `T2` at the positions of `FT9` and `FT10`, offset by 1 nm along each of x, y and z so they are not exact duplicates (exact duplicates are left out of the topography mesh). T1/T2 are anterior temporal electrodes common in clinical (epilepsy) recordings but not part of the 10-05 template; FT9/FT10 are the closest standard positions, so recordings that use T1/T2 still get matched to a position.

If you use this file in your work, please cite MNE-Python:

> Gramfort, A., Luessi, M., Larson, E., Engemann, D.A., Strohmeier, D., Brodbeck, C., Goj, R., Jas, M., Brooks, T., Parkkonen, L., and Hämäläinen, M.S. MEG and EEG data analysis with MNE-Python. _Frontiers in Neuroscience_, 7(267):1–13, 2013. doi:[10.3389/fnins.2013.00267](https://doi.org/10.3389/fnins.2013.00267)

## FieldTrip-based template electrode files

These files are sourced from [FieldTrip](https://www.fieldtriptoolbox.org/), an open-source MATLAB package for processing MEG and EEG data, from its `template/electrode` folder:

| File                         | FieldTrip original     |
| ---------------------------- | ---------------------- |
| standard_1020.tsv            | `standard_1020.elc`    |
| template_EGI128_prefix_E.tsv | `GSN-HydroCel-129.sfp` |
| template_EGI128.tsv          | `GSN-HydroCel-129.sfp` |
| template_EGI256_prefix_E.tsv | `GSN-HydroCel-257.sfp` |
| template_EGI256.tsv          | `GSN-HydroCel-257.sfp` |

- **Licence:** [GPL3](https://www.gnu.org/licenses/gpl-3.0)
- **Software DOI:** [10.5281/zenodo.10495174](https://doi.org/10.5281/zenodo.10495174)

### Changes from the original

All files:

- **Format:** Converted to tsv. The EGI files leave out the fiducials (`FidNz`, `FidT9`, `FidT10`).
- **Offsets:** Names at the same position are 1 nm apart along each of x, y and z, so they are not exact duplicates (exact duplicates are left out of the topography mesh). The number in the file differs per unit: these files use mm, except the EGI 128 files, which use cm.

Per file:

- **standard_1020.tsv:** Added `T1` and `T2` at the positions of `FT9` and `FT10`, offset as above. See [fsaverage_1005.tsv](#fsaverage_1005tsv) for why T1/T2 are added. Also offset `T3`, `T4`, `T5` and `T6` as above: they are the old names of `T7`, `T8`, `P7` and `P8`, which FieldTrip lists at the exact same positions.
- **template_EGI128_prefix_E.tsv:** Added `VREF` at the position of `Cz`, offset as above. EGI recordings label the reference electrode either `Cz` or `VREF`, so both get matched to a position.
- **template_EGI128.tsv:** Same as template_EGI128_prefix_E.tsv, with the `E` prefix removed from the channel labels (`E1` → `1`), for recordings that label channels with bare numbers.
- **template_EGI256_prefix_E.tsv:** Converted from cm to mm, and rotated/shifted into a different head coordinate frame; the electrode layout itself is unchanged. Added `E257` and `VREF` at the position of `Cz`, the net's reference electrode, offset 1 nm in opposite directions from it. EGI recordings label that electrode in any of these three ways, so each gets matched to a position.
- **template_EGI256.tsv:** Same as template_EGI256_prefix_E.tsv, with the `E` prefix removed from the channel labels (`E1` → `1`), for recordings that label channels with bare numbers, and its coordinates rounded to fewer decimals.

If you use one of these files in your work, please cite FieldTrip:

> Oostenveld R, Fries P, Maris E, Schoffelen JM. FieldTrip: Open Source Software for Advanced Analysis of MEG, EEG, and Invasive Electrophysiological Data. Comput Intell Neurosci. 2011;2011:1-9. [doi:10.1155/2011/156869](https://doi.org/10.1155/2011/156869)

## Brainstorm-based template electrode files

These files are sourced from [Brainstorm](https://neuroimage.usc.edu/brainstorm/), an open-source MATLAB application for MEG and EEG analysis, from its default EEG caps on the Colin27 template head, in its `defaults/eeg/Colin27` folder:

| File                          | Brainstorm original                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| template_ANT_Waveguard128.tsv | [`channel_ANT_Waveguard_128.mat`](https://github.com/brainstorm-tools/brainstorm3/blob/master/defaults/eeg/Colin27/channel_ANT_Waveguard_128.mat) |
| template_ANT_Waveguard256.tsv | [`channel_ANT_Waveguard_256.mat`](https://github.com/brainstorm-tools/brainstorm3/blob/master/defaults/eeg/Colin27/channel_ANT_Waveguard_256.mat) |

- **Licence:** [GPL3](https://github.com/brainstorm-tools/brainstorm3/blob/master/LICENSE)

### Changes from the original

All files:

- **Format:** Converted to tsv, from m to mm.
- **Axes swapped:** Brainstorm's head coordinate frame has x to the nose and y to the left ear, while the other templates here have x to the right ear and y to the nose. So the files use −y as x and x as y, a 90° turn that keeps the source's values; z is unchanged. The origin isn't moved: Brainstorm's origin lies between the ears, so these positions sit a few centimetres higher than in the other templates.

If you use one of these files in your work, please cite Brainstorm:

> Tadel F, Baillet S, Mosher JC, Pantazis D, Leahy RM. Brainstorm: A User-Friendly Application for MEG/EEG Analysis. Comput Intell Neurosci. 2011;2011:879716. [doi:10.1155/2011/879716](https://doi.org/10.1155/2011/879716)

## template_ANT_Waveguard_net128.tsv

This file is for the 128-channel equidistant saline net from ANT (Waveguard Net, NA-271). It is not one of Brainstorm's default caps. Positions are in mm, with x to the right ear and y to the nose, like the other templates here.

- **Source:** 3D electrode positions provided by the engineers at Campus Biotech (original file: `NA_271_ath.xyz`).
- **Licence:** N/A

The electrodes differ slightly from template_ANT_Waveguard128.tsv: the net has `LL14` and `RR14`, which that template doesn't, and has no `Z14`. `Z7` is on the physical net but not in this file, because it isn't in the net's recorded channels. It may be the reference electrode, but this hasn't been confirmed.

### Changes from the original

- **Format:** Converted from xyz to tsv.
- **Axes swapped:** The original has x to the nose and y to the left ear, so the file uses −y as x and x as y, like the Brainstorm files above.
- **Moved:** Turned by about 2° and shifted about 43 mm down and 12 mm back. The shape of the net is unchanged.
