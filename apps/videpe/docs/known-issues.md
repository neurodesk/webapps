# Known issues

Problems in VIDEPE that we know about and haven't fixed yet, and what you can do in the meantime. Found another one? Let us know on [GitHub](https://github.com/VIDEPE/videpe/issues).

## Some recordings with a dash in their channel names can't be opened

**Found in:** version 1.0.0

**What you see:** the recording doesn't open, and you get an error such as "Duplicate channel name(s): fp1. Each channel must have a unique name.", although all names in the file are different.

**What's going on:** to compare channel names, VIDEPE ignores everything after the first dash, so that `Fp1-Ref` is recognized as `Fp1`. Channels that only differ after the dash then look the same. This happens with:

- **Scalp EEG saved as bipolar:** `Fp1-F7` and `Fp1-F3` both become `fp1`.
- **Names with a dash before the number:** `A-1` and `A-2` both become `a`.

SEEG saved as bipolar pairs of neighboring contacts, such as `A1-A2` and `A2-A3`, does open.

**What you can do:**

- **For scalp EEG saved as bipolar:** open the recording with its original reference if you have it, and choose a bipolar montage in the [Montage Editor](montage-editor.md).
- **Otherwise:** rename the channels in other software, so that they don't have a dash.

## Filtered traces fade in and out at the start and end of a recording

**Found in:** version 1.0.0

**What you see:** with a filter on, the traces fade in and out over about the first and last 16 seconds of a long recording.

**What's going on:** VIDEPE tapers the edges of the signal to avoid filter artifacts. See [Filtering](filtering.md#the-start-and-end-of-a-recording) for the details.

**What you can do:** don't read amplitudes there, or turn the filters off to see the real signal.

## ESI sources on the cortical surface are drawn in the wrong place

**Found in:** version 1.0.0

**What you see:** the ESI volume looks scattered or has gaps. This happens if the sources in your inverse solution aren't on a regular 3D grid, for example because they're on the cortical surface.

**What's going on:** VIDEPE can only draw a volume from a regular grid, and doesn't check whether the sources are on one.

**What you can do:** switch **Volume** off on the layer's card. The sources are then drawn as spheres in the right place.

## Scenes don't work when VIDEPE is opened from Shanoir or another app

**Found in:** version 1.0.0

**What you see:** there's no **Save Scene** button, and a scene file that comes with the data isn't used. VIDEPE usually lists it as skipped, but not if you added it to Shanoir as extra data.

**What's going on:** a scene finds its files by their place in the dataset folder. Shanoir and other apps only give VIDEPE the files, without their folders, so VIDEPE doesn't look for scenes there.

**What you can do:** save the data on your computer and drop it on [VIDEPE itself](https://videpe.github.io/videpe/), where you can save and open [scenes](scenes.md).

## Back on the About page doesn't return to your data when VIDEPE is opened from Shanoir or another app

**Found in:** version 1.0.0

**What you see:** you opened VIDEPE from Shanoir or another app and clicked **About VIDEPE**. **Back** on that page then opens VIDEPE's start page, without your data.

**What's going on:** the About page opens in a new tab, and **Back** always goes to the start page. That's right when you use VIDEPE on its own, but not here. Your data is still open in the first tab.

**What you can do:** close the tab with the About page, and go back to the tab with your data. You don't have to load anything again.
