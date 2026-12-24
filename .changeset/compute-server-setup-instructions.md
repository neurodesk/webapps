---
"@neurodesk/webapp-components": patch
"nesvor": patch
"spinalcordtoolbox": patch
"histo2mri": patch
"@neurodesk/histo2mri": patch
"cryo-em": patch
---

Make compute server set-up clear from the app to a working connection. Spinal Cord Toolbox gains server steps in its Standalone dialog, and the connection panel of every app that uses a server has a "Download and set up compute server" button that opens them. The steps now cover the certificate, the browser's local network permission, the pairing code the server prints after "pair code:", and how to keep results: closing the tab ends access to its jobs, and finished jobs are deleted after one hour by default. NeSVoR keeps its Processing section open after connecting and warns when the server has no GPU; the copy of its page that a server hosts explains connecting and keeping results. Histology to MRI is listed with a compute server option, and its buttons now say "Run on compute server" and "Preprocess MRI on compute server".
