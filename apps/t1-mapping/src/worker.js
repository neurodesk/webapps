import { analysisWorker } from "@neurodesk/analysis-workspace/worker";
import { APP } from "./config.js";
import contract from "../automation.json";
import { analyze } from "./analyze.js";

// The shared validator checks every declared number. IR and MOLLI have no VFA TR.
if (self.name === "ir" || self.name === "molli") delete contract.operations.analyze.parameters.trMs;
analysisWorker(APP, contract, analyze);
