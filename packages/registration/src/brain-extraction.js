// Shared MindGrab brain-extraction adapter for 3-pane registration apps.

export function strippedName(name) {
  return name.replace(/(\.nii)?(\.gz)?$/i, "_brain$1$2");
}

export async function extractBrain({ file, assetPath, onLog = () => {}, segmenter }) {
  if (!file) throw new Error("Choose an image to brain extract.");
  if (typeof segmenter !== "function") {
    throw new Error("A MindGrab segmenter function is required for brain extraction.");
  }
  const result = await segmenter(await file.arrayBuffer(), {
    model: "mindgrab",
    worker: true,
    backend: "auto",
    assetPath,
    timeoutMs: 300_000,
    onLog,
  });
  if (!result.image) throw new Error("MindGrab did not return a brain-extracted image.");
  return {
    ...result,
    file: new File([result.image], strippedName(file.name)),
  };
}

export function createBrainExtractor(segmenter) {
  return (options) => extractBrain({ segmenter, ...options });
}
