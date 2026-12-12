# lst-ai instructions

- The pipeline, McDonald criteria annotation, output writer and model pins live in `packages/lst-ai`, shared by `src/worker.js` and the `lst-ai` command line (`bin/lst-ai.js`, `src/node.js`). Change scientific outputs there so browser and CLI stay identical.
- `packages/lst-ai/model.manifest.json` must stay identical to `models/lst-ai.manifest.json` (checked by `packages/lst-ai/test/pipeline.test.js`).
- `scripts/copy-runtime.mjs` stages `@neurodesk/greedy` (`wasm-single`) into the gitignored `public/lst-ai-runtime/greedy/` directory; never commit staged runtime binaries.
