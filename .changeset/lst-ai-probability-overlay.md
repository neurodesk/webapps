---
"lst-ai": patch
---

Use NiiVue v1 camelCase `calMin`/`calMax` options on LST-AI overlays so sub-threshold lesion probabilities (`< 0.1`) stay transparent instead of rendering an orange bounding box, mount the mask editor toolbar, and wire the v1 `locationChange` listener.
