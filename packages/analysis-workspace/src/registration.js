import { createRegistration } from "@neurodesk/registration";
import { writeNiftiVolume, readNiftiVolumeAsync } from "@neurodesk/webapp-components/file-io/nifti-volume";

export async function engine() {
  const url = new URL("../registration/syncro-registration.mjs", self.location.href);
  const { default: createModule } = await import(/* @vite-ignore */ url.href);
  return createRegistration({ createModule });
}

// The ITK input files all use the same millimetre convention, including the reference.
export function itkImage({ dims, affine, data }) {
  return writeNiftiVolume({ dims, affine, data });
}

export async function resampled(bytes, reference) {
  const grid = await readNiftiVolumeAsync(bytes);
  if (!grid.dims.every((n, i) => reference.dims[i] === n))
    throw new Error("Unexpected ANTs output dimensions.");
  return grid.data;
}
