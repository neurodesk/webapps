import { expect, test } from '@playwright/test'
import openingView from '../opening.json' with { type: 'json' }

// A scaled-down LEC stack with the real strip overlap, chunk edges and aspect
// ratio. Keep the Z extent small so the test can serve uncompressed chunks.
const widths = [5297, 2649, 1325, 663]
const edges = [128, 128, 64, 32]
const stripPitch = 229.5
const stores = Array.from({ length: 10 }, (_, i) =>
  `https://dandiarchive.s3.amazonaws.com/zarr/00000000-0000-4000-8000-${String(i).padStart(12, '0')}/`,
)
const archiveUrl = /^https:\/\/dandiarchive\.s3(?:\.(?:dualstack\.)?us-east-2)?\.amazonaws\.com\/zarr\//

function archiveKey(route) {
  return route.request().url().replace(archiveUrl, 'https://dandiarchive.s3.amazonaws.com/zarr/')
}

function metadataFor(strip, slabs) {
  const datasets = widths.map((_, level) => {
    const scale = 2 ** level
    return {
      path: String(level),
      coordinateTransformations: [
        { type: 'scale', scale: [scale, 1.414 * scale, scale] },
        { type: 'translation', translation: [0, 1.414 * stripPitch * strip, 0] },
      ],
    }
  })
  const metadata = {
    '.zgroup': { zarr_format: 2 },
    '.zattrs': {
      multiscales: [{
        version: '0.4',
        axes: ['z', 'y', 'x'].map((name) => ({ name, unit: 'micrometer' })),
        datasets,
      }],
    },
  }
  widths.forEach((width, level) => {
    const depth = 16 / 2 ** level
    metadata[`${level}/.zarray`] = {
      zarr_format: 2,
      shape: [depth, 256 / 2 ** level, width],
      chunks: [depth / slabs, edges[level], edges[level]],
      dtype: '|u1',
      compressor: null,
      fill_value: 0,
      order: 'C',
      filters: null,
      dimension_separator: '/',
    }
    metadata[`${level}/.zattrs`] = {}
  })
  return { zarr_consolidated_format: 1, metadata }
}

function centerPixel(canvas) {
  return canvas.evaluate((element) => {
    const gl = element.getContext('webgl2')
    const pixel = new Uint8Array(4)
    gl.readPixels(element.width >> 1, element.height >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    return pixel[0]
  })
}

async function routeStack(page, { slabs = 1, opening, hold, revision }) {
  const metadata = []
  const allMetadata = Promise.withResolvers()
  const chunks = []
  const headers = {
    'access-control-allow-origin': '*',
    'cross-origin-resource-policy': 'cross-origin',
  }
  await page.context().route('https://api.dandiarchive.org/api/zarr/**', async (route) => {
    if (!revision) return route.abort()
    const id = route.request().url().split('/').at(-2)
    return route.fulfill({ headers, json: {
      zarr_id: id, status: 'Complete', checksum: `${'a'.repeat(32)}-10--${revision()}`,
    } })
  })
  await page.context().route(archiveUrl, async (route) => {
    const url = archiveKey(route)
    const strip = stores.findIndex((root) => url.startsWith(root))
    if (strip < 0) return route.abort()
    const key = url.slice(stores[strip].length)
    if (key === '.zmetadata') {
      metadata.push(strip)
      if (metadata.length === stores.length) allMetadata.resolve()
      await opening
      return route.fulfill({ headers, json: metadataFor(strip, slabs) })
    }
    if (!/^\d+\/\d+\/\d+\/\d+$/.test(key)) {
      metadata.push(key)
      return route.fulfill({ headers, status: 404 })
    }
    const [level, z, y, x] = key.split('/').map(Number)
    chunks.push({ strip, level, z, y, x })
    await hold({ strip, level, z, y, x })
    const pixels = edges[level] ** 2
    const depth = 16 / 2 ** level / slabs
    const body = Buffer.alloc(pixels * depth)
    for (let slice = 0; slice < depth; slice++) {
      const intensity = 40 + strip * 14 + (z * depth + slice) * 2 ** level + (revision?.() ?? 0)
      body.fill(intensity, slice * pixels, (slice + 1) * pixels)
    }
    return route.fulfill({ headers, contentType: 'application/octet-stream', body })
  })
  const query = new URLSearchParams({ source: 'dandi', layout: '34', level: '3', wl: '100', ww: '200' })
  query.set('layers', JSON.stringify([{ id: 'stain-lec', name: 'LEC', source: 'dandi', storeUrls: stores }]))
  return { metadata, allMetadata: allMetadata.promise, chunks, url: `/?${query}` }
}

test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 })

test('a first-visit isolation reload only opens the DANDI layer on the lasting page', async ({ page }) => {
  test.setTimeout(60_000)
  const opening = Promise.withResolvers()
  const { url, metadata, allMetadata } = await routeStack(page, { opening: opening.promise, hold: () => {} })
  // GitHub Pages relies on the isolation worker instead of server headers.
  await page.route('**/zarro/?**', async (route) => {
    const response = await route.fetch()
    const headers = response.headers()
    delete headers['cross-origin-opener-policy']
    delete headers['cross-origin-embedder-policy']
    await route.fulfill({ response, headers })
  }, { times: 1 })
  await page.addInitScript(() => {
    if (!window.crossOriginIsolated) sessionStorage.setItem('unisolatedVisit', 'yes')
  })
  try {
    await page.goto('/zarro' + url, { waitUntil: 'commit' })
    await page.waitForFunction(() => window.crossOriginIsolated)
    expect(await page.evaluate(() => sessionStorage.getItem('unisolatedVisit'))).toBe('yes')
    let metadataTimer
    await Promise.race([
      allMetadata,
      new Promise((_, reject) => {
        metadataTimer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${stores.length} DANDI metadata requests (received ${metadata.length})`)),
          25_000,
        )
      }),
    ]).finally(() => clearTimeout(metadataTimer))
    opening.resolve()
    await page.locator('[data-plane="axial"][data-level="2"]').waitFor({ state: 'attached' })
    expect(metadata.slice().sort()).toEqual(stores.map((_, i) => i))
  } finally {
    opening.resolve()
  }
})

test('NVSlide paints the centre of a translated DANDI stack first and follows the zoomed region', async ({ page }) => {
  test.setTimeout(60_000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const opening = Promise.withResolvers()
  const viewer = Promise.withResolvers()
  // Delay the large module. All metadata should be in flight before the
  // viewer can run, and its eventual reads should use those same responses.
  await page.context().route('**/assets/viewer-*.js', async (route) => {
    await viewer.promise
    await route.continue()
  })
  const outer = Promise.withResolvers()
  const { metadata, chunks, url } = await routeStack(page, {
    opening: opening.promise,
    // Only the two overlapping chunks needed at the initial centre can finish.
    hold: ({ level, x, strip }) =>
      level === 2 && x === 10 && [4, 5].includes(strip) ? undefined : outer.promise,
  })
  const axial = page.locator('[data-plane="axial"]')
  const canvas = axial.locator('canvas')
  try {
    const loadingViewer = page.waitForRequest('**/assets/viewer-*.js')
    // An invalid compact state must fall back to the explicit outer layer.
    await page.goto(url + '&state=gz.invalid', { waitUntil: 'commit' })
    await loadingViewer
    await expect.poll(() => metadata.length).toBe(stores.length)
    expect(metadata.slice().sort()).toEqual(stores.map((_, i) => i))
    expect(chunks).toHaveLength(0)
    viewer.resolve()
    await page.waitForLoadState('domcontentloaded')
    opening.resolve()
    await expect(axial).toHaveAttribute('data-level', '2')
    await expect.poll(() => centerPixel(canvas)).toBeGreaterThan(80)
    expect(chunks.length).toBeLessThanOrEqual(16)
    const centre = chunks.slice(0, 8).filter(({ level, x }) => level === 2 && x === 10)
    expect(centre.map(({ strip }) => strip)).toEqual(expect.arrayContaining([4, 5]))
    await expect(page.locator('#niftiEstimate')).toHaveAttribute('data-level', '2')
  } finally {
    viewer.resolve()
    opening.resolve()
    outer.resolve()
  }
  await expect(page.locator('.nvslide-pane[data-pending="0"]')).toHaveCount(3, { timeout: 25_000 })
  // The overview's native chunks cover all Z, including the two side views.
  await expect(page.locator('.nvslide-pane[data-level="2"]')).toHaveCount(3)
  expect(metadata).toHaveLength(stores.length)
  expect(errors).toEqual([])
  expect(chunks).toHaveLength(stores.length * Math.ceil(widths[2] / edges[2]))
  expect(new Set(chunks.map((chunk) => JSON.stringify(chunk))).size).toBe(chunks.length)

  const before = chunks.length
  const estimate = page.locator('#niftiEstimate')
  const coronal = page.locator('[data-plane="coronal"]')

  // The side pane remains fitted while its overlay tracks the selected Z.
  // Different intensities at each Z rule out displaying the old GPU texture.
  const crosshairY = () => coronal.locator('.nvslide-crosshair').evaluate(
    (element) => parseFloat(element.style.getPropertyValue('--crosshair-y')),
  )
  const initialY = await crosshairY()
  const initialPixel = await centerPixel(canvas)
  const sideFraming = await coronal.getAttribute('data-framing')
  await page.locator('#axialSlice').fill('0')
  await expect.poll(() => centerPixel(canvas)).toBeLessThan(initialPixel)
  await expect.poll(crosshairY).toBeGreaterThan(initialY)
  await expect(coronal).toHaveAttribute('data-framing', sideFraming)
  await page.locator('#axialSlice').fill('1')
  await expect.poll(() => centerPixel(canvas)).toBeGreaterThan(initialPixel)
  await expect.poll(crosshairY).toBeLessThan(initialY)
  await expect(axial).toHaveAttribute('data-pending', '0')
  expect(chunks).toHaveLength(before)

  await coronal.locator('canvas').focus()
  await expect(estimate).toHaveAttribute('data-level', '2')
  await expect(coronal).toHaveAttribute('data-active', 'true')
  await canvas.focus()
  await expect(estimate).toHaveAttribute('data-level', '2')
  const zoomSteps = await canvas.evaluate(async (element) => {
    performance.clearResourceTimings()
    const rect = element.getBoundingClientRect()
    const pane = element.closest('[data-plane="axial"]')
    const steps = []
    for (let step = 0; step < 4; step++) {
      const startedAt = performance.now()
      element.dispatchEvent(new WheelEvent('wheel', {
        clientX: rect.left + rect.width * 0.7,
        clientY: rect.top + rect.height * 0.35,
        deltaY: -260,
        cancelable: true,
      }))
      await new Promise(requestAnimationFrame)
      steps.push({ startedAt, framing: pane.dataset.framing })
    }
    return steps
  })
  await expect(axial).toHaveAttribute('data-level', '0')
  await expect(axial).toHaveAttribute('data-pending', '0', { timeout: 15_000 })
  const framing = await axial.getAttribute('data-framing')
  const [u, v] = framing.split(',').map(Number)
  expect(u).toBeGreaterThan(0.65)
  expect(v).toBeGreaterThan(0.55)
  const centerX = u * widths[0]
  const centerY = v * Math.ceil(9 * stripPitch + 256)
  const detail = chunks.slice(before).filter(({ level }) => level === 0)
  const firstDetailAt = await page.evaluate(() => {
    const starts = performance.getEntriesByType('resource')
      .filter((entry) => /\/zarr\/00000000-0000-4000-8000-\d+\/0\/\d+\/\d+\/\d+$/.test(entry.name))
      .map((entry) => entry.startTime)
    return starts.length ? Math.min(...starts) : null
  })
  expect(firstDetailAt).not.toBeNull()
  // If slow frames exceeded the gesture debounce before the final wheel step,
  // level-0 loading legitimately started for the step active at that moment.
  const firstDetailStep = zoomSteps.findLast(({ startedAt }) => startedAt <= firstDetailAt)
  expect(firstDetailStep?.framing).toBeTruthy()
  const [firstU, firstV] = firstDetailStep.framing.split(',').map(Number)
  const firstCenterX = firstU * widths[0]
  const firstCenterY = firstV * Math.ceil(9 * stripPitch + 256)
  const firstCenterColumn = Math.floor(firstCenterX / edges[0])
  expect(detail.slice(0, 6).some(({ strip, x, y }) =>
    x === firstCenterColumn && y === Math.floor((firstCenterY - strip * stripPitch) / edges[0]),
  )).toBe(true)
  await expect(estimate).toHaveAttribute('data-level', '0')
  const [width, height] = (await estimate.getAttribute('data-shape')).split(',').map(Number)
  for (const { strip, x, y } of detail) {
    // A tile crossing a screen edge can include a second translated strip.
    const xDistance = Math.abs((x + 0.5) * edges[0] - centerX)
    const yDistance = Math.abs(strip * stripPitch + (y + 0.5) * edges[0] - centerY)
    expect(xDistance).toBeLessThan(width / 2 + edges[0])
    expect(yDistance).toBeLessThan(height / 2 + 2 * edges[0])
  }
  // Every Z slice of a strip is in the same native slab. Changing only Z
  // should reuse it, even though NVSlide creates a new plane source.
  const beforeStep = chunks.length
  await page.locator('#axialSlice').fill('0')
  await expect(axial).toHaveAttribute('data-slice', '0')
  await expect(axial).toHaveAttribute('data-framing', framing)
  await expect(axial).toHaveAttribute('data-pending', '0')
  await expect.poll(() => centerPixel(canvas)).toBeGreaterThan(80)
  expect(chunks.slice(beforeStep)).toEqual([])

  // Pan left by half a viewport. Only the newly exposed columns need data.
  const box = await canvas.boundingBox()
  const middle = box.y + box.height / 2
  await page.mouse.move(box.x + box.width * 0.25, middle)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.75, middle, { steps: 5 })
  await page.mouse.up()
  await expect(axial).not.toHaveAttribute('data-framing', framing)
  await expect(axial).toHaveAttribute('data-pending', '0', { timeout: 15_000 })
  const leftmost = Math.min(...detail.map(({ x }) => x))
  const pan = chunks.slice(beforeStep).filter(({ level }) => level === 0)
  expect(pan.length).toBeGreaterThan(0)
  expect(pan.every(({ x }) => x < leftmost)).toBe(true)

  const beforeReset = chunks.length
  await canvas.dispatchEvent('dblclick')
  await expect(axial).toHaveAttribute('data-level', '2')
  await expect(axial).toHaveAttribute('data-pending', '0')
  expect(chunks.slice(beforeReset)).toEqual([])

  // The shared overview must give way to independent zoom in the side pane.
  await coronal.locator('canvas').dispatchEvent('wheel', { deltaY: -1100 })
  await expect(coronal).toHaveAttribute('data-level', '0')
  await expect(coronal).toHaveAttribute('data-pending', '0', { timeout: 15_000 })
  await expect(estimate).toHaveAttribute('data-level', '0')
  await expect(axial).toHaveAttribute('data-level', '2')
})

test('an off-centre zoom can replace in-flight overview reads across multiple depth slabs', async ({ page }) => {
  const overview = Promise.withResolvers()
  const { chunks, url } = await routeStack(page, {
    slabs: 2,
    hold: ({ level }) => level === 0 ? undefined : overview.promise,
  })
  const axial = page.locator('[data-plane="axial"]')
  const canvas = axial.locator('canvas')
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await expect(axial).toHaveAttribute('data-level', '2')
    await expect(page.locator('[data-plane="coronal"]')).toHaveAttribute('data-level', '3')
    await expect.poll(() => chunks.length).toBe(8)
    const box = await canvas.boundingBox()
    await canvas.dispatchEvent('wheel', {
      clientX: box.x + box.width * 0.7,
      clientY: box.y + box.height * 0.35,
      deltaY: -1040,
    })
    await expect(axial).toHaveAttribute('data-level', '0')
    // No overview response has been released. Stale reads must relinquish
    // their slots for the new centre to become visible.
    await expect.poll(() => centerPixel(canvas)).toBeGreaterThan(80)
    expect(chunks.slice(8).some(({ level, z }) => level === 0 && z === 1)).toBe(true)
  } finally {
    overview.resolve()
  }
})

test('off-centre zoom starts the pointer and centre together and releases both on reset', async ({ page }) => {
  // A rectangular grid, with no DANDI routing, overlaps or prepared planes.
  const root = 'https://volumes.test/pyramid.ome.zarr/'
  const data = metadataFor(0, 1)
  const datasets = data.metadata['.zattrs'].multiscales[0].datasets
  for (let level = 0; level < 5; level++) {
    const scale = 2 ** level
    datasets[level] = {
      path: String(level),
      coordinateTransformations: [{ type: 'scale', scale: [8, scale, scale] }],
    }
    data.metadata[`${level}/.zarray`] = {
      ...data.metadata['0/.zarray'],
      shape: [16, 8192 / scale, 16384 / scale], chunks: [2, 64, 128], dimension_separator: '.',
    }
    data.metadata[`${level}/.zattrs`] = {}
  }
  const detail = Promise.withResolvers()
  const chunk = Buffer.alloc(2 * 64 * 128, 120)
  await page.context().route(root + '**', async route => {
    const headers = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' }
    const key = route.request().url().slice(root.length)
    if (key === '.zmetadata') return route.fulfill({ headers, json: data })
    if (!/^[0-4]\/\d+\.\d+\.\d+$/.test(key)) return route.fulfill({ headers, status: 404 })
    if (key.startsWith('1/')) await detail.promise
    await route.fulfill({ headers, body: chunk })
  })
  const query = new URLSearchParams({
    source: 'custom', layout: '34', level: '4', url: root, wl: '110', ww: '220',
  })
  const axial = page.locator('[data-plane="axial"]')
  const canvas = axial.locator('canvas')
  try {
    await page.goto('/?' + query)
    await expect(page.locator('.nvslide-pane[data-pending="0"][data-level]')).toHaveCount(3, { timeout: 25_000 })
    const fit = await axial.getAttribute('data-framing')
    await canvas.evaluate(async (element, root) => {
      const send = window.fetch
      window.detail = []
      window.fetch = (input, init) => {
        const url = input.url ?? String(input)
        if (url.startsWith(root + '1/')) {
          window.detail.push({ key: url.slice(root.length), signal: init?.signal ?? input.signal })
        }
        return send(input, init)
      }
      const rect = element.getBoundingClientRect()
      const event = new WheelEvent('wheel', {
        clientX: rect.left + rect.width * 0.70,
        clientY: rect.top + rect.height * 0.35,
        deltaY: -170, cancelable: true,
      })
      for (let step = 0; step < 6; step++) {
        element.dispatchEvent(event)
        await new Promise(requestAnimationFrame)
      }
    }, root)
    await expect(axial).toHaveAttribute('data-level', '1')
    await expect.poll(() => page.evaluate(() => window.detail.length)).toBeGreaterThanOrEqual(8)
    const [u, v, zoom] = (await axial.getAttribute('data-framing')).split(',').map(Number)
    // Starting at fit, the centre moves (1 - 1/zoom) of the way to the
    // fixed anchor. There are 64 rows and 64 columns of chunks at L1.
    const key = f => '1/4.' + Math.floor(64 * (0.5 + (v - 0.5) * f)) +
      '.' + Math.floor(64 * (0.5 + (u - 0.5) * f))
    const targets = [key(1), key(1 / (1 - 1 / zoom))]
    const first = await page.evaluate(() => window.detail.slice(0, 8).map(r => r.key))
    expect(targets[0]).not.toBe(targets[1])
    expect(first).toEqual(expect.arrayContaining(targets))
    expect(new Set(first).size).toBe(first.length)
    await canvas.dispatchEvent('dblclick')
    await expect(axial).toHaveAttribute('data-framing', fit)
    await expect(axial).toHaveAttribute('data-pending', '0')
    await expect.poll(() => page.evaluate(() => window.detail.every(r => r.signal.aborted))).toBe(true)
  } finally {
    detail.resolve()
  }
})

test('a slice selected during side-view loading moves ahead of the queued stack', async ({ page }) => {
  // Every axial slice is a chunk. Both side panes need the entire stack.
  const root = 'https://volumes.test/thin-slices.ome.zarr/'
  const data = metadataFor(0, 1)
  data.metadata['.zattrs'].multiscales[0].datasets.length = 1
  Object.assign(data.metadata['0/.zarray'], { shape: [128, 64, 64], chunks: [1, 64, 64] })
  const reads = []
  const release = Promise.withResolvers()
  await page.context().route(root + '**', async route => {
    const headers = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' }
    const key = route.request().url().slice(root.length)
    if (key === '.zmetadata') return route.fulfill({ headers, json: data })
    if (!/^0\/\d+\/0\/0$/.test(key)) return route.fulfill({ headers, status: 404 })
    const z = Number(key.split('/')[1])
    reads.push(z)
    if (z !== 64) await release.promise
    await route.fulfill({ headers, body: Buffer.alloc(64 * 64, 30 + z), contentType: 'application/octet-stream' })
  })
  const query = new URLSearchParams({
    source: 'custom', layout: '34', level: '0', url: root, wl: '100', ww: '200',
  })
  const axial = page.locator('[data-plane="axial"]')
  let beforeSelection
  try {
    await page.goto('/?' + query)
    await expect(axial).toHaveAttribute('data-slice', '64')
    await expect(axial).toHaveAttribute('data-pending', '0')
    // A slow first response can already have grown the adaptive pool.
    await expect.poll(() => reads.length).toBeGreaterThanOrEqual(9)
    beforeSelection = reads.length
    expect(reads).not.toContain(5)
    await page.locator('#axialSlice').fill('5')
    await expect(axial).toHaveAttribute('data-slice', '5')
    await expect(axial).toHaveAttribute('data-pending', '1')
  } finally {
    release.resolve()
  }
  await expect(page.locator('.nvslide-pane[data-pending="0"]')).toHaveCount(3, { timeout: 20_000 })
  expect(reads).toHaveLength(128)
  expect(new Set(reads).size).toBe(128)
  // Allow dispatch of a full adaptive pool before checking the new tile.
  expect(reads.indexOf(5)).toBeLessThan(beforeSelection + 16)
  expect(Math.abs(await centerPixel(axial.locator('canvas')) - 35 * 255 / 200)).toBeLessThan(2)
})

async function openCustomSlices(page, hold = () => {}) {
  // One unprepared, single-resolution array. Uneven dimensions also exercise
  // clipped edge tiles. The two fitted side panes warm one row and one column.
  const root = 'https://volumes.test/independent.ome.zarr/'
  const data = metadataFor(0, 1)
  data.metadata['.zattrs'].multiscales[0].datasets.length = 1
  Object.assign(data.metadata['0/.zarray'], {
    shape: [24, 321, 513], chunks: [4, 48, 64], dimension_separator: '.',
  })
  const chunks = []
  const external = []
  let loading = false
  page.on('request', request => {
    if (/dandiarchive|\.amazonaws\.com|\/openings\//.test(request.url())) external.push(request.url())
  })
  await page.context().route(root + '**', async route => {
    const headers = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' }
    const key = route.request().url().slice(root.length)
    if (key === '.zmetadata') return route.fulfill({ headers, json: data })
    if (!/^0\/\d+\.\d+\.\d+$/.test(key)) return route.fulfill({ headers, status: 404 })
    const [z, y, x] = key.slice(2).split('.').map(Number)
    if (loading) {
      chunks.push(key)
      await hold(z)
    }
    const pixels = 48 * 64
    const body = Buffer.alloc(4 * pixels)
    for (let i = 0; i < 4; i++) {
      body.fill(20 + 8 * (4 * z + i) + x + y, i * pixels, (i + 1) * pixels)
    }
    await route.fulfill({ headers, body, contentType: 'application/octet-stream' })
  })
  const query = new URLSearchParams({
    source: 'custom', layout: '34', level: '0', url: root, wl: '100', ww: '200',
  })
  const axial = page.locator('[data-plane="axial"]')
  const step = async index => {
    await page.locator('#axialSlice').fill(String(index))
    await expect(axial).toHaveAttribute('data-slice', String(index))
  }
  await page.goto('/?' + query)
  await expect(page.locator('.nvslide-pane[data-pending="0"][data-level="0"]')).toHaveCount(3, { timeout: 20_000 })
  loading = true
  return { axial, step, chunks, external }
}

test('uncached custom slices share running reads within a slab and drop them across slabs', async ({ page }) => {
  const same = Promise.withResolvers()
  const stale = Promise.withResolvers()
  try {
    const { axial, step, chunks, external } = await openCustomSlices(page, z => {
      if (z === 0) return same.promise
      if (z === 1) return stale.promise
    })
    await step(0)
    await expect.poll(() => chunks.length).toBe(8)
    await step(1)
    await step(2)
    same.resolve()
    await expect(axial).toHaveAttribute('data-pending', '0')
    expect(chunks).toHaveLength((9 - 1) * (7 - 1))
    expect(new Set(chunks).size).toBe(chunks.length)
    expect(chunks.every(key => key.startsWith('0/0.'))).toBe(true)
    await expect(axial).toHaveAttribute('data-window', '0:200')
    const pixel = await centerPixel(axial.locator('canvas'))
    // Slice 2 at chunk (4, 3) has value 43, displayed under the fixed window.
    expect(Math.abs(pixel - 43 * 255 / 200)).toBeLessThan(2)

    chunks.length = 0
    await step(5)
    await expect.poll(() => chunks.length).toBe(8)
    await step(16)
    // The pending reads for slice 5 are still blocked on the server.
    await expect.poll(() => centerPixel(axial.locator('canvas'))).toBeGreaterThan(145)
    await expect(axial).toHaveAttribute('data-pending', '0')
    expect(chunks.slice(8)).toHaveLength((9 - 1) * (7 - 1))
    expect(chunks.slice(8).every(key => key.startsWith('0/4.'))).toBe(true)
    // Allow promises from each input to run before the next one, while
    // holding the animation frame. Only the last slab should reach HTTP.
    chunks.length = 0
    await page.evaluate(async () => {
      const slider = document.querySelector('#axialSlice')
      const raf = window.requestAnimationFrame
      const frames = new Map()
      const cancel = window.cancelAnimationFrame
      let counter = 0
      window.requestAnimationFrame = fn => {
        frames.set(--counter, fn)
        return counter
      }
      window.cancelAnimationFrame = id => {
        if (!frames.delete(id)) cancel.call(window, id)
      }
      try {
        for (const value of [8, 20, 4, 8, 20]) {
          slider.value = String(value)
          slider.dispatchEvent(new Event('input', { bubbles: true }))
          await new Promise(resolve => setTimeout(resolve, 0))
        }
      } finally {
        window.requestAnimationFrame = raf
        window.cancelAnimationFrame = cancel
        for (const fn of frames.values()) requestAnimationFrame(fn)
      }
    })
    await expect(axial).toHaveAttribute('data-slice', '20')
    await expect.poll(() => centerPixel(axial.locator('canvas'))).toBeGreaterThan(220)
    await expect(axial).toHaveAttribute('data-pending', '0')
    expect(chunks).toHaveLength((9 - 1) * (7 - 1))
    expect(chunks.every(key => key.startsWith('0/5.'))).toBe(true)
    expect(external).toEqual([])
  } finally {
    same.resolve()
    stale.resolve()
  }
})

test('a lost WebGL context restores the selected slice from resident pixels', async ({ page }) => {
  const { axial, step, chunks } = await openCustomSlices(page)
  const canvas = axial.locator('canvas')
  await step(2)
  await expect(axial).toHaveAttribute('data-framing', /.+/)
  await expect(axial).toHaveAttribute('data-pending', '0')
  const pixel = await centerPixel(canvas)
  expect(Math.abs(pixel - 43 * 255 / 200)).toBeLessThan(2)
  chunks.length = 0
  const loseAndRestore = index => canvas.evaluate(async (element, index) => {
    const gl = element.getContext('webgl2')
    const extension = gl.getExtension('WEBGL_lose_context')
    const once = event => new Promise(resolve => element.addEventListener(event, resolve, { once: true }))
    const lost = once('webglcontextlost')
    extension.loseContext()
    await lost
    if (index !== null) {
      const slider = document.querySelector('#axialSlice')
      slider.value = String(index)
      slider.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await new Promise(requestAnimationFrame)
    const restored = once('webglcontextrestored')
    extension.restoreContext()
    await restored
  }, index)
  await loseAndRestore(null)
  await expect.poll(() => centerPixel(canvas)).toBe(pixel)
  // Navigation during loss must replace the old slide on restoration.
  await loseAndRestore(3)
  await expect(axial).toHaveAttribute('data-slice', '3')
  await expect.poll(async () => Math.abs(await centerPixel(canvas) - 51 * 255 / 200)).toBeLessThan(2)
  expect(chunks).toEqual([])
})

test('recent slices keep their GPU data and use the current window and framing', async ({ page }) => {
  const { axial, step, chunks } = await openCustomSlices(page)
  const canvas = axial.locator('canvas')
  await step(2)
  await expect(axial).toHaveAttribute('data-framing', /.+/)
  await expect(axial).toHaveAttribute('data-pending', '0')
  const pixel = await centerPixel(canvas)
  expect(Math.abs(pixel - 43 * 255 / 200)).toBeLessThan(2)
  await step(16)
  await expect.poll(() => centerPixel(canvas)).toBeGreaterThan(145)
  await expect(axial).toHaveAttribute('data-pending', '0')
  // Revisit settled slices in different slabs. Check actual GPU uploads
  // as well as pixel identity, including a window edit while 2 is parked.
  await canvas.evaluate(element => {
    const gl = element.getContext('webgl2')
    const upload = gl.texSubImage2D.bind(gl)
    element.uploads = 0
    gl.texSubImage2D = (...args) => {
      element.uploads++
      return upload(...args)
    }
  })
  chunks.length = 0
  await step(2)
  await expect.poll(() => centerPixel(canvas)).toBe(pixel)
  await step(16)
  await expect.poll(() => centerPixel(canvas)).toBeGreaterThan(145)
  await page.locator('#windowMax').fill('100')
  await expect(axial).toHaveAttribute('data-window', '0:100')
  await step(2)
  await expect.poll(async () => Math.abs(await centerPixel(canvas) - 43 * 255 / 100)).toBeLessThan(2)
  expect(await canvas.evaluate(element => element.uploads)).toBe(0)
  expect(chunks).toEqual([])
  // A previously unseen slice must still upload fresh pixels.
  await step(3)
  await expect.poll(async () => Math.abs(await centerPixel(canvas) - 51 * 255 / 100)).toBeLessThan(2)
  await expect(axial).toHaveAttribute('data-pending', '0')
  expect(await canvas.evaluate(element => element.uploads)).toBeGreaterThan(0)

  const uploads = await canvas.evaluate(element => element.uploads)
  const fit = await axial.getAttribute('data-framing')
  const rect = await canvas.boundingBox()
  await canvas.dispatchEvent('wheel', {
    clientX: rect.x + rect.width * 0.7,
    clientY: rect.y + rect.height * 0.4,
    deltaY: -340,
  })
  await expect(axial).not.toHaveAttribute('data-framing', fit)
  const zoomed = await axial.getAttribute('data-framing')
  const zoomedPixel = await centerPixel(canvas)
  await step(2)
  await expect(axial).toHaveAttribute('data-framing', zoomed)
  const difference = zoomedPixel - await centerPixel(canvas)
  expect(Math.abs(difference - 8 * 255 / 100)).toBeLessThan(2)
  expect(await canvas.evaluate(element => element.uploads)).toBe(uploads)
  expect(chunks).toEqual([])
})

async function storedPlanes(page) {
  return page.evaluate(async () => {
    const name = 'zarro-public-slices'
    if (!(await indexedDB.databases()).some(db => db.name === name)) return []
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(name)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const all = db.transaction('planes').objectStore('planes').getAll()
        all.onsuccess = () => resolve(all.result.map(({ digest }) => digest).sort())
        all.onerror = () => reject(all.error)
        db.close()
      }
    })
  })
}

test('assembled public slices survive reload and a revised draft replaces them', async ({ page }) => {
  test.setTimeout(60_000)
  let revision = 1
  let hold
  const { chunks, url } = await routeStack(page, { hold: () => hold?.promise, revision: () => revision })
  const canvas = page.locator('[data-plane="axial"] canvas')
  const visit = async () => {
    await page.goto(url)
    await expect.poll(() => centerPixel(canvas)).toBeGreaterThan(80)
    await expect(page.locator('.nvslide-pane[data-pending="0"]')).toHaveCount(3, { timeout: 20_000 })
    return centerPixel(canvas)
  }
  const first = await visit()
  await expect.poll(() => storedPlanes(page)).toHaveLength(3)
  expect(chunks.length).toBeGreaterThan(0)
  chunks.length = 0
  expect(await visit()).toBe(first)
  expect(chunks).toHaveLength(0)
  // Reusing an assembled slice did not load the adjacent Z planes into RAM.
  // Stepping away must request the original small centred native tiles.
  const axial = page.locator('[data-plane="axial"]')
  hold = Promise.withResolvers()
  try {
    // A previous renderer pass can leave a clip, a write mask or an
    // offscreen target bound. The blank frame must cover the whole pane.
    await canvas.evaluate(element => {
      const gl = element.getContext('webgl2')
      gl.enable(gl.SCISSOR_TEST)
      gl.scissor(0, 0, 1, 1)
      gl.colorMask(false, true, true, true)
      gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer())
    })
    await page.locator('#axialSlice').fill('0')
    await expect(axial).toHaveAttribute('data-slice', '0')
    await expect.poll(() => chunks.length).toBeGreaterThan(0)
    // The new crosshair must never label the previous slice's pixels.
    await expect(axial).toHaveAttribute('data-cache-bytes', '0')
    const cleared = await canvas.evaluate(element => {
      const gl = element.getContext('webgl2')
      const pixels = new Uint8Array(element.width * element.height * 4)
      gl.readPixels(0, 0, element.width, element.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
      return gl.getParameter(gl.FRAMEBUFFER_BINDING) === null &&
        pixels.every((value, i) => i % 4 === 3 ? value === 255 : value < 10)
    })
    expect(cleared).toBe(true)
  } finally {
    hold.resolve()
  }
  await expect(axial).toHaveAttribute('data-pending', '0', { timeout: 20_000 })
  const adjacent = await centerPixel(canvas)
  expect(adjacent).toBeGreaterThan(80)
  expect(adjacent).toBeLessThan(first)
  expect(chunks.slice(0, 8).some(({ x }) => x === 10)).toBe(true)
  chunks.length = 0
  revision = 30
  expect(await visit()).toBeGreaterThan(first)
  expect(chunks.length).toBeGreaterThan(0)
})

test('the checksum-pinned LEC opening serves exact 16-bit planes and leaves zoom on native data', async ({ page }) => {
  const roots = openingView.stores.map(item => `https://dandiarchive.s3.amazonaws.com/zarr/${item.id}/`)
  const headers = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' }
  const bundles = []
  const chunks = []
  const decoders = []
  page.on('request', request => {
    if (request.url().includes('/openings/')) bundles.push(request.url().split('/').at(-1))
    if (/\/assets\/blosc-.*\.js$/.test(request.url())) decoders.push(request.url())
  })
  await page.context().route('https://api.dandiarchive.org/api/zarr/**', route => {
    const id = route.request().url().split('/').at(-2)
    const { checksum } = openingView.stores.find(store => store.id === id)
    return route.fulfill({ headers, json: { zarr_id: id, status: 'Complete', checksum } })
  })
  await page.context().route(archiveUrl, async route => {
    const url = archiveKey(route)
    const i = roots.findIndex(root => url.startsWith(root))
    if (i < 0) return route.abort()
    if (!url.endsWith('/.zmetadata')) {
      chunks.push(url.slice(roots[i].length))
      return route.fulfill({ status: 404, headers })
    }
    // Reproduce the seven-level geometry without downloading the 3D stain.
    const data = metadataFor(i, 1)
    const metadata = data.metadata
    metadata['.zattrs'].multiscales[0].datasets = Array.from({ length: 7 }, (_, level) => {
      const scale = 2 ** level
      const edge = Math.min(128, 2048 / scale)
      metadata[`${level}/.zarray`] = {
        ...metadata['0/.zarray'],
        shape: [2048 / scale, 2048 / scale, Math.ceil(42371 / scale)],
        chunks: [edge, edge, edge],
        dtype: '<u2',
        compressor: { id: 'blosc', cname: 'lz4', clevel: 5, shuffle: 1, blocksize: 0 },
      }
      metadata[`${level}/.zattrs`] = {}
      return {
        path: String(level),
        coordinateTransformations: [
          { type: 'scale', scale: [scale, 1.414 * scale, scale] },
          { type: 'translation', translation: [0, i * 1835.5 * 1.414, 0] },
        ],
      }
    })
    await route.fulfill({ headers, json: data })
  })
  const query = new URLSearchParams({ source: 'dandi', layout: '34', level: '6' })
  for (const root of roots) query.append('url', root)
  await page.goto('/?' + query)
  // Digests measured independently on the native streamed uint16 outputs.
  await expect.poll(() => storedPlanes(page)).toEqual([
    '2ffceb257d94037e38aae7e993002b148db7d040d26dd8fd316f89827502cfef',
    '3632a279ecb84a1c2685032f22e3ad68bf0d0d70e70a7b0bdc01ad3225b46c23',
    '917e04dbbc61e1b2530ef9ee39936622f905fe4b474e581b82fb5b89d7242989',
  ])
  expect(bundles).toEqual([openingView.bundles[0].sha256 + '.bin'])
  expect(chunks).toHaveLength(0)
  await expect(page.locator('.nvslide-pane[data-pending="0"]')).toHaveCount(3)
  // The complete native histogram gives this window in all three panes.
  await expect(page.locator('.nvslide-pane[data-window="0:3059"]')).toHaveCount(3)
  await page.goto('/?' + query)
  await expect(page.locator('.nvslide-pane[data-window="0:3059"]')).toHaveCount(3)
  expect(bundles).toHaveLength(1)
  expect(chunks).toHaveLength(0)
  expect(decoders).toHaveLength(0)
  const canvas = page.locator('[data-plane="axial"] canvas')
  await expect.poll(() => centerPixel(canvas)).toBeGreaterThan(0)
  await canvas.hover()
  await page.mouse.wheel(0, -1050)
  await expect(page.locator('[data-plane="axial"]')).toHaveAttribute('data-level', /^[0-4]$/)
  await expect.poll(() => chunks.some(key => Number(key.split('/')[0]) < 5)).toBe(true)
  // Native reads are all 404 here, so only an early import can load Blosc.
  await expect.poll(() => decoders.length).toBe(1)
})
