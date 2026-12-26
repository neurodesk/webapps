---
"@neurodesk/deface": minor
---

The `deface` command line checks that the face is gone before it writes a result. Before, it reported success even when the template landed on the wrong part of the head and both eyes stayed in the image, for example when the scan ends near the eyes, the head is turned or one eye moved during the scan. GE SIGNA Works and Philips PRIDE run this command, so they now show an error instead of sending such an image. The check is an estimate and can miss a face, so look at every image before you share it. It needs a second registration (about as long as `allineate`), and the MNI template also for the MindGrab methods. `--skip-face-check` turns it off for images you review yourself.
