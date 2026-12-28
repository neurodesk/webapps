---
"deface": patch
"@neurodesk/deface": patch
"brainchop": patch
"@neurodesk/brainchop": patch
"vesselboost": patch
"@neurodesk/vesselboost": patch
---

Deface now offers only methods that preserve the input grid on scanners.
Brainchop now returns scanner segmentations on the original image grid without offering conformed output.
VesselBoost now keeps scanner masks at the original resolution by disabling downsampling on scanners.

All options remain available in the web apps, browser tools and command line.
