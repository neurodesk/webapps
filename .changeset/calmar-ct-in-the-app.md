---
"calmar": minor
---

Head CT in the web app. The structural input now takes a non-contrast head CT as well as a T1: a CT is recognised by its Hounsfield units, shown and analysed through a 0 to 100 HU window, brain-extracted with skull and air trimmed by density, and segmented by a CT lesion model (the SynthStroke baseline fine-tuned on AISD; test Dice median 0.65 on AISD's 52 test scans). The CT model is for non-commercial research use only, and the app says so where a CT is chosen, in About, in the log and in the method summary. Two CT examples from the UCLH Stroke EIT Dataset (CC BY 4.0, face removed) join the input menu with the context that dataset publishes.
