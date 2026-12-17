import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti";
import { edgeLabels, extractSlice, mriViewGeometry } from "./section-geometry.js";

/** Three orthogonal centre slices of the prepared T1w and its brain mask, for visual QC. */
export async function buildMriPreprocessQc(mri, mask, name, signal) {
  const buffer = await decodeNiftiBuffer(await mask.arrayBuffer());
  signal.throwIfAborted();
  const { imageData: labels } = parseNiftiVolume(buffer, { OutputCtor: Uint8Array });
  const orientations = ["axial", "coronal", "sagittal"];
  const panel = 320;
  const canvas = new OffscreenCanvas(panel * orientations.length, 2 * panel);
  const context = canvas.getContext("2d");
  context.fillStyle = "black";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "white";
  context.font = "16px sans-serif";
  context.textAlign = "center";
  const [low, high] = mri.range;

  orientations.forEach((plane, column) => {
    const geometry = mriViewGeometry(mri.affine, mri.dims, plane);
    const index = Math.floor(geometry.size[2] / 2);
    const { width, height, data } = extractSlice(mri.data, mri.dims, geometry, index);
    const overlay = extractSlice(labels, mri.dims, geometry, index).data;
    const slice = new OffscreenCanvas(width, height);
    const sliceContext = slice.getContext("2d");
    const pixels = sliceContext.createImageData(width, height);
    const [sx, sy] = geometry.spacing;
    const scale = (panel - 56) / Math.max(width * sx, height * sy);
    const [w, h] = [width * sx * scale, height * sy * scale];
    const x = (column + 0.5) * panel;
    const edges = edgeLabels(geometry);
    for (const [row, title] of ["Prepared T1w", "Brain mask overlay"].entries()) {
      for (let i = 0; i < data.length; i++) {
        const grey = Math.min(255, Math.max(0, 255 * (data[i] - low) / (high - low)));
        const colour = row === 1 && overlay[i] > 0;
        const offset = i * 4;
        pixels.data[offset] = pixels.data[offset + 2] = colour ? grey * 0.65 : grey;
        pixels.data[offset + 1] = colour ? grey * 0.65 + 89 : grey;
        pixels.data[offset + 3] = 255;
      }
      sliceContext.putImageData(pixels, 0, 0);
      const y = (row + 0.5) * panel + 5;
      context.drawImage(slice, x - w / 2, y - h / 2, w, h);
      context.fillText(`${title} · ${plane}`, x, row * panel + 17);
      context.fillText(edges.left, x - w / 2 - 12, y + 5);
      context.fillText(edges.right, x + w / 2 + 12, y + 5);
    }
  });
  const png = await canvas.convertToBlob({ type: "image/png" });
  signal.throwIfAborted();
  return new File([png], name, { type: png.type });
}
