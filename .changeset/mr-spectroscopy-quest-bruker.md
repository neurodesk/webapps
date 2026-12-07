---
"lcmodel": minor
"@neurodesk/lcmodel": minor
---

Rename the LCModel webapp to MR-spectroscopy at `/mr-spectroscopy/` with `/lcmodel/` redirected via `former_paths` (preserving historical analytics and keeping the `lcmodel` internal id, package, CLI and Hugging Face paths unchanged), add time-domain QUEST / Subtract-QUEST fitting with AQSES-style frequency selection (`exes/tdfit`, linked into `packages/lcmodel/src/lcmodel.wasm`), and add a de-identified 7 T Bruker ParaVision PRESS example (`bruker-press-7t.zip`) with its matched simulated basis set (`press-7t-te11.basis.gz`) and `.zip` archive import support.
