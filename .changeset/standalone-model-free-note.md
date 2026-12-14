---
"@neurodesk/webapp-components": patch
---

Distinguish model-free command-line packages (`usesModels: false` in `release.json`) from packages whose models download on first use (`bundleModels: false`) so the Standalone dialog omits the "Models download when first used." note for model-free CLIs.
