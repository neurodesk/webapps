// DOM-independent app metadata.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "glmsingle",
  title: automation.title,
  version: packageJson.version,
});
