---
"@neurodesk/easy-mp2rage": patch
"easy-mp2rage": patch
---

Bring over fixes from `thomshaw92/Easy-MP2RAGE-T1-Map` and credit its author in About. SA2RAGE B1 and T1 maps change, and so do T1 maps made with a B1 map that is 0 outside the head.

- Put back the sign of the first SA2RAGE image, which a magnitude image loses where B1 is above about 1.1 (the middle of the brain at 7T). A B1 of 1.3 read 0.93 there, and a T1 of 1500 ms read 1205 ms.
- Smooth the SA2RAGE B1 by the signal, and a B1 map only over the voxels that have a value. Air no longer lowers B1 or removes T1 at the edge of the head.
- Give a T1 to dark channels in the head that are open to the outside, to the darkest voxels, such as fluid, and to a head that reaches the edge of the volume.
- Leave out T1 below about 0.5 s and brain outside the SA2RAGE field of view, which got wrong values.
- Accept the two SA2RAGE images in either order, and refuse empty ones and SA2RAGE pulses that do not fit their timing.
- In the Python command line, read the SA2RAGE settings and the time between MP2RAGE pulses from the header or sidecar, warn about each assumed value, and add `--mp2rage-nz`, `--sa2rage-nz`, `--sa2rage-trflash` and `--sa2rage-keep-sign`.
- In DICOM, tell an SA2RAGE from the scanner's own B1 map made from it and from a tfl scan's anatomical image, which could be taken for INV2, and join an SA2RAGE saved as two series.
- Take the nominal flip angle of a tfl B1 map from its header or sidecar. It was 80 degrees for every map, so B1 from a 90 degree map was 12.5% too high. The Rust command line warns when it falls back to 80.
- Multiply B1 by the MP2RAGE's reference voltage over the B1 scan's, from the headers or sidecars. B1 holds only at the voltage of its own scan. Every command line has `--b1-scale` for it, and the page's log and `parameters.json` give the factor.
- Add an optional residual slope of T1 on B1, `--t1-b1-slope` and a field under Sequence parameters. It is off by default.
- In the page, apply the rescale slope and intercept of DICOM files, say how many files were left out and why, refuse multi-frame files, and read nested sequences.
- Fill the MP2RAGE values only from the UNI's own header or sidecars, including sidecars at the top of a BIDS dataset, and keep values that were typed.
- In a BIDS dataset, leave out `derivatives/`, `sourcedata/` and receive field maps (`RB1COR`), take INV1 and INV2 from the UNI's own acquisition, and use a SA2RAGE stored in two files.
- Return a BIDS session whose download was declined to pending for recalculation, drop a run that was stopped, and refuse a change of roles during a run.
- Say how many voxels a B1 map does not cover, and list the input names in `parameters.json`.
