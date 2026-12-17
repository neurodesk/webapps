import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatPhysicalLengthMM,
  isEmVolumeName,
  shouldStackEmFiles,
  volumeScaleCalibration,
} from '../src/em_support.ts'

test('isEmVolumeName detects MRC, CCP4, gzipped maps, and Gatan DM3/DM4 files while ignoring OME-Zarr', () => {
  assert.equal(isEmVolumeName('emd_2225.map.gz'), true)
  assert.equal(isEmVolumeName('https://data.niivue.com/em/3view-crop.dm4?v=1'), true)
  assert.equal(isEmVolumeName('tomogram.rec'), true)
  assert.equal(isEmVolumeName('tilt_series.mrcs.gz'), true)
  assert.equal(isEmVolumeName('https://example.org/specimen.ome.zarr'), false)
})

test('shouldStackEmFiles detects multi-slice EM stacks without stacking single volumes or mixed non-slice files', () => {
  assert.equal(
    shouldStackEmFiles([{ name: 'slice_0001.tif' }, { name: 'slice_0002.tif' }]),
    true,
  )
  assert.equal(shouldStackEmFiles([{ name: 'single.mrc' }]), false)
  assert.equal(
    shouldStackEmFiles([{ name: 'slice_0001.tif' }, { name: 'notes.txt' }]),
    false,
  )
})

test('volumeScaleCalibration switches sub-2-micron EM volumes to nanometres and marks uncalibrated files as pixels', () => {
  const cryoEm = volumeScaleCalibration({
    dims: [3, 256, 256, 256],
    pixDims: [0, 0.000122, 0.000122, 0.000122],
    xyzt_units: 3, // microns -> 0.031 um span
  })
  assert.equal(cryoEm.isCalibrated, true)
  assert.equal(cryoEm.isNanometerScale, true)
  assert.equal(cryoEm.rulerUnits, 'nm')
  assert.deepEqual(cryoEm.annotationCalibration, {
    scale: 1000,
    lengthUnit: 'nm',
    areaUnit: 'nm²',
  })

  const mmNanoZarr = volumeScaleCalibration({
    dims: [3, 128, 128, 64],
    pixDims: [0, 0.000008, 0.000008, 0.000008], // 8 nm in mm -> 1.024 um span
    xyzt_units: 2,
  })
  assert.equal(mmNanoZarr.isNanometerScale, true)
  assert.equal(mmNanoZarr.annotationCalibration?.scale, 1_000_000)

  const macroMri = volumeScaleCalibration({
    dims: [3, 256, 256, 256],
    pixDims: [0, 0.2, 0.2, 0.2],
    xyzt_units: 2,
  })
  assert.equal(macroMri.isNanometerScale, false)
  assert.equal(macroMri.rulerUnits, 'auto')
  assert.equal(macroMri.annotationCalibration, null)

  const uncalibrated = volumeScaleCalibration({
    dims: [3, 512, 512, 1],
    pixDims: [0, 1, 1, 1],
    xyzt_units: 0,
  })
  assert.equal(uncalibrated.isCalibrated, false)
  assert.equal(uncalibrated.annotationCalibration?.lengthUnit, 'px')
})

test('formatPhysicalLengthMM formats nanometres, micrometres, and millimetres', () => {
  assert.equal(formatPhysicalLengthMM(0.00025), '250 nm')
  assert.equal(formatPhysicalLengthMM(0.015), '15 µm')
  assert.equal(formatPhysicalLengthMM(2.5), '2.5 mm')
})
