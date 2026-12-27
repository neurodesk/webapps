# PACS transfers for a paired gateway

Contract for [#988](https://github.com/neurodesk/webapps/issues/988).
Stage 1 (protocol, gateway transport, Orthanc/DICOMweb adapters, shared client
and conformance tests) is implemented in `exes/compute-server` and
`test-utils/compute-reference-server.mjs` behind explicit opt-in gateway
configuration (`--pacs-config` / `pacs`). Stage 2 (shared `SourceContext`,
per-frame affine-to-source-plane validator, pure `derivedMR` serializer with
decoded pixel self-check, shared `nd-pacs-panel` review UI, and Easy-MP2RAGE
T1 integration) is implemented in `@neurodesk/webapp-components` (`pacs`,
`elements/pacs-panel`) and `apps/easy-mp2rage`. Stage 3 (destination
qualification: structured product/coercion profile metadata, gateway-side
`readBack` pixel/geometry/identity/units/coercion verification, operator
`record-viewer-confirmation`, `--strict-origins` isolated CORS enforcement,
CA-trusted HTTPS, browser Local Network Access / desktop `NEURODESK_COMPUTE_ORIGINS`
policy verification, and Orthanc 1.12.8 + Stone Web Viewer qualification) is
documented in [pacs-destination-qualification.md](pacs-destination-qualification.md).
Both servers omit the `dicom`
capability unless explicitly configured and granted. A client must keep archive
operations disabled when discovery omits it. Existing compute jobs and local
downloads remain unchanged.

## Discovery and authorization

Use [protocol v1 transport](remote-compute-protocol.md#transport), including
allowed origins, bearer credentials, owner-scoped
404 responses, error envelopes and no-store responses. Start with one user and a distinct
owner for each pairing.

Archive access requires both explicit `ownership: "pairing"` and a verified
one-to-one binding between the authenticated credential and an owner created
in pairing mode. Persist the owner's original mode and binding across restarts.
An owner created in [single-owner mode](remote-compute-protocol.md#single-owner-mode),
the reserved `single-owner` ID, an owner ever shared by multiple credentials,
or an owner with uncertain provenance is permanently ineligible. Revoking all
but one credential cannot restore eligibility. Require a fresh isolated pairing
and a new grant. Never migrate grants or staged resources to another owner.

Enforce both checks at discovery, grant creation, every DICOM route, startup,
resume and dispatch. On failure omit `dicom`, refuse grants, return 404 on
DICOM routes and pause queued or active transfers. Do not initiate outbound
archive operations, including reconciliation queries, until both checks pass.
Continue expiry, cleanup, protected receipt recording and local operator review
of existing evidence. A mode switch never resumes transfers automatically.
Clients must disable archive controls without explicit pairing mode and the
authenticated capability.

An operator explicitly grants a paired owner operations
on named nodes and restricts the studies they can access. Pairing alone grants
no archive rights. A shared installation must first bind each owner to a hospital
principal and enforce site policy. Require trusted TLS on the hospital network. Patient filters never grant access.
Every app on an allowed origin shares that origin's trust boundary. Use an
isolated approved origin for archive access when the catalog is not wholly trusted.

Only authenticated `GET /api/v1/info` may include this example member. Values
illustrate a test installation. Limits are installation policy, independent of
compute file counts and GPU availability.

```json
{
  "dicom": {
    "version": 1,
    "nodes": [
      {
        "id": "lab",
        "profileRevision": "r3",
        "operations": ["search", "retrieve", "store"],
        "outputFamilies": ["derivedMR"],
        "acceptedSopClasses": ["1.2.840.10008.5.1.4.1.1.4"],
        "verification": ["query", "readBack"]
      }
    ],
    "limits": {
      "ownerBytes": 8589934592,
      "maxInstances": 4096,
      "retentionSeconds": 86400,
      "searchSeconds": 300
    }
  }
}
```

The private profile binds that revision to a specific archive and viewer version,
adapter, endpoint, credentials, AE titles and receiver routes where applicable,
retrieval method, accepted SOP classes and transfer syntaxes, duplicate handling,
coercion policy and tested verification methods. Only expose output families
validated for that destination and permitted for this owner. Never accept a URL,
AE title, credential or storage path from the browser. Keep the gateway's
Orthanc administration interface private. Route DIMSE through an independently
managed Orthanc and DICOMweb through a gateway adapter. Neither uses the GPU queue.

Recheck grants, current profile revision and source access at each request and
before each outbound operation. A changed revision blocks dispatch until a new
destination review. Revocation invalidates the credential, closes streams and
stops outstanding work at the next safe boundary. Reconcile any in-flight writes
under operator control. Rotate pairing codes independently of revoking clients.

Warn before disconnecting during delivery because the archive may retain a partial series.
Disconnect revokes the session and halts dispatch. Operator revocation also
withdraws grants and initiates staged-data cleanup. A lost tab does not signal
disconnect. On token expiry stop dispatch as for disconnect. Operators must be
able to list orphaned deliveries in a protected local console, reconcile them,
and coordinate partial-series remediation with the archive administrator.
A new pairing never inherits access. Only an operator can authorize continuation
after independent identity and access checks, recording the decision in audit.

A sealed export retains its original profile revision. If the profile changes,
pause the delivery. An operator must verify the same archive identity, SOP
classes, transfer syntaxes, duplicate behavior and coercion policy against the
sealed objects. Require renewed destination review and record an immutable
authorization binding the manifest digest to the new revision. Only the local
operator console can record this authorization and resume the paused transfer.
Record the operator, time and reviewed destination in the authorization.
Repeating POST /transfers never constitutes renewed review. A client retry
while paused returns 409 `transfer-paused`.
Reconcile before
resuming with the original bytes and UIDs. If incompatible, stop and refer the
partial series to the archive administrator. Never redirect a sealed export.

## Resources

Paths below are relative to `/api/v1/dicom`. Identifiers are opaque and scoped
to the paired owner. Never put patient queries, UIDs or credentials in URLs.
Use POST bodies for search and JSON mutations. POST to the searches, retrievals, exports, transfers and retry routes requires an
`Idempotency-Key` scoped to owner and route. Persist the request digest and
resource ID atomically. A replay returns the original resource, a different body
under the same key returns 409. Retain the binding until resource expiry. Seal and cancel return their
current state on replay. Uploads use the slot and byte digest. Return 403
`forbidden` for a denied node grant, 409 `profile-changed` for stale review,
410 `expired` for a known expired owner handle and 404 after final purge.
Preserve 404 for foreign handles in all cases.

| Request | Contract |
| --- | --- |
| POST /searches | Supply `nodeId`, `profileRevision` and site-approved `filters`. Apply policy before querying and again to results. Return `searchId`, `expiresAt` and authorized studies with selectable series handles and review metadata. Reject unbounded queries. Enforce a site result cap and require narrower filters on overflow. |
| POST /retrievals | Supply `searchId` and `inputs`, each with `role` and `seriesId`. Resolve unexpired handles within one search and study. Freeze the expected SOP inventory before retrieval. Return 202 with `retrievalId` and `transferId`. |
| GET /retrievals/{id} | Return status and expiry. Expose the source manifest only after validating the complete inventory. |
| GET /retrievals/{id}/instances/{objectId} | Stream one manifest member as application/dicom. Require a ready, unexpired retrieval. |
| POST /exports | Supply `retrievalId`, `nodeId`, `profileRevision`, `family`, `method`, `resultDigest`, `mapping` and `objectCount`. Validate eligibility and reserve a series UID and one SOP UID per output slot. Return `exportId`, slots, UIDs and expiry. |
| POST /exports/{id}/objects/{slot} | Stream application/dicom to a reserved slot. Hash and parse before committing. Identical replay succeeds, differing bytes return 409. Reject unreserved identifiers. |
| POST /exports/{id}/seal | Validate every object against the reservation, source mapping and destination. Atomically freeze the manifest and bytes. Return its digest and review metadata. No forwarding occurs here. |
| POST /transfers | Supply `exportId`, `manifestDigest` and reviewed `profileRevision` after explicit patient, study, result series and destination review. Return 202 with `transferId`. Return the existing transfer ID for the same sealed export even across distinct request keys. |
| GET /transfers/{id} | Return direction, state, expiry, counts, per-object outcomes and verification evidence. |
| GET /transfers/{id}/events | Use the job event stream framing with transfer IDs and monotonically increasing sequence numbers. Reconnect by fetching the authoritative snapshot. |
| POST /transfers/{id}/cancel | Stop scheduling new work and reconcile anything already submitted. Repeated cancellation returns the current snapshot. |
| POST /transfers/{id}/retry | Resume only work known to be unsent or definitively rejected and eligible for retry. Reuse the original bytes, destination and UIDs. |
| DELETE /searches/{id}, /retrievals/{id} or /exports/{id} | Revoke access immediately and schedule cleanup of dependent staged resources. Search deletion leaves existing retrievals intact. Return 202 while cleanup is pending. Never delete remote patient records. |

Cancel on retrieval stops incoming work, discards incomplete objects and marks
the retrieval cancelled. Retry on failed or cancelled retrievals rechecks grants
and the frozen inventory and fetches missing objects only. Reject changed
inventory or conflicting bytes and require a fresh search. Cancel and retry
on deliveries follow the dispatch rules below.

## Immutable manifests

The gateway builds the source context from full instances before conversion.
Record owner, retrieval, node and profile revision, patient ID and issuer,
study UID and the exact expected and received inventories per role and series.
For each object record its handle, byte count, SHA-256, series UID, SOP class
and instance UIDs, frame of reference UID, original attributes required for
derivation and each frame's one-based number, dimensions, pixel spacing,
position and orientation. Count only objects recorded for this retrieval.
A prior cache hit alone cannot prove completeness.

For the first Easy-MP2RAGE workflow accept only validated classic single-frame
series. Require a unique mapping from each converted volume and voxel plane to
source object and frame, including permutations and flips. Keep same-grid
series distinct. Record UNI as spatial reference and all contributing roles,
including B1 when used. Compare every mapped plane to the result dimensions and
affine in a common patient coordinate system. Reject gaps, duplicates, unreadable
objects, mixed identities, ambiguous roles and unsupported transforms. In
particular, source positions 0, 1, 3 cannot map to 0, 1.5, 3. Require a tested
geometry tolerance in the exporter profile before enabling return. NIfTI alone
cannot establish provenance.

Before reserving any UIDs, atomically deduplicate by stable installation
principal, source SOP inventory and roles, mapping, method and version, result
digest, family and destination archive identity. Use a canonical representation
independent of search handles, pairing, slot order and profile revision. Reuse
the existing reservation on replay even under a new key. If another pairing
owns it, deny access and require operator resolution without disclosing data.
A conflicting slot count returns 409. During review show authorized prior
deliveries for the same source inventory, family and destination, even when
method versions or result digests differ.

The export manifest binds the source context digest, mapping, method and
software versions, result digest (pixels, dimensions, affine, units and scaling),
destination revision, output family and allocated UIDs to ordered slots with
byte counts, SHA-256 and source references. The pure serializer uses the reserved
UIDs. The gateway checks the serialized patient, issuer, study, frame of reference,
geometry, references and millisecond scaling against the validated inputs.
Require an allowlist of attributes and sequences. Check name, birth date,
sex and accession against original attributes and reject unexpected elements,
including private tags. Reject source UID reuse. Persist the exact sealed bytes before enqueueing.
A changed result requires a new export. Do not infer an archive identity from
a local download or enable SEG or SR through the derived MR profile.

The trusted app must validate the mapping before serialization, then decode
each serialized plane and compare its pixels to the mapped result plane within
the declared quantization tolerance. This check must reject reversed pixels
even with correct headers. The gateway independently checks source geometry,
slot mapping, object metadata and transport digests. It cannot attest that
browser-supplied pixels match the scientific result. Disable return for
untrusted clients. Require independent pixel-level tests before approving an app.

## Recovery and retention

Persist transitions and adapter operation IDs before acknowledging progress.
Use a dedicated durable queue. Retrieval moves from queued through receiving and
validating to ready, cancelled or failed. Export moves from staging to sealed or failed. Both expire at their deadlines. Delivery
moves from queued to sending and, when needed, reconciling. A profile change or loss of authorization moves active delivery
to paused. A pause leaves the outcome open until authorized resumption or
termination. Persist dispatch
intent before contacting the adapter. After restart or a lost acknowledgement,
look up the original operation and destination evidence before any retry.
If the crash preceded recording an adapter ID, reconcile by reserved SOP UIDs.
An inconclusive lookup leaves the outcome unknown and blocks all resend.
An operator may record evidence of acceptance or definitive non-delivery
against a slot and rerun reconciliation. A missing query result alone is
insufficient. Without evidence retain unknown and escalate to the archive owner.

Each slot starts unsent. Record accepted, accepted with warning, rejected or
unknown only at the granularity the adapter proves. Keep aggregate receipts
separate when individual statuses are unavailable. When the delivery attempt ends,
assign exactly one terminal outcome in this order. An unsent slot has no
dispatch intent. A slot with dispatch intent and no conclusive receipt is
unknown until reconciled.

1. Any slot in state `unknown` gives `unknown`, including alongside rejection.
2. All slots accepted (including warnings) gives `accepted`.
3. Some accepted gives `partial`.
4. No acceptance and a cancellation request gives `cancelled`.
5. Otherwise use `failed`.

Preserve warnings and
cancellation requests independently. Record commitment, query, read-back and
viewer confirmation separately with time and evidence source. None follows
automatically from gateway staging or acceptance. Read-back compares decoded
pixels, geometry, identity, references and units under the profile's tolerances.
Record permitted attribute coercions separately and escalate any other difference.

Set absolute UTC expiry at creation. Cap children at their parent's expiry
except that a retrieval survives expiry of its originating search. Apply maxInstances per retrieval and per export. Enforce both installation
and owner limits across all pairings, counting partial files and adapter copies.
Reserve capacity before gateway writes and reject over-limit uploads with 413.
For incoming C-STORE bound the receiver's spool independently. Reject or
quarantine unsolicited instances outside all owner inventories. On asynchronous
overflow stop retrieval, mark it failed with `quota-exceeded` and purge partial
data from both stores. Disable inbound transfers without a bounded receiver. On delete or expiry deny
new reads and sends, stop queued work and drain in-flight operations. Purge
search results, partial uploads, objects, manifests, transfer records, idempotency bindings
and private Orthanc copies and job history. Reference-count shared storage and
isolate owner access. Remove physical bytes only after the last live reference.
Persist cleanup work until both stores confirm deletion. Resume it at startup.
Before purging any dispatched export, persist a separate protected delivery
record with the natural key digest, request key digest, destination identity,
reserved UIDs, operation ID, per-slot evidence and remediation status. Block
new reservations against this record, including replay after expiry and cases
where every slot was rejected. Keep it
through operator resolution and the site duplicate-prevention window. Never
age out unresolved or partial outcomes automatically. If the site forbids
that retention, disable send. After staged data deletion, operators can
reconcile and report what landed but cannot resume from deleted bytes.
Require explicit new review for a new export of a previously sent result
after the prevention window. Reject writes if recovery records cannot be saved.

Keep patient identifiers, object contents and credentials out of analytics,
events and ordinary diagnostics. Record actor, action, destination, time,
opaque resource ID and outcome in a separately protected audit store with
site-defined retention. Include protected patient and study identifiers there
when required for audit after staging expires. Require explicit audit and cleanup policies before
enabling discovery.

## Wire schemas and error codes

Every `/api/v1/dicom/*` error uses the v1 envelope
`{ "error": { "code": string, "message": string } }`:

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid-spec` | Malformed body, unbounded filters, unknown fields, missing `Idempotency-Key`, invalid DICOM or unreserved UIDs, source UID reuse, private tags or disallowed attributes |
| 400 | `too-many-results` | Matching studies exceed the site's `maxSearchResults` cap; narrow filters |
| 401 | `unauthorized` | Missing, invalid or revoked bearer credential |
| 403 | `forbidden` | Eligible owner lacks a node/operation/family/study grant, or natural-key reservation belongs to another pairing |
| 404 | `not-found` | Server not in pairing mode, ineligible owner provenance, unknown/foreign handle or finally purged resource |
| 409 | `conflict` | Idempotency key reused with different body, slot upload byte mismatch, seal on incomplete export, slot-count conflict on natural-key reuse, protected delivery record conflict, retrieval retry on changed inventory, or delivery retry while any slot is `unknown` |
| 409 | `profile-changed` | Supplied `profileRevision` does not match the node's current profile revision |
| 409 | `transfer-paused` | Client retry or repeated `POST /transfers` while delivery is `paused` |
| 410 | `expired` | Known owner handle past `expiresAt` awaiting final purge |
| 413 | `too-large` | `ownerBytes`, `installationBytes`, `maxInstances` or `receiverSpoolBytes` exceeded |
| 503 | `runner-unavailable` | Adapter/Orthanc unreachable or recovery/audit persistence failed |

### Search filters and study handles

`POST /api/v1/dicom/searches` accepts `{ "nodeId", "profileRevision", "filters" }`
where `filters` is an object containing a subset of `patientId`, `patientName`,
`studyDate`, `accessionNumber`, `studyInstanceUid`, `studyDescription` and
`modality`. At least one filter must contain a non-wildcard character (not empty
and not solely `*`, `?` or whitespace). Responses return `201` with
`{ searchId, nodeId, profileRevision, expiresAt, studies }`, where each study
exposes `{ studyHandle, studyInstanceUid, reviewMetadata, series }` and each
series exposes `{ seriesId, seriesInstanceUid, modality, seriesDescription, seriesNumber, instanceCount }`. A missing archive count is `null`, distinct from zero.

### Retrieval and source manifest

`POST /api/v1/dicom/retrievals` accepts `{ "searchId", "inputs": [{ "role", "seriesId" }] }`
and returns `202` with `{ retrievalId, transferId, nodeId, profileRevision, status, expiresAt }`.
`GET /api/v1/dicom/retrievals/{id}` returns `{ retrievalId, transferId, nodeId, profileRevision, status, expiresAt, error, manifest }`,
with `manifest: null` until `status === "ready"`.

### Export reservation, upload and seal

`POST /api/v1/dicom/exports` accepts
`{ retrievalId, nodeId, profileRevision, family, method, resultDigest, mapping, objectCount }`
and returns `201` with `{ exportId, retrievalId, nodeId, profileRevision, family, status, seriesInstanceUid, slots: [{ slot, sopInstanceUid }], createdAt, expiresAt }`.
`createdAt` is the persisted UTC ISO-8601 reservation timestamp used by browser exporters to derive deterministic Type 1 `ContentDate` (`0008,0023`) and `ContentTime` (`0008,0033`) across retries.
Supported `family` values are gated independently on both node profile (`outputFamilies`, aligned with `acceptedSopClasses` exposed per granted family in discovery) and owner grant (`outputFamilies`):

- `derivedMR`: classic single-frame derived MR series (`1.2.840.10008.5.1.4.1.1.4`, `objectCount >= 1`, `mapping.spatialReferenceRole` required, optional `mapping.contributingRoles`).
- `seg`: source-frame multi-frame `BINARY` DICOM Segmentation (`1.2.840.10008.5.1.4.1.1.66.4`, `objectCount == 1`, `mapping.spatialReferenceRole` required). Gateway validates valid calendar/clock Type 1 `ContentDate`/`ContentTime`, `SegmentSequence` (contiguous `1..N` segment numbers, labels, SNOMED-CT/coded category and type), `SharedFunctionalGroupsSequence` (`ImageOrientationPatient`, `PixelSpacing`, `SliceThickness`) and `PerFrameFunctionalGroupsSequence` (source-frame alignment, contiguous 1-based `DimensionIndexValues`, non-duplicate `(SegmentNumber, ImagePositionPatient)` frames), `ReferencedSeriesSequence`, bit-packed 1-bit `PixelData` bounds and zero padding bits, and strict tag/sequence allowlists. Read-back verifies decoded mask bits bit-for-bit plus canonical functional-group geometry and segment metadata.
- `sr`: coded TID 1500 Measurement Report DICOM SR (`1.2.840.10008.5.1.4.1.1.88.33` Comprehensive SR or `1.2.840.10008.5.1.4.1.1.88.22` Enhanced SR, `objectCount == 1`, `mapping.spatialReferenceRole` required, optional `mapping.referencedExportId` linking a same-owner/same-retrieval/same-node/same-`destinationIdentity` `seg` export). If `mapping.referencedExportId` is supplied, reservation requires the companion SEG to already be `sealed` (`409 conflict` otherwise), and `POST /api/v1/dicom/transfers` requires an `accepted` delivery of that companion SEG to the same `destinationIdentity` (`409 conflict` otherwise). Gateway rejects `PixelData`, validates valid calendar/clock Type 1 `ContentDate`/`ContentTime`, TID 1500 title/template (`DCMR 1500`), root observation context, `Imaging Measurements` → `Measurement Group` structure, TID 1500 relationships (`HAS CONCEPT MOD` for `Finding Site` and `Algorithm Name`/`Version`/`Parameters`; `121232` only with a `Referenced Segment`), `CurrentRequestedProcedureEvidenceSequence` (backing every `IMAGE` content reference and requiring `SOP_SEG_STORAGE` + valid `ReferencedSegmentNumber` entries for companion SEG citations), UCUM-coded numeric measurements (`NUM` with `DS`/`FD` agreement), and strict tag/sequence allowlists. Read-back verifies evidence, canonical `ContentSequence` structure, and numeric `DS`/`FD` values within `1e-9`.

`POST /api/v1/dicom/exports/{id}/objects/{slot}` accepts `application/dicom` bytes
and returns `200` with `{ exportId, slot, bytes, sha256, sopInstanceUid }`.
`POST /api/v1/dicom/exports/{id}/seal` returns `200` with
`{ exportId, status, manifestDigest, nodeId, profileRevision, family, seriesInstanceUid, objectCount, reviewMetadata, priorDeliveries, createdAt, expiresAt }`.

### Transfers and events

`POST /api/v1/dicom/transfers` accepts `{ exportId, manifestDigest, profileRevision }`
and returns `202` with `{ transferId, exportId, direction: "delivery", state, sequence, expiresAt }`.
`GET /api/v1/dicom/transfers/{id}` returns
`{ transferId, direction, resourceId, nodeId, profileRevision, state, sequence, expiresAt, cancellationRequested, counts, objects, aggregateReceipt, verification, warnings, error }`.
`GET /api/v1/dicom/transfers/{id}/events` streams SSE frames (`state`, `progress`,
`done` and `: keepalive`) carrying `{ transferId, sequence, ... }` with no patient
identifiers or credentials. Events include only the opaque transfer ID, direction,
state, sequence, cancellation flag and aggregate counts. After `done`, read
`GET /api/v1/dicom/transfers/{id}` for authorized details and verification. A pause during
an outstanding request settles only after accounting for its receipt. Never
announce success when the final state could not be saved. On a worker write
failure, the current process reports `storage-error` in the transfer snapshot.
A retrieval fails and a delivery pauses with any observed receipts retained in
memory. Restore storage first. A restart can recover only durable receipts.
Reconcile unknown dispatches before authorizing the delivery again.

### Pinned integration test Orthanc image

Two-Orthanc integration tests pin the multi-architecture image
`orthancteam/orthanc:25.6.3@sha256:b58aab778e06b5965d99d9ff0b2a7c5d5cca269a85813fbbd1010f4222d21404`
(linux/amd64 and linux/arm64).

## Acceptance gates

Run the same contract tests against the Rust gateway and Node reference server
through the shared client. With two pinned Orthanc instances and de-identified
fixtures, test cross-owner denial, revocation, quota exhaustion, hundreds of
instances during a GPU job, interrupted uploads, duplicate sends, lost receipts,
partial acceptance, restart and cleanup of both stores. Exercise profile
changes, token expiry, tab loss, key replay after expiry, deletion during an
unknown delivery and reversed pixels under valid headers. Test retrieval
cancel and retry, cross-pairing duplicate denial, unsolicited C-STORE quarantine
and a restart in single-owner mode with previously queued deliveries. Verify
that neither pairing can discover, access or dispatch those deliveries.
Then restart from single-owner mode into pairing mode with two surviving
shared credentials. Verify that neither can discover the capability, receive
a grant or use any archive route. Repeat after revoking one credential.
Confirm that a fresh isolated pairing needs its own grant and cannot access
the previous owners' resources. Compare originals before
and after transfer. Independently validate derived objects and read back pixels,
geometry and units. Record the target viewer result separately. Keep archive
return disabled until the concrete destination and workflow pass these gates.
