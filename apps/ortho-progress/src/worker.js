import { analysisWorker } from "@neurodesk/analysis-workspace/worker";
import { APP } from "./config.js";
import contract from "../automation.json";
import { analyze } from "./analyze.js";

analysisWorker(APP, contract, analyze);
