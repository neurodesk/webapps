---
"@neurodesk/webapp-components": patch
---

Open `showDirectoryPicker({ mode: 'readwrite' })` immediately when selecting **Choose folder…** in `Save to local folder` (`resultLocalSave.js`), display the chosen folder in the `Folder` dropdown, and reuse its granted handle on **Save to folder** without re-prompting.
