# Getting started

This page takes you through VIDEPE once, from opening files to saving your view. It takes about 10 minutes with the built-in demo, and you don't need any files of your own. Each step links to a guide with more details.

VIDEPE runs in your browser, but your files will always stay on your computer, they are never uploaded anywhere. Lastly, VIDEPE is for research only, not for clinical use.

## 1. Open VIDEPE and load the demo

1. Go to [videpe.github.io/videpe](https://videpe.github.io/videpe/) and click **Get Started**.
2. Click **EEG Demo** at the top left.

The **EEG** panel now shows a scalp recording, and the **Neuroimaging** panel an MRI with two layers on top: the white matter and a brain atlas. The recording is synthetic: an averaged epileptic spike of about 5 seconds, with 257 channels.

**iEEG Demo** is the same, but with electrodes inside the brain (SEEG). To switch demos, click **Reset** first.

**Not sure what a button does?** Hover over it to see its name.

## 2. Load your own files

Click **Reset**, then drop your files on either panel. VIDEPE sends each file to the right one. You can drop files, a folder or a zip, or click a panel to browse.

| To see                        | You need                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| EEG or SEEG traces            | A BrainVision (`.vhdr` and `.eeg` together), EDF (`.edf`), Micromed (`.trc`) or XDF (`.xdf`) recording           |
| Images                        | An MRI, PET, CT or other image, for example NIfTI (`.nii`, `.nii.gz`) or DICOM (`.dcm`)                          |
| A topography                  | Only a recording, if VIDEPE [recognizes its channel names](channel-mapping.md#is-your-recording-already-covered) |
| The electrodes in the 3D view | The patient's electrode positions (`.elc` or `_electrodes.tsv`), in the same space as the images                 |
| The sources of the EEG (ESI)  | An inverse solution (`.mat`), see [Electrical Source Imaging](esi.md)                                            |

- **You can add files later.** Drop them on the same panels. To replace a recording, first close it with the **×** at the top right of the EEG panel.
- **Is there more to choose from?** If you drop a [BIDS](https://bids.neuroimaging.io/) dataset or a folder with several recordings, VIDEPE first asks which files to load.

## 3. Look through the EEG

Click the traces once, so that the keyboard works. Below the traces are the main controls:

| To                         | Do this                                                                                | Or use the keyboard        |
| -------------------------- | -------------------------------------------------------------------------------------- | -------------------------- |
| Move through time          | Use the arrows next to **Time Step (s)**, or drag the bar of the timeline              | ← and →, Page Up/Page Down |
| Go to the start or the end | Use the outer arrows next to **Time Step (s)**                                         | Home and End               |
| Make the waves larger      | Lower **Range (µV)**                                                                   | ↑ and ↓ change the range   |
| Show more seconds at once  | Raise **Window Size (s)**                                                              |                            |
| Show more or fewer traces  | Change the number under **Channels**, on the left                                      |                            |
| Compare all traces         | Click **Stack EEG Plots**, below the number of channels: it draws them over each other |                            |

## 4. Clean up the signal

**Set the channel types and bad channels.** Click **Montage** at the bottom left. In the list of channels:

- Tick **Bad** for noisy channels. This hides them and leaves them out of the average.
- Set channels such as ECG or EMG to type **Other**. VIDEPE doesn't recognize them by itself, and they would otherwise disturb the average.

Then click **OK**.

**Choose a montage.** Pick one from the list below the **Montage** button, such as **Double Banana (10-20)** or **CAR (Common Average Reference)**. You can also build your own in the [Montage Editor](montage-editor.md).

**Filter.** Click **Filters** and fill in the **High Pass**, **Low Pass** and **Notch** in Hz, then click **OK**. An empty field means no filter. The filtered signal fades out at the start and end of a recording, so turn the filters off in the demo, which is very short. See [Filtering](filtering.md).

## 5. Click a moment in the EEG

This is what connects the two panels: click anywhere on the traces, and VIDEPE shows the voltages of that moment. In the demo, click on the spike at about 2.6 seconds.

First turn on what you want to see, with the three buttons at the top left of the EEG panel:

| Button                        | What you see                                                                             | Works with                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| **EEG Topograph Map**         | A window with the voltages on the head (**3D Mesh**) or as a table (**Matrix**)          | Both demos. SEEG only has the matrix                          |
| **3D Electrode Rendering**    | The electrodes in the Neuroimaging panel, colored by their voltage                       | Both demos                                                    |
| **Electrical Source Imaging** | Where in the brain the signal may come from. The crosshair jumps to the strongest source | **EEG Demo** only: it needs scalp EEG and an inverse solution |

In the topography and on the electrodes, red is positive and blue is negative. Click another moment, and everything follows.

- **A button is gray?** A file is missing, or its channel names don't match the recording. Hover over the button to see what it needs. The two lights below the traces show which positions and inverse solution are used.
- **Where is this electrode?** Click the name of a trace: the crosshair in the images moves to that electrode.
- **These views don't follow your montage.** They always use the average of the good channels of the same type as the reference, and the filters you set under **Filters**.

Before you draw conclusions from the sources, read [how to read the result](esi.md#reading-the-result).

## 6. Work with the images

**Move around.** Click in a slice to move the crosshair there, and scroll to go through the slices. Drag up or down with the right mouse button to zoom. In the 3D view, drag to rotate and scroll to zoom. The topography turns along with it.

**Choose a view** with the buttons on the right of the images:

| Button                        | What it does                                                                                                         |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Ax**, **Co**, **Sa**        | One direction: axial, coronal or sagittal                                                                            |
| **MP**                        | All directions together                                                                                              |
| **3D**                        | Only the 3D view                                                                                                     |
| **Convention** (boombox icon) | Switches between radiological and neurological: which side of the screen shows the patient's left. Always check this |
| **Clip plane**                | Cuts the 3D view open, so you can see inside                                                                         |
| **Performance mode**          | Less sharp, but faster. Useful if the 3D view is slow                                                                |

**Adjust the layers.** Every image is a layer with its own card above the images. Click the arrow on a card to open it:

- **Opacity** makes a layer see-through, so that you can see what's below it.
- **Threshold** hides low values and caps high ones. Use it to show only the strongest part of a PET image, for example.
- **Colormap** changes the colors, and **Colorbar** shows what they mean.
- **The eye** hides a layer for a moment.

**Change the order** by dragging a card by the dots on its left. A layer is drawn over the ones above it in the list, so the MRI usually goes first.

**Images don't line up?** VIDEPE doesn't align them. Do that beforehand in other software, for example by registering the PET or CT to the MRI.

## 7. Save your view

Click **Save Scene** at the top right. A scene remembers which files you had open and how they were shown: the time, filters, montage, layers and more. Put the downloaded file in your data folder, and drop that folder on VIDEPE to open the same view again.

This works with your own files, not with the demo. If you plan to save a scene, load your files by dropping the whole folder. See [Scenes](scenes.md).

## Where to go next

- [All guides](README.md#using-videpe) for using VIDEPE
- [Known issues](known-issues.md), if something looks wrong
- [How to cite VIDEPE](../README.md#how-to-cite-videpe), if you use it in a paper
- Questions or problems? Let us know on [GitHub](https://github.com/VIDEPE/videpe/issues)
