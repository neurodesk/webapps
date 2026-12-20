# Montage Editor

A montage decides which EEG traces you see, in which order, and what each one is referenced to. This page explains how to pick a montage, build your own in the Montage Editor, and load and save montage files.

A montage only changes the traces. The topography, the 3D electrodes and ESI always use the common average, whichever montage you're looking at. Your recording is never changed.

## Picking a ready-made montage

Often you don't need the editor. Pick a montage from the dropdown below the **Montage** button, at the bottom left of the EEG viewer. It's applied straight away.

| In the dropdown                    | What you see                                                                                                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **No montage**                     | Every channel that isn't bad, with the reference it was recorded with                                                                                                                                   |
| **Custom montage**                 | The last montage you built or loaded yourself, see [Keeping your montage](#keeping-your-montage)                                                                                                        |
| **CAR (Common Average Reference)** | Every EEG channel minus the average of all good EEG channels. Channels of type Other are shown without a reference. Not offered for SEEG, where an average over all depth electrodes has little meaning |
| **Downsampled (10-20)**            | 25 electrodes of the 10-20 system, without re-referencing. Useful for high-density EEG                                                                                                                  |
| **Long. Bipolar (10-20)**          | Front-to-back chains, including the lower temporal electrodes (F9/F10, T9/T10, P9/P10)                                                                                                                  |
| **Trans. Bipolar (10-20)**         | Left-to-right chains                                                                                                                                                                                    |
| **Double Banana (10-20)**          | Front-to-back chains without the lower temporal electrodes, with a full midline (Fpz to Oz)                                                                                                             |
| **From recording**                 | Montages saved in the recording itself. Only Micromed TRC files can have them                                                                                                                           |

The 10-20 montages are only listed if they fit your recording's channel names. They also work for EGI 256 recordings, where the 10-20 name is shown in brackets, such as `E18 (Fp2)`. Are they missing? See [Is your recording already covered?](channel-mapping.md#is-your-recording-already-covered)

## How the editor works

Click **Montage** to open the editor. It has two parts:

- **Channel Selection** lists the channels of the recording. Here you set a channel's type and mark it as bad.
- **Montage Settings** lists the rows of the montage. Each row is one trace in the EEG viewer. A channel can have several rows, or none.

It opens with the montage you're looking at, so to adjust a ready-made montage, pick it in the dropdown first.

**Nothing changes until you click Apply or OK.** Apply keeps the editor open, OK closes it. A `*` in the title means that you have changes you haven't applied. **Cancel**, the red close button and the **Montage** button all close the editor and drop those changes, without asking.

While the editor is open, the dropdown is disabled.

## Setting up the channels

Do this first, because it affects the whole montage and also the topography, the 3D electrodes and ESI.

- **Type** (EEG, SEEG or Other) decides which global filters a channel gets, which channels it's averaged with, and how it's used outside the montage. VIDEPE gives every channel the same type when you load a recording, EEG or SEEG. Set channels such as ECG, EMG or triggers to **Other** yourself.
- **Bad** hides a channel and leaves it out of the average and median. Rows that use a bad channel, also as their reference, aren't shown. They stay in the montage, and come back when you uncheck **Bad**.
- **Pos** shows whether VIDEPE knows the electrode's position. Hover over it to see which electrode it matched. You can't change it here.

To change all channels at once, use the controls in the column headers: pick a type and click the checkmark, or tick the box under **Bad**.

## Building a montage

### 1. Add rows

| Button                  | What it does                                                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **+**                   | Adds the channels you selected. Click channel names in the Channel Selection to select them                      |
| **Add ALL**             | Adds every channel                                                                                               |
| **Add by Type**         | Adds every channel of the type you pick below it                                                                 |
| **Create SEEG Bipolar** | Replaces all rows with a bipolar montage of the SEEG channels, see [SEEG bipolar montage](#seeg-bipolar-montage) |

New rows come at the end of the list. VIDEPE doesn't check for doubles: if you click **Add ALL** twice, you get every channel twice. Remove a row with its **×**, or all rows with **Clear ALL**.

As soon as a montage has one row, you only see the rows of the montage. Channels you didn't add are hidden.

### 2. Choose the references

Pick a reference in the row's **Ref** column. The trace is the row's channel minus its reference:

| Reference       | The trace shows                                                | Its name in the viewer |
| --------------- | -------------------------------------------------------------- | ---------------------- |
| **— n/a —**     | The channel, with the reference it was recorded with           | `Fp1`                  |
| **Average**     | The channel minus the average of all good channels of its type | `Fp1 - Avg`            |
| **Median**      | The channel minus the median of all good channels of its type  | `Fp1 - Med`            |
| Another channel | The difference between the two channels (bipolar)              | `Fp1 - F3`             |

**Example:** for the chain Fp1-F3, F3-C3, C3-P3, add Fp1, F3 and C3. Then set their references to F3, C3 and P3.

To give all rows the same reference, pick it at the top of the **Ref** column and click the checkmark.

**Average and Median are calculated per type**, and only for EEG and SEEG. EEG channels use all good EEG channels of the recording, and SEEG channels all good SEEG channels, whether or not they're in the montage.

- **Set channels such as ECG to type Other.** Otherwise they count as EEG, and a large ECG ends up in every averaged trace.
- **Channels of type Other can't use Average or Median**, because they don't measure the same kind of signal. They're shown without a reference, also if you set all rows to Average. You can still use another channel as their reference.
- **A type with only one good channel becomes a flat line**, because that channel is its own average. Set its reference to **— n/a —**.

### 3. Order and color the rows

- **Sort:** click **Channel** or **Type** at the top of the list. Click again to reverse the order.
- **Move:** click one or more rows to select them, then use the arrows at the bottom right.
- **Color:** pick one per row, or set them all at the top of the column. **Default** is black in light mode and white in dark mode.

### SEEG bipolar montage

**Create SEEG Bipolar** references every contact to the next one on the same electrode: B1-B2, B2-B3, and so on. It uses the channels with type SEEG, and needs names that consist of an electrode and a number, such as `B1` or `B'1`.

VIDEPE never skips a missing contact: without B3, there's no B2-B4. Contacts without a next one, such as the last one of every electrode, can't be paired. VIDEPE asks whether to keep those as unreferenced rows. Usually you want **No**, because such rows can't be compared with the bipolar ones.

**This replaces all rows**, including EEG and ECG. Add those again afterwards.

## Filters per row

Rows normally follow the global filters of their channel's type, which you set with the **Filters** button. The editor shows these values in grey. Type a value in **High Pass**, **Low Pass** or **Notch** (in Hz) to use that for this row instead. Each field works on its own: a row with its own high-pass still follows the global low-pass and notch.

- **To follow the global filter again**, empty the field. For all rows at once, leave the field at the top of the column empty and click the checkmark, or use **Reset to global** in the Filters window.
- **To leave a channel such as ECG unfiltered**, set its type to **Other** and leave the global filters of Other empty. An empty field in the row doesn't do this, as it follows the global filter. Don't type `0` either: with a low-pass or notch of 0 you lose the trace.
- **A bipolar row** follows the type of its channel, not of its reference.
- **Notch harmonics** are set per type in the Filters window. `50+h` in grey means that they're on. They also apply if the row has its own notch.

Row filters only change the traces. The topography, the 3D electrodes and ESI use the global filters. See [Filtering](filtering.md) for how the filters work and how to describe them in a paper.

## Loading a montage file

VIDEPE reads montage files (`.mtg`) from AnyWave and Cartool, and recognises which of the two it is. There are two ways to load one:

- **Drop it on VIDEPE.** It's applied straight away. Close the Montage Editor first: an open editor still has the old montage, and puts it back when you click Apply or OK.
- **Click Load in the editor.** You can check and change the montage before you apply it.

Either way, the file **replaces all rows**, and can change more than the rows:

|                         | AnyWave | Cartool |
| ----------------------- | ------- | ------- |
| Channels and references | Yes     | Yes     |
| Channel types           | Yes     | No      |
| Colors                  | Yes     | No      |
| Filters                 | Yes     | No      |

**A file can change your global filters.** If all rows of a type have the same filter, VIDEPE makes it the global filter of that type, which also changes the topography, the 3D electrodes and ESI. The same goes for montages under **From recording**. Check the **Filters** window after loading. A file without filters leaves your global filters as they are.

### Channel names

The names in the file have to match those in your recording. Capitals, a leading `EEG ` and anything after a dash don't matter: `Fp1` matches `EEG FP1-Ref`. Other names for the same electrode aren't recognised: a file with `T7` doesn't work for a recording that uses the old name `T3`, or EGI numbers.

Rows with a channel that's missing from the recording aren't shown, but stay in the montage. In the editor, red rows have a missing channel or reference, and orange rows a bad one. If only the reference is missing, pick another in the **Ref** column. If the channel itself is missing, all you can do is remove the row.

## Saving a montage

Click **Save** in the editor to download the montage as `montage.mtg`, in AnyWave format. It saves what you see in the editor, including changes you haven't applied yet. Give the file a clear name afterwards, as it's always called the same.

**Saved:** the rows in their order, with their references, colors and filters, and the type of every channel in the montage. Rows that follow a global filter are saved with the value of that filter. So if you change the global filters later, the file keeps the old ones.

**Not saved:** bad channels, notch harmonics, and channels that aren't in the montage. To keep those too, save a [scene](scenes.md), which also remembers your files and the rest of the view.

In the file, the references Average and Median are written as `average` and `median`. Check those rows if you open the file in other software.

### Keeping your montage

**Custom montage** in the dropdown brings back your last own montage after you looked at another one. It's gone when you close VIDEPE, and it only remembers one, so save every montage you want to use again.

**Watch out when you adjust a ready-made montage.** If you only change the order or the filters, VIDEPE still sees it as the ready-made one. It's then not kept as your custom montage, and your changes are lost when you pick another. The same goes for colors in CAR. Save the montage to a file first.

## Writing a montage file yourself

You can also make a montage in a text editor or with a script, for example to use the same one for a whole study. Save it as a text file that ends in `.mtg`.

**AnyWave** files can hold everything:

```xml
<!DOCTYPE AnyWaveMontage>
<Montage>
  <Channel name="Fp1">
    <type>EEG</type>
    <reference>F3</reference>
    <color>steelblue</color>
    <filters highPass="0.5" lowPass="70" notch="50"/>
  </Channel>
  <Channel name="ECG">
    <type>Other</type>
    <reference></reference>
    <color></color>
    <filters highPass="-1" lowPass="-1" notch="0"/>
  </Channel>
</Montage>
```

- `type` is `EEG`, `SEEG` or `Other`. Any other type, such as `ECG`, becomes Other. If you leave it out, loading the montage doesn't change the channel's type.
- `reference` is a channel name, `average` or `median`. Empty means no reference.
- `color` is a CSS color name. Empty, `black` and `white` all give the default color.
- `filters` are in Hz. `-1` for `highPass` and `lowPass`, and `0` for `notch`, mean that the row has no filter of its own, so it follows the global one. You can leave the whole line out.

**Cartool** files are simpler, but can only hold bipolar rows. The first line is a name, and every other line a channel and its reference, with a tab in between:

```
My montage
Fp1	F3
F3	C3
C3	P3
```

## When something isn't right

| What you see                                                            | What to do                                                                                                                                                                  |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Your changes don't show up in the EEG                                   | Click **Apply** or **OK** in the editor.                                                                                                                                    |
| Channels have disappeared                                               | They aren't in the montage, or they or their reference are marked as bad. Pick **No montage** to see all good channels.                                                     |
| The montage dropdown is greyed out                                      | Close the Montage Editor.                                                                                                                                                   |
| Rows are red                                                            | The recording doesn't have their channel or reference. See [Channel names](#channel-names).                                                                                 |
| The average reference of a file from other software is shown as missing | VIDEPE only knows the words `average` and `median`, not others such as `AVG`. Pick **Average** at the top of the **Ref** column and click the checkmark, or set it per row. |
| **… montage rows have a bad or missing channel/reference**              | You can apply anyway: those rows are hidden, and the others work normally.                                                                                                  |
| **Create SEEG Bipolar** is disabled                                     | There are no two SEEG channels with consecutive numbers on the same electrode. Check that their type is SEEG.                                                               |
| The filters or the topography changed after loading a montage           | The file had filters, which became the global ones. Change them with the **Filters** button.                                                                                |
| **Not a valid … montage file**                                          | The file is damaged or has another format. In a Cartool file, check that the first line is a name, and that there's a tab, not spaces, between the two channels.            |
