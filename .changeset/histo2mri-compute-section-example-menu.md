---
"@neurodesk/webapp-components": patch
"histo2mri": patch
"cryo-em": patch
---

- On the Histology to MRI page, **Compute server** now starts open so you can spot GPU execution without hunting for a closed section, and the server address is filled in automatically when the page is served at a compute server's origin root or carries its server marker (hosted sites and subpath `--www` pages without the marker are not probed).
- On the Histology to MRI page, the example menu now keeps showing the loaded example's name after it finishes loading while still letting you choose it again to reload; clearing, replacing inputs, switching to BIDS, or running automation restores `"Choose an example…"`.
- Late same-origin compute server auto-detection answers no longer overwrite a server address or pairing code you started typing, an active or finished connection, a restored saved address, or a removed panel.
