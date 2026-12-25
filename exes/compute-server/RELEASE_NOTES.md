Linux x86-64 compute server with the production NeSVoR and Cryo-EM web pages, plus the `nesvor`, `sct` (Spinal Cord Toolbox), `histo2mri` (`register`, `preprocess-mri`), and `relion` (Slurm) tools.

The archive does not bundle Docker, NVIDIA drivers, the NVIDIA Container Toolkit, scientific containers, or model weights. See `INSTALL.md`, `README.md`, and `runtime.json` inside the archive.

> **Update the app or the installed desktop suite before the server.** Older NeSVoR apps ask for `result.json`, which this server no longer produces, and show an error after a job finishes. The hosted websites (such as `https://webapps.neurodesk.org/nesvor/`) and the NeSVoR page bundled in this archive (`/nesvor/`) are already up to date. If you use the installed Neurodesk Webapps desktop suite, update to a suite release newer than `0.49.20261225` first, or use the hosted website or the server's `/nesvor/` page in the meantime.

## Tool requirements and setup

- **NeSVoR (`nesvor`):** Normally requires an NVIDIA GPU, a compatible driver, Docker, and the NVIDIA Container Toolkit. Without a GPU, start the server with `--cpu` to run on the processor instead (slowly: an estimated day or longer per job with the default settings). Pass `--cpu` to `doctor` as well when checking a CPU-only setup.
- **Histology to MRI (`histo2mri`):** Requires Docker. Uses an NVIDIA GPU when driver 580 or newer (CUDA 13) and the NVIDIA Container Toolkit are available; otherwise runs on the CPU, much more slowly. Start with `--allow-origin https://microscopyapps.sciget.org` when connecting from Microscopy Webapps.
- **Spinal Cord Toolbox (`sct`):** Requires Docker. Runs on the CPU; no GPU is needed.
- **Cryo-EM (`relion`):** On a Slurm cluster with Apptainer, run `./neurodesk-compute cryo-em` on a named submit host. It writes `slurm.json` from `sinfo`, downloads the pinned RELION image and tutorial, checks the compute nodes, and prints the SSH tunnel command and pairing code. The webapp's Standalone dialog lists the steps.

**Pull container images before running `doctor`:** Pull the pinned image for each tool you want first (`./neurodesk-compute pull --runner docker` pulls NeSVoR only; pull `sct` and `histo2mri` with the `docker pull` commands in `INSTALL.md` or `README.md`), then run `./neurodesk-compute doctor` (with `--cpu` if you will start the server with `--cpu`). If you run `doctor` before pulling an image, it reports that tool as not ready with the `docker pull` command to fix it, cannot test GPU passthrough inside a missing image, and exits with 1 until at least one tool is ready.

## Changes

### 0.4.20261225

- **NeSVoR reconstructions on GPU finish instead of failing at the end:** Stopped passing `--output-json` (which crashed NeSVoR 0.5.0 after writing the volume; the full command line is in `log.txt`) and capped final volume sampling batches (`--inference-batch-size` at most 8192) so default-settings runs stay within GPU memory.
- **Bundled HTTPS page, CPU-only NeSVoR, and `doctor` work on a first run:** Fixed HTTP/2 403 errors on the server's own HTTPS page, fixed `--cpu` NeSVoR completion and live progress reporting (including runs longer than 24 hours), and updated `doctor` to report per-tool readiness, exact fix commands, and start-up flag errors.
- **Per-tool GPU checks:** Docker GPU passthrough is now verified per image. Histology to MRI detects drivers older than 580 and falls back to CPU instead of claiming to use the GPU, and `doctor`, `/info`, and job logs report GPU availability per tool.
- **Clean cancellation and clearer errors:** Cancelling a Docker job while its image is still downloading no longer locks up the server; cancelling an Apptainer job cleanly unmounts the image without leaving `squashfuse_ll` behind; `doctor` tests that Apptainer can start containers; failed jobs include the last error line from the tool log; and refused uploads over plain HTTP now deliver the server's error message to browsers such as Firefox.
- **Cryo-EM bundled page and RELION input checks:** Updated the bundled Cryo-EM page (2D class picker, final map defaults, staged micrographs) and server-side RELION validation to reject mismatched map or micrograph files before submission.
- **Pairing and security:** `neurodesk-compute pacs rotate-pairing-code` now takes effect on a running server without a restart, and failed pairing attempts are rate-limited (20 per minute) alongside stricter PACS and HTTP input bounds.
