---
"cryo-em": patch
"@neurodesk/webapp-components": patch
---

Fix Cryo-EM follow-up issues after real RELION 5.1.1 testing: choosing a data-root gain reference while disconnected now prompts to connect instead of throwing a TypeError, step form messages follow their step and project context (clearing on MRC drop, project switch, and tutorial load while staying visible across Resources changes and untouched by late refusals from other steps), editing the movie file pattern updates the match count without reloading the listing or shifting the Run button, elapsed time stays visible when a submission is refused, a lost-receipt job that finishes before the recovery refresh clears the refusal and opens its result, and Cryo-EM's Standalone setup steps show readable URLs instead of blocked links in the installed desktop suite.
