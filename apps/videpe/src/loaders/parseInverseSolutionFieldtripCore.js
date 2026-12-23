import { read as readmat } from 'mat-for-js';
import {
  findSourceGridBasis,
  mapPositionsToGridIndices,
  buildAffineMatrix,
  detectInverseSolutionMethod,
} from '@/utils/inverseSolutionGridUtils';
import { vectorLength } from '@/utils/arrayAndMatrixMathUtils';
import { findDuplicateChannelNames } from '@/utils/channelNameUtils';

/**
 * Extracts indices of inside-brain sources from the binary mask in O(N) time.
 *
 * @param {ArrayLike<number|boolean>} insideMask
 * @returns {number[]}
 */
export function extractInsideSourceIndices(insideMask) {
  const indicesInsideSources = [];
  for (let idx = 0; idx < insideMask.length; idx++) {
    if (insideMask[idx]) {
      indicesInsideSources.push(idx);
    }
  }
  return indicesInsideSources;
}

/**
 * Parses a FieldTrip *_inversefilters.mat ArrayBuffer into VIDEPE's inverse-solution shape.
 * Pure (DOM- and NiiVue-free) so it can execute inside a Web Worker or on the main thread.
 *
 * @param {ArrayBuffer} arrayBuffer
 * @param {string} fileName
 * @returns {object}
 */
export function parseInverseSolutionFieldtripBuffer(arrayBuffer, fileName) {
  const result = readmat(arrayBuffer);
  if (!result.data.inverse_filters) {
    throw new Error(
      `${fileName} does not contain an inverse_filters struct — expected a FieldTrip *_inversefilters.mat export for Electrical Source Imaging (ESI).`
    );
  }

  const sourcePositions = result.data.inverse_filters.pos;
  if (!sourcePositions?.length) {
    throw new Error(`${fileName} has a missing/empty 'pos' array.`);
  }
  const sourceFilters = result.data.inverse_filters.filter;
  if (!sourceFilters?.length) {
    throw new Error(`${fileName} has a missing/empty 'filter' array.`);
  }
  const insideMask = result.data.inverse_filters.inside;
  if (!insideMask?.length) {
    throw new Error(`${fileName} has a missing/empty 'inside' array.`);
  }
  const inverseSolutionChannelNames = result.data.inverse_filters.elec?.label;
  if (!inverseSolutionChannelNames?.length) {
    throw new Error(
      `${fileName} has a missing/empty 'elec.label' array.\nPlease provide channel names inside inverse solution file.`
    );
  }
  const duplicateChannelNames = findDuplicateChannelNames(inverseSolutionChannelNames);
  if (duplicateChannelNames.length > 0) {
    throw new Error(
      `Duplicate inverse solution channel name(s): ${duplicateChannelNames.join(', ')}. Each channel must have a unique name.`
    );
  }

  const nChannels = inverseSolutionChannelNames.length;
  const indicesInsideSources = extractInsideSourceIndices(insideMask);
  const nInsideSources = indicesInsideSources.length;

  const insideSourcePositions = new Array(nInsideSources);
  for (let i = 0; i < nInsideSources; i++) {
    insideSourcePositions[i] = sourcePositions[indicesInsideSources[i]];
  }

  const flatSourceFilters = new Float64Array(nInsideSources * 3 * nChannels);
  for (let iSource = 0; iSource < nInsideSources; iSource++) {
    const filter = sourceFilters[indicesInsideSources[iSource]];
    const sourceOffset = iSource * 3 * nChannels;
    for (let row = 0; row < 3; row++) {
      const rowOffset = sourceOffset + row * nChannels;
      const filterRow = filter[row];
      for (let iChannel = 0; iChannel < nChannels; iChannel++) {
        flatSourceFilters[rowOffset + iChannel] = filterRow[iChannel];
      }
    }
  }

  const { anchor, basis, gridSpacing } = findSourceGridBasis(insideSourcePositions);
  const { sourceVolumeIndices, gridDimensions, minCorner } = mapPositionsToGridIndices(
    insideSourcePositions,
    anchor,
    basis
  );
  const pixDims = basis.map(vectorLength);
  const affine = buildAffineMatrix(anchor, basis, minCorner);

  return {
    format: 'FieldTrip',
    inverseSolutionMethod: detectInverseSolutionMethod(fileName),
    sourcePositions,
    insideMask,
    inverseSolutionChannelNames,
    indicesInsideSources,
    insideSourcePositions,
    flatSourceFilters,
    nInsideSources,
    nChannels,
    sourceVolumeIndices,
    gridDimensions,
    gridSpacing,
    pixDims,
    affine,
  };
}
