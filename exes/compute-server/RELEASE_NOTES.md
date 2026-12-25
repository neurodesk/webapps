Linux x86-64 compute server with the production NeSVoR and Cryo-EM web pages, plus the `nesvor`, `sct` (Spinal Cord Toolbox), `histo2mri` (`register`, `preprocess-mri`), and `relion` (Slurm) tools.

The archive does not bundle Docker, NVIDIA drivers, the NVIDIA Container Toolkit, scientific containers, or model weights. See `INSTALL.md`, `README.md`, and `runtime.json` inside the archive.

> **Update the app or the installed desktop suite before the server.** Older NeSVoR apps ask for `result.json`, which this server no longer produces, and show an error after a job finishes. The hosted websites (such as `https://webapps.neurodesk.org/nesvor/`) and the NeSVoR page bundled in this archive (`/nesvor/`) are already up to date. If you use the installed Neurodesk Webapps desktop suite, update to a suite release newer than `0.49.20261225` first, or use the hosted website or the server's `/nesvor/` page in the meantime.

## Tool requirements and setup

- **NeSVoR (`nesvor`):** Normally requires an NVIDIA GPU, a compatible driver, Docker, and the NVIDIA Container Toolkit. Without a GPU, start the server with `--cpu` to run on the processor instead (slowly: an estimated day or longer per job with the default settings). Pass `--cpu` to `doctor` as well when checking a CPU-only setup.
- **Histology to MRI (`histo2mri`):** Requires Docker. Uses an NVIDIA GPU when driver 580 or newer (CUDA 13) and the NVIDIA Container Toolkit are available; otherwise runs on the CPU, much more slowly. Start with `--allow-origin https://microscopyapps.sciget.org` when connecting from Microscopy Webapps.
- **Spinal Cord Toolbox (`sct`):** Requires Docker. Runs on the CPU; no GPU is needed.
- **Cryo-EM (`relion`):** On a Slurm cluster with Apptainer, run `./neurodesk-compute cryo-em` on a named submit host. It writes `slurm.json` from `sinfo`, downloads the pinned RELION image and tutorial, checks the compute nodes, and prints the SSH tunnel command and pairing code. The webapp's Standalone dialog lists the steps.

**Pull the container images first.** With Docker, pull the image of each tool you want (commands in `INSTALL.md`), then run `./neurodesk-compute doctor` (add `--cpu` if you will run without a GPU). The built-in `pull` command fetches NeSVoR only; if an image is missing, `doctor` reports that tool as not ready with its `docker pull` command.

## Changes

### 0.4.20261225

- **NeSVoR on a GPU:** Reconstructions now finish instead of failing at the very end, and the final volume sampling step needs less GPU memory.
- **NeSVoR on the CPU and first-time setup:** You can now open the server's own web page over HTTPS, run NeSVoR with `--cpu` to completion with live progress (also past 24 hours), and use `doctor` to see which tools are ready and how to fix the rest.
- **GPU status per tool:** The server now checks Docker GPU access for each tool separately and reports which tools use the GPU. Histology to MRI falls back to the CPU on NVIDIA drivers older than 580 and says so (except in CDI container setups, where the server can still report a GPU while jobs run on the CPU).
- **Cancelling jobs and error messages:** Cancelling a Docker job while its image downloads no longer blocks new jobs, and cancelling now gives Apptainer time to unmount its image. `doctor` checks whether Apptainer can start containers, failed jobs show the tool's last error line when there is one, and browsers such as Firefox now show the server's reason when an upload is refused over plain HTTP.
- **Cryo-EM:** The bundled Cryo-EM page now opens 2D class averages in the class picker, keeps class selections tied to their own project and particle file so unrelated particles cannot be selected by mistake, suggests final maps first, and displays staged micrographs. The server also refuses mismatched map or micrograph files before submitting a job.
- **Pairing codes:** On servers with PACS, a new pairing code now works at once, without a restart. Repeated wrong pairing codes are temporarily blocked.
