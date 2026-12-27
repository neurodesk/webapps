import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRadiographViewer,
  layoutLabels,
  placeLabelRect,
  rectOverlapArea,
  rectsOverlap,
  summarizeLandmarkReview,
} from '../src/viewer2d.js';

function assertAllNonOverlappingInBounds(placed, bounds, minGap = 0) {
  for (let i = 0; i < placed.length; i++) {
    const a = placed[i];
    assert.ok(
      a.x >= bounds.x - 1e-6 && a.x + a.w <= bounds.x + bounds.w + 1e-6,
      `label "${a.text}" x=[${a.x.toFixed(1)}, ${(a.x + a.w).toFixed(1)}] outside [${bounds.x}, ${bounds.x + bounds.w}]`,
    );
    assert.ok(
      a.y >= bounds.y - 1e-6 && a.y + a.h <= bounds.y + bounds.h + 1e-6,
      `label "${a.text}" y=[${a.y.toFixed(1)}, ${(a.y + a.h).toFixed(1)}] outside [${bounds.y}, ${bounds.y + bounds.h}]`,
    );
    for (let j = i + 1; j < placed.length; j++) {
      const b = placed[j];
      assert.equal(
        rectsOverlap(a, b, minGap),
        false,
        `labels "${a.text}" and "${b.text}" overlap (area=${rectOverlapArea(a, b, minGap).toFixed(2)})`,
      );
    }
  }
}

test('layoutLabels separates collocated landmark badge and segment midpoint label without overlap', () => {
  const bounds = { x: 4, y: 4, w: 792, h: 592 };
  const items = [
    {
      text: 'M',
      anchorX: 400,
      anchorY: 300,
      w: 18,
      h: 15,
      dotRadius: 4.5,
      mode: 'landmark',
      priority: 1,
    },
    {
      text: 'Schneider 25.0°',
      anchorX: 400,
      anchorY: 300,
      segmentA: { x: 380, y: 200 },
      segmentB: { x: 420, y: 400 },
      w: 96,
      h: 15,
      mode: 'segment',
      priority: 2,
    },
  ];
  const obstacles = [{ x: 394, y: 294, w: 12, h: 12 }];

  const placed = layoutLabels(items, { bounds, obstacles, dpr: 1 });
  assert.equal(placed.length, 2);
  assertAllNonOverlappingInBounds(placed, bounds, 2);

  // Neither label should cover the landmark dot
  for (const item of placed) {
    assert.equal(rectsOverlap(item, obstacles[0], 0), false, `${item.text} overlaps landmark dot`);
  }
});

test('layoutLabels resolves 3-way intersection (PA Ceph Cg + Z-plane + MSR) and dense soft-profile stack', () => {
  const bounds = { x: 4, y: 4, w: 792, h: 592 };

  // 3-way intersection at (400, 300)
  const paItems = [
    { text: 'Cg', anchorX: 400, anchorY: 300, w: 26, h: 15, dotRadius: 4.5, mode: 'landmark', priority: 1 },
    {
      text: 'Z-plane',
      anchorX: 400,
      anchorY: 300,
      segmentA: { x: 180, y: 300 },
      segmentB: { x: 620, y: 300 },
      w: 52,
      h: 15,
      mode: 'segment',
      priority: 2,
    },
    {
      text: 'MSR (⊥Z)',
      anchorX: 400,
      anchorY: 300,
      segmentA: { x: 400, y: 30 },
      segmentB: { x: 400, y: 570 },
      w: 62,
      h: 15,
      mode: 'segment',
      priority: 2,
    },
  ];
  const paPlaced = layoutLabels(paItems, {
    bounds,
    obstacles: [{ x: 394, y: 294, w: 12, h: 12 }],
    dpr: 1,
  });
  assertAllNonOverlappingInBounds(paPlaced, bounds, 2);

  // Dense vertical stack simulating soft-profile lips (Sn, A', Ls, Stms, Li, B') + reference line labels
  const softPoints = [
    ['Sn', 610, 290],
    ["A'", 606, 306],
    ['Ls', 612, 322],
    ['Stms', 595, 336],
    ['Li', 606, 350],
    ["B'", 582, 376],
    ['46 R', 300, 300],
    ['45 L', 308, 302],
  ];
  const softItems = softPoints.map(([text, x, y]) => ({
    text,
    anchorX: x,
    anchorY: y,
    w: text.length * 7 + 8,
    h: 15,
    dotRadius: 4.5,
    mode: 'landmark',
    priority: 1,
  }));
  softItems.push(
    { text: 'E-line', anchorX: 615, anchorY: 318, segmentA: { x: 650, y: 260 }, segmentB: { x: 580, y: 420 }, w: 44, h: 15, mode: 'segment', priority: 2 },
    { text: 'S-line', anchorX: 612, anchorY: 325, segmentA: { x: 632, y: 278 }, segmentB: { x: 580, y: 420 }, w: 44, h: 15, mode: 'segment', priority: 2 },
    { text: 'H-line', anchorX: 608, anchorY: 332, segmentA: { x: 612, y: 322 }, segmentB: { x: 580, y: 420 }, w: 46, h: 15, mode: 'segment', priority: 2 },
    { text: 'Z-line (Li)', anchorX: 604, anchorY: 338, segmentA: { x: 606, y: 350 }, segmentB: { x: 580, y: 420 }, w: 62, h: 15, mode: 'segment', priority: 2 },
  );
  const softObstacles = softPoints.map(([, x, y]) => ({ x: x - 6, y: y - 6, w: 12, h: 12 }));

  const firstRun = layoutLabels(softItems, { bounds, obstacles: softObstacles, dpr: 1 });
  const secondRun = layoutLabels(softItems, { bounds, obstacles: softObstacles, dpr: 1 });
  assertAllNonOverlappingInBounds(firstRun, bounds, 2);
  // Deterministic across repeated frames
  assert.deepEqual(firstRun, secondRun);
});

test('placeLabelRect clamps to canvas edges and adds leader line when displaced far from anchor', () => {
  const bounds = { x: 4, y: 4, w: 300, h: 200 };
  const placedRects = [];

  // Badge anchored near right edge must stay inside bounds
  const edge = placeLabelRect(
    { text: 'Patient L', anchorX: 295, anchorY: 16, w: 64, h: 15, mode: 'label' },
    placedRects,
    { bounds, dpr: 1 },
  );
  assert.ok(edge.x + edge.w <= bounds.x + bounds.w + 1e-6);
  assert.ok(edge.y >= bounds.y - 1e-6);
  assert.equal(edge.displaced, false);

  // Force displacement by occupying all immediate positions around (150, 100)
  const crowdedRects = [
    { x: 110, y: 78, w: 80, h: 44 },
  ];
  const displaced = placeLabelRect(
    { text: 'C4m', anchorX: 150, anchorY: 100, w: 34, h: 15, dotRadius: 4.5, mode: 'landmark' },
    crowdedRects,
    { bounds, dpr: 1 },
  );
  assert.equal(rectsOverlap(displaced, crowdedRects[0], 2), false);
  assert.equal(displaced.displaced, true);
  assert.ok(displaced.leaderStart && displaced.leaderEnd);
  assert.ok(Math.hypot(displaced.leaderStart.x - 150, displaced.leaderStart.y - 100) >= 4.5);

  // When zoomed in (skipOffscreen: true), off-screen anchors are omitted instead of piling onto canvas edges.
  const zoomed = layoutLabels(
    [
      { text: 'OnScreen', anchorX: 120, anchorY: 90, w: 56, h: 15, mode: 'landmark', priority: 1 },
      { text: 'FarLeft', anchorX: -240, anchorY: 90, w: 48, h: 15, mode: 'landmark', priority: 1 },
      { text: 'FarBottom', anchorX: 120, anchorY: 540, w: 58, h: 15, mode: 'landmark', priority: 1 },
    ],
    { bounds, dpr: 1, skipOffscreen: true },
  );
  assert.deepEqual(zoomed.map((z) => z.text), ['OnScreen']);
});

function createMockCanvas(width = 500, height = 500) {
  const listeners = new Map();
  const noop = () => {};
  const ctx = {
    canvas: { width, height },
    save: noop,
    restore: noop,
    clearRect: noop,
    fillRect: noop,
    drawImage: noop,
    beginPath: noop,
    arc: noop,
    fill: noop,
    stroke: noop,
    moveTo: noop,
    lineTo: noop,
    closePath: noop,
    clip: noop,
    setLineDash: noop,
    strokeRect: noop,
    fillText: noop,
    measureText: (t) => ({ width: t.length * 7 }),
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: noop,
  };
  return {
    width,
    height,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    setPointerCapture: noop,
    releasePointerCapture: noop,
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
    dispatch(type, event) {
      listeners.get(type)?.({ type, pointerId: 1, button: 0, ...event });
    },
  };
}

test('createRadiographViewer places active landmark on click near existing markers and drags only after pointer movement', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.document = { createElement: () => createMockCanvas(500, 500) };

  try {
    const canvas = createMockCanvas(516, 516);
    // Fit transform on 516x516 canvas with 500x500 image: scale = 1, ox = 8, oy = 8.
    const placed = [];
    const moved = [];
    const selected = [];
    let activeId = 'A';
    const markers = [
      { id: 'A', x: 100, y: 100, template: true },
      { id: 'U1A', x: 200, y: 200, template: false },
      { id: 'N', x: 300, y: 150, template: true },
    ];

    const viewer = createRadiographViewer(canvas, {
      getLandmarks: () => markers,
      getActiveLandmarkId: () => activeId,
      onSelectLandmark: (id) => {
        selected.push(id);
        activeId = id;
      },
      onMoveLandmark: (id, pt) => {
        moved.push({ id, ...pt });
      },
      onPlacePoint: (id, pt) => {
        placed.push({ id, ...pt });
      },
    });
    viewer.setImage({ width: 500, height: 500, gray: new Float32Array(500 * 500), rgba: new Uint8ClampedArray(500 * 500 * 4) });

    // 1. Click 6 px away from placed marker U1A while active landmark is A -> must place A, NOT select U1A
    canvas.dispatch('pointerdown', { clientX: 8 + 206, clientY: 8 + 200 });
    canvas.dispatch('pointerup', { clientX: 8 + 206, clientY: 8 + 200 });
    assert.equal(selected.length, 0);
    assert.equal(placed.length, 1);
    assert.equal(placed[0].id, 'A');
    assert.ok(Math.abs(placed[0].x - 206) < 1e-6);

    // 2. Click 10 px away from active landmark's own template marker (N) -> must place N at click
    activeId = 'N';
    canvas.dispatch('pointerdown', { clientX: 8 + 310, clientY: 8 + 150 });
    canvas.dispatch('pointerup', { clientX: 8 + 310, clientY: 8 + 150 });
    assert.equal(placed.length, 2);
    assert.equal(placed[1].id, 'N');
    assert.ok(Math.abs(placed[1].x - 310) < 1e-6);

    // 3. Drag (>3 px) on placed marker U1A -> must select and move U1A
    canvas.dispatch('pointerdown', { clientX: 8 + 200, clientY: 8 + 200 });
    canvas.dispatch('pointermove', { clientX: 8 + 215, clientY: 8 + 205 });
    canvas.dispatch('pointerup', { clientX: 8 + 215, clientY: 8 + 205 });
    assert.deepEqual(selected, ['U1A']);
    assert.equal(moved.length, 1);
    assert.equal(moved[0].id, 'U1A');
    assert.ok(Math.abs(moved[0].x - 215) < 1e-6);

    // 4. When activeId is null (drag/pan mode), clicking U1A selects it without placing
    activeId = null;
    canvas.dispatch('pointerdown', { clientX: 8 + 200, clientY: 8 + 200 });
    canvas.dispatch('pointerup', { clientX: 8 + 200, clientY: 8 + 200 });
    assert.deepEqual(selected, ['U1A', 'U1A']);
    assert.equal(placed.length, 2);

    viewer.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('createRadiographViewer drags untouched template markers on drag and resists touch/pen tap slip', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.document = { createElement: () => createMockCanvas(500, 500) };

  try {
    const canvas = createMockCanvas(516, 516);
    const pts = {
      S: { x: 100, y: 100, template: true },
      P: { x: 250, y: 250, template: false },
      Me: { x: 350, y: 350, template: true },
    };
    let activeId = 'S';
    const events = [];

    const viewer = createRadiographViewer(canvas, {
      getLandmarks: () => Object.entries(pts).map(([id, p]) => ({ id, ...p })),
      getActiveLandmarkId: () => activeId,
      onSelectLandmark: (id) => {
        activeId = id;
        events.push(`select:${id}`);
      },
      onMoveLandmark: (id, pt) => {
        pts[id] = { ...pt, template: false };
        events.push(`move:${id}`);
      },
      onPlacePoint: (id, pt) => {
        pts[id] = { ...pt, template: false };
        events.push(`place:${id}`);
      },
    });
    viewer.setImage({ width: 500, height: 500, gray: new Float32Array(500 * 500), rgba: new Uint8ClampedArray(500 * 500 * 4) });

    // 1. Drag untouched template marker Me while S is active -> moves Me, leaves S untouched
    canvas.dispatch('pointerdown', { clientX: 8 + 350, clientY: 8 + 350, pointerType: 'mouse' });
    canvas.dispatch('pointermove', { clientX: 8 + 390, clientY: 8 + 320, pointerType: 'mouse' });
    canvas.dispatch('pointerup', { clientX: 8 + 390, clientY: 8 + 320, pointerType: 'mouse' });
    assert.ok(Math.abs(pts.Me.x - 390) < 1e-6 && Math.abs(pts.Me.y - 320) < 1e-6);
    assert.equal(pts.S.x, 100);
    assert.equal(pts.S.template, true);
    assert.equal(activeId, 'Me');

    // 2. Touch tap 5 px from placed P with 6 px slip while S is active -> places S without dragging P
    activeId = 'S';
    canvas.dispatch('pointerdown', { clientX: 8 + 255, clientY: 8 + 250, pointerType: 'touch' });
    canvas.dispatch('pointermove', { clientX: 8 + 261, clientY: 8 + 250, pointerType: 'touch' });
    canvas.dispatch('pointerup', { clientX: 8 + 261, clientY: 8 + 250, pointerType: 'touch' });
    assert.ok(Math.abs(pts.S.x - 255) < 1e-6 && Math.abs(pts.S.y - 250) < 1e-6);
    assert.equal(pts.P.x, 250);

    // 3. Pen tap with 5 px slip near placed P while active is Me -> places Me without dragging P
    activeId = 'Me';
    canvas.dispatch('pointerdown', { clientX: 8 + 254, clientY: 8 + 250, pointerType: 'pen' });
    canvas.dispatch('pointermove', { clientX: 8 + 259, clientY: 8 + 250, pointerType: 'pen' });
    canvas.dispatch('pointerup', { clientX: 8 + 259, clientY: 8 + 250, pointerType: 'pen' });
    assert.ok(Math.abs(pts.Me.x - 254) < 1e-6);
    assert.equal(pts.P.x, 250);

    // 4. Control: deliberate touch drag (>10 px) on placed P still moves P
    canvas.dispatch('pointerdown', { clientX: 8 + 250, clientY: 8 + 250, pointerType: 'touch' });
    canvas.dispatch('pointermove', { clientX: 8 + 275, clientY: 8 + 250, pointerType: 'touch' });
    canvas.dispatch('pointerup', { clientX: 8 + 275, clientY: 8 + 250, pointerType: 'touch' });
    assert.ok(Math.abs(pts.P.x - 275) < 1e-6);

    // 5. Control: ordinary mouse drag (5 px) on placed P moves P
    activeId = 'S';
    canvas.dispatch('pointerdown', { clientX: 8 + 275, clientY: 8 + 250, pointerType: 'mouse' });
    canvas.dispatch('pointermove', { clientX: 8 + 280, clientY: 8 + 250, pointerType: 'mouse' });
    canvas.dispatch('pointerup', { clientX: 8 + 280, clientY: 8 + 250, pointerType: 'mouse' });
    assert.ok(Math.abs(pts.P.x - 280) < 1e-6);

    // On empty space, commit taps at touch-down and only drag after 10 CSS pixels.
    for (const pointerType of ['touch', 'pen']) {
      activeId = 'S';
      const start = { clientX: 58, clientY: 88, pointerType };
      const slip = { ...start, clientX: 67 };
      events.length = 0;
      canvas.dispatch('pointerdown', start);
      canvas.dispatch('pointermove', slip);
      assert.deepEqual(events, []);
      canvas.dispatch('pointercancel', slip);
      assert.deepEqual(events, []);

      canvas.dispatch('pointerdown', start);
      canvas.dispatch('pointermove', slip);
      canvas.dispatch('pointerup', slip);
      assert.deepEqual(events, ['place:S']);
      assert.equal(pts.S.x, 50);

      const next = { ...start, clientX: 158 };
      canvas.dispatch('pointerdown', next);
      canvas.dispatch('pointermove', { ...next, clientX: 168 });
      canvas.dispatch('pointerup', { ...next, clientX: 168 });
      assert.deepEqual(events, ['place:S', 'place:S', 'move:S']);
      assert.equal(pts.S.x, 160);

      activeId = null;
      canvas.dispatch('pointerdown', start);
      canvas.dispatch('pointermove', slip);
      canvas.dispatch('pointerup', slip);
      activeId = 'S';
      canvas.dispatch('pointerdown', { ...start, clientX: 208 });
      canvas.dispatch('pointerup', { ...start, clientX: 208 });
      assert.equal(pts.S.x, 200);
    }

    viewer.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('summarizeLandmarkReview flags untouched and partially reviewed template landmarks', () => {
  const ids = ['S', 'N', 'A', 'B'];
  const none = summarizeLandmarkReview(ids, new Set());
  assert.equal(none.status, 'template-unreviewed');
  assert.equal(none.hasUntouched, true);
  assert.deepEqual(none.untouchedLandmarks, ids);
  assert.match(none.warning, /Template positions, not reviewed.*S, N, A, B/);
  assert.match(none.statusPrefix, /0\/4/);

  const partial = summarizeLandmarkReview(ids, new Set(['S', 'N']));
  assert.equal(partial.status, 'partially-reviewed');
  assert.equal(partial.hasUntouched, true);
  assert.deepEqual(partial.untouchedLandmarks, ['A', 'B']);
  assert.match(partial.warning, /2 of 4.*A, B/);

  const full = summarizeLandmarkReview(ids, new Set(ids));
  assert.equal(full.status, 'reviewed');
  assert.equal(full.hasUntouched, false);
  assert.equal(full.warning, null);
  assert.equal(full.statusPrefix, '');
});
