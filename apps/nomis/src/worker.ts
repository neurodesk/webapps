import { fetchModel } from "@neurodesk/webapp-components/worker";
import { APP } from "./config.ts";
import { buildModelMeasureIndex, runNomis } from "./nomis-engine.ts";
import { parseNomisInputs, type NamedFileBytes } from "./parsers.ts";
import type { ComputeOptions, NomisModelAsset, ParsedSubjectInput } from "./types.ts";

let cachedModel: NomisModelAsset | null = null;
let cachedIndex: Map<string, string[]> | null = null;
let parsedSubjects: ParsedSubjectInput[] = [];
let lastTableFiles: NamedFileBytes[] | null = null;

async function loadModels(): Promise<{ model: NomisModelAsset; index: Map<string, string[]> }> {
  if (cachedModel && cachedIndex) {
    return { model: cachedModel, index: cachedIndex };
  }
  self.postMessage({ type: "progress", progress: 0.15, message: "Loading NOMIS normative models…" });
  const buffer = await fetchModel(
    {
      url: APP.model.url,
      integrity: { sha256: APP.model.sha256, bytes: APP.model.bytes },
    },
    {
      retries: 2,
      transferRetries: 1,
      onProgress: (loaded: number, total: number) => {
        const fraction = total > 0 ? loaded / total : 0;
        self.postMessage({
          type: "progress",
          progress: 0.15 + 0.45 * Math.max(0, Math.min(1, fraction)),
          message: "Downloading NOMIS normative models…",
        });
      },
    },
  );
  const text = new TextDecoder("utf-8").decode(buffer);
  const parsed = JSON.parse(text) as NomisModelAsset;
  cachedModel = parsed;
  cachedIndex = buildModelMeasureIndex(parsed);
  return { model: cachedModel, index: cachedIndex };
}

type WorkerRequest =
  | { id: number; type: "parse"; files: NamedFileBytes[] }
  | { id: number; type: "compute"; options: ComputeOptions };

self.addEventListener("message", async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === "parse") {
      self.postMessage({ type: "progress", progress: 0.7, message: "Parsing FreeSurfer inputs…" });
      lastTableFiles = null;
      if (cachedIndex) {
        parsedSubjects = parseNomisInputs(msg.files, cachedIndex);
      } else {
        // Parse FreeSurfer stats/ZIPs and prefixed tables without fetching the model JSON yet,
        // so loading an example works completely offline before Compute Z-scores is clicked.
        let needModelIndex = false;
        try {
          const tentative = parseNomisInputs(msg.files, new Map());
          const hasIgnoredTable = tentative.some((s) =>
            s.warnings.some((w) => w.startsWith("Ignored table ")),
          );
          if (hasIgnoredTable) {
            needModelIndex = true;
          } else {
            parsedSubjects = tentative;
            if (tentative.some((s) => s.sourceType === "table")) {
              lastTableFiles = msg.files;
            }
          }
        } catch {
          needModelIndex = true;
        }
        if (needModelIndex) {
          const { index } = await loadModels();
          self.postMessage({ type: "progress", progress: 0.7, message: "Parsing FreeSurfer inputs…" });
          parsedSubjects = parseNomisInputs(msg.files, index);
        }
      }
      const summary = parsedSubjects.map((s) => ({
        id: s.id,
        sourceType: s.sourceType,
        covariates: s.covariates,
        cnrSource: s.cnrSource,
        voxelSource: s.voxelSource,
        surfaceHolesSource: s.surfaceHolesSource,
        etivSource: s.etivSource,
        detectedAtlases: s.detectedAtlases,
        measureCount: Object.values(s.atlasMeasures).reduce(
          (sum, tbl) => sum + Object.keys(tbl).length,
          0,
        ),
        filesLoaded: s.filesLoaded,
        warnings: s.warnings,
      }));
      self.postMessage({ id: msg.id, type: "parsed", subjects: summary });
      return;
    }

    if (msg.type === "compute") {
      if (parsedSubjects.length === 0) {
        throw new Error("Load FreeSurfer stats or a morphometry table before computing Z-scores.");
      }
      const { model, index } = await loadModels();
      if (lastTableFiles) {
        parsedSubjects = parseNomisInputs(lastTableFiles, index);
        lastTableFiles = null;
      }
      self.postMessage({
        type: "progress",
        progress: 0.4,
        message: "Computing CNR and NOMIS normative Z-scores…",
      });
      const result = runNomis(parsedSubjects, model, msg.options);
      self.postMessage({ id: msg.id, type: "result", result });
    }
  } catch (error) {
    self.postMessage({
      id: msg.id,
      type: "error",
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
