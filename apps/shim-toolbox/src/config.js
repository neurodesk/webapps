// DOM-independent app config. Add pure unit tests under test/*.test.js and switch
// package.json's "test" script to "node --test test/*.test.js" as scientific logic grows.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "shim-toolbox",
  title: automation.title,
  version: packageJson.version,
});
