import manifest from "../package.json" with { type: "json" };
import modelManifest from "../../../models/nomis.manifest.json" with { type: "json" };

const modelAsset = modelManifest.assets[0];

export const APP = {
  id: "nomis",
  title: "NOMIS",
  version: manifest.version,
  model: {
    url: `${modelManifest.base_url}${modelAsset.filename}`,
    filename: modelAsset.filename,
    bytes: modelAsset.bytes,
    sha256: modelAsset.sha256,
    revision: modelManifest.revision,
    sourceRevision: modelAsset.source_revision,
  },
} as const;
