Linux x86-64 compute server with the production NeSVoR and Cryo-EM web pages, plus the `nesvor`, `sct` (Spinal Cord Toolbox), `histo2mri` (`register`, `preprocess-mri`), and `relion` (Slurm) tools.

The archive does not bundle Docker, NVIDIA drivers, the NVIDIA Container Toolkit, scientific containers, or model weights. See `INSTALL.md`, `README.md`, and `runtime.json` inside the archive.

> **If you use NeSVoR: update the app or the installed desktop suite before the server.** Older NeSVoR apps ask for `result.json`, which this server no longer produces, and show an error after a job finishes. The hosted websites (such as `https://webapps.neurodesk.org/nesvor/`) and the NeSVoR page bundled in this archive (`/nesvor/`) are already up to date. If you use the installed Neurodesk Webapps desktop suite, update to a suite release newer than `0.49.20261225` first, or use the hosted website or the server's `/nesvor/` page in the meantime.

> **Before updating a server that you start with `--insecure-http`:** without HTTPS, the server now works only on its own computer. Remove a `--listen` setting that names a network address, or change it to `127.0.0.1:8765`; otherwise the server does not start. To connect from another computer, remove `--insecure-http` to use HTTPS (the server makes its own certificate), or run `ssh -N -L 8765:127.0.0.1:8765 <user>@<server>` on your computer and connect to `http://localhost:8765`. A published container port needs HTTPS. If the server itself already uses HTTPS, or you use the Cryo-EM tunnel, nothing changes. For a reverse proxy on the same computer, see `--allow-host` and `--allow-origin` in `README.md`.

## Updating

Let running local jobs finish and save their results, then stop the old server; Slurm jobs keep running on the cluster and should re-attach when the new server starts with the same data folder. Unpack the new archive with its web pages and use your existing data folder. For Docker, Apptainer or native installations, run `./neurodesk-compute doctor` with your usual server settings, then start the server. For Cryo-EM, start it again with your usual `cryo-em` command. Going back to the previous release should work with the same data folder, though it does not know `--allow-host` and listens on all addresses with `--insecure-http` unless `--listen 127.0.0.1:8765` is given.

## Tool requirements and setup

- **NeSVoR (`nesvor`):** Usually runs with Docker, an NVIDIA GPU, a compatible driver, and the NVIDIA Container Toolkit (Apptainer and a native installation are also supported). Without a GPU, start the server with `--cpu` to run on the processor instead (slowly: an estimated day or longer per job with the default settings). Pass `--cpu` to `doctor` as well when checking a CPU-only setup.
- **Histology to MRI (`histo2mri`):** Requires Docker. Uses an NVIDIA GPU when driver 580 or newer (CUDA 13) and the NVIDIA Container Toolkit are available; otherwise runs on the CPU, much more slowly. Start with `--allow-origin https://microscopyapps.sciget.org` when connecting from Microscopy Webapps.
- **Spinal Cord Toolbox (`sct`):** Requires Docker. Runs on the CPU; no GPU is needed.
- **Cryo-EM (`relion`):** On a Slurm cluster with Apptainer, a GPU partition, and a data folder that all compute nodes can read and write, run `./neurodesk-compute cryo-em` on a named submit host (pass `--data-dir` to choose that folder). It writes `slurm.json` from `sinfo`, downloads the pinned RELION image and tutorial, checks the compute nodes, and prints the SSH tunnel command and pairing code. The webapp's Standalone dialog lists the steps.

**Pull the container images first.** With Docker, pull the image of each tool you want (commands in `INSTALL.md`), then run `./neurodesk-compute doctor` (add `--cpu` if you will run without a GPU). The built-in `pull` command fetches NeSVoR only; if an image is missing, `doctor` reports that tool as not ready with its `docker pull` command.

## Changes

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
