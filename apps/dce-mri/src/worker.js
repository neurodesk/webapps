import { analysisWorker } from "@neurodesk/analysis-workspace/worker";
import { APP } from "./config.js";
import contract from "../automation.json";
import { analyze } from "./analyze.js";

if (self.name === "relative" || self.name === "concentration") {
  delete contract.operations.analyze.parameters.trMs;
  delete contract.operations.analyze.parameters.flipAngleDeg;
}
analysisWorker(APP, contract, analyze);
