---
"omezarr-convert": patch
---

Open `showDirectoryPicker({ mode: 'readwrite' })` immediately when selecting **Choose folder…** in the Target folder dropdown, show the chosen folder name, and reuse its granted handle on **Convert to OME-Zarr** without re-prompting.
