# cryo-em

## 0.2.20261230

### Patch Changes

- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0

## 0.2.20261229

### Minor Changes

- Add responsive contrast controls with Min/Max, window and level, Auto and Reset to the volume viewer.

### Patch Changes

- Ignore late server detection results after you enter a server address or pairing code, restore a saved address, or connect to a server.
- 3738aca: Cryo-EM’s Standalone dialog now walks through installing the server on shared scratch, checking Apptainer, configuring Bunya CPU and GPU jobs and pairing in the same onBunya desktop. The Bunya setup creates its data folder and lists the configuration file when ready. SSH, Slurm, tmux and server commands have separate Copy buttons so each runs in the right shell.
- e46fe29: Cryo-EM now handles the files a real RELION 5.1.1 run writes. Motion correction shows its first micrograph when it finishes. 2D class averages open as a grid of classes to click for Class selection, instead of as a 3D volume. 3D refinement starts with the initial model and mask creation with the final map; other iterations and half maps stay selectable, and gradient moment files are no longer offered or accepted as maps. Particle picking no longer offers imported movies as micrographs, and post-processing takes the final half maps when the refinement also kept unfiltered ones of every iteration. Opening an MRC file through a browser agent or the desktop app now reports success instead of failing after the file is shown, and the agent can read and switch the views.

  Class averages choose classes only while the finished job they came from is open in its project; otherwise the grid is view only and says why. A run submits exactly the files its form shows, and files chosen from a deleted job or another project are never submitted. The gain reference chosen in a data root stays named while other folders are open. Class numbers, clicked or typed, belong to the particle file they were chosen for: they stay with it when a newer classification finishes, and are cleared, with a message, when the form shows another file. The average of a classification with a single class can now be chosen too. The first click on Run is no longer lost after a correction in a scrolled sidebar. The image viewer retries after it failed to start, an earlier display error no longer stays above another view, and an image a browser agent loads is shown under its own name.

- Explain how Google Analytics cookies recognise returning browsers in the Privacy dialog.
- Connect to your own compute server from the hosted app without the isolation service worker intercepting local network requests.
- Clarify server installation and pairing, and explain how projects and Slurm jobs persist when you close the tab.
- Improve step feedback and setup guidance.
  - Choosing a gain reference from a data root while disconnected now tells you to connect to a compute server first.
  - Step messages now clear when you drop an MRC file, switch projects, or load the tutorial, and stay visible when you only change Resources.
  - Late server replies from another step no longer show above the wrong step or clear a message on the current step.
  - Editing the movie file pattern or loading a remote folder list no longer shifts the Run button under your click.
  - Elapsed time stays visible in the status bar when the server refuses a step.
  - If no answer arrives after you start a step, Cryo-EM says so and updates the job list, instead of reporting a refusal.
  - In the installed desktop suite, Cryo-EM's Standalone setup steps show copyable web addresses instead of blocked links.
- Cryo-EM's Standalone dialog now notes `--cpu-partition NAME` when creating `slurm.json`, `--allow-origin https://microscopyapps.sciget.org` for connecting from the hosted page through an SSH tunnel, and editing `"userns": true` or renaming `slurm.json` as a backup to rewrite it.
- Keep progress current during long jobs and reconnect after brief interruptions or server restarts. Distinguish connection loss and invalid pairing from a failed or cancelled job.
- Open local MRC and MRCS maps, micrographs and stacks directly in the viewer without a compute server.
- Include the tutorial example data manifest with offline bundles.
- Preview the RELION tutorial manifest offline without connecting to a compute server.
- Update `@neurodesk/cryo-em` to 0.2.1. The tutorial validation workflow uses the unflipped gain reference and checks GPU reconstructions for flattened maps and unreliable half-map correlations.

## 0.1.20261124

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0

## 0.1.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1

## 0.1.20261113

### Patch Changes

- 3f0eab6: Loading the RELION tutorial example in Cryo-EM now shows the next step only in the status bar (connect a server with the movies, choose a project or import) instead of only "…loaded.". An example selector's `onLoad` can replace its loaded message through the new `setMessage` context call and hide its inline copy when routing it to the footer.

  Refresh the footer when the server disconnects or the selected project changes so tutorial readiness cannot outlive its prerequisites.

  Invalidate late project, tutorial and job responses when their context changes. Show submission progress immediately, keep Run disabled while opening a project and prevent example loading from replacing a running job's status.

  Derive idle guidance from the current connection, project, processing step and movie selection. Restore tutorial readiness when its selection is restored, cancel superseded example imports, and ignore project mutations that finish after leaving their context. Render footer state in one place through ProgressManager and keep its messages within 90 characters.

  Ignore superseded output views and errors after downloading, decoding or initializing the viewer, so detached output work cannot replace the current view or footer.

  Ignore a completed run's delayed project snapshots and refresh errors once a newer run starts.

  Order overlapping requests within the same project and run through one currency guard, including errors. Preserve a newer job selection after deletion, invalidate deleted-job views and superseded downloads, and restore the committed image when NiiVue finishes a detached decode. Handle refresh failures separately from rejected submissions and observe follower failures immediately.

  Invalidate a deleted job's output work even when the user left and reselected that job while its deletion was pending. Reconcile successful deletions after newer mutations or runs without overwriting their guidance.

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0

## 0.1.20261112

### Patch Changes

- 010ae3e: A delayed project refresh no longer follows a step again after it has ended. The job list and outputs keep the final job details even when an older response arrives later.

## 0.1.20261111

### Patch Changes

- 4b3736a: `neurodesk-compute cryo-em` sets up and starts Cryo-EM on a Slurm cluster in one command: it writes `slurm.json` from `sinfo`, fetches the RELION image and the tutorial, checks the compute nodes after `slurm.json` changes, serves the app on loopback and prints the SSH tunnel command and pairing code. The Standalone dialog's Slurm setup is now three steps.
- 4a5c83d: Cryo-EM follows a step the server accepted even when the response to Run was lost on the way back: after a failed submission the page re-reads the project and follows the job it finds running.
- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0

## 0.1.20261110

### Patch Changes

- 3877250: The musculoskeletal and microscopy catalogues are now titled "MSK Webapps" and "Microscopy Webapps", without "SciGet". The page title and the app bar's "More … web apps" link follow; the SciGet logo and hub link stay.
- b91b41a: Follow a submitted job once: a project refresh still running when Run was clicked no longer attaches a second follower to the new job.

## 0.1.20261109

### Minor Changes

- 6ca6f49: Add Cryo-EM, a microscopy app that runs single-particle analysis with RELION 5.1.1 on the user's own cluster through a single-owner neurodesk-compute server (ADR-0004). It creates and deletes RELION projects, builds each step (import from a data root, motion correction, CTF estimation, LoG picking, extraction, 2D classification, class selection, initial model, 3D refinement, mask creation, post-processing) as a form generated from the shared `@neurodesk/cryo-em` command table, checks it with the servers' own validation, and follows the job in the status bar. Results open in the page: micrographs and maps in NiiVue, class averages as a grid whose clicked classes fill Class selection, and the gold-standard FSC curve with the final resolution. The RELION tutorial (EMPIAR-10204 subset, CC0) is the example: the app downloads its pinned SHA256SUMS, checks the server's `examples` data root holds every movie, and fills the tutorial's settings. Its Standalone dialog walks through installing the server on a Slurm cluster: fetching the RELION image and tutorial, writing `slurm.json`, checking the compute nodes, starting the server and connecting through an SSH tunnel.

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/cryo-em@0.2.0
  - @neurodesk/webapp-components@0.26.0
