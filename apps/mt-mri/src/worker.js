import { analysisWorker } from "@neurodesk/analysis-workspace/worker";
import { APP } from "./config.js";
import contract from "../automation.json";
import { analyze } from "./analyze.js";

// The shared worker validates every parameter in the contract. MTR needs no FLASH timings.
if (self.name === "mtr") {
  const operation = contract.operations.analyze;
  operation.parameters = { mode: operation.parameters.mode };
}
analysisWorker(APP, contract, analyze);
