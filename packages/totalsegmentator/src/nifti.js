// Spec-compliant NIfTI-1 and NIfTI-2 3D scalar reader and uint8 mask writer,
// delegated to @neurodesk/nifti-io/volume.
import {
  computeQformAffine,
  isGzipped,
  parseNiftiVolumeHeader,
  readNiftiVolume as readNiftiVolumeBase,
  writeNiftiVolume,
} from '@neurodesk/nifti-io';

export function quaternionToAffine(quatern, qoffset, pixdim) {
  return computeQformAffine({
    pixdim0: pixdim[0],
    pixDims: [pixdim[1], pixdim[2], pixdim[3]],
    quaternB: quatern[0],
    quaternC: quatern[1],
    quaternD: quatern[2],
    qoffsetX: qoffset[0],
    qoffsetY: qoffset[1],
    qoffsetZ: qoffset[2],
    version: 1,
  });
}

export function parseNiftiHeader(input) {
  const bytes = input instanceof Uint8Array
    ? input
    : input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : null;
  if (!bytes) throw new Error('Expected binary NIfTI data.');
  if (bytes.byteLength >= 2 && isGzipped(bytes)) {
    throw new Error('Decompress gzipped NIfTI input before parsing.');
  }
  const h = parseNiftiVolumeHeader(bytes);
  const voxOffset = h.voxOffset === 0 ? (h.version === 2 ? 544 : 352) : Math.trunc(h.voxOffset);
  return {
    niftiVersion: h.version,
    littleEndian: h.littleEndian,
    dim: h.dims,
    pixdim: h.pixDims,
    datatype: h.datatype,
    voxOffset,
    sclSlope: h.sclSlope,
    sclInter: h.sclInter,
    xyztUnits: h.xyztUnits,
    qformCode: h.qformCode,
    sformCode: h.sformCode,
    quatern: [h.transforms.quaternB, h.transforms.quaternC, h.transforms.quaternD],
    qoffset: [h.transforms.qoffsetX, h.transforms.qoffsetY, h.transforms.qoffsetZ],
    srow: [h.transforms.srowX.slice(), h.transforms.srowY.slice(), h.transforms.srowZ.slice()],
    affine: h.affine,
  };
}

export function readNiftiVolume(input, { maxVoxels = 128 * 1024 * 1024 } = {}) {
  const bytes = input instanceof Uint8Array
    ? input
    : input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : null;
  if (!bytes) throw new Error('Expected binary NIfTI data.');
  if (bytes.byteLength >= 2 && isGzipped(bytes)) {
    throw new Error('Decompress gzipped NIfTI input before parsing.');
  }
  const vol = readNiftiVolumeBase(bytes, { maxVoxels });
  const tx = vol.transforms;
  return {
    data: vol.data,
    dims: vol.dims,
    affine: vol.affine,
    header: {
      niftiVersion: vol.version,
      xyztUnits: vol.xyztUnits,
      pixdim: [tx.pixdim0, tx.pixDims[0], tx.pixDims[1], tx.pixDims[2], 0, 0, 0, 0],
      qformCode: tx.qformCode,
      sformCode: tx.sformCode,
      quatern: [tx.quaternB, tx.quaternC, tx.quaternD],
      qoffset: [tx.qoffsetX, tx.qoffsetY, tx.qoffsetZ],
      srow: [tx.srowX.slice(), tx.srowY.slice(), tx.srowZ.slice()],
    },
  };
}

export function writeNiftiUint8({ data, dims, affine, header = null }, description = 'TotalSegmentator multilabel mask') {
  const mask = data instanceof Uint8Array ? data : Uint8Array.from(data);
  const transforms = header
    ? {
      qformCode: header.qformCode,
      sformCode: header.sformCode,
      pixdim0: header.pixdim?.[0] ?? 1,
      pixDims: [
        header.pixdim?.[1] ?? Math.hypot(affine[0][0], affine[1][0], affine[2][0]),
        header.pixdim?.[2] ?? Math.hypot(affine[0][1], affine[1][1], affine[2][1]),
        header.pixdim?.[3] ?? Math.hypot(affine[0][2], affine[1][2], affine[2][2]),
      ],
      quaternB: header.quatern[0],
      quaternC: header.quatern[1],
      quaternD: header.quatern[2],
      qoffsetX: header.qoffset[0],
      qoffsetY: header.qoffset[1],
      qoffsetZ: header.qoffset[2],
      srowX: header.srow[0],
      srowY: header.srow[1],
      srowZ: header.srow[2],
      xyztUnits: header.xyztUnits,
    }
    : null;
  const version = header?.niftiVersion === 2 || dims.some((d) => d > 32767) ? 2 : 1;
  return writeNiftiVolume({ data: mask, dims, affine, transforms, version }, description);
}
