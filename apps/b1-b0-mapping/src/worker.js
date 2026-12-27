import { analysisWorker } from "@neurodesk/analysis-workspace/worker";
import { fieldMapRequired } from "@neurodesk/b1-b0-mapping";
import { APP } from "./config.js";
import contract from "../automation.json";
import { analyze } from "./analyze.js";

// The shared worker validates every number, including hidden controls.
const required = fieldMapRequired[self.name];
if (required) {
  for (const key of Object.values(fieldMapRequired).flat()) {
    if (!required.includes(key)) delete contract.operations.analyze.parameters[key];
  }
}
analysisWorker(APP, contract, analyze);
