import test from 'node:test';
import assert from 'node:assert/strict';

import {
  writeSession, readSession, sessionFits, sessionFromGiftiMetadata, SESSION_FORMAT,
  SESSION_METADATA_KEY, buildTopologyKey, parseTopologyKey, resolveLoadedTopologyKey,
  sessionHemisphere, migrateTopologyState
} from '../src/io/session.js';
import { parcellationLabels } from '../src/io/parcellationExport.js';
import { exportStem } from '../src/io/naming.js';
import { writeGiftiLabel } from '../src/io/gifti.js';

const MESH = { structure: 'CortexLeft', numVertices: 1681, numTriangles: 3200, triangleHash: 'sha256:abc' };
const KEY = '1681:sha256:abc';
const ROIS = [
  { id: 7, name: 'V1', clicks: [42, 80, 120], closure: 'loop', regionIndex: 0, includeBoundary: false,
    anchor: 90, colorIndex: 0, visible: true, mask: new Uint8Array(3), chain: new Int32Array(2), error: null },
  { id: 9, name: 'V2 dorsal', clicks: [200, 240], closure: 'edge', regionIndex: 1, includeBoundary: true,
    anchor: -1, colorIndex: 3, visible: false, mask: null, chain: new Int32Array(0), error: 'BROKEN_BOUNDARY' }
];
const POINTS = [{ vertex: 5, name: 'MT' }, { vertex: 6 }];

test('a session round-trips every definition field and nothing derived', () => {
  const text = writeSession({ rois: ROIS, points: POINTS, mesh: MESH, topologyKey: KEY, created: '2026-09-16T00:00:00Z' });
  const session = readSession(text);
  assert.equal(session.format, SESSION_FORMAT);
  assert.equal(session.topologyKey, KEY);
  assert.deepEqual(session.mesh, MESH);
  assert.deepEqual(session.rois, [
    { name: 'V1', clicks: [42, 80, 120], closure: 'loop', regionIndex: 0, includeBoundary: false, anchor: 90, colorIndex: 0, visible: true },
    { name: 'V2 dorsal', clicks: [200, 240], closure: 'edge', regionIndex: 1, includeBoundary: true, colorIndex: 3, visible: false }
  ]);
  assert.deepEqual(session.points, POINTS);
  // Masks, chains and errors are outputs of resolving the list; a stale copy in
  // the file would be wrong the moment a neighbour moved.
  assert.ok(!text.includes('"mask"') && !text.includes('"chain"') && !text.includes('"error"'));
  assert.ok(!text.includes('"id"'), 'ids are assigned on load, not carried');
});

test('the traced border travels with the definition, and is validated', () => {
  const rois = [{ ...ROIS[0], border: [42, 43, 44, 80, 120, 42] }];
  const session = readSession(writeSession({ rois, mesh: MESH, topologyKey: KEY }));
  assert.deepEqual(session.rois[0].border, [42, 43, 44, 80, 120, 42]);
  // An old file without one still reads; the ROI is re-traced from its clicks.
  const bare = readSession(writeSession({ rois: [ROIS[0]], mesh: MESH, topologyKey: KEY }));
  assert.equal(bare.rois[0].border, undefined);
  assert.throws(() => readSession(JSON.stringify({ format: SESSION_FORMAT, rois: [{ name: 'V1', clicks: [1], closure: 'loop', border: [1, 'x'] }] })), /invalid border/);
  // Border vertices count against the surface too.
  const stray = readSession(writeSession({ rois: [{ ...ROIS[0], border: [1, 9999] }], mesh: MESH, topologyKey: KEY }));
  assert.match(sessionFits(stray, { vertexCount: 1681, topologyKey: KEY }).reason, /vertices this surface lacks/);
});

test('reading refuses what is not a session, naming the problem', () => {
  assert.throws(() => readSession('not json'), /not a JSON file/);
  assert.throws(() => readSession('{"format":"surf-roi-points/1"}'), /not a SurfAnnotate session/);
  assert.throws(() => readSession(JSON.stringify({ format: SESSION_FORMAT })), /no ROI list/);
  assert.throws(() => readSession(JSON.stringify({ format: SESSION_FORMAT, rois: [{ name: 'V1', clicks: [1, -2], closure: 'loop' }] })), /V1.*border points/);
  assert.throws(() => readSession(JSON.stringify({ format: SESSION_FORMAT, rois: [{ name: 'V1', clicks: [1], closure: 'spiral' }] })), /closure/);
});

test('a session fits only the surface it was drawn on', () => {
  const session = readSession(writeSession({ rois: ROIS, points: POINTS, mesh: MESH, topologyKey: KEY }));
  assert.deepEqual(sessionFits(session, { vertexCount: 1681, topologyKey: KEY }), { ok: true });
  assert.match(sessionFits(session, { vertexCount: 163842, topologyKey: '163842:sha256:zzz' }).reason, /1,681 vertices; this one has 163,842/);
  assert.match(sessionFits(session, { vertexCount: 1681, topologyKey: '1681:sha256:other' }).reason, /different triangulation/);
  // A vertex count alone is enough to say no.
  const stray = readSession(writeSession({ rois: [{ ...ROIS[0], clicks: [5000] }], mesh: MESH, topologyKey: KEY }));
  assert.match(sessionFits(stray, { vertexCount: 1681, topologyKey: KEY }).reason, /vertices this surface lacks/);
});

test('invalid palette indices are rejected before a session can change the ROI list', () => {
  for (const colorIndex of [-1, 0.5, 'blue', null]) {
    const text = JSON.stringify({ format: SESSION_FORMAT, rois: [{ ...ROIS[0], colorIndex }] });
    assert.throws(() => readSession(text), /V1.*invalid colour index/);
  }
});

test('the session survives a trip through .label.gii metadata, including "]]>" in a name', async () => {
  const rois = [{ ...ROIS[0], name: 'odd]]>name' }];
  const text = writeSession({ rois, mesh: MESH, topologyKey: KEY });
  const xml = await writeGiftiLabel(new Int32Array(4), [{ key: 1, name: 'odd]]>name', rgba: [1, 0, 0, 1] }],
    { metadata: { [SESSION_METADATA_KEY]: text, Other: 'x' } });
  const back = sessionFromGiftiMetadata(xml);
  assert.equal(back, text);
  assert.equal(readSession(back).rois[0].name, 'odd]]>name');
});

test('a .label.gii without the entry yields null, not a throw', async () => {
  const xml = await writeGiftiLabel(new Int32Array(2), [{ key: 1, name: 'V1', rgba: [1, 0, 0, 1] }]);
  assert.equal(sessionFromGiftiMetadata(xml), null);
  assert.equal(sessionFromGiftiMetadata('<GIFTI/>'), null);
});

test('fsaverage left and right hemispheres with identical triangulation get distinct topology keys and refuse cross-hemisphere sessions', () => {
  const lhKey = buildTopologyKey(10242, 'sha256:same', 'lh');
  const rhKey = buildTopologyKey(10242, 'sha256:same', 'rh');
  assert.notEqual(lhKey, rhKey);
  assert.deepEqual(parseTopologyKey(lhKey), { vertexCount: 10242, hash: 'sha256:same', hemisphere: 'lh' });
  assert.deepEqual(parseTopologyKey(rhKey), { vertexCount: 10242, hash: 'sha256:same', hemisphere: 'rh' });

  const lhSession = readSession(writeSession({
    rois: ROIS,
    mesh: { numVertices: 10242, numTriangles: 20480, sourceFile: 'lh.pial', triangleHash: 'sha256:same', hemisphere: 'lh' },
    topologyKey: lhKey
  }));
  // Same hemisphere (e.g. lh.inflated) fits.
  assert.deepEqual(sessionFits(lhSession, { vertexCount: 10242, topologyKey: lhKey, hemisphere: 'lh' }), { ok: true });
  // Opposite hemisphere with identical triangle hash is refused.
  const cross = sessionFits(lhSession, { vertexCount: 10242, topologyKey: rhKey, hemisphere: 'rh' });
  assert.equal(cross.ok, false);
  assert.match(cross.reason, /left hemisphere.*right hemisphere/);
  // Legacy session saved without :lh suffix but with sourceFile lh.pial is still refused on rh.
  const legacyLh = readSession(writeSession({
    rois: ROIS,
    mesh: { numVertices: 10242, numTriangles: 20480, sourceFile: 'lh.pial', triangleHash: 'sha256:same' },
    topologyKey: '10242:sha256:same'
  }));
  assert.equal(sessionFits(legacyLh, { vertexCount: 10242, topologyKey: rhKey, hemisphere: 'rh' }).ok, false);
  // Unnamed surface (unknown hemisphere) stays compatible when triangulation matches.
  assert.deepEqual(sessionFits(legacyLh, { vertexCount: 10242, topologyKey: '10242:sha256:same' }), { ok: true });

  // Loading an unnamed surface alongside lh.pial shares its topology key with a notice,
  // while rh.pial stays isolated on its own key.
  const surfaces = [{ name: 'lh.pial', topologyKey: lhKey, hemisphere: 'lh' }];
  const rois = [{ topologyKey: lhKey }];
  const unnamedRes = resolveLoadedTopologyKey({
    vertexCount: 10242, triangleHash: 'sha256:same', hemisphere: '', surfaces, rois
  });
  assert.equal(unnamedRes.topologyKey, lhKey);
  assert.equal(unnamedRes.sharedWith, 'lh.pial');

  const rhRes = resolveLoadedTopologyKey({
    vertexCount: 10242, triangleHash: 'sha256:same', hemisphere: 'rh', surfaces, rois
  });
  assert.equal(rhRes.topologyKey, rhKey);
  assert.equal(rhRes.sharedWith, null);

  // Loading an unnamed surface first, then lh.pial, adopts the unnamed key onto lh.
  const adopted = resolveLoadedTopologyKey({
    vertexCount: 10242,
    triangleHash: 'sha256:same',
    hemisphere: 'lh',
    surfaces: [{ name: 'inflated.surf.gii', topologyKey: '10242:sha256:same', hemisphere: '' }],
    rois: [{ topologyKey: '10242:sha256:same' }]
  });
  assert.equal(adopted.topologyKey, lhKey);
  assert.equal(adopted.adoptUnnamedKey, '10242:sha256:same');

  // An old session saved on an unwelded STL explains why it cannot open on the welded mesh.
  const stlSession = readSession(writeSession({
    rois: ROIS,
    mesh: { numVertices: 61440, numTriangles: 20480, sourceFile: 'mesh.stl', triangleHash: 'sha256:old' },
    topologyKey: '61440:sha256:old'
  }));
  const stlFit = sessionFits(stlSession, {
    vertexCount: 10242, topologyKey: '10242:sha256:new', filename: 'mesh.stl'
  });
  assert.equal(stlFit.ok, false);
  assert.match(stlFit.reason, /unwelded STL/i);
});

test('importing a hemisphere-tagged session onto an unnamed surface binds it so rh cannot adopt lh ROIs', () => {
  const baseKey = buildTopologyKey(10242, 'sha256:same', '');
  const lhKey = buildTopologyKey(10242, 'sha256:same', 'lh');
  const rhKey = buildTopologyKey(10242, 'sha256:same', 'rh');

  const lhSession = readSession(writeSession({
    rois: ROIS,
    mesh: { numVertices: 10242, numTriangles: 20480, sourceFile: 'lh.pial', triangleHash: 'sha256:same', hemisphere: 'lh' },
    topologyKey: lhKey
  }));
  const unnamedSession = readSession(writeSession({
    rois: ROIS,
    mesh: { numVertices: 10242, numTriangles: 20480, sourceFile: 'inflated.surf.gii', triangleHash: 'sha256:same' },
    topologyKey: baseKey
  }));

  // 1. Unnamed surface + lh session binds the surface/ROIs/session/mask to lh.
  const state = {
    surfaces: [{
      name: 'pial.surf.gii',
      hemisphere: '',
      topologyKey: baseKey,
      identity: { numVertices: 10242, triangleHash: 'sha256:same' }
    }],
    rois: [{ id: 1, name: 'V1', topologyKey: baseKey }],
    editing: null,
    sessions: new Map([[baseKey, { points: [{ vertex: 10 }] }]]),
    masks: new Map([[baseKey, { name: 'm.curv', mask: new Uint8Array(10) }]])
  };
  const importedHemi = sessionHemisphere(lhSession);
  assert.equal(importedHemi, 'lh');
  migrateTopologyState(state, baseKey, lhKey, importedHemi);
  assert.equal(state.surfaces[0].topologyKey, lhKey);
  assert.equal(state.surfaces[0].hemisphere, 'lh');
  assert.equal(state.surfaces[0].identity.hemisphere, 'lh');
  assert.equal(state.rois[0].topologyKey, lhKey);
  assert.equal(state.sessions.has(lhKey), true);
  assert.equal(state.sessions.has(baseKey), false);
  assert.equal(state.masks.has(lhKey), true);
  assert.equal(exportStem('V1', { hemisphere: state.surfaces[0].hemisphere, filename: state.surfaces[0].name }), 'lh.V1');

  // Loading rh.pial afterward stays isolated on rhKey; lh ROIs remain on lhKey.
  const rhAfter = resolveLoadedTopologyKey({
    vertexCount: 10242, triangleHash: 'sha256:same', hemisphere: 'rh',
    surfaces: state.surfaces, rois: state.rois
  });
  assert.equal(rhAfter.topologyKey, rhKey);
  assert.equal(rhAfter.adoptUnnamedKey, null);
  assert.equal(state.rois.filter((r) => r.topologyKey === rhKey).length, 0);

  // Loading lh.pial afterward shares lhKey and sees the lh ROIs.
  const lhAfter = resolveLoadedTopologyKey({
    vertexCount: 10242, triangleHash: 'sha256:same', hemisphere: 'lh',
    surfaces: state.surfaces, rois: state.rois
  });
  assert.equal(lhAfter.topologyKey, lhKey);
  assert.equal(state.rois.filter((r) => r.topologyKey === lhAfter.topologyKey).length, 1);

  // 2. A session without a hemisphere leaves the unnamed surface unbound as before.
  assert.equal(sessionHemisphere(unnamedSession), '');
  const unboundState = {
    surfaces: [{ name: 'pial.surf.gii', hemisphere: '', topologyKey: baseKey }],
    rois: [{ id: 1, name: 'V1', topologyKey: baseKey }]
  };
  const adoptedByRh = resolveLoadedTopologyKey({
    vertexCount: 10242, triangleHash: 'sha256:same', hemisphere: 'rh',
    surfaces: unboundState.surfaces, rois: unboundState.rois
  });
  assert.equal(adoptedByRh.adoptUnnamedKey, baseKey);
});

test('reopened ROI in state.editing survives unnamed-surface adoption in exports and edit cancellation', () => {
  const baseKey = buildTopologyKey(6, 'sha256:oct', '');
  const lhKey = buildTopologyKey(6, 'sha256:oct', 'lh');
  const reopenedRoi = {
    id: 2, name: 'V2', topologyKey: baseKey, clicks: [0, 1, 2], closure: 'loop',
    colorIndex: 1, visible: true, mask: Uint8Array.from([1, 1, 0, 0, 0, 0])
  };
  const savedRoi = {
    id: 1, name: 'V1', topologyKey: baseKey, clicks: [3, 4, 5], closure: 'loop',
    colorIndex: 0, visible: true, mask: Uint8Array.from([0, 0, 0, 1, 1, 0])
  };

  // Migrating while state.editing is held updates editing.topologyKey too, so
  // cancelling/undoing the edit restores it onto lhKey and into exports.
  const state = {
    surfaces: [{ name: 'mesh.gii', hemisphere: '', topologyKey: baseKey, identity: { numVertices: 6 } }],
    rois: [savedRoi],
    editing: reopenedRoi,
    sessions: new Map([[baseKey, { points: [] }]]),
    masks: new Map()
  };
  migrateTopologyState(state, baseKey, lhKey, 'lh');
  assert.equal(state.editing.topologyKey, lhKey);

  // Simulate restoreEdited() (cancel/undo of reopened ROI) after adoption.
  state.rois.push(state.editing);
  state.editing = null;

  const activeRois = state.rois.filter((r) => r.topologyKey === lhKey);
  assert.deepEqual(activeRois.map((r) => r.name), ['V1', 'V2']);

  // Parcellation (.annot / .label.gii) and session exports both include the restored ROI.
  const parcellation = parcellationLabels(activeRois, 6, [[255, 0, 0], [0, 255, 0]]);
  assert.deepEqual(parcellation.entries.map((e) => e.name), ['V1', 'V2']);
  const exportedSession = readSession(writeSession({
    rois: activeRois,
    mesh: { numVertices: 6, numTriangles: 8, sourceFile: 'lh.pial', triangleHash: 'sha256:oct', hemisphere: 'lh' },
    topologyKey: lhKey
  }));
  assert.deepEqual(exportedSession.rois.map((r) => r.name), ['V1', 'V2']);
});
