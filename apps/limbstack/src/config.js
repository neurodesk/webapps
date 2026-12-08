import manifest from "../package.json" with { type: "json" };

export const APP = {
  id: "limbstack",
  title: "LimbStack MRI",
  subtitle: "Multi-stack limb FSE, UTE dES, DTI & muscle fibres",
  version: manifest.version,
};
