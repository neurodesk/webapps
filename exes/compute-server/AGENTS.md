# NeSVoR and the compute server instructions

- `apps/nesvor` is the first app whose method runs outside the browser: NeSVoR needs CUDA, so the
  app sends jobs to a `neurodesk-compute` server the user runs in their own network
  ([ADR-0003](../../docs/adr/0003-remote-compute-nodes.md), [design](../../docs/architecture/nesvor-remote-compute.md),
  [protocol](../../docs/architecture/remote-compute-protocol.md)). The connection panel is the shared
  `nd-compute-connection` element and the client is `@neurodesk/webapp-components/compute`; do not
  write app-local fetch code for the protocol.
- `exes/compute-server` (Rust, binary `neurodesk-compute`) and `test-utils/compute-reference-server.mjs`
  (Node, simulated tool, used by browser and desktop tests) implement protocol v1. Change the protocol
  document first, then both implementations, then run `test/remote-compute-protocol.test.mjs` against
  both (`COMPUTE_SERVER_URL`/`COMPUTE_SERVER_TOKEN` select a running server, or `test-utils/compute-server-harness.mjs`
  drives `neurodesk-compute --runner simulate` directly).
- Tool specifications and pinned container digests live in the shared JSON files (`apps/nesvor/src/spec.json`,
  `apps/spinalcordtoolbox/web/js/app/analysis-spec.json`, `apps/histo2mri/src/remote-spec.json`, and
  `packages/cryo-em/src/commands.json`) plus `registry/neurocontainers.json` and the design/protocol docs.
  Both the JS web apps/reference server and Rust (`exes/compute-server/build.rs` + `include_str!`) consume
  those JSON files directly; `test/compute-tool-specs.test.mjs` and `apps/spinalcordtoolbox/test/native-analysis.test.js`
  fail when any copy disagrees. Built-in CORS origins come from `packages/local-http/src/catalog-origins.json`
  (generated from `registry/apps.yml` by `scripts/generate-catalog-origins.mjs`).
- An app whose processing is not in the browser overrides `execution` in `registry/app-information.yml`
  and states the data flow in its own Privacy template. The desktop suite reaches a compute server only
  through `NEURODESK_COMPUTE_ORIGINS`.
- Release automation: to publish a new `neurodesk-compute` Linux x64 archive, bump `version` in
  `exes/compute-server/Cargo.toml` (and `Cargo.lock`) to `MAJOR.MINOR.YYYYMMDD` and add a matching
  `### <version>` section under `## Changes` in `exes/compute-server/RELEASE_NOTES.md`. On push to
  `main`, `.github/workflows/compute-server-native.yml` builds, verifies
  (`scripts/verify-compute-release.mjs`), renders release notes (`scripts/compute-release-notes.mjs`),
  publishes `neurodesk-compute-v<version>` when that tag does not yet exist, and dispatches
  `standalone-catalog` so `registry/standalone.json` updates every `neurodesk-compute` app and redeploys
  the site automatically. Keep `scripts/verify-compute-release.mjs` and
  `scripts/compute-release-notes.mjs` free of external packages.
