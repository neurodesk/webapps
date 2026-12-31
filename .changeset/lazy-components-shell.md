---
"@neurodesk/webapp-components": patch
---

Reduce startup bundle size across webapps: declare package `sideEffects`, load Zod parameter validation and `automation.json` on first use (retrying after transient fetch failures), defer result-list handoff/local-save modules and page-drop loading in the example selector, filter memory-crash observers, add the contrast-free `@neurodesk/webapp-components/elements/viewer-toolbar-base` export, and add the typed `@neurodesk/webapp-components/file-io/detect-files` export.
