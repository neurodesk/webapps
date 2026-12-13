# PACS transfers for a paired gateway

Proposed contract for [#988](https://github.com/neurodesk/webapps/issues/988).
No server advertises this capability yet. A client must keep archive operations
disabled when discovery omits it. Existing compute jobs and local downloads
remain unchanged.

## Discovery and authorization

Use [protocol v1 transport](remote-compute-protocol.md#transport), including TLS
on the hospital network, allowed origins, bearer credentials, owner-scoped
404 responses, error envelopes and no-store responses. Start with a dedicated
single-user installation. An operator explicitly grants a paired owner operations
on named nodes and restricts the studies they can access. Pairing alone grants
no archive rights. A shared installation must first bind each owner to a hospital
principal and enforce site policy. An exact patient identifier is a search filter.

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

## Resources

Paths below are relative to `/api/v1/dicom`. Identifiers are opaque and scoped
to the paired owner. Never put patient queries, UIDs or credentials in URLs.
Use POST bodies for search and JSON mutations. Each creation requires an
`Idempotency-Key` scoped to owner and route. Persist the request digest and
resource ID atomically. A replay returns the original resource, a different body
under the same key returns 409. Retain the binding until resource expiry.

| Request | Contract |
| --- | --- |
| POST /searches | Supply `nodeId`, `profileRevision` and site-approved `filters`. Apply policy before querying and again to results. Return `searchId`, `expiresAt` and authorized studies with selectable series handles and review metadata. Reject unbounded queries. |
| POST /retrievals | Supply `searchId` and `inputs`, each with `role` and `seriesId`. Resolve unexpired handles within one search and study. Freeze the expected SOP inventory before retrieval. Return 202 with `retrievalId` and `transferId`. |
| GET /retrievals/{id} | Return status and expiry. Expose the source manifest only after validating the complete inventory. |
| GET /retrievals/{id}/instances/{objectId} | Stream one manifest member as application/dicom. Require a ready, unexpired retrieval. |
| POST /exports | Supply `retrievalId`, `nodeId`, `profileRevision`, `family`, `method`, `resultDigest`, `mapping` and `objectCount`. Validate eligibility and reserve a series UID and one SOP UID per output slot. Return `exportId`, slots, UIDs and expiry. |
| POST /exports/{id}/objects/{slot} | Stream application/dicom to a reserved slot. Hash and parse before committing. Identical replay succeeds, differing bytes return 409. Reject unreserved identifiers. |
| POST /exports/{id}/seal | Validate every object against the reservation, source mapping and destination. Atomically freeze the manifest and bytes. Return its digest and review metadata. No forwarding occurs here. |
| POST /transfers | Supply `exportId`, `manifestDigest` and reviewed `profileRevision` after explicit patient, study, result series and destination review. Return 202 with `transferId`. Enforce one logical delivery per sealed export even across distinct request keys. |
| GET /transfers/{id} | Return direction, state, expiry, counts, per-object outcomes and verification evidence. |
| GET /transfers/{id}/events | Use the job event stream framing with transfer IDs and monotonically increasing sequence numbers. Reconnect by fetching the authoritative snapshot. |
| POST /transfers/{id}/cancel | Stop scheduling new work and reconcile anything already submitted. Repeated cancellation returns the current snapshot. |
| POST /transfers/{id}/retry | Resume only work known to be unsent or definitively rejected and eligible for retry. Reuse the original bytes, destination and UIDs. |
| DELETE /retrievals/{id} or /exports/{id} | Revoke access immediately and schedule cleanup of dependent staged resources. Return 202 while cleanup is pending. Never delete remote patient records. |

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

The export manifest binds the source context digest, mapping, method and
software versions, result digest (pixels, dimensions, affine, units and scaling),
destination revision, output family and allocated UIDs to ordered slots with
byte counts, SHA-256 and source references. The pure serializer uses the reserved
UIDs. The gateway checks the serialized patient, issuer, study, frame of reference,
geometry, references and millisecond scaling against the validated inputs.
Reject source UID reuse. Persist the exact sealed bytes before enqueueing.
A changed result requires a new export. Do not infer an archive identity from
a local download or enable SEG or SR through the derived MR profile.

## Recovery and retention

Persist transitions and adapter operation IDs before acknowledging progress.
Use a dedicated durable queue. Retrieval moves from queued through receiving and
validating to ready or failed. Export moves from staging to sealed. Delivery
moves from queued to sending and, when needed, reconciling. Persist dispatch
intent before contacting the adapter. After restart or a lost acknowledgement,
look up the original operation and destination evidence before any retry.
If the crash preceded recording an adapter ID, reconcile by reserved SOP UIDs.
An inconclusive lookup leaves the outcome unknown and blocks automatic resend.

Each slot starts unsent. Record accepted, accepted with warning, rejected or
unknown only at the granularity the adapter proves. Keep aggregate receipts
separate when individual statuses are unavailable. Unknown takes precedence
over aggregate success. Otherwise report accepted when all were accepted,
partial for mixed acceptance and nonacceptance, cancelled for a stopped run
with no acceptance, or failed when none succeeded. Preserve warnings and
cancellation requests independently. Record commitment, query, read-back and
viewer confirmation separately with time and evidence source. None follows
automatically from gateway staging or acceptance.

Set absolute UTC expiry at creation. Cap children at their parent's expiry
except that a retrieval survives expiry of its originating search. Charge
partial files, finalized objects and adapter copies against the owner quota
before writing. Reject over-limit writes with 413. On delete or expiry deny
new reads and sends, stop queued work and drain in-flight operations. Purge
partial uploads, objects, manifests, transfer records, idempotency bindings
and private Orthanc copies and job history. Reference-count shared storage and
isolate owner access. Remove physical bytes only after the last live reference.
Persist cleanup work until both stores confirm deletion. Resume it at startup.
An unresolved send must never become a fresh queued send during cleanup.

Keep patient identifiers, object contents and credentials out of analytics,
events and ordinary diagnostics. Record actor, action, destination, time,
opaque resource ID and outcome in a separately protected audit store with
site-defined retention. Require explicit audit and cleanup policies before
enabling discovery.

## Acceptance gates

Run the same contract tests against the Rust gateway and Node reference server
through the shared client. With two pinned Orthanc instances and de-identified
fixtures, test cross-owner denial, revocation, quota exhaustion, hundreds of
instances during a GPU job, interrupted uploads, duplicate sends, lost receipts,
partial acceptance, restart and cleanup of both stores. Compare originals before
and after transfer. Independently validate derived objects and read back pixels,
geometry and units. Record the target viewer result separately. Keep archive
return disabled until the concrete destination and workflow pass these gates.
