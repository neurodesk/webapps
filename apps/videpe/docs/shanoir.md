# Using VIDEPE from Shanoir

If your data is in [Shanoir](https://github.com/fli-iam/shanoir-ng), you can open the EEG and images of an examination in VIDEPE with one click, without downloading the files yourself. This page explains how, what VIDEPE opens, and what to do when something is missing. Setting this up on a Shanoir server? See [shanoir-integration.md](shanoir-integration.md).

This page describes VIDEPE 1.0.1. Your Shanoir server can have an older version, which may open fewer files. To see the version, click **About VIDEPE** at the top left and scroll to the bottom of that page.

## Opening an examination

1. Open the examination in Shanoir and click **View in VIDEPE**. If it has an EEG recording, you can also select it in the study tree and click the button with the eye and the wave there.
2. VIDEPE opens in a new tab and signs you in with your Shanoir account. You usually don't have to type your password again.
3. Wait until you see **Shanoir data loaded!** Large recordings can take a while, because the whole recording is downloaded first.

You only see **View in VIDEPE** if you're allowed to download data from the study. Before Shanoir 2.20.0, the button is called **View EEG**, and it's only there if the examination has an EEG recording that wasn't imported as BIDS.

VIDEPE only reads from Shanoir and never changes anything there. The files are downloaded to your browser and processed on your own computer.

## What VIDEPE opens

VIDEPE only opens files of this one examination. Data you want to see together has to be in the same examination.

| Data                                                              | What opens                                                                                                             |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **EEG recordings**                                                | Only the one that was imported last. Its name is shown at the top of the EEG panel                                     |
| **Images** (MR, PET, SPECT, CT, segmentations and meshes)         | All of them, each as its own layer. Remove the ones you don't need                                                     |
| **Processed datasets**, such as a segmentation made from an image | Opened like the other recordings and images, if they were made from data in this examination                           |
| **Electrode positions, inverse solution and montage**             | One of each, only together with a recording. See [below](#adding-electrode-positions-an-inverse-solution-or-a-montage) |

**Is the last imported recording the right one?** It isn't always the last one that was recorded. Check the name at the top of the EEG panel, especially if the examination has several recordings.

## Adding electrode positions, an inverse solution or a montage

Add these files to Shanoir as extra data, either on the edit page of the recording's acquisition or on the examination. VIDEPE recognizes them by their name:

| File                | Its name ends in             |
| ------------------- | ---------------------------- |
| Electrode positions | `_electrodes.tsv` or `.elc`  |
| Inverse solution    | `.mat`, see [esi.md](esi.md) |
| Montage             | `.mtg`                       |

If there are several files of the same kind, VIDEPE uses the one that's closest to the recording, in this order:

1. in the recording's own dataset
2. in the extra data of the recording's acquisition
3. in the extra data of the examination
4. in the recording's BIDS folder, if it was imported as BIDS

With several recordings in one examination, it's therefore best to add the files to the acquisition. VIDEPE never uses extra data of another recording's acquisition.

You can also drop a file from your computer on VIDEPE. It's then only used in this tab, and not saved in Shanoir.

## Skipped files

If VIDEPE leaves something out, it shows a message at the top left with the names and the reason. The message disappears after a few seconds: reload the tab to see it again, or keep the mouse on it to read it.

| Reason                                           | What it means                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| **Older EEG recordings**                         | VIDEPE only opens the last imported one. See [Opening another recording](#opening-another-recording)                            |
| **No file VIDEPE can open**                      | The format isn't supported, such as EEGLAB (`.set`). The file types it found are listed behind the name                         |
| **Unsupported dataset type**                     | VIDEPE can't show this type of Shanoir dataset                                                                                  |
| **Belong to a BIDS recording that isn't loaded** | Electrode positions, inverse solutions and montages from a BIDS import are only used with a recording from the same BIDS folder |
| **using … from …**                               | Another file of the same kind was closer to the recording. The message names the one that's used                                |

### Opening another recording

1. Download the recording from Shanoir, and unzip it.
2. Close the open recording in VIDEPE with the **×** at the top of the EEG panel. The images stay open.
3. Drop the files of the other recording on the EEG panel, together with its electrode positions, inverse solution and montage if you need them.

## Good to know

- **Scenes aren't available.** You can't save your view as a [scene](scenes.md), so there's no **Save Scene** button. VIDEPE also doesn't use a scene file that you add to the examination, and doesn't always tell you so. This is a [known issue](known-issues.md#scenes-dont-work-when-videpe-is-opened-from-shanoir-or-another-app). To use scenes, download the data from Shanoir and open it in [VIDEPE without Shanoir](https://videpe.github.io/videpe/).
- **Very large recordings don't open.** Shanoir can't send a recording in parts yet (streaming), so VIDEPE has to download all of it and keep it in memory. More than 2 GB isn't possible: you get the message **Zip is too large to open**, and the images don't open either. A smaller recording can also fail, if your browser runs out of memory. In both cases, download the recording from Shanoir, unzip it, and drop the files on [VIDEPE without Shanoir](https://videpe.github.io/videpe/). VIDEPE then only reads the part you're looking at.
- **Reloading the tab resets your view.** The examination opens again, without your filters, montage and other settings. You can save a montage as a file in the [Montage Editor](montage-editor.md).
- **About VIDEPE** opens in a new tab, so your data stays open.

## When something isn't right

| What you see                                                        | What to do                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| There's no **View in VIDEPE** button                                | You may not be allowed to download data from this study: ask the study's manager. In a Shanoir version before 2.20.0, the button is also missing if the examination only has images, or if its EEG was imported as BIDS. You can still open those: see the note below this table |
| The button in the study tree is gray                                | Select one examination. If it only has images, or its EEG was imported as BIDS, open the examination and click **View in VIDEPE** there                                                                                                                                          |
| **You don't have permission to access …**                           | Ask the study's manager for the right to download the data and see all of it                                                                                                                                                                                                     |
| **Shanoir sign-in has expired**                                     | Close the tab and click **View in VIDEPE** in Shanoir again                                                                                                                                                                                                                      |
| **VIDEPE could not be opened**                                      | The sign-in failed. Click **View in VIDEPE** again. If it keeps happening, send the message on the page to the people who manage your Shanoir server                                                                                                                             |
| The images are there, but the EEG isn't                             | Look for the recording in the message about skipped files. Its format may not be supported                                                                                                                                                                                       |
| The electrodes are in the wrong place, or the wrong montage is used | VIDEPE may have used another file than you expected. Reload the tab and check which files were skipped                                                                                                                                                                           |

**Opening an examination without the button (before Shanoir 2.20.0):** open another examination in VIDEPE first. Then replace the number after `examinationId=` in the address bar with the ID of the examination you want, and press Enter.
