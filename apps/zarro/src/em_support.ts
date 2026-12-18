export interface VolumeHeaderMetrics {
  dims: ArrayLike<number>
  pixDims: ArrayLike<number>
  xyzt_units: number
}

export interface VolumeScaleCalibration {
  isCalibrated: boolean
  isNanometerScale: boolean
  rulerUnits: 'nm' | 'auto'
  annotationCalibration: {
    scale: number
    lengthUnit: string
    areaUnit: string
  } | null
}

const EM_VOLUME_PATTERN =
  /\.(?:mrc|map|ccp4|rec|mrcs|st|ali)(?:\.gz)?$|\.(?:dm3|dm4)$/i

const EM_STACK_SLICE_PATTERN = /\.(?:tiff?|dm3|dm4|mrc|mrcs)$/i

const NIFTI_UNITS_METER = 1
const NIFTI_UNITS_MM = 2
const NIFTI_UNITS_MICRON = 3

function stripQueryAndHash(nameOrUrl: string): string {
  const withoutHash = nameOrUrl.split('#', 1)[0] ?? nameOrUrl
  return withoutHash.split('?', 1)[0] ?? withoutHash
}

export function isEmVolumeName(nameOrUrl: string): boolean {
  return EM_VOLUME_PATTERN.test(stripQueryAndHash(nameOrUrl).trim())
}

export function isEmStackSliceName(name: string): boolean {
  return EM_STACK_SLICE_PATTERN.test(stripQueryAndHash(name).trim())
}

export function shouldStackEmFiles(
  files: readonly Pick<File, 'name'>[],
): boolean {
  return (
    files.length > 1 && files.every((file) => isEmStackSliceName(file.name))
  )
}

/**
 * Derive NiiVue ruler units and annotation calibration for EM and microscopy
 * volumes. Matches NiiVue's demo-ext-em threshold: switch to nanometres when
 * the X physical span is below 2 µm.
 */
export function volumeScaleCalibration(
  hdr: VolumeHeaderMetrics | null | undefined,
  fileName = '',
): VolumeScaleCalibration {
  if (!hdr) {
    return {
      isCalibrated: true,
      isNanometerScale: false,
      rulerUnits: 'auto',
      annotationCalibration: null,
    }
  }
  const spaceUnit = hdr.xyzt_units & 7
  const pixX = Number(hdr.pixDims[1]) || 0
  const pixY = Number(hdr.pixDims[2]) || 0
  const dimX = Number(hdr.dims[1]) || 0
  const isUncalibratedTiff =
    /\.tiff?(\.gz)?$/i.test(stripQueryAndHash(fileName)) &&
    pixX === 1 &&
    pixY === 1
  const isCalibrated = spaceUnit !== 0 && !isUncalibratedTiff
  if (!isCalibrated) {
    return {
      isCalibrated: false,
      isNanometerScale: false,
      rulerUnits: 'auto',
      annotationCalibration: {
        scale: 1,
        lengthUnit: 'px',
        areaUnit: 'px²',
      },
    }
  }

  let spanUm = Number.POSITIVE_INFINITY
  let toNmScale = 1
  if (spaceUnit === NIFTI_UNITS_MICRON) {
    spanUm = dimX * pixX
    toNmScale = 1000
  } else if (spaceUnit === NIFTI_UNITS_MM) {
    spanUm = dimX * pixX * 1000
    toNmScale = 1_000_000
  } else if (spaceUnit === NIFTI_UNITS_METER) {
    spanUm = dimX * pixX * 1_000_000
    toNmScale = 1_000_000_000
  }

  const isNanometerScale = Number.isFinite(spanUm) && spanUm > 0 && spanUm < 2
  return {
    isCalibrated: true,
    isNanometerScale,
    rulerUnits: isNanometerScale ? 'nm' : 'auto',
    annotationCalibration: isNanometerScale
      ? { scale: toNmScale, lengthUnit: 'nm', areaUnit: 'nm²' }
      : null,
  }
}

/** Format a physical length in millimetres as nm, µm, or mm. */
export function formatPhysicalLengthMM(millimetres: number): string {
  if (!Number.isFinite(millimetres) || millimetres <= 0) return '0 µm'
  if (millimetres < 0.001) {
    const nanometres = millimetres * 1_000_000
    return `${Number(nanometres.toPrecision(3))} nm`
  }
  if (millimetres < 1) {
    const micrometres = millimetres * 1000
    return `${Number(micrometres.toPrecision(3))} µm`
  }
  return `${Number(millimetres.toPrecision(3))} mm`
}
