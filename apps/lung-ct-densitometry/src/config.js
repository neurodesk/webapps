import pkg from "../package.json" with { type: "json" };

export const APP = {
  id: "lung-ct-densitometry",
  title: "Lung CT Densitometry",
  version: pkg.version,
  about:
    "Quantify lung CT and micro-CT Hounsfield Unit (HU) densitometry, QIBA/CIP emphysema and high-attenuation indices (LAA-950, LAA-856, Perc15, PD15, HAA-700/600/500/250), Schneider lung mass, and Gattinoni/Mecozzi 4-compartment aeration locally in the browser.",
  license: "MIT",
};
