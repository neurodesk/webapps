---
"cryo-em": patch
"@neurodesk/webapp-components": patch
---

- Choosing a gain reference from a data root while disconnected now tells you to connect to a compute server first.
- Step messages now clear when you drop an MRC file, switch projects, or load the tutorial, and stay visible when you only change Resources.
- Late server replies from another step no longer show above the wrong step or clear a message on the current step.
- Editing the movie file pattern or loading a remote folder list no longer shifts the Run button under your click.
- Elapsed time stays visible in the status bar when the server refuses a step.
- If no answer arrives after you start a step, Cryo-EM says so and updates the job list, instead of reporting a refusal.
- In the installed desktop suite, Cryo-EM's Standalone setup steps show copyable web addresses instead of blocked links.
