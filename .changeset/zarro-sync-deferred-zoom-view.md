---
"zarro": patch
---

Sync pending NVSlide viewport and zoom-priority changes before resuming deferred tile downloads so slow frames or gesture deadlines do not dispatch tiles for the previous frame's view.
