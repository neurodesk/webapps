---
"cryo-em": patch
"@neurodesk/webapp-components": patch
---

- Choosing a gain reference from a data root while disconnected now tells you to connect to a compute server first.
- Step messages now clear when you drop an MRC file, switch projects, or load the tutorial, and stay visible when you only change Resources.
- Late server replies from another step no longer show above the wrong step or clear a message on the current step.
- Editing the movie file pattern or loading a remote folder list no longer shifts the Run button under your click.
- Elapsed time stays visible in the status bar when the server refuses a step.
- When a submission loses its network response, Cryo-EM checks for the existing job safely by its submission key instead of guessing from other jobs.
- In the installed desktop suite, Cryo-EM's Standalone setup steps show copyable web addresses instead of blocked links.
