from scipy.fft import rfft, rfftfreq, irfft


def analyze():
    x = series()
    rate = p["rate"]
    low, high = p["low"], p["high"] or rate/2
    require(low < high <= rate/2, "Use increasing cutoffs at or below half the sampling rate.")
    frequencies = rfftfreq(len(x), 1/rate)
    spectrum = rfft(x)
    spectrum[(frequencies < low) | (frequencies > high)] = 0
    filtered = irfft(spectrum, n=len(x))
    amplitude = np.abs(spectrum) / len(x)
    amplitude[1:] *= 2
    if len(x) % 2 == 0:
        amplitude[-1] /= 2
    span = float(np.ptp(x))
    floor = max(span * 1e-12, float(np.max(np.abs(x))) * 1e-14)
    peak = frequencies[1 + np.argmax(amplitude[1:])] if span > 0 and len(amplitude) > 1 and amplitude[1:].max() > floor else None
    rows = []
    for i, value in enumerate(filtered):
        pair = [frequencies[i], amplitude[i]] if i < len(amplitude) else [None, None]
        rows.append([i/rate, x[i], value, *pair])
    freq = p["view"] == "Spectrum"
    points = np.column_stack([frequencies, amplitude] if freq else [np.arange(len(x))/rate, filtered])
    # Preserve narrow peaks in a long spectrum.
    if freq and len(points) > 2000:
        points = [block[np.argmax(block[:, 1])] for block in np.array_split(points, 2000)]
    return result(["seconds", "original", "filtered", "frequency_hz", "amplitude"], rows,
                  {"Samples": len(x), "Peak Hz": peak, "Nyquist Hz": rate/2},
                  "Spectrum and peak reflect the selected passband (excluding DC). Time and frequency are separate series. The one-sided spectrum ends at the last frequency bin.",
                  dict(type="curve", points=sample(points), x="Frequency (Hz)" if freq else "Time (s)", y="Amplitude"))
