# Unused-code triage, 2026-11-30

Both upstream issues tracked in the
[2026-10-22 record](unused-code-triage-2026-10-22.md) merged on 2026-11-10 and
landed in `main` through the upstream syncs:

- QSMbly: [astewartau/qsmbly#217](https://github.com/astewartau/qsmbly/pull/217)
  (closes [astewartau/qsmbly#157](https://github.com/astewartau/qsmbly/issues/157),
  merged at `c2a86a9`) was synced in PR #793 (`ad6df229`).
- dicompare:
  [astewartau/dicompare-web#37](https://github.com/astewartau/dicompare-web/pull/37)
  (closes [astewartau/dicompare-web#32](https://github.com/astewartau/dicompare-web/issues/32),
  merged at `e0df54d` and shipped in `v0.15.7` at `a112527`) was synced in
  PR #986 (`f25e35eb`).

`pnpm quality:unused` with Knip 6.41.0 on `main` at `c3ef87f8` reported 59
candidates and an empty `diagnostics.log`. Five of the eight 2026-10-22
upstream findings were already gone, while the three deleted upstream files
remained because `scripts/lib/upstream-sync.mjs` keeps files that upstream
deleted when the monorepo had local edits. Accepting those three deletions
brings the count to 56 candidates with an empty `diagnostics.log` and a clean
first-party unused-file ratchet (`2 current, 0 new, 0 stale`).

## Resolved from the 2026-10-22 record

| App | Finding | Count | Resolution |
| --- | --- | ---: | --- |
| `apps/dicompare` | `Template`, `AcquisitionComplianceResult`, `ProcessingProgress` in `src/types/index.ts`; `SchemaField` in `src/types/schema.ts`; `FileSizeInfo` in `src/utils/fileUploadUtils.ts` | 5 | Removed by the `v0.15.7` upstream sync in PR #986 (`f25e35eb`). |
| `apps/dicompare` | `src/types/fieldValues.ts` | 1 | Deleted upstream in `astewartau/dicompare-web#37`, kept by PR #986 due to earlier local edits (`e5f31c0a`, `80265a92`). Repository-wide search confirmed zero runtime or tooling references; deletion accepted here. |
| `apps/qsmbly` | `js/modules/file-io/index.js`, `js/modules/mask/index.js` | 2 | Deleted upstream in `astewartau/qsmbly#217`, kept by PR #793 because both files differed from the sync base (local edits `55603365`, `cd790d51`; later upstream merge `22aa4bffe`). Repository-wide search confirmed zero runtime or tooling references; both deletions accepted here. |

All eight upstream-owned findings from the 2026-10-22 record are now gone.

## Remaining upstream-owned findings (QSMbly and dicompare)

| Upstream | Finding | Count | Status |
| --- | --- | ---: | --- |
| QSMbly at `c2a86a9` | None | 0 | Clean. |
| dicompare-web at `v0.15.7` (`a112527`) | `SeriesComplianceResult` in `src/types/index.ts:179` | 1 | Newly exposed when `astewartau/dicompare-web#37` removed `AcquisitionComplianceResult` (its only referrer). Still present upstream; leave for an upstream cleanup rather than editing locally. |
