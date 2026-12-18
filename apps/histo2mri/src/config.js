// DOM-independent app config.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "histo2mri",
  title: automation.title,
  version: packageJson.version,
});
