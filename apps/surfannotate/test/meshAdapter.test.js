import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';

import {
  loadMeshFromFile, loadOverlay, readLayerValues, isInvertedCurvSulcName
} from '../src/niivue/meshAdapter.js';
import { findBoundaryVertices } from '../src/surface/adjacency.js';

function makeStubNv() {
  const gl = new Proxy({}, {
    get(_target, key) {
      if (key === Symbol.toPrimitive) return () => 1;
      if (typeof key === 'string' && /^[A-Z0-9_]+$/.test(key)) return 1;
      return () => ({});
    }
  });
  return {
    gl,
    meshes: [],
    addMesh(mesh) {
      this.meshes.push(mesh);
    },
    drawScene() {}
  };
}

function makeBinaryStl(positions, triangles) {
  const faceCount = triangles.length / 3;
  const buffer = new ArrayBuffer(84 + faceCount * 50);
  const view = new DataView(buffer);
  view.setUint32(80, faceCount, true);
  let off = 84;
  for (let f = 0; f < faceCount; f++) {
    off += 12; // normal
    for (let k = 0; k < 3; k++) {
      const v = triangles[3 * f + k];
      view.setFloat32(off, positions[3 * v], true);
      view.setFloat32(off + 4, positions[3 * v + 1], true);
      view.setFloat32(off + 8, positions[3 * v + 2], true);
      off += 12;
    }
    off += 2; // attribute byte count
  }
  return buffer;
}

function makeFreeSurferTriangle(coords, faces, { footer = '' } = {}) {
  const creator = new TextEncoder().encode('created by test\n\n');
  const footerBytes = footer ? new TextEncoder().encode(footer) : new Uint8Array(0);
  const headerLen = 3 + creator.length + 8;
  const bodyLen = coords.length * 4 + faces.length * 4;
  const buffer = new ArrayBuffer(headerLen + bodyLen + footerBytes.length);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  bytes[0] = 0xff;
  bytes[1] = 0xff;
  bytes[2] = 0xfe;
  bytes.set(creator, 3);
  let offset = 3 + creator.length;
  view.setUint32(offset, coords.length / 3, false);
  offset += 4;
  view.setUint32(offset, faces.length / 3, false);
  offset += 4;
  for (let i = 0; i < coords.length; i++) {
    view.setFloat32(offset, coords[i], false);
    offset += 4;
  }
  for (let i = 0; i < faces.length; i++) {
    view.setUint32(offset, faces[i], false);
    offset += 4;
  }
  if (footerBytes.length) bytes.set(footerBytes, offset);
  return buffer;
}

function makeCurv(values, { vertexCount = values.length, frames = 1 } = {}) {
  const buffer = new ArrayBuffer(15 + values.length * 4);
  const view = new DataView(buffer);
  view.setUint8(0, 255);
  view.setUint8(1, 255);
  view.setUint8(2, 255);
  view.setUint32(3, vertexCount, false);
  view.setUint32(7, vertexCount * 2, false);
  view.setUint32(11, frames, false);
  values.forEach((value, at) => view.setFloat32(15 + at * 4, value, false));
  return buffer;
}

function makeMgh(values, { width, height = 1, depth = 1, nframes = 1 }) {
  const headerBytes = 284;
  const buffer = new ArrayBuffer(headerBytes + values.length * 4);
  const view = new DataView(buffer);
  view.setInt32(0, 1, false); // version
  view.setInt32(4, width, false);
  view.setInt32(8, height, false);
  view.setInt32(12, depth, false);
  view.setInt32(16, nframes, false);
  view.setInt32(20, 3, false); // MRI_FLOAT
  for (let i = 0; i < values.length; i++) {
    view.setFloat32(headerBytes + i * 4, values[i], false);
  }
  return buffer;
}

function makeNifti1Scalar(values, { d1, d2 = 1, d3 = 1, d4 = 1 }) {
  const voxOffset = 352;
  const buffer = new ArrayBuffer(voxOffset + values.length * 4);
  const view = new DataView(buffer);
  view.setInt32(0, 348, true);
  view.setInt16(40, d4 > 1 ? 4 : 3, true);
  view.setInt16(42, d1, true);
  view.setInt16(44, d2, true);
  view.setInt16(46, d3, true);
  view.setInt16(48, d4, true);
  view.setInt16(70, 16, true); // float32
  view.setInt16(72, 32, true);
  view.setFloat32(108, voxOffset, true);
  view.setFloat32(112, 1, true);
  new TextEncoder().encodeInto('n+1\0', new Uint8Array(buffer, 344, 4));
  for (let i = 0; i < values.length; i++) {
    view.setFloat32(voxOffset + i * 4, values[i], true);
  }
  return buffer;
}

function makeGiftiOverlay(arrays) {
  const blocks = arrays.map(({
    intent = 'NIFTI_INTENT_SHAPE',
    dataType = 'NIFTI_TYPE_FLOAT32',
    dim0,
    dim1 = null,
    values
  }) => {
    const typed = dataType === 'NIFTI_TYPE_INT32'
      ? Int32Array.from(values)
      : Float32Array.from(values);
    const b64 = gzipSync(Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength)).toString('base64');
    const dimsAttr = dim1 !== null
      ? `Dimensionality="2" Dim0="${dim0}" Dim1="${dim1}"`
      : `Dimensionality="1" Dim0="${dim0}"`;
    return `<DataArray Intent="${intent}" DataType="${dataType}" ArrayIndexingOrder="RowMajorOrder" ${dimsAttr} Encoding="GZipBase64Binary" Endian="LittleEndian">\n<Data>${b64}</Data>\n</DataArray>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<GIFTI Version="1.0" NumberOfDataArrays="${arrays.length}">\n${blocks.join('\n')}\n</GIFTI>\n`;
}

const OCT_POS = [
  1, 0, 0,
  -1, 0, 0,
  0, 1, 0,
  0, -1, 0,
  0, 0, 1,
  0, 0, -1
];
const OCT_TRI = [
  0, 2, 4, 2, 1, 4, 1, 3, 4, 3, 0, 4,
  2, 0, 5, 1, 2, 5, 3, 1, 5, 0, 3, 5
];

test('loadMeshFromFile welds STL triangle soups and opens FreeSurfer surfaces with or without footer', async () => {
  const nv = makeStubNv();

  const stlFile = new File([makeBinaryStl(OCT_POS, OCT_TRI)], 'mesh.stl');
  const stlMesh = await loadMeshFromFile(nv, stlFile);
  assert.equal(stlMesh.pts.length / 3, 6);
  assert.equal(stlMesh.tris.length / 3, 8);
  const stlBoundary = findBoundaryVertices(stlMesh.tris, stlMesh.pts.length / 3);
  assert.equal(stlBoundary.reduce((sum, x) => sum + x, 0), 0);

  const noFooterFile = new File([makeFreeSurferTriangle(OCT_POS, OCT_TRI)], 'lh.pial');
  const noFooterMesh = await loadMeshFromFile(nv, noFooterFile);
  assert.equal(noFooterMesh.pts.length / 3, 6);
  assert.deepEqual(noFooterMesh.surfannotateTranslation, [0, 0, 0]);
  assert.deepEqual([...noFooterMesh.pts], OCT_POS);

  const tag = String.fromCharCode(0, 0, 0, 20);
  const withFooterFile = new File(
    [makeFreeSurferTriangle(OCT_POS, OCT_TRI, { footer: `${tag}valid = 1\ncras = 2 -3 4\n` })],
    'lh.pial'
  );
  const withFooterMesh = await loadMeshFromFile(nv, withFooterFile);
  assert.deepEqual(withFooterMesh.surfannotateTranslation, [2, -3, 4]);
  assert.equal(withFooterMesh.pts[0], 3);
  assert.equal(withFooterMesh.pts[1], -3);
  assert.equal(withFooterMesh.pts[2], 4);
});

test('loadOverlay keeps FreeSurfer units verbatim, inverts default shading for curv/sulc only, and validates format dimensions', async () => {
  const nv = makeStubNv();
  const mesh = await loadMeshFromFile(nv, new File([makeFreeSurferTriangle(OCT_POS, OCT_TRI)], 'lh.pial'));

  // FreeSurfer .thickness preserves real mm values and survives NaN at vertex 0 on normal gray.
  const thickness = [NaN, 2.9, 3.0, 2.2, 3.5, 0.5];
  const thickLayer = await loadOverlay(nv, mesh, new File([makeCurv(thickness)], 'lh.thickness'), { colormap: 'gray' });
  assert.ok(Number.isNaN(thickLayer.values[0]));
  assert.ok(Math.abs(thickLayer.values[1] - 2.9) < 1e-4);
  assert.equal(thickLayer.colormap, 'gray');
  assert.equal(thickLayer.global_min, 0.5);
  assert.equal(thickLayer.global_max, 3.5);

  // FreeSurfer .curv and .sulc keep real values and default to gray_inv so sulci draw dark.
  const curvValues = [-0.2, -0.1, 0.0, 0.1, 0.2, 0.3];
  const curvLayer = await loadOverlay(nv, mesh, new File([makeCurv(curvValues)], 'lh.curv'), { colormap: 'gray' });
  assert.ok(Math.abs(curvLayer.values[0] - -0.2) < 1e-4);
  assert.equal(curvLayer.colormap, 'gray_inv');
  assert.equal(isInvertedCurvSulcName('lh.sulc'), true);
  assert.equal(isInvertedCurvSulcName('lh.thickness'), false);

  // Genuine multi-map overlays (3-map func.gii and 3-frame MGH) load with 3 maps.
  const giiThree = makeGiftiOverlay([
    { intent: 'NIFTI_INTENT_TIME_SERIES', dim0: 6, values: [1, 2, 3, 4, 5, 6] },
    { intent: 'NIFTI_INTENT_TIME_SERIES', dim0: 6, values: [10, 20, 30, 40, 50, 60] },
    { intent: 'NIFTI_INTENT_TIME_SERIES', dim0: 6, values: [100, 200, 300, 400, 500, 600] }
  ]);
  const giiLayer = await loadOverlay(nv, mesh, new File([giiThree], 'lh.three.func.gii'), {});
  assert.equal(giiLayer.surfannotateFrames.count, 3);
  assert.deepEqual([...giiLayer.values], [1, 2, 3, 4, 5, 6]);

  const mghThree = makeMgh(
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
    { width: 6, nframes: 3 }
  );
  const mghLayer = await loadOverlay(nv, mesh, new File([mghThree], 'lh.three.mgh'), {});
  assert.equal(mghLayer.surfannotateFrames.count, 3);
  assert.deepEqual([...mghLayer.values], [1, 2, 3, 4, 5, 6]);

  // Single-map files for another mesh whose length is 2x vertexCount must be refused (both as overlay and as mask).
  const doubleMgh = new File([makeMgh(new Array(12).fill(1), { width: 12, nframes: 1 })], 'bothhemi.mgh');
  const doubleGii = new File([makeGiftiOverlay([{ dim0: 12, values: new Array(12).fill(1) }])], 'bothhemi.shape.gii');
  const doubleNii = new File([makeNifti1Scalar(new Array(12).fill(1), { d1: 12, d4: 1 })], 'bothhemi.nii');
  for (const wrongFile of [doubleMgh, doubleGii, doubleNii]) {
    await assert.rejects(loadOverlay(nv, mesh, wrongFile, {}), /belongs to a different mesh/);
    await assert.rejects(readLayerValues(mesh, wrongFile), /belongs to a different mesh/);
  }

  // GIfTI NODE_INDEX and RGB_VECTOR arrays are refused rather than split into fake maps.
  const nodeIndexGii = new File([makeGiftiOverlay([
    { intent: 'NIFTI_INTENT_NODE_INDEX', dataType: 'NIFTI_TYPE_INT32', dim0: 6, values: [0, 1, 2, 3, 4, 5] },
    { intent: 'NIFTI_INTENT_SHAPE', dim0: 6, values: [1, 2, 3, 4, 5, 6] }
  ])], 'nodeindex.func.gii');
  await assert.rejects(loadOverlay(nv, mesh, nodeIndexGii, {}), /NIFTI_INTENT_NODE_INDEX/);

  const rgbGii = new File([makeGiftiOverlay([
    { intent: 'NIFTI_INTENT_RGB_VECTOR', dim0: 6, dim1: 3, values: new Array(18).fill(0.5) }
  ])], 'rgb.func.gii');
  await assert.rejects(loadOverlay(nv, mesh, rgbGii, {}), /RGB or vector/);

  // FreeSurfer NIfTI-1 overlays with >32,767 vertices store dim[1] = -1 and the true count in glmin.
  const fsBigNii = new ArrayBuffer(352 + 4);
  const fsBigView = new DataView(fsBigNii);
  fsBigView.setInt32(0, 348, true);
  fsBigView.setInt16(40, 3, true);
  fsBigView.setInt16(42, -1, true);
  fsBigView.setInt16(44, 1, true);
  fsBigView.setInt16(46, 1, true);
  fsBigView.setInt32(144, 163842, true); // glmin
  await assert.rejects(
    loadOverlay(nv, mesh, new File([fsBigNii], 'big.nii'), {}),
    /163842 values/,
  );
});

function makeCifti2({ models, nFrames = 1, matrixValues, multiline = false }) {
  const sep = multiline ? '\n' : '';
  const mapTags = Array.from({ length: nFrames }, (_, i) =>
    `<NamedMap>${sep}<MapName>map_${i + 1}</MapName>${sep}</NamedMap>`).join(sep);
  const modelTags = models.map((m) =>
    `<BrainModel IndexOffset="${m.offset}" IndexCount="${m.indices.length}" ModelType="CIFTI_MODEL_TYPE_SURFACE" BrainStructure="${m.structure}" SurfaceNumberOfVertices="${m.surfaceVerts}">${sep}<VertexIndices>${m.indices.join(' ')}</VertexIndices>${sep}</BrainModel>`
  ).join(sep);
  const xml = `<CIFTI Version="2.0">${sep}<Matrix>${sep}<MatrixIndicesMap AppliesToMatrixDimension="0" IndicesMapToDataType="CIFTI_INDEX_TYPE_SCALARS">${sep}${mapTags}${sep}</MatrixIndicesMap>${sep}<MatrixIndicesMap AppliesToMatrixDimension="1" IndicesMapToDataType="CIFTI_INDEX_TYPE_BRAIN_MODELS">${sep}${modelTags}${sep}</MatrixIndicesMap>${sep}</Matrix>${sep}</CIFTI>`;
  const xmlBytes = new TextEncoder().encode(xml);
  // Pad vox_offset to 16-byte alignment past 552 + xmlBytes.length.
  const voxOffset = Math.ceil((552 + xmlBytes.length + 1) / 16) * 16;
  const totalBytes = voxOffset + matrixValues.length * 4;
  const buffer = new ArrayBuffer(totalBytes);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  view.setInt32(0, 540, true);
  new TextEncoder().encodeInto('n+2\0', bytes.subarray(4, 8));
  view.setInt16(12, 16, true); // float32
  view.setInt16(14, 32, true);
  const totalRows = models.reduce((s, m) => s + m.indices.length, 0);
  const dims = [6, 1, 1, 1, 1, nFrames, totalRows, 1];
  for (let i = 0; i < 8; i++) view.setBigInt64(16 + i * 8, BigInt(dims[i]), true);
  view.setBigInt64(168, BigInt(voxOffset), true);
  bytes[540] = 1; // extender present
  view.setInt32(544, voxOffset - 544, true); // esize
  view.setInt32(548, 32, true); // CIFTI ecode
  bytes.set(xmlBytes, 552);
  for (let i = 0; i < matrixValues.length; i++) {
    view.setFloat32(voxOffset + i * 4, matrixValues[i], true);
  }
  return buffer;
}

test('loadOverlay and readLayerValues read both single-line NiBabel and multi-line Workbench CIFTI files and refuse unmatched structures', async () => {
  const nv = makeStubNv();
  const lhMesh = await loadMeshFromFile(nv, new File([makeFreeSurferTriangle(OCT_POS, OCT_TRI)], 'lh.pial'));
  const rhMesh = await loadMeshFromFile(nv, new File([makeFreeSurferTriangle(OCT_POS, OCT_TRI)], 'rh.pial'));

  // Two maps on vertices [1, 3, 5] for LEFT and [0, 2] for RIGHT (interleaved by brainordinate: [m0, m1]).
  const models = [
    { structure: 'CIFTI_STRUCTURE_CORTEX_LEFT', surfaceVerts: 6, offset: 0, indices: [1, 3, 5] },
    { structure: 'CIFTI_STRUCTURE_CORTEX_RIGHT', surfaceVerts: 6, offset: 3, indices: [0, 2] }
  ];
  const matrixValues = [
    2.5, 10.5, // L v1
    3.5, 11.5, // L v3
    4.5, 12.5, // L v5
    -2.0, -8.0, // R v0
    -3.0, -9.0  // R v2
  ];

  const nibabelCifti = new File([makeCifti2({ models, nFrames: 2, matrixValues, multiline: false })], 'two.dscalar.nii');
  const wbCifti = new File([makeCifti2({ models, nFrames: 2, matrixValues, multiline: true })], 'twowb.dscalar.nii');

  for (const file of [nibabelCifti, wbCifti]) {
    lhMesh.layers = [];
    const lhLayer = await loadOverlay(nv, lhMesh, file, {});
    assert.equal(lhLayer.surfannotateFrames.count, 2);
    assert.deepEqual([...lhLayer.values], [0, 2.5, 0, 3.5, 0, 4.5]);
    assert.deepEqual([...lhLayer.surfannotateFrames.values.subarray(6, 12)], [0, 10.5, 0, 11.5, 0, 12.5]);

    const lhMaskVals = await readLayerValues(lhMesh, file);
    assert.deepEqual([...lhMaskVals], [0, 2.5, 0, 3.5, 0, 4.5]);

    rhMesh.layers = [];
    const rhLayer = await loadOverlay(nv, rhMesh, file, {});
    assert.deepEqual([...rhLayer.values], [-2, 0, -3, 0, 0, 0]);
  }

  // Right-only CIFTI loaded onto a left hemisphere is refused instead of silently returning zeros.
  const rightOnly = new File([makeCifti2({
    models: [{ structure: 'CIFTI_STRUCTURE_CORTEX_RIGHT', surfaceVerts: 6, offset: 0, indices: [0, 2] }],
    nFrames: 1,
    matrixValues: [1.5, 2.5],
    multiline: false
  })], 'rh_only.dscalar.nii');
  await assert.rejects(loadOverlay(nv, lhMesh, rightOnly, {}), /No data for this surface's structure/);
  await assert.rejects(readLayerValues(lhMesh, rightOnly), /No data for this surface's structure/);
});
