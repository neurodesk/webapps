---
"@neurodesk/deface": minor
---

The `deface` command line checks that the face is gone before it writes a result. Before, it reported success even when the template landed on the wrong part of the head and both eyes stayed in the image, for example when the scan ends near the eyes, the head is turned, or it moved during the scan. GE SIGNA Works and Philips PRIDE run this command, so they now show an error instead of sending such an image. The check is an estimate and can miss a face, so look at every image before you share it. It runs a second registration and compares the brain with MindGrab, which adds one to two minutes and needs about 2.6 GB of memory. The MindGrab methods now need the MNI template too. `--skip-face-check` turns it off for images you review yourself. GE and Philips scanners now allow 40 instead of 20 minutes, which the slow Hellinger methods can need.
