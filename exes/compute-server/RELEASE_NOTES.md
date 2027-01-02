Linux x86-64 compute server with the production NeSVoR and Cryo-EM web pages, plus the `nesvor`, `sct` (Spinal Cord Toolbox), `histo2mri` (`register`, `preprocess-mri`), and `relion` (Slurm) tools.

The archive does not bundle Docker, NVIDIA drivers, the NVIDIA Container Toolkit, scientific containers, or model weights. See `INSTALL.md`, `README.md`, and `runtime.json` inside the archive.

> **If you use NeSVoR: update the app or the installed desktop suite before the server.** Older NeSVoR apps ask for `result.json`, which this server no longer produces, and show an error after a job finishes. The hosted websites (such as `https://webapps.neurodesk.org/nesvor/`) and the NeSVoR page bundled in this archive (`/nesvor/`) are already up to date. If you use the installed Neurodesk Webapps desktop suite, update to `0.49.20261226` or newer first, or use the hosted website or the server's `/nesvor/` page in the meantime.

> **If you use `--insecure-http` and update from `0.4.20261225` or older:** without HTTPS, the server now works only on its own computer. Before updating, remove a `--listen` setting that names a network address, or change it to `127.0.0.1:8765`; otherwise the server does not start. To connect from another computer, remove `--insecure-http` to use HTTPS (the server makes its own certificate), or run `ssh -N -L 8765:127.0.0.1:8765 <user>@<server>` on your computer and connect to `http://localhost:8765`. A published container port needs HTTPS. If the server itself already uses HTTPS, or you use the Cryo-EM tunnel, nothing changes. For a reverse proxy on the same computer, see `--allow-host` and `--allow-origin` in `README.md`.

> **If you use PACS and update from a version before `0.6.20261227`:** update the app or the installed desktop suite before the server. Older apps may not show all details of a transfer or whether its delivery was verified. The hosted websites are already up to date; the installed desktop suite needs `0.49.20261228` or newer. Use the hosted website until you have it.

## Updating

Let running local jobs finish and save their results, then stop the old server; Slurm jobs keep running on the cluster and should re-attach when the new server starts with the same data folder. Unpack the new archive with its web pages and use your existing data folder. For Docker, Apptainer or native installations, run `./neurodesk-compute doctor` with your usual server settings, then start the server. For Cryo-EM, run `cryo-em` again with the same data folder, but without `--account`, `--cpu-partition` and `--gpu-partition`: they are already saved in `slurm.json`, and the command refuses them once that file exists. If you need to go back to `0.7.20261228`, first restore your old `slurm.json` or remove `"userns"` from it (older servers refuse unknown fields), and keep the previous Histology to MRI image until you are sure you will not roll back.

## Tool requirements and setup

- **NeSVoR (`nesvor`):** Usually runs with Docker, an NVIDIA GPU, a compatible driver, and the NVIDIA Container Toolkit (Apptainer and a native installation are also supported). Without a GPU, start the server with `--cpu` to run on the processor instead (slowly: an estimated day or longer per job with the default settings). Pass `--cpu` to `doctor` as well when checking a CPU-only setup.
- **Histology to MRI (`histo2mri`):** Requires Docker. Uses an NVIDIA GPU of the Turing generation (2018) or newer with Linux driver 525.60.13 or newer (tested with 535; Blackwell cards such as the RTX 50 series need 570.26 or newer, and individual models may need a newer driver) and the NVIDIA Container Toolkit; otherwise runs on the CPU, much more slowly. Microscopy Webapps (`https://microscopyapps.sciget.org`) is now allowed out of the box without `--allow-origin`.
- **Spinal Cord Toolbox (`sct`):** Requires Docker. Runs on the CPU; no GPU is needed.
- **Cryo-EM (`relion`):** On a Slurm cluster with Apptainer, a GPU partition, and a data folder that all compute nodes can read and write, run `./neurodesk-compute cryo-em` on a named submit host (pass `--data-dir` to choose that folder). It writes `slurm.json` from `sinfo`, downloads the pinned RELION image and tutorial, checks the compute nodes, and prints the SSH tunnel command and pairing code. The webapp's Standalone dialog lists the steps.

**Pull the container images first.** With Docker, pull the image of each tool you want (commands in `INSTALL.md`), then run `./neurodesk-compute doctor` (add `--cpu` if you will run without a GPU). The built-in `pull` command fetches NeSVoR only; if an image is missing, `doctor` reports that tool as not ready with its `docker pull` command.

## Changes

### 0.9.20270102

- **Built-in origins for every Neurodesk and SciGet catalogue:** The server's default CORS allowlist is now generated from the repository catalogue registry, admitting `https://webapps.neurodesk.org`, `https://neurodesk.github.io`, and all hosted `*.sciget.org` catalogues (including `https://microscopyapps.sciget.org` for Histology to MRI and Cryo-EM) without requiring `--allow-origin`.
- **Single-source compute tool specifications:** Pinned container digests, option tables, progress stages, and output declarations for `nesvor`, `sct`, `histo2mri`, and `relion` are now generated at build time from the shared JSON specifications consumed by the web apps.

### 0.8.20261229

- **Pull the new Histology to MRI image:** The server starts without it, but Histology to MRI jobs fail until you run `docker pull vnmd/histo2mri_0.2.0@sha256:834dbe6617a60b7789bd520f57f02863a54e09f4c1cb67e2c7e22c1294aaecfd`. Keep the old image until you are sure you will not roll back.
- **Existing Cryo-EM `slurm.json`:** Existing installations keep their `slurm.json` unchanged. To use `"userns": true` or the smaller-cluster defaults, edit `slurm.json` or rename it as a backup and run `cryo-em` again (with `APPTAINER_USERNS=1` if needed).
- **Histology to MRI on older NVIDIA drivers and GPUs:** The pinned CUDA 12 image (`vnmd/histo2mri_0.2.0:20261228`) runs on Turing (2018) or newer GPUs with Linux driver 525.60.13 or newer (tested with 535 on an NVIDIA A100; Blackwell cards need 570.26 or newer, and individual models may need a newer driver). Older GPUs without compiled kernels are detected in a short check and run on the CPU.
- **Clearer Histology to MRI errors:** Failed jobs show the uncaught Python or PyTorch exception line when it is among the last lines of the log, instead of only the exit status.
- **Cryo-EM quick start on smaller Slurm clusters:** When writing `slurm.json` for the first time, `cryo-em` lowers its default CPU and memory requests where Slurm reports smaller limits (best effort: at least 3 CPUs for GPU steps, and unknown limits keep the defaults). It also writes `"userns": true` when started with `APPTAINER_USERNS=1`, shortens the setuid hint, and supports `--allow-origin https://microscopyapps.sciget.org` over an SSH tunnel.
- **Slurm setup probe disk safeguard:** During the first setup check (`check-slurm` and `cryo-em` probes only), the probe tries to cancel itself through Slurm and clean scratch if unpacking drives free space below a floor; this is best effort and cannot guarantee free space (for example with very fast writes or without `scancel` on the node). Normal jobs are not checked and still need enough scratch space when unpacking (measured about 2.8x the image size; allow roughly 4x per concurrent job).
- **Reliable job progress:** Browser apps now poll job status alongside the event stream, recover from brief interruptions of up to about two minutes, avoid repeating the step name in Cryo-EM's progress line, and stay responsive during large log bursts. After a server restart, Slurm jobs are followed again; jobs running directly on the server computer are not resumed.
- **Testing:** Checked on an NVIDIA A100 with driver 535 using the pinned Histology to MRI container (101.9 s GPU vs 325.7 s CPU, 0.366 mm mean difference) and on a Slurm cluster with Apptainer (quick start, `userns`, hosted page, tunnel drop, restarts, cancellation, probe safeguard with 18 GiB scratch cancelling concurrent unpacks near 3 GB free, full unpack peaking at 38.9 GB / 2.84x, direct mount with 1 GB free, and an import job).

### 0.7.20261228

- **NeSVoR with Apptainer on the computer that runs the server:** Before you upload, the NeSVoR page now warns you if the image was missing, the startup check failed or took longer than 60 seconds, or there was too little temporary space. You can still submit a job, and you can try again as soon as you have freed space or restored the image. The warning describes the last start of the server. To repeat the check or apply changed settings, restart the server, reload the same browser tab, select **Remote compute server** and click **Connect**. Only paired browsers receive the warning, and it contains no file paths.
- **Scripts with `doctor && serve`:** If the Apptainer check takes longer than 60 seconds and nothing else is wrong, `doctor` now reports NeSVoR as `unconfirmed`. It exits with status 1 if no tool is ready, so such a script stops before `serve`. If the timeout is the only problem, start `serve` separately and try a job.
- **Running out of temporary space:** If Apptainer reports that the disk filled up while it unpacked the image, the job error now explains how to free or change the temporary storage, even when Apptainer did not announce the unpacking. The server now runs Apptainer with its normal messages, so quiet or debug settings of your shell no longer hide that announcement.
- **Estimating temporary space:** When Apptainer announces that it unpacks the image, the server normally asks for free space of four times the image size. If you have measured the peak, you can set `NEURODESK_APPTAINER_UNPACK_BYTES` to a positive whole number of bytes. Include the temporary copy of the image, the unpacked files and a safety margin, and check the value again when you change the image.
- **NeSVoR page:** Opening a finished reconstruction again, for example after reloading the page, now shows its saved resolution if the voxels have the same size in all three directions.
- **Testing:** NeSVoR ran on an NVIDIA A100X with Apptainer and Docker. With Apptainer, testing included cancelling a job and completing a 6,000-iteration reconstruction of four public fetal MRI stacks. Docker was tested with a short job. The bundled NeSVoR page was checked for startup warnings and reopening saved results. Histology to MRI fell back to the CPU with NVIDIA driver 535. Cryo-EM was not tested for this release.

### 0.6.20261227

PACS transfers now wait for outstanding archive receipts before reporting a pause. If saving progress fails, retrievals fail and deliveries pause for review. Restore storage and reconcile any uncertain receipts before resuming.

Cancelling a DICOMweb retrieval stops further instance requests. Concurrent retrievals can share a private Orthanc receiver without deleting files still in use. The setup guide covers both DICOMweb and DIMSE.

Update the browser app or desktop suite before the server. Transfer events now carry aggregate progress only. Clients fetch the authorized transfer record after completion for details and verification. Missing series counts are reported as unknown.

Tested against local Orthanc with synthetic data. Clinical destinations still require local qualification.

### 0.5.20261227

- **Docker recovery.** If Docker loses its connection and the server cannot confirm that a container stopped, it pauses new and queued jobs. Restore Docker and restart the server with the same data folder. It removes the surviving container before accepting more work.
- **Cancellation during a download.** The server checks again after a restart for containers that Docker created after cancellation. It checks only the recorded job names.
- **GPU checks.** Stopping the server or `doctor` during a Docker GPU check now triggers a bounded cleanup attempt. Histology to MRI checks CUDA with the PyTorch in its own image, so it can report CPU fallback even when the NVIDIA Container Toolkit exposes a GPU through CDI.
- **Docker errors.** Long image extraction errors retain the disk-full message. For exit status 137, check whether the container reached a memory limit or was stopped externally.
- **Testing.** The Linux regression tests used Docker and PyTorch stand-ins. The GPU changes have not been verified on NVIDIA hardware.

### 0.4.20261227

- **Apptainer without `squashfuse`:** Apptainer then unpacks the whole image at every start. When it begins to do so, `doctor`, the server start and each job now check whether the temporary folder has about four times the size of the image free. If it does not, they stop the unpacking at once: `doctor` fails, the server starts with a warning, and jobs fail until there is enough space.
- **How to fix it:** Install `squashfuse`; with a setuid Apptainer installation, also set `APPTAINER_USERNS=1`. Or set `APPTAINER_TMPDIR` to a folder with enough space: jobs then run, but each start is slow.
- **Clearer Apptainer errors:** When unpacking fails, for example because the disk is full, the real cause is shown. When a setuid Apptainer refuses to mount the image, the message names the fix.
- **Stopping while an image is unpacked:** Cancelling a job, or stopping the server or `doctor` with Ctrl+C or SIGTERM, now also stops the unpacking and removes its temporary folder.
- **NeSVoR and Cryo-EM pages:** When a dropped file cannot be loaded because its input is disabled, for example while NeSVoR processes, the status bar and the console now say so. NeSVoR gives clearer messages for damaged or unsupported `.nii.gz` files and for compressed DICOM images that it cannot read, and no longer swaps neighbouring pixels in some big-endian 8-bit DICOM images. The Privacy texts now mention the cookies of Google Analytics on the hosted websites; the pages in this archive do not use it.
- **Limits:** The space check is an estimate and needs Apptainer's normal messages. If the check at the start takes longer than 60 seconds, `doctor` and the server only give a warning, and jobs are still tried. Cryo-EM jobs on Slurm are not checked. Tested with a real Apptainer without a GPU; the setuid refusal was only simulated, and this release was not tested on a GPU.

### 0.4.20261226

- **Without HTTPS:** See the notice above: `--insecure-http` now works only on this computer, checks request host names, and defaults to `127.0.0.1:8765`.
- **NeSVoR on a GPU:** Repeated jobs can start faster, with Docker and Apptainer. On one server with an NVIDIA A100 and Docker, loading took 117 seconds in the first job and 2 seconds in the second; the whole short job took 172 and 57 seconds. The server keeps the compiled GPU code in `<data-dir>/cuda-cache/`, up to 512 MiB per container image. If a job is cancelled while it computes, the code is built again in the next job. You can delete the folder while the server is stopped.
- **NeSVoR file names:** When files are loaded together, names such as `stack1_masked.nii.gz` and `stack2_unmasked.nii.gz` are now recognised as image stacks instead of masks.
- **Slurm:** When Slurm gives an unclear answer, the server checks more reliably whether the job was accepted.
- **Job output:** Long lines or unusual characters no longer interrupt the log.
- **PACS:** Fixed cases in which retrying or authorizing a transfer right after it ended gave a conflict or an old message. If saving the state of a transfer fails, this is handled more reliably.
- **`doctor` and start:** `doctor` tells invalid settings apart from missing software, and no longer prints the pairing code: you see the code when you start the server. `serve` and `doctor` refuse invalid settings before they create the data folder; `cryo-em --port 0` is refused. The start shows the address in use and, without HTTPS, the tunnel command.
- **`--cpu` servers:** The NeSVoR and Histology to MRI pages now recognise servers started with `--cpu` and say that processing is slower.
- **Cryo-EM page:** Dropping or picking a local `.mrc` or `.mrcs` file now opens it directly in the viewer without a server. The page updates the live count of matching movie files without shifting the Run button, clears stale step messages, prompts to connect when picking a remote gain reference while disconnected, and advises reconnecting when a submission gets no answer and the job list could not be refreshed. Simulated output paths now match RELION 5.1.1 more closely.
- **Apptainer on a GPU:** Tested with short NeSVoR jobs on one NVIDIA A100, using Apptainer 1.3.4 in user-namespace mode (`APPTAINER_USERNS=1`) with `squashfuse`. Full-length jobs, motion correction and brain masking were not tested. Install `squashfuse` first: without it, Apptainer unpacks the whole image at every start, including `doctor`, which needs more than 10 GB of temporary space.
- **Not tested:** the PACS changes with a real hospital PACS; the Slurm changes on a real cluster.

### 0.4.20261225

- **NeSVoR on a GPU:** Reconstructions now finish instead of failing at the very end, and the final volume sampling step needs less GPU memory.
- **NeSVoR on the CPU and first-time setup:** You can now open the server's own web page over HTTPS, run NeSVoR with `--cpu` to completion with live progress (also past 24 hours), and use `doctor` to see which tools are ready and how to fix the rest.
- **GPU status per tool:** The server now checks Docker GPU access for each tool separately and reports which tools use the GPU. Histology to MRI falls back to the CPU on NVIDIA drivers older than 580 and says so (except in CDI container setups, where the server can still report a GPU while jobs run on the CPU).
- **Cancelling jobs and error messages:** Cancelling a Docker job while its image downloads no longer blocks new jobs, and cancelling now gives Apptainer time to unmount its image. `doctor` checks whether Apptainer can start containers, failed jobs show the tool's last error line when there is one, and browsers such as Firefox now show the server's reason when an upload is refused over plain HTTP.
- **Cryo-EM:** The bundled Cryo-EM page now opens 2D class averages in the class picker, keeps class selections tied to their own project and particle file so unrelated particles cannot be selected by mistake, suggests final maps first, and displays staged micrographs. The server also refuses mismatched map or micrograph files before submitting a job.
- **Pairing codes:** On servers with PACS, a new pairing code now works at once, without a restart. Repeated wrong pairing codes are temporarily blocked.
