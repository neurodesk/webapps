import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addStainLayer,
  parseStainLayers,
  replaceStainLayers,
  serializeStainLayers,
  snapshotStainLayers,
  switchStainLayersAtomically,
  updateStainLayer,
} from '../src/stain_layers.ts'

test('keeps translated chunk stores together within a stain layer', () => {
  const result = addStainLayer([], {
    name: 'LEC',
    source: 'dandi',
    storeUrls: ['https://example.test/chunk-1/', 'https://example.test/chunk-2/'],
  })

  assert.equal(result.added, true)
  assert.equal(result.layer.name, 'LEC')
  assert.deepEqual(result.layer.storeUrls, [
    'https://example.test/chunk-1/',
    'https://example.test/chunk-2/',
  ])
})

test('deduplicates the same stain independently of chunk order', () => {
  const first = addStainLayer([], {
    name: 'LEC',
    source: 'dandi',
    storeUrls: ['chunk-1', 'chunk-2'],
  })
  const second = addStainLayer(first.layers, {
    name: 'LEC duplicate',
    source: 'dandi',
    storeUrls: ['chunk-2', 'chunk-1'],
  })

  assert.equal(second.added, false)
  assert.equal(second.layers.length, 1)
  assert.equal(second.layer.id, first.layer.id)
})

test('updates and removes a stain without changing the other layers', () => {
  const first = addStainLayer([], {
    name: 'LEC',
    source: 'dandi',
    storeUrls: ['lec'],
  })
  const second = addStainLayer(first.layers, {
    name: 'DAPI',
    source: 'dandi',
    storeUrls: ['dapi'],
  })
  const renamed = updateStainLayer(second.layers, first.layer.id, {
    name: 'LEC corrected',
    storeUrls: ['lec', 'lec-2'],
  })
  const removed = updateStainLayer(renamed, second.layer.id, {
    name: 'DAPI',
    storeUrls: [],
  })

  assert.deepEqual(removed.map(({ name }) => name), ['LEC corrected'])
  assert.deepEqual(removed[0].storeUrls, ['lec', 'lec-2'])
})

test('round-trips layers through the share-link payload', () => {
  let layers = addStainLayer([], {
    name: 'LEC',
    source: 'dandi',
    storeUrls: ['lec-1', 'lec-2'],
  }).layers
  layers = addStainLayer(layers, {
    name: 'DAPI',
    source: 'custom',
    storeUrls: ['dapi'],
  }).layers

  const restored = parseStainLayers(serializeStainLayers(layers))
  assert.deepEqual(restored.map(({ id }) => id), layers.map(({ id }) => id))
  assert.deepEqual(
    restored.map(({ name, source, storeUrls }) => ({
      name,
      source,
      storeUrls,
    })),
    layers.map(({ name, source, storeUrls }) => ({
      name,
      source,
      storeUrls,
    })),
  )
  assert.deepEqual(parseStainLayers('not json'), [])
})

test('replaceStainLayers discards prior datasets instead of stacking examples', () => {
  const first = replaceStainLayers({
    name: 'Cell microscopy stack (3 planes)',
    source: 'custom',
    storeUrls: ['https://example.test/microscopy-stack/'],
  })
  assert.equal(first.layers.length, 1)
  assert.equal(first.layer.name, 'Cell microscopy stack (3 planes)')

  const second = replaceStainLayers({
    name: 'NextBrain Case 1 H&E ROI (0.2 mm)',
    source: 'custom',
    storeUrls: ['https://example.test/nextbrain-he-roi-02mm/'],
  })
  assert.equal(second.layers.length, 1)
  assert.equal(second.layer.name, 'NextBrain Case 1 H&E ROI (0.2 mm)')
  assert.notEqual(second.layer.id, first.layer.id)
})

test('ignores removed opacity values in old share links', () => {
  const oldPayload = JSON.stringify([{
    id: 'stain-old',
    name: 'Old stain',
    source: 'dandi',
    storeUrls: ['old'],
    opacity: 0.4,
  }])
  const restored = parseStainLayers(oldPayload)
  assert.deepEqual(restored, [{
    id: 'stain-old',
    name: 'Old stain',
    source: 'dandi',
    storeUrls: ['old'],
  }])
  assert.equal(serializeStainLayers(restored).includes('opacity'), false)
})

test('switchStainLayersAtomically detaches prior descriptors before disposal and restores them on cancellation during disposal', async () => {
  const initial = addStainLayer([], {
    name: 'Cell microscopy stack (3 planes)',
    source: 'custom',
    storeUrls: ['https://example.test/microscopy-stack/'],
  })
  let layers = initial.layers
  let activeLayerId = initial.layer.id
  const runtimes = new Map([[initial.layer.id, { disposed: false }]])
  let cancelled = false
  const events = []

  await assert.rejects(
    switchStainLayersAtomically({
      currentLayers: layers,
      currentActiveLayerId: activeLayerId,
      next: {
        name: 'NextBrain Case 1 H&E ROI (0.2 mm)',
        source: 'custom',
        storeUrls: ['https://example.test/nextbrain-he-roi-02mm/'],
      },
      assertCurrent: () => {
        if (cancelled) throw new DOMException('Cancelled', 'AbortError')
      },
      applyLayers: (nextLayers, nextActiveId, { restoring }) => {
        events.push(`apply:${restoring ? 'restore' : 'replace'}:${nextLayers.map((l) => l.name).join(',')}`)
        layers = nextLayers
        activeLayerId = nextActiveId
      },
      disposeVolumes: async () => {
        // When disposal begins during replacement, stainLayers must ALREADY have detached
        // the old layer so aborting mid-disposal never leaves stainLayers referencing disposed runtimes.
        if (events.length === 1) {
          assert.equal(layers.some((l) => l.id === initial.layer.id), false)
        }
        for (const rt of runtimes.values()) rt.disposed = true
        runtimes.clear()
        events.push('dispose')
        if (!cancelled) cancelled = true
      },
      loadReplacement: async () => {
        throw new Error('loadReplacement should not run after mid-disposal cancel')
      },
      isSupersededByNewScene: () => false,
      restorePrevious: async (snapshot) => {
        events.push(`restoreVolumes:${snapshot.activeLayerId}`)
        runtimes.set(snapshot.activeLayerId, { disposed: false })
      },
    }),
    { name: 'AbortError' },
  )

  assert.deepEqual(layers, initial.layers)
  assert.equal(activeLayerId, initial.layer.id)
  assert.equal(runtimes.get(initial.layer.id)?.disposed, false)
  assert.deepEqual(events, [
    'apply:replace:NextBrain Case 1 H&E ROI (0.2 mm)',
    'dispose',
    'dispose',
    'apply:restore:Cell microscopy stack (3 planes)',
    `restoreVolumes:${initial.layer.id}`,
  ])
})

test('switchStainLayersAtomically rolls back to prior stain layers when replacement load fails', async () => {
  let state = addStainLayer([], {
    name: 'LEC',
    source: 'dandi',
    storeUrls: ['https://example.test/lec/'],
  }).layers
  const second = addStainLayer(state, {
    name: 'DAPI',
    source: 'dandi',
    storeUrls: ['https://example.test/dapi/'],
  })
  state = second.layers
  let activeLayerId = second.layer.id
  const expectedSnapshot = snapshotStainLayers(state, activeLayerId)
  let restoredSnapshot = null

  await assert.rejects(
    switchStainLayersAtomically({
      currentLayers: state,
      currentActiveLayerId: activeLayerId,
      next: {
        name: 'Failing example',
        source: 'custom',
        storeUrls: ['https://example.test/broken/'],
      },
      assertCurrent: () => {},
      applyLayers: (nextLayers, nextActiveId) => {
        state = nextLayers
        activeLayerId = nextActiveId
      },
      disposeVolumes: async () => {},
      loadReplacement: async () => {
        throw new Error('The example volume did not load. Please retry.')
      },
      isSupersededByNewScene: () => false,
      restorePrevious: async (snapshot) => {
        restoredSnapshot = snapshot
      },
    }),
    /did not load/,
  )

  assert.deepEqual(state, expectedSnapshot.layers)
  assert.equal(activeLayerId, expectedSnapshot.activeLayerId)
  assert.deepEqual(restoredSnapshot, expectedSnapshot)
})

test('switchStainLayersAtomically skips rollback when superseded by a newer scene transition', async () => {
  const initial = addStainLayer([], {
    name: 'Original',
    source: 'custom',
    storeUrls: ['https://example.test/original/'],
  })
  let layers = initial.layers
  let activeLayerId = initial.layer.id
  let restored = false

  await assert.rejects(
    switchStainLayersAtomically({
      currentLayers: layers,
      currentActiveLayerId: activeLayerId,
      next: {
        name: 'Interrupted example',
        source: 'custom',
        storeUrls: ['https://example.test/interrupted/'],
      },
      assertCurrent: () => {},
      applyLayers: (nextLayers, nextActiveId) => {
        layers = nextLayers
        activeLayerId = nextActiveId
      },
      disposeVolumes: async () => {},
      loadReplacement: async () => {
        throw new DOMException('Superseded', 'AbortError')
      },
      isSupersededByNewScene: () => true,
      restorePrevious: async () => {
        restored = true
      },
    }),
    { name: 'AbortError' },
  )

  assert.equal(restored, false)
  assert.equal(layers[0]?.name, 'Interrupted example')
})

test('switchStainLayersAtomically rolls back on control-edit cancellation without clobbering edited controls', async () => {
  const initial = addStainLayer([], {
    name: 'Prior stain',
    source: 'custom',
    storeUrls: ['https://example.test/prior/'],
  })
  let layers = initial.layers
  let activeLayerId = initial.layer.id
  let controlEditRevision = 0
  let sceneLoadTakeoverRevision = 0
  let userUrlInput = 'https://example.test/prior/'
  let restoredVolumeLayerId = null
  const switchControlEdit = controlEditRevision
  const switchSceneTakeover = sceneLoadTakeoverRevision
  const abortController = new AbortController()

  await assert.rejects(
    switchStainLayersAtomically({
      currentLayers: layers,
      currentActiveLayerId: activeLayerId,
      next: {
        name: 'Aborted example',
        source: 'custom',
        storeUrls: ['https://example.test/example/'],
      },
      assertCurrent: () => {
        if (abortController.signal.aborted) {
          throw new DOMException('Cancelled by control edit', 'AbortError')
        }
      },
      applyLayers: (nextLayers, nextActiveId, { restoring }) => {
        layers = nextLayers
        activeLayerId = nextActiveId
        const preserveControls =
          restoring && controlEditRevision !== switchControlEdit
        if (!preserveControls) {
          userUrlInput = nextLayers[0]?.storeUrls[0] ?? ''
        }
      },
      disposeVolumes: async () => {},
      loadReplacement: async () => {
        // User types a new URL without triggering a new scene load yet.
        userUrlInput = 'https://example.test/user-typed/'
        controlEditRevision += 1
        abortController.abort()
        throw new DOMException('Cancelled by control edit', 'AbortError')
      },
      isSupersededByNewScene: () =>
        sceneLoadTakeoverRevision !== switchSceneTakeover,
      restorePrevious: async (snapshot) => {
        restoredVolumeLayerId = snapshot.activeLayerId
      },
    }),
    { name: 'AbortError' },
  )

  assert.deepEqual(layers, initial.layers)
  assert.equal(activeLayerId, initial.layer.id)
  assert.equal(restoredVolumeLayerId, initial.layer.id)
  assert.equal(userUrlInput, 'https://example.test/user-typed/')
})

test('switchStainLayersAtomically preserves annotations on failed switch and clears them only after commit', async () => {
  const initial = addStainLayer([], {
    name: 'Measured volume',
    source: 'custom',
    storeUrls: ['https://example.test/measured/'],
  })
  let layers = initial.layers
  let activeLayerId = initial.layer.id
  let annotations = ['measure-1', 'measure-2']
  const events = []

  // Failed replacement must leave annotations untouched.
  await assert.rejects(
    switchStainLayersAtomically({
      currentLayers: layers,
      currentActiveLayerId: activeLayerId,
      next: {
        name: 'Broken example',
        source: 'custom',
        storeUrls: ['https://example.test/broken/'],
      },
      assertCurrent: () => {},
      applyLayers: (nextLayers, nextActiveId) => {
        layers = nextLayers
        activeLayerId = nextActiveId
      },
      disposeVolumes: async () => {},
      loadReplacement: async () => {
        events.push(`load-fail:annotations=${annotations.length}`)
        throw new Error('404 Not Found')
      },
      onCommitted: () => {
        annotations = []
        events.push('committed')
      },
      isSupersededByNewScene: () => false,
      restorePrevious: async () => {
        events.push(`restored:annotations=${annotations.length}`)
      },
    }),
    /404 Not Found/,
  )

  assert.deepEqual(annotations, ['measure-1', 'measure-2'])
  assert.deepEqual(layers, initial.layers)

  // Successful replacement clears annotations only after loadReplacement resolves.
  await switchStainLayersAtomically({
    currentLayers: layers,
    currentActiveLayerId: activeLayerId,
    next: {
      name: 'Working example',
      source: 'custom',
      storeUrls: ['https://example.test/working/'],
    },
    assertCurrent: () => {},
    applyLayers: (nextLayers, nextActiveId) => {
      layers = nextLayers
      activeLayerId = nextActiveId
    },
    disposeVolumes: async () => {},
    loadReplacement: async (layer) => {
      events.push(`load-ok:annotations=${annotations.length}`)
      return layer.id
    },
    onCommitted: () => {
      annotations = []
      events.push(`committed:annotations=${annotations.length}`)
    },
    isSupersededByNewScene: () => false,
    restorePrevious: async () => {},
  })

  assert.deepEqual(annotations, [])
  assert.equal(layers[0]?.name, 'Working example')
  assert.deepEqual(events, [
    'load-fail:annotations=2',
    'restored:annotations=2',
    'load-ok:annotations=2',
    'committed:annotations=0',
  ])
})

test('switchStainLayersAtomically restores the committed rollbackSnapshot when a nested switch fails during rollback', async () => {
  const committed = addStainLayer([], {
    name: 'Committed scene',
    source: 'custom',
    storeUrls: ['https://example.test/committed/'],
  })
  const committedSnapshot = snapshotStainLayers(
    committed.layers,
    committed.layer.id,
  )
  // Simulate transient state mid-rollback (prior uncommitted example or empty layers).
  let layers = []
  let activeLayerId = null
  let restoredSnapshot = null

  await assert.rejects(
    switchStainLayersAtomically({
      currentLayers: layers,
      currentActiveLayerId: activeLayerId,
      rollbackSnapshot: committedSnapshot,
      next: {
        name: 'Second example (fails)',
        source: 'custom',
        storeUrls: ['https://example.test/second/'],
      },
      assertCurrent: () => {},
      applyLayers: (nextLayers, nextActiveId) => {
        layers = nextLayers
        activeLayerId = nextActiveId
      },
      disposeVolumes: async () => {},
      loadReplacement: async () => {
        throw new Error('Second example failed')
      },
      isSupersededByNewScene: () => false,
      restorePrevious: async (snapshot) => {
        restoredSnapshot = snapshot
      },
    }),
    /Second example failed/,
  )

  assert.deepEqual(layers, committedSnapshot.layers)
  assert.equal(activeLayerId, committedSnapshot.activeLayerId)
  assert.deepEqual(restoredSnapshot, committedSnapshot)
})
