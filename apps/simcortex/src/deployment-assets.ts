import release from "../../../models/simcortex.manifest.json";
import type { AssetConfig } from "./compute/assets";
import type { WeightAsset } from "./compute/weights";

function asset(filename: string) {
  const entry = release.assets.find(asset => asset.filename === filename);
  if (!entry) throw new Error(`SimCortex release manifest is missing ${filename}`);
  return { url: entry.url, bytes: entry.bytes, sha256: entry.sha256, sha256Uncompressed: entry.sha256_uncompressed, licence: entry.license };
}

function weights(directory: string, network: "seg" | "deform"): WeightAsset {
  const manifest = asset(`${directory}/manifest.json`);
  const binary = asset(`${directory}/weights.bin`);
  return {
    url: new URL(".", manifest.url).href,
    manifest,
    binaryUrl: binary.url,
    sha256: binary.sha256,
    checkpointSha256: release.provenance.source_checkpoints[network].sha256,
  };
}

/** Build-time trust root. Electron resolves these same URLs from its verified bundle. */
export const deploymentAssets: AssetConfig = {
  version: 1,
  template: asset("templates/mni152-9c255b63e668242b/MNI152_T1_1mm.nii.gz"),
  seg: weights("models/seg-bdaf8afe4e68b6a9", "seg"),
  deform: weights("models/deform-70d02372a0586759", "deform"),
};

export const sourceWebapp = {
  version: release.provenance.browser_release,
  commit: release.source_commit,
};
