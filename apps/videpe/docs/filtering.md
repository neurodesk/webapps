# Filtering

VIDEPE can filter EEG with a high-pass, a low-pass and a mains notch. This page explains how to set them, and gives the details you need to describe them in a paper. Working on the code? See [filtering-development.md](filtering-development.md).

Filters only change what you see. Your files are never changed.

## Setting the filters

- **For all channels of a type** (EEG, SEEG or Other): click **Filters** and fill in the frequencies in Hz. An empty field means that filter is off. These global filters also apply to the topography, the 3D connectome and ESI.
- **For one montage row**, such as an ECG channel: fill in its filters in the Montage Editor. They replace the global ones for that row's trace only, not for the topography, 3D connectome or ESI.

**Notch Harmonics** also removes 2 and 3 times the notch frequency, for example 100 and 150 Hz for a 50 Hz notch. Leave it off if you want to look at fast activity in that range, such as ripples.

## Filter details

| Filter          | Type                                                       | Attenuation                                                                           |
| --------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| High-pass       | Butterworth, 4th order, run forward and backward           | −6 dB at the cutoff, then about 48 dB per octave                                      |
| Low-pass        | Butterworth, 4th order, run forward and backward           | −6 dB at the cutoff, then at least about 48 dB per octave                             |
| Notch           | Butterworth band-stop, 2nd order, run forward and backward | Stopband 3.5 Hz wide at −6 dB for 50 Hz, 4.2 Hz for 60 Hz                             |
| Notch harmonics | The same band-stop at 2 and 3 times the notch frequency    | Stopband 7 Hz wide at 100 Hz and 10.4 Hz at 150 Hz; only below half the sampling rate |

- **Zero-phase.** All filters are IIR filters that run forward and backward, so waves aren't shifted in time. This doubles the attenuation in dB, which is why the cutoff is at −6 dB instead of the usual −3 dB. The high-pass and low-pass work like 8th-order filters.
- **Re-referencing.** Traces are re-referenced first and filtered afterwards. For the topography, the 3D connectome and ESI, the channels are filtered first and then referenced to the average of the good channels of the same type.

### Example for a methods section

Replace the frequencies and the version with your own. The version you use is shown at the bottom of VIDEPE:

> EEG was reviewed in VIDEPE (version 1.0.0; Buil et al., 2026) using zero-phase (forward and backward) Butterworth filters: a 0.5 Hz high-pass and a 70 Hz low-pass (both 4th order per pass, −6 dB at the cutoff), and a 50 Hz band-stop (2nd order per pass).

For the full reference, see [How to cite VIDEPE](../README.md#how-to-cite-videpe).

## The start and end of a recording

**Filtered traces are only affected at the very start and end of a recording.** There, they fade in and out, because VIDEPE tapers the edges of the signal to avoid filter artifacts. Everywhere else, VIDEPE loads extra signal on both sides of what you see, so the taper stays out of sight and the amplitudes are right.

In a long recording, the fade covers about the first and last 16 seconds, whichever filters you use. It's shorter in a short recording, and can be longer if you show more than 20 seconds of EEG at once. Don't read amplitudes there: turn the filters off to see the real signal.

There is one exception. To limit memory use, VIDEPE only loads part of a large recording at a time. With many channels and a high sampling rate, that part is shorter. If you then show so much EEG at once that you see all of the loaded part, you also see its faded edges, at the left and right of the plot, even in the middle of the recording. This only happens when you show minutes of EEG at once:

| Recording             | Most EEG loaded at once |
| --------------------- | ----------------------- |
| 256 channels, 256 Hz  | about 8.5 minutes       |
| 128 channels, 1000 Hz | about 4 minutes         |
| 256 channels, 1000 Hz | about 2 minutes         |
| 256 channels, 2000 Hz | about 1 minute          |
