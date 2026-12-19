import { analysisWorker } from "@neurodesk/analysis-workspace/worker";
import contract from "../automation.json";
import { APP } from "./config.js";
import { analyze } from "./analyze.js";

analysisWorker(APP, contract, analyze);
