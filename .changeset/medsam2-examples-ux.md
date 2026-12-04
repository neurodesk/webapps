---
"medsam2": patch
---

Replace the default MedSAM2 example with UPENN-GBM glioblastoma T1c MRI and TotalSegmentator CT abdomen, auto-select CT soft-tissue windowing (resetting to the detected default preset when loading a new scan) and each example's featured slice in Prompt view on load, lead with bounding-box prompting in UI guidance, warn on empty, low-confidence, tiny or fragmented 2D previews, and wire SAM 2 iterative mask-input refinement (`has_mask_input = 1`, clamped to `[-32, 32]`) for follow-up clicks and 3D propagation replay.
