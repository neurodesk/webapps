# neurodesk-compute

A small, token-protected HTTP + Server-Sent-Events server that runs pinned
Neurodesk containers on a machine you control, so that the browser webapps can
send processing to it. Set up only the tools you want:

| Webapp | Tool | NVIDIA GPU | Image to pull |
| --- | --- | --- | --- |
| [NeSVoR](https://webapps.neurodesk.org/nesvor/) | `nesvor` | Required, or start with `--cpu` (an estimated day or longer per job with the default settings) | `vnmd/nesvor_0.5.0@sha256:4a9b346297bd5c10af4047745b6fa82f2912e06c8fecaab615f2adcb32599f64` |
| [Spinal Cord Toolbox](https://webapps.neurodesk.org/sct/) | `sct` | Not needed | `vnmd/spinalcordtoolbox_7.3.3@sha256:974f6019415df81465ac03102d27b8a23945155b96a45e7b5f525a3d0d55ab83` |
| [Histology to MRI](https://webapps.neurodesk.org/histo2mri/) | `histo2mri` | Optional: Turing generation (2018) or newer, driver 525.60.13 or newer (tested with 535; Blackwell cards such as the RTX 50 series need 570.26 or newer); otherwise on the CPU, much more slowly | `vnmd/histo2mri_0.2.0@sha256:834dbe6617a60b7789bd520f57f02863a54e09f4c1cb67e2c7e22c1294aaecfd` |

In single-owner mode it also runs Cryo-EM on a Slurm cluster (see
[HPC](#hpc-single-owner-mode-and-slurm)). The supported deployment is Linux x86-64
with Docker, and with an NVIDIA GPU for NeSVoR. The server executable does not need Python or Node.js; the scientific
container, models, Docker and NVIDIA runtime are separate requirements. The wire
protocol is in
[docs/architecture/remote-compute-protocol.md](../../docs/architecture/remote-compute-protocol.md)
and the design in
[docs/architecture/nesvor-remote-compute.md](../../docs/architecture/nesvor-remote-compute.md).

## Install

1. In the webapp, open **Standalone**. Its **Compute server** section provides any
   available backend archive and copyable setup commands. Preview builds are labelled; they
   are not validated scientific releases. If no download is available, build with
   `make build`, or use a published Linux x86-64 archive when available.
   Verify its `.sha256` before extraction. CI artifacts and draft releases are not
   evidence that reconstruction or offline installation has passed.
2. Fetch the image of each tool you want once, with `docker pull` and the image in
   the table above. `neurodesk-compute pull` does this for NeSVoR only (`docker pull`,
   or `apptainer pull` of `nesvor_0.5.0_20260722.simg` into the data directory).
   The server never downloads the other two images itself.
3. Check the setup with `neurodesk-compute doctor` (see [below](#doctor)).
4. From the extracted archive, start `./start.sh --runner docker`. When you open the
   webapp on any site other than `https://webapps.neurodesk.org`, append
   `--allow-origin` with that site's address, for example
   `--allow-origin https://microscopyapps.sciget.org`, the home of Histology to MRI and
   Cryo-EM. The Standalone dialog includes the current page origin in its startup command.
   Leave the terminal open. The server prints
   the listening URLs for every local IPv4 address, the pairing code, the runner, GPU
   availability and the TLS mode.

The installation pairing code is generated on first start and stored owner-readable
in `<data-dir>/token`; `--token` or `NEURODESK_COMPUTE_TOKEN` overrides it.
The code can create a client session through `POST /api/v1/pair`, but cannot read
or mutate jobs. Each successful pairing returns a separate durable bearer token
and client identity. Keep a client token to recover that client's jobs after a
browser or server restart. Re-pairing creates a new identity, not access to earlier
sessions. `DELETE /api/v1/session` revokes the current token. The operator can revoke
other identities by stopping the server and removing their records from the
owner-readable `sessions.json`; do not edit it while the service is running.

### doctor

`neurodesk-compute doctor` takes the same flags as `serve`, so pass the ones you
will start the server with (`--runner`, `--cpu`, `--image`). It checks the host:
Docker, `nvidia-smi`, Apptainer and a native `nesvor`, whether `serve` accepts the
flags, whether Docker can pass the GPU to a container, and whether Apptainer starts a
container with the flags of a job. It reports each tool as **ready**, **not ready**
or **unconfirmed**. A tool is ready when the selected runner offers it, its image
is present and, if it needs a GPU, nothing shows that its jobs cannot use one.
If the GPU check is inconclusive, `doctor` explains why and jobs still try the GPU.
An Apptainer startup timeout leaves readiness unconfirmed. For a tool that is
not ready, `doctor` prints the command or step that fixes it.

```
tools:
[--] NeSVoR (nesvor): not ready; No NVIDIA GPU was detected (nvidia-smi is not installed)
     fix: Start the server on a machine with an NVIDIA GPU and a working driver, or restart it with --cpu to run much more slowly on the CPU
[ok] Spinal Cord Toolbox (sct): ready; runs on the CPU, needs no GPU
```

| Exit code | Meaning |
| --- | --- |
| 0 | At least one tool is ready. |
| 1 | No tool is ready, no runner is usable, or `serve` would refuse the flags. |

A host set up for one tool therefore passes. Read the tool's own line to find out
about a particular one. `doctor` starts no scientific job. With Docker it may run a
short GPU check in each image that uses the GPU. With Apptainer it runs `true`
in the image. For a Slurm cluster it checks only the flags, the Slurm commands
and that the image exists. Use `check-slurm` for the rest.

If Apptainer takes over 60 seconds to start, `doctor` reports the check as
unconfirmed and exits with status 1 when no tool is confirmed ready. A script
that chains `doctor && serve` will stop at that point. If the timeout is the
only problem, you can start `serve` separately and try a job. Paired clients see
a warning about a failed or inconclusive check before uploading. That warning
describes startup only.
After fixing the problem you can retry a job or restart the server to recheck.

## Using it from a browser

**A. Bundled page.** Open `https://<server>:8765/` (or `http://localhost:8765/`
on the same computer or through an SSH tunnel with `--insecure-http`). The
release archive can carry a `www/` directory beside the
executable with the built nesvor app, which the server serves at `/` with
cross-origin-isolation headers; `--www DIR` points at another build. The page is
same-origin with the API, so no certificate warning has to be accepted twice.

**B. Hosted page.** The way to use Spinal Cord Toolbox and Histology to MRI, whose
pages the archive does not include.

1. With a site-trusted certificate (`--tls-cert`, `--tls-key`), which clinical use
   needs, go to step 2. For testing with the server's own certificate, open
   `https://<server>:8765/` and compare the SHA-256 fingerprint of the certificate in
   the browser with that of the file the server names after `tls:`. Accept it only if
   they match:

   ```sh
   openssl x509 -noout -fingerprint -sha256 -in ~/.local/share/neurodesk-compute/cert.pem
   ```
2. Open the webapp from the table above. In NeSVoR, first set **Process with** to the
   option that starts with "Remote"; it means your compute server, also one started
   with `--cpu`. In the compute server panel enter
   `https://<server>:8765` and the pairing code, and select **Connect**.
3. Chrome and Edge ask whether the site may connect to devices on your local
   network. Choose **Allow**. If you blocked it before, set **Local network access**
   to **Allow** in the site settings, next to the address bar, and reload. This is a
   browser permission; it is separate from the server's `--allow-origin`.

Use a site-trusted TLS certificate for clinical connections. Self-signed
certificates are a development option. Plain HTTP is not the supported clinical
connection. A reverse proxy can terminate trusted TLS.

`https://webapps.neurodesk.org`, `http://localhost:*` and `http://127.0.0.1:*` are
always allowed unless the server runs with `--strict-origins`; other origins, such as
`https://microscopyapps.sciget.org`, need `--allow-origin`.

Without HTTPS (`--insecure-http`), the server listens on loopback only (`127.0.0.1:8765`
by default; only `127.0.0.0/8`, `[::1]` and `localhost` are accepted). Reach it from
another computer through an SSH tunnel (`ssh -N -L 8765:127.0.0.1:8765 <user>@<server>`)
or a reverse proxy on the same computer that provides HTTPS, or use HTTPS directly. A
server inside a container cannot be reached through a published port without HTTPS; use
HTTPS instead.

Without HTTPS (`--insecure-http`), the server also checks the host name of every request
(including static pages at `/` and API routes, with or without `--strict-origins`) and
answers only for IP addresses (IPv4 and IPv6, any port), `localhost` and `.localhost`
names, this computer's configured host name (plus its first label and `.local`), the
host in `--listen`, and extra bare host names passed with `--allow-host`. Requests for
other host names are refused with HTTP 421. Pass `--allow-host <name>` when a reverse
proxy or similar service on the same computer forwards another DNS name in `Host`. A
reverse proxy on the same computer in front of a plain-HTTP server must either rewrite
`Host` to `127.0.0.1:<port>` (while enforcing its own host allowlist) or forward its
public host name with `--allow-host <name>` on `neurodesk-compute` (and
`--allow-origin https://<name>` when serving the bundled page behind HTTPS). Over HTTPS,
the certificate governs host names, so this host list is not applied.

## Connect a PACS

PACS access is opt-in. Start with synthetic data on loopback in per-pairing
mode. Use a private data directory and keep the configuration readable only
by the service account. The browser talks to the compute server. Only the
compute server needs the archive credentials.

1. Enable QIDO-RS and WADO-RS on the archive (STOW-RS is only needed to send
   results back). For Orthanc with the DICOMweb plugin, the default service
   root ends in `/dicom-web`. Inside the extracted server folder, create a
   private `pacs.json` file (mode `0600`, refusing to overwrite an existing
   file) with read-only archive access, then edit the URLs and credentials in
   an editor so secrets do not land in shell history.

   ```sh
   (umask 077 && set -C && cat > pacs.json <<'EOF'
   {
     "limits": {
       "ownerBytes": 536870912, "installationBytes": 1073741824,
       "maxInstances": 1024, "receiverSpoolBytes": 536870912,
       "retentionSeconds": 3600, "searchSeconds": 300, "maxSearchResults": 10
     },
     "audit": { "enabled": true, "retentionDays": 30, "includeProtectedIdentifiers": false },
     "cleanup": {
       "enabled": true, "duplicatePreventionSeconds": 3600,
       "allowProtectedDeliveryRecords": false
     },
     "nodes": [{
       "id": "lab", "profileRevision": "r1", "destinationIdentity": "lab-archive-1",
       "operations": ["search", "retrieve"],
       "adapter": {
         "type": "dicomweb",
         "qidoUrl": "http://127.0.0.1:8042/dicom-web",
         "wadoUrl": "http://127.0.0.1:8042/dicom-web",
         "stowUrl": "",
         "username": "REPLACE_ME", "password": "REPLACE_ME"
       }
     }]
   }
   EOF
   )
   ```

   The configuration loader requires the `stowUrl` key even when read-only, so
   leave it as `""`. Read-only access prevents storing results back to the
   archive, but the gateway still stores queries, patient metadata and retrieved
   images in the data directory while staged; protect the data directory as
   clinical storage even when read-only.

   For DIMSE, instead run a **dedicated, disposable Orthanc receiver**.
   The gateway purges unsolicited instances from it. Never point this adapter
   at an archive containing other data. Configure the remote archive as a
   modality named `hospital` in the receiver. For C-MOVE, configure the
   receiver's AE title, reachable host and DICOM port on the archive too.
   Allow the receiver to query and store. Keep `JobsHistorySize` large enough
   for concurrent jobs so receipts are available for polling. Set `SaveJobs`
   to false on the receiver. Replace just the adapter above with

   ```json
   {
     "type": "orthanc", "baseUrl": "http://127.0.0.1:8043",
     "username": "REPLACE_ME", "password": "REPLACE_ME",
     "modality": "hospital", "retrieveMethod": "c-move"
   }
   ```

   Use `c-get` only if both peers support it. The receiver needs authenticated
   REST access including deletion of queries, jobs and instances. Keep its
   REST port private. A timeout or crash can leave jobs on the receiver.

2. Start the server in an interactive terminal. By default `serve` listens over
   HTTPS on `0.0.0.0:8765`; pass `--listen 127.0.0.1:8765` (or another loopback
   port) for a same-machine test. Normal mode accepts the built-in Neurodesk
   origins, pages from this computer (loopback), the server's own page, and any
   `--allow-origin` origins. Strict mode (`--strict-origins`) accepts only the
   listed `--allow-origin` origins and the server's own page; use
   `--strict-origins` only when the webapp's origin is known and listed (do not
   use it with the installed desktop application, whose local page uses a
   changing port). This loopback smoke test uses a simulated compute runner;
   archive operations still reach the PACS.

   ```sh
   ./neurodesk-compute serve --runner simulate --listen 127.0.0.1:18765 \
     --insecure-http --data-dir ./lab-data --pacs-config ./pacs.json
   ```

   With PACS enabled, redirected output omits the pairing code (read it from
   `./lab-data/token` instead). Pair once from the **PACS archive** panel in
   the hosted Easy MP2RAGE or Brain extraction app (both apps are separate from
   the compute server archive). Enter `http://127.0.0.1:18765` as the server
   address on the same machine, then copy the non-secret **Owner ID** shown in
   the panel and pass it to the operator through an approved channel. The owner
   ID identifies that tab's pairing and gives no access by itself.

3. In a second terminal inside the extracted folder, grant that owner read-only
   access to studies matching the test patient ID. Replace the owner, operator
   identity and synthetic patient ID as appropriate.

   ```sh
   ./neurodesk-compute pacs grant --data-dir ./lab-data --pacs-config ./pacs.json \
     --owner OWNER_ID --principal lab-user --node lab --patient-id PAT001 \
     --operations search,retrieve
   ```

   `--patient-id` matches every study in the configured archive with that exact
   Patient ID, even from another issuer; use a Patient ID known to be unique in
   the archive or also pass `--study-uid STUDY_INSTANCE_UID`. Each `pacs grant`
   replaces the owner's entire grant for that node (it does not add to it), so
   always repeat every patient ID, study UID and modality that should stay
   allowed. Patient IDs and Study Instance UIDs are sensitive identifiers,
   including in shell history.

4. Click **Refresh permissions** in the PACS panel, search by the exact patient
   ID, choose one study, assign the series roles (Brain extraction: one 3D
   MR image; Easy MP2RAGE: UNI plus SA2RAGE or B1 map, with INV2 for masking),
   and load. The apps require classic single-frame MR with uncompressed
   little-endian pixels. For compressed source images, qualify a decoder at the
   archive or receiver and check that it actually returns uncompressed
   instances. Enhanced multiframe input is unsupported.

   Reloading the same tab keeps its pairing, owner ID and grant (`Connect`
   reconnects). Closing the tab clears the browser's credential so the tab
   loses local access, **but the server keeps the credential and grant**
   (pairing mode has no idle expiry, survives restarts, and an in-flight
   delivery can continue). Only a successful **Disconnect** revokes the
   credential on the server. To revoke a lost or closed tab (or withdraw an
   owner's grants), run:

   ```sh
   ./neurodesk-compute pacs revoke-owner --data-dir ./lab-data \
     --pacs-config ./pacs.json --owner OWNER_ID
   ```

### Optional: send results back to PACS

Review the [transfer protocol](../../docs/architecture/pacs-transfer-protocol.md)
and [destination qualification](../../docs/architecture/pacs-destination-qualification.md)
before enabling writes or changing a destination's identity or revision.

1. In `pacs.json`, set `"allowProtectedDeliveryRecords": true`, set
   `"stowUrl"` to the archive's DICOMweb STOW-RS URL, bump `"profileRevision"`
   to a new value (for example `"r2"`), keep `"destinationIdentity"` unchanged
   only for the same archive, and add `"store"`, `"outputFamilies"`,
   `"verification": ["query", "readBack"]`, `"acceptedSopClasses"` and
   `"acceptedTransferSyntaxes": ["1.2.840.10008.1.2.1", "1.2.840.10008.1.2"]`:
   - Easy MP2RAGE: `"outputFamilies": ["derivedMR"]`, SOP class
     `1.2.840.10008.5.1.4.1.1.4`.
   - Brain extraction: `"outputFamilies": ["seg", "sr"]`, SOP classes
     `1.2.840.10008.5.1.4.1.1.66.4` (SEG) and `1.2.840.10008.5.1.4.1.1.88.33`
     (Comprehensive SR, or `1.2.840.10008.5.1.4.1.1.88.22` for Enhanced SR).

   Existing owner grants stay attached to the owner and node across profile
   changes — review active grants before enabling `store`. The running server
   reloads `pacs.json` on `pacs grant` or an authenticated permission refresh;
   an invalid edit leaves the last valid configuration active.

   Changing `profileRevision` pauses in-flight deliveries for that node. Before
   resuming a paused delivery:
   - List transfers to find its `transferId`:
     ```sh
     ./neurodesk-compute pacs list-transfers --data-dir ./lab-data --pacs-config ./pacs.json
     ```
   - Reconcile any `unknown` slice outcomes first.
   - If the actual destination archive changed (`destinationIdentity` changed),
     do not resume — create a new export instead.
   - For a qualified profile revision change on the same archive, authorize and
     resume the paused delivery:
     ```sh
     ./neurodesk-compute pacs authorize-revision --data-dir ./lab-data \
       --pacs-config ./pacs.json --transfer-id TRANSFER_ID \
       --operator lab-admin --reviewed-destination lab-archive-1
     ```

2. Grant `store` and the matching output families (for example `derivedMR` for
   Easy MP2RAGE or `seg,sr` for Brain extraction). Because `pacs grant`
   replaces the owner's entire grant for that node, repeat every patient ID,
   study UID and modality restriction that should stay allowed (omit
   `--study-uid` only if the Patient ID is unique in the archive):

   ```sh
   ./neurodesk-compute pacs grant --data-dir ./lab-data --pacs-config ./pacs.json \
     --owner OWNER_ID --principal lab-user --node lab --patient-id PAT001 \
     --study-uid STUDY_INSTANCE_UID \
     --operations search,retrieve,store --output-families derivedMR
   ```

3. Select **Refresh permissions** in the PACS panel so the app enables its
   send controls (for example **Review & send to PACS**, or **Review & send
   SEG to PACS** / **Review & send SR to PACS**).

Use trusted HTTPS and explicit allowed origins for deployment. Protect the
data directory and receiver as clinical storage. After a storage error,
restore writable storage before retrying. Reconcile unknown receipts before
resending.

## GPU requirements

NeSVoR needs an NVIDIA GPU, a compatible driver, Docker and the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/).
`docker run --gpus all` must work. At startup the server checks each image
separately because their driver requirements can differ. It runs `nvidia-smi`
for NeSVoR and checks CUDA with PyTorch for Histology to MRI. Each check has
three possible outcomes.

- **The GPU works.** Jobs run on it.
- **Jobs cannot use one.** The host has no GPU, Docker refused access, or the
  image cannot use the GPU. NeSVoR
  jobs are refused at submission with a message that quotes the error; Spinal Cord
  Toolbox and Histology to MRI jobs run on the CPU. The next submission after ten
  seconds checks again, so you need not restart the server after a repair.
- **Not confirmed**, for example because the image is not present yet or the check took
  longer than 60 seconds (20 at a submission). Jobs are tried on the GPU. If Docker then
  refuses it, NeSVoR jobs fail with the same message and Histology to MRI jobs start
  again on the CPU.

Histology to MRI uses an NVIDIA GPU of the Turing generation (2018) or newer
with Linux driver 525.60.13 or newer (tested with 535; Blackwell cards such as
the RTX 50 series need 570.26 or newer, and individual models may need a newer
driver); otherwise it runs on the CPU, much more slowly. In CDI mode the NVIDIA Container Toolkit can expose a GPU to
`nvidia-smi` even when PyTorch cannot use it, and older GPUs (before Turing)
also pass `nvidia-smi` and `torch.cuda.is_available()` without compiled CUDA
kernels in the image. The server checks `torch.cuda.is_available()` and runs a
tiny GPU calculation in the pinned image; if CUDA is unavailable or has no
kernel image for the GPU, Histology to MRI runs on the CPU. Check the driver
version with `nvidia-smi` on the host and run
`neurodesk-compute doctor --runner docker` after updating the driver.

With `--cpu` NeSVoR runs on the CPU. A job with the default settings takes an estimated
day or longer. This is calculated from measured training steps, not from a complete
job: on 24 cores (two Xeon E5-2650 v4) a step took 4.3 s at batch size 1024, and the
default is 6000 steps at batch size 4096. Training time grows with
iterations × batch size, not with the number of voxels. Sampling the volume comes on
top, and the progress bar stands still at 92 % meanwhile: a job with one 3 mm stack and
100 iterations on 8 CPUs trained for 39 s and then sampled for 340 s. The server starts
NeSVoR as `python3 -c …` instead of `nesvor`, which keeps its progress lines. With
`--runner native`, `python3` on `PATH` must therefore be the one that has NeSVoR:
activate its virtual environment before you start the server. `doctor` checks this.

`--cpu` does not change jobs on a Slurm cluster, which get the GPUs of their profile.

NeSVoR on the CPU, macOS, Windows, native and Apptainer paths
are development options, not validated scientific release targets. Production
runners require `--parallel 1` until GPU allocation is implemented.

## Runners

`--runner` selects `docker` (default when `docker info` works), `apptainer`,
`native` (a `nesvor` on `PATH`), `simulate`, or `slurm` for project tools on a
cluster ([HPC](#hpc-single-owner-mode-and-slurm)). With `--runner apptainer`,
check for a bundled `squashfuse_ll` or install `squashfuse` system-wide so
Apptainer mounts the `.simg` directly. Without a helper,
Apptainer unpacks the whole image into `APPTAINER_TMPDIR` (default `/tmp`)
on every start. The server estimates four times the image size for staging and
extraction. If you have measured the peak space needed for this image, you can
set `NEURODESK_APPTAINER_UNPACK_BYTES` to a positive whole number of bytes,
including the staging copy and a safety margin. Recheck this value when changing
images. It applies only when the image is unpacked. Each local server runs one
job at a time. Allow space for all concurrent extractions if servers share a disk.

For the space check, the server runs Apptainer with its normal log level even
if the shell requests quiet or debug output. If the runtime omits its conversion
notice, the early estimate cannot run. An extraction error that reports a full
disk still gives advice about scratch space.
On a setuid Apptainer installation where `squashfuse` is only on your `PATH`, set
`APPTAINER_USERNS=1` before starting the server. The simulated runner replaces the
tool by a placeholder that averages the uploaded stacks; every response and the
UI mark such results as simulated. It is what the tests and
`make run-simulated` use.

Containers run with `--rm`, `--network none`, the job directory mounted at
`/job`, and the GPU; NeSVoR GPU jobs also mount a CUDA code cache at
`/cuda-cache`. Job ids are 128-bit random; `GET /api/v1/jobs` lists only
the authenticated client's jobs. Status, events, outputs, cancellation and deletion
enforce the same owner. Credentials are accepted only in Authorization headers.

NeSVoR downloads missing SVoRT and segmentation weights into its package checkpoint
directory. The complete required model cache must already be inside the image
before processing with `--network none`. Pulling the image alone has not been
verified to supply every checkpoint. A successful simulated run does not establish
this; validate the real pinned image offline before deployment.

## Data retention and privacy

Inputs and outputs exist only in `<data-dir>/jobs/<id>/` on the compute host.
For NeSVoR GPU jobs (Docker and Apptainer), `<data-dir>/cuda-cache/` is meant
for the GPU code that the NVIDIA driver compiles (up to 512 MiB per image;
NVIDIA's server default is 1 GiB) so NeSVoR starts faster after the first job.
Job retention and startup recovery leave it alone. If the server cannot create
or write to the folder — or something unexpected such as a link or a `.dirty`
folder blocks it — the job runs without the cache and the server logs why.
Delete `<data-dir>/cuda-cache/` (or old image folders inside it) while the
server is stopped to free space, repair a blocked cache, or recover if NeSVoR
jobs fail again and again at the start; the next GPU job recreates it.
Successful submission writes synchronized input files and an atomic job record
before acknowledgment. `Idempotency-Key` identifies an immutable submission within
one client identity. Retrying the same key returns its existing receipt while that
record is retained. A SHA-256 fingerprint covers the JSON specification and each
file part; changed settings or bytes with a reused key return 409. Retries upload
the inputs again for this comparison. Use a new key for a changed examination or deliberate rerun.
Unfinished upload directories are removed after an interrupted request or at startup.

`POST /jobs/{id}/cancel` requests cancellation. A running job remains `cancelling`
until its process exits; `DELETE /jobs/{id}` accepts only terminal jobs. A job can
also be cancelled while Docker is still downloading its image. After a cancellation
or a lost Docker connection, the server waits up to 20 seconds for Docker to
confirm the container is gone. Without confirmation the job stays unfinished. The server stops
accepting and starting jobs. Restore Docker and restart the server with the same
data directory. It checks for the surviving container and removes it before
accepting work again. If a cancellation races container creation, the server
keeps a short list of exact job container names and checks again after restart.

To inspect a job, set `id` to the job ID and run
`docker inspect --format '{{.Id}} {{.State.Status}} {{json .Mounts}}' "neurodesk-compute-$id"`.
Check that the source mounted at `/job` matches the job directory under this
server's data directory. Other servers can use the same Docker daemon and name
prefix.

If an image download runs out of space, check the filesystem that holds
Docker's images. If the server reports `storage-failed`, check the filesystem
that holds its data directory. A full disk can prevent the final job record
from being saved. Free space before restarting. Recovery may report that job
as interrupted.

A finished job's directory, with its inputs and results, is removed on DELETE or one
hour after the job ends. Change that time with `--retain`, for example
`--retain 24h` (`30m` and `7d` also work). Download results before then. Projects and
their jobs are kept until you delete them ([HPC](#hpc-single-owner-mode-and-slurm)).
Shutdown stops active jobs and preserves records and results. Restart recovers
results and marks interrupted work failed after stopping surviving named Docker
containers. It never silently replays scientific work. Interrupted native/Apptainer
runs require operator cleanup; startup fails closed rather than guessing which
host process to kill. One server can own a data directory at a time.

The Linux data directory has mode 0700; session and job records use mode 0600.
Atomic replacement synchronizes the record and its containing directory. Deletion
writes a tombstone first, so a crash cannot restore a deleted job. Retention resumes
on startup. Nothing is sent to Neurodesk or any third party; the server writes no
analytics. Model acquisition must be completed separately before offline operation.

## Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--listen ADDR` | `0.0.0.0:8765` (`127.0.0.1:8765` with `--insecure-http`) | Socket address to bind. With `--insecure-http` or `--runner slurm`, only loopback addresses (`127.0.0.0/8`, `[::1]`, `localhost`) are accepted. |
| `--token T` / `NEURODESK_COMPUTE_TOKEN` | generated | Installation pairing code. |
| `--data-dir DIR` | platform data dir, `neurodesk-compute` | Jobs, token, TLS files, apptainer image, CUDA cache. |
| `--runner R` | auto (docker, apptainer, native) | `docker`, `apptainer`, `native`, `simulate` or `slurm`. |
| `--image REF` | pinned digest / `<data-dir>/nesvor_0.5.0_20260722.simg` | Docker image or `.simg` path. |
| `--cpu` | off | No GPU for any tool; does not change Slurm jobs. NeSVoR runs with `--device -1`. |
| `--parallel N` | 1 | Must be 1 for production runners; larger values are simulator-only. |
| `--retain DUR` | `1h` | Delete finished jobs after this, except project jobs. |
| `--allow-origin O` | — | Extra CORS origin (repeatable). |
| `--allow-host NAME` | — | Extra bare host name accepted without HTTPS, e.g. from a reverse proxy on the same computer (repeatable; no scheme, port or path). |
| `--strict-origins` | off | Admit only explicit `--allow-origin` entries and the server's own origin. |
| `--tls-cert PEM --tls-key PEM` | self-signed | Site certificate. |
| `--insecure-http` | off | Plain HTTP on loopback only (defaults `--listen` to `127.0.0.1:8765`); checks request host names against IP addresses, `localhost`, configured host name, `--listen`, and `--allow-host`. |
| `--www DIR` | `www` beside the executable | Static files served at `/`. |
| `--max-upload-bytes N` | 4 GiB | Request body limit. |
| `--max-files N` | 40 | File parts per job. |
| `--single-owner` | off | Every pairing maps to one owner; enables projects and data roots. Refuses `--token`. |
| `--data-root ID=PATH` | — | Read-only data root (repeatable; single-owner mode). |
| `--max-download-bytes N` | 2 GiB | Project outputs above this are listed with `download: false`. |
| `--slurm-config FILE` | — | Slurm runner configuration (JSON); its profiles also apply to the simulator. |

`--runner slurm` requires `--single-owner`, `--slurm-config` and a loopback
`--listen`. `--parallel` then caps the jobs handed to Slurm; the production
`--parallel 1` rule does not apply to it.

Subcommands: `serve` (default), [`doctor`](#doctor), `pull` (all accept the same flags),
`unlock --data-dir DIR` and `check-slurm --slurm-config FILE --profile NAME
[--data-root ID=PATH] [--data-dir DIR] [--timeout 1h]`, `fetch-example NAME
--dest DIR`, `fetch-image NAME --dest DIR` and `cryo-em` (see "Quick start").

## HPC: single-owner mode and Slurm

For cryo-EM ([ADR-0004](../../docs/adr/0004-hpc-batch-compute-for-cryo-em.md)),
one user runs the server as themselves on a cluster's submit host. Jobs run
as Slurm batch jobs in an Apptainer image; data stays on the cluster and only
the result files the browser asks for leave it.

- **Single owner.** `--single-owner` maps every pairing to one owner, so a
  browser that pairs again next day sees the same projects. Each credential is
  revoked after 14 days without use, and `DELETE /api/v1/session` revokes only
  the calling credential. The pairing code is read from `<data-dir>/token`,
  which must have mode 0600, or from `NEURODESK_COMPUTE_TOKEN`; `--token` is
  refused because other users of a login node can read process arguments.
- **Data roots.** `--data-root facility=/scratch/cryoem/incoming` names a
  read-only directory. Clients list it and select files in it by relative
  path and pattern; the API never shows host paths. Jobs see it at
  `/data/facility`. STAR files store that path, so renaming or removing a root,
  or a site purge of scratch storage, breaks existing projects.
- **Projects.** Each project is a RELION project directory,
  `<data-dir>/projects/<id>/`, mounted read-write at `/project` in its jobs.
  Projects and their jobs are never removed by `--retain`; delete them through
  the API, newest job first.
- **Slurm.** `--runner slurm --slurm-config slurm.json` submits each job with
  `sbatch` as `nd-<job id>` with `--no-requeue`. The batch script
  (`<Type>/jobNNN/job.sbatch`) starts the configured `apptainer` through
  `env -i`, keeping only `PATH`, `HOME`, `USER`, `LANG` and
  `CUDA_VISIBLE_DEVICES`. It sets `APPTAINER_TMPDIR` to the same private directory
  as `--workdir` and runs `exec --containall --no-mount hostfs,bind-paths`.
  It ignores inherited `APPTAINER_*` and `SINGULARITY_*` settings, including
  bind overrides and `APPTAINER_USERNS`. On setuid Apptainer installations that
  refuse kernel SquashFS mounts (`in setuid mode, try --userns`), set
  `"userns": true` at the top level of `slurm.json` to pass `--userns` to
  `apptainer exec` while keeping `env -i` isolation; Apptainer then mounts the
  SIF directly when `squashfuse_ll` or `squashfuse` is in its `libexec`
  directory, a system bin directory, or on the job's `PATH` (otherwise it
  unpacks the SIF into scratch). The container sees the project, the
  data roots, the image and, for GPU profiles, the GPU driver (`--nv`).
  `run.out` and `run.err` in the job directory are the job's log. Jobs outlive
  the server: stopping it leaves them to Slurm, and the next start re-attaches
  them and re-reads their logs.

`slurm.json`:

```json
{
  "apptainer": "/usr/bin/apptainer",
  "image": { "path": "/shared/images/relion/relion_5.1.1.sif" },
  "scratch": "$TMPDIR",
  "profiles": {
    "cpu": { "partition": "cpu", "cpus": 16, "gpus": 0, "memory": "64G", "time": "12:00:00" },
    "gpu-4": { "partition": "gpu", "account": "lab", "cpus": 24, "gpus": 4, "memory": "128G", "time": "24:00:00" }
  },
  "defaults": {
    "import": "cpu", "motioncorr": "cpu", "ctffind": "cpu", "autopick": "cpu", "extract": "cpu",
    "class2d": "gpu-4", "select": "cpu", "initialmodel": "gpu-4", "refine3d": "gpu-4",
    "maskcreate": "cpu", "postprocess": "cpu"
  }
}
```

Every `relion` command needs a default profile when there is more than one
profile; the server refuses to start otherwise, because the app's "Server
default" names none. `scratch` is `$NAME`, `${NAME}` or an absolute path on the
compute node. Each job creates a private `<scratch>/nd-<job id>.XXXXXX`
directory (mode 0700) and attempts to remove it on exit. Prefer scratch
that Slurm cleans up after each job. A hard kill of the batch shell bypasses
its cleanup trap.

When Apptainer cannot mount the SIF directly, it may unpack the whole image
on each launch. Budget roughly four times the SIF size in scratch per
concurrent job for extraction, in addition to the tool's working files.
Actual requirements depend on the image and site configuration.

A profile may set `gres` (for
example `"gpu:a100:4"`) in place of the default `gpu:<gpus>`. The data
directory, data roots, image and `apptainer` paths may contain only letters,
digits and `/ . _ + - @ ~ =`, because they are written into `#SBATCH` lines and
`--bind` arguments.

At startup the server runs `sbatch`, `squeue`, `sacct`, `scontrol` and
`scancel --version`, checks that accounting answers, asks `sbatch --test-only`
to accept every profile, and checks the image's SHA-256 (once per path, size
and modification time; the result is cached in the data directory). Sites
without Slurm accounting are not supported.

### The `relion` tool

The cryo-EM app's jobs are RELION 5.1.1 commands (`import`, `motioncorr`,
`ctffind`, `autopick`, `extract`, `class2d`, `select`, `initialmodel`,
`refine3d`, `maskcreate`, `postprocess`), one RELION job per compute job, in a
project. The tool is offered only in single-owner mode on the `slurm` or
`simulate` runner. Its options, defaults, ranges and command lines are not
written in Rust: `src/tools/relion` embeds
[`packages/cryo-em/src/commands.json`](../../packages/cryo-em/src/commands.json)
at build time and interprets it exactly as `packages/cryo-em/src/spec.js` does
for the app and the Node reference server. The tests hold it to the package's
fixtures: `test/fixtures/argv-cases.json` (the command lines, byte for byte,
which equal what RELION's GUI writes to `note.txt`) and
`test/fixtures/validation-cases.json` (the same accept and refuse decisions
with the same messages, and RELION's number formatting). After changing the
package, regenerate its fixtures (`pnpm --filter @neurodesk/cryo-em fixture`)
and run `make test`.

- Each step runs in `/project`; the main program runs under
  `mpirun --bind-to none -np <ranks>` when its launch rule gives more than one
  rank. Every profile a command defaults to must be able to run it: a profile
  with fewer CPUs than `refine3d` needs MPI ranks (3, or `gpus + 1` rounded up
  to odd) is refused at startup and in specs. With the simulator, the built-in
  `local` profile has the host's CPU count, so a host with fewer than 3 CPUs
  refuses to start in single-owner mode.
- `info.tools[].image` reports
  `vnmd/relion_5.1.1@sha256:14c760762a640c7dca9033cc261d80428ceee74239e9e60eb2a5080962c1c3a0`
  (`tools::relion::IMAGE`, tag `20261107`). The Slurm runner always runs the
  SIF from `--slurm-config`; `fetch-image relion` downloads the one built from
  that image.
- Inputs are earlier jobs' outputs (project-relative paths), uploaded MRC parts
  (`gain`, `mask`, stored in the job directory), or files in data roots:
  `{ root, path, pattern }` for movies and `{ root, path }` for one file, such
  as a gain reference.
- Progress comes from RELION's own lines: the preprocessing progress bar, VDAM
  iterations and auto-refine iterations.

With `--runner simulate`, `relion` runs no RELION program. It logs the command
lines it would run, checks that every file the inputs reference exists
(following STAR files from job to job, into data roots, and image indices into
MRC stacks), replays RELION-format log lines and writes each command's outputs
as small valid STAR and MRC files, then `run.out`, `run.err` and
`RELION_JOB_EXIT_SUCCESS` or `RELION_JOB_EXIT_FAILURE`. A job whose inputs
reference a missing file fails with `tool-failed` naming the referring file.
The files follow "The simulated `relion` tool" in the protocol: the same
names, data blocks, columns and MRC sizes as the Node reference server
(`test-utils/relion-simulator.mjs`), not the same bytes.

### The RELION image

```sh
neurodesk-compute fetch-image relion --dest /shared/images
```

downloads the RELION 5.1.1 Apptainer image to
`/shared/images/relion/relion_5.1.1.sif`, from the Hugging Face dataset at a
pinned commit, resuming and checking it like the example data below. Put it
where every compute node can read it. With that image, `slurm.json` can leave
`image.sha256` out: the server checks the file against the SHA-256 pinned in
`src/examples.rs`. An image you build yourself needs its own `image.sha256`.

### Example data

```sh
neurodesk-compute fetch-example relion-tutorial --dest /scratch/you/examples
```

downloads the 24 movies and the gain reference of RELION's single-particle
tutorial (EMPIAR-10204 subset, CC0, 3.2 GB) from the Hugging Face dataset
`neurodeskorg/webapps` at a pinned commit into
`/scratch/you/examples/relion-tutorial/`. Each file's SHA-256 is pinned in
`src/examples.rs`; a file is written as `<name>.part` and renamed only once it
matches. Rerunning skips verified files and resumes partial ones. The command
prints the flag to add to `serve`, `--data-root examples=/scratch/you/examples`,
and what to import (root `examples`, path `relion-tutorial/Movies`, pattern
`*.tiff`). It honours `HTTPS_PROXY` and verifies TLS against the bundled
Mozilla roots.

### Quick start

Run as yourself on a host that permits both the server and Slurm submissions.
If you want to keep the session in tmux, start it **on its own** and wait for
the new shell prompt.

```sh
tmux new -s cryo-em
```

From the extracted server folder on shared scratch, check that
`apptainer --version` works. If your site provides a module, load it in
this shell (for example, `module load apptainer`). On **UQ Bunya**, follow
the Bunya setup in [Cryo-EM → Standalone](https://microscopyapps.sciget.org/cryo-em/)
before the first start. It supplies the GPU QoS and GPU type in `slurm.json`.

On other clusters you can add `--account NAME`, `--cpu-partition NAME` or
`--gpu-partition NAME` when creating `slurm.json`. Omit those flags once
the file exists; if a profile is refused or you want different partitions or
resources, edit `<data-dir>/slurm.json` and rerun without them, or rename
`<data-dir>/slurm.json` as a backup and rerun (with the flags you want) to
write a new one.

```sh
./neurodesk-compute cryo-em --data-dir ../data
```

Keep the terminal open. Every compute node needs read and write access to
`../data`. The server uses the platform data directory if you omit
`--data-dir`. On first start the server

1. writes `slurm.json` once, from `sinfo -h -o "%P %G"`,
   `scontrol show node -o` (allocatable CPUs and `RealMemory - MemSpecLimit`
   of the largest usable node, ignoring down, drained, failing, unresponsive,
   maintenance and rebooting nodes and keeping busy, cloud, powered-down and
   planned ones), `scontrol show partition -o` (`MaxMemPerNode`,
   `MaxCPUsPerNode`), and `apptainer` on `PATH`: a `cpu` profile (up to 8 CPUs,
   32G, 12 h) on the default partition without GPUs (or the default partition
   when every partition reports GPUs) and a `gpu` profile (1 GPU, up to 8 CPUs,
   64G, 24 h) on the first partition with a `gpu` GRES, lowering the defaults
   only when Slurm clearly reports less, with `"userns": true` when started
   with `APPTAINER_USERNS=1`, and every RELION command's default
   (`src/runner/slurm/quickstart.rs`). Later starts keep the file, so edit it to
   change partitions or resources, or rename it as a backup to write a new one;
2. fetches the RELION image into `images/` when the file `slurm.json` names is
   missing, and the tutorial into `examples/` (about 17 GB combined);
3. runs `check-slurm` on both profiles whenever `slurm.json` differs from the
   copy saved after the last passing check (`slurm-check.json`), unless
   `--skip-check`;
4. serves single-owner Slurm on `127.0.0.1:<--port, default 8765>` over HTTP
   with the built app, data root `examples` and any `--data-root`, and prints
   the SSH tunnel command for its host and the pairing code. To open the hosted
   page `https://microscopyapps.sciget.org/cryo-em/` through the SSH tunnel
   instead of `http://localhost:8765/cryo-em/`, add
   `--allow-origin https://microscopyapps.sciget.org` to `cryo-em` (or `serve`)
   and connect to `http://localhost:8765`.

On [Bunya](https://github.com/UQ-RCC/hpc-docs/blob/main/guides/Bunya-User-Guide.md#using-software-containers-on-bunya),
`salloc` alone leaves your shell on a login node where Apptainer is absent.
For an existing allocation, start a compute shell with
`srun --export=PATH,TERM,HOME,LANG --pty /bin/bash -l`.
For the interactive app, run the server in MATE Terminal on an
[onBunya desktop](https://github.com/UQ-RCC/hpc-docs/blob/main/guides/OnDemand-Guide.md)
and open `http://localhost:8765/cryo-em/` in Firefox on that same desktop.
This uses the server's loopback address directly. Skip the SSH tunnel.

### Deployment

1. Pick a named submit host where long-running user processes are allowed (a
   login alias often covers several hosts, and some sites stop user processes
   on login nodes). Run the server there as yourself, never as root or a shared
   account, and keep it alive with `tmux` or a user systemd unit.
2. Check each profile's compute nodes once before use:

   ```sh
   neurodesk-compute check-slurm --slurm-config slurm.json --profile gpu-4 \
     --data-root facility=/scratch/cryoem/incoming --data-dir ~/neurodesk-compute
   ```

   The probe job runs through the same batch script. It reports whether the
   node runs the image, reads every data root, writes the projects directory
   and `/tmp`, sees the allocated GPUs, and keeps out a canary directory named
   by `APPTAINER_BIND`, `APPTAINER_MOUNT` and `SINGULARITY_BIND` as well as the
   server's data directory. Both `check-slurm` and the `cryo-em` quick start warn
   when Apptainer logs that it has started unpacking a temporary sandbox.
   This warning does not fail the probe or guarantee space for concurrent
   jobs. A failed probe keeps its logs, prints their location, suggests
   setting `"userns": true` in `slurm.json` if setuid Apptainer refused to
   mount the SIF, and suggests where to check space if the node reports a full
   disk.
3. Start the server on loopback with the built app:

   ```sh
   neurodesk-compute serve --single-owner --runner slurm --slurm-config slurm.json \
     --data-root facility=/scratch/cryoem/incoming --data-dir ~/neurodesk-compute \
     --listen 127.0.0.1:8765 --insecure-http --www ./www
   ```

   Other users of the host can reach a loopback port, so every API call needs a
   credential and the pairing code file is private. Two users on one host need
   different ports.
4. From your computer, open an SSH tunnel to that named host and port, then
   open `http://localhost:8765/cryo-em/` and pair with the code from
   `<data-dir>/token`:

   ```sh
   ssh -N -L 8765:127.0.0.1:8765 you@login2.cluster.example
   ```

   The page and the API share one origin, and `localhost` is a secure context.
   Use a tunnel only where permitted. A browser running on the server host
   can open the loopback URL directly. To use the hosted page
   `https://microscopyapps.sciget.org/cryo-em/` through the tunnel instead,
   start the server with `--allow-origin https://microscopyapps.sciget.org`
   and enter `http://localhost:8765` in the compute server panel. Web gateway
   proxies do not provide this connection.

### One server per data directory

Besides the `flock` on `server.lock`, which some Lustre and NFS mounts do not
honour across hosts, a Slurm-mode server creates `<data-dir>/instance.lock`
exclusively, naming its host, process id and start time. A clean shutdown
removes it. If the lock is left behind (a crash, a killed process or a lost
host), the server refuses to start and names the holder. Confirm that server
is stopped, then run `neurodesk-compute unlock --data-dir DIR`; it refuses
while a server still holds the `flock`. There is no automatic takeover.

## Development

```sh
make build            # release build
make test             # cargo test (unit + integration; simulate runner, fake Slurm commands)
make lint fmt         # clippy -D warnings, fmt --check
make conformance      # the Node protocol suites against this server (needs node and curl)
# On Linux after cargo build, check doctor timeouts with an accelerated clock
bash scripts/doctor-apptainer-timeout.sh /path/to/libfaketime.so.1
make run-simulated    # serve --runner simulate --insecure-http --listen 127.0.0.1:8765 --token dev
```

`make conformance` builds the server and runs `scripts/conformance.sh`: it
starts a per-pairing simulate server and a single-owner simulate server with a
temporary data root (`facility`) and `--max-download-bytes 65536`, then runs
`test/remote-compute-protocol.test.mjs` against the first and
`test/remote-compute-hpc.test.mjs` against both. The same suites run against
the Node reference server by default, so both implementations answer to one
test. CI runs it in `compute-server-native.yml`.

Protocol: [remote-compute-protocol.md](../../docs/architecture/remote-compute-protocol.md).


## Native SCT analysis

With `--runner docker`, the server also advertises the CPU-only `sct` tool.
It runs `sct_process_segmentation` and `sct_analyze_lesion` in
`vnmd/spinalcordtoolbox_7.3.3@sha256:974f6019415df81465ac03102d27b8a23945155b96a45e7b5f525a3d0d55ab83`.
This image reports SCT 7.3. Pull that exact image on the compute host before
analysis. The server starts it with `--pull=never`, so a missing image fails
the job with Docker's "No such image" error instead of downloading it mid-job. `neurodesk-compute pull` and `--image` retain their NeSVoR meaning;
an image override never replaces SCT's pinned runtime. SCT needs no CUDA/GPU.

The SCT webapp sends role-named NIfTI masks only when the user runs analysis.
The server passes their bytes unchanged and returns native CSV for morphometry,
or XLSX, pickle and labeled NIfTI for lesion analysis. See the
[protocol](../../docs/architecture/remote-compute-protocol.md#job-specification-sct)
for supported flags and output names. Existing pairing, ownership, cancellation
and retention rules apply. Native and Apptainer runners do not advertise SCT
because their scientific dependencies cannot be verified against the image pin.
Simulation returns explicit placeholders and proves transport only.

## histo2mri section registration

With `--runner docker`, the server also advertises the `histo2mri` tool: one
histology section registered to its MRI by `histo2mri register` in
`vnmd/histo2mri_0.2.0@sha256:834dbe6617a60b7789bd520f57f02863a54e09f4c1cb67e2c7e22c1294aaecfd`
(histo2mri 0.2.0 with cleanslide 0.2.0, amd64; tag `20261228`). Pull that
exact image on the compute host first (`docker pull` with the reference above);
the server starts it with `--pull=never`. An `--image` override never replaces
it.

GPU use is optional. Without `--cpu` the server passes `--gpus all` and histo2mri uses
CUDA, unless a check confirmed that this image cannot use a GPU. If Docker refuses the
GPU only when a job starts, the job starts again on the CPU. On the CPU the tool is much
slower; its jobs are still accepted. Full-resolution sections can need tens of GB of
memory.

The client uploads the MRI and brain mask (NIfTI), the histology (TIFF or
BigTIFF) and, unless it asks for `cleanslide`, the tissue mask (TIFF). Pixel
size, cutting plane, rotation and flip are required options; the server never
defaults them. It returns the version-5 `transform_grid.npz`, QC figures when
histo2mri writes them, and `log.txt`. With the `preprocessMri` option (histo2mri
0.2.0 or later in the image) the client sends the raw T1w without a brain mask;
histo2mri prepares it first (N4, SynthSeg 2.0 brain mask, crop) and the server
also returns the prepared T1w, its brain mask and sidecar, to which the grid
refers. The `preprocess-mri` command does only that preparation. See the
[protocol](../../docs/architecture/remote-compute-protocol.md#job-specification-histo2mri)
for options, output names and progress. Native and Apptainer runners do not
advertise histo2mri. Simulation returns a synthetic grid that matches the
uploaded MRI and proves transport only.
