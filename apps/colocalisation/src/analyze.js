import { readTiffStack, writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { correlation } from "@neurodesk/analysis-workspace/statistics";
import { table } from "@neurodesk/analysis-workspace/tables";

async function channel(file) {
  const image = await readTiffStack(await file.arrayBuffer(), { maxBytes: 256 * 1024 * 1024 });
  if (image.metadata.sizeC !== 1 || image.samplesPerPixel !== 1)
    throw new Error("Select a single-channel TIFF.");
  if (!image.data.every((v) => v >= 0 && Number.isFinite(v)))
    throw new Error("Channel values must be finite and non-negative.");
  return image;
}

export async function analyze({ first, second }, { thresholdA, thresholdB }) {
  const a = await channel(first[0]);
  const b = await channel(second[0]);
  const { width, height, pages } = a;
  if (width !== b.width || height !== b.height || pages !== b.pages)
    throw new Error("Channel dimensions differ.");
  const overlap = new Uint8Array(a.data.length);
  let totalA = 0;
  let totalB = 0;
  let commonA = 0;
  let commonB = 0;
  let count = 0;
  for (let i = 0; i < overlap.length; i++) {
    const x = a.data[i];
    const y = b.data[i];
    if (x > thresholdA) totalA += x;
    if (y > thresholdB) totalB += y;
    if (x > thresholdA && y > thresholdB) {
      commonA += x;
      commonB += y;
      overlap[i] = 1;
      count++;
    }
  }
  const m1 = totalA ? commonA / totalA : null;
  const m2 = totalB ? commonB / totalB : null;
  const r = correlation(a.data, b.data);
  return {
    tables: {
      metrics: table(
        "Signal overlap",
        ["pearson", "manders_m1", "manders_m2", "overlap_pixels", "total_pixels"],
        [[r, m1, m2, count, overlap.length]]
      ),
    },
    plot: { title: "Signal fractions in the overlap", values: [m1, m2], labels: ["M1", "M2"] },
    images: {
      overlap: {
        title: "Overlap mask",
        bytes: writeTiffStack({ width, height, data: overlap }),
        extension: "tif",
        preview: { data: overlap, dims: [width, height, pages], labels: true },
      },
    },
    note: "Undefined correlations and fractions are blank. Confirm channel alignment before measuring.",
  };
}
