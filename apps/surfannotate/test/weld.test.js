import test from 'node:test';
import assert from 'node:assert/strict';

import { weldVertices } from '../src/surface/weld.js';
import { buildAdjacency, findBoundaryVertices } from '../src/surface/adjacency.js';
import { SurfacePathfinder } from '../src/surface/pathfinder.js';

/** Build an unwelded triangle soup (STL layout: 3 private vertices per face). */
function unweld(positions, triangles) {
  const faceCount = triangles.length / 3;
  const soupPos = new Float32Array(faceCount * 9);
  const soupTri = new Uint32Array(faceCount * 3);
  for (let i = 0; i < triangles.length; i++) {
    const v = triangles[i];
    soupPos[3 * i] = positions[3 * v];
    soupPos[3 * i + 1] = positions[3 * v + 1];
    soupPos[3 * i + 2] = positions[3 * v + 2];
    soupTri[i] = i;
  }
  return { positions: soupPos, triangles: soupTri };
}

test('welding an STL triangle soup restores closed manifold connectivity', () => {
  // Regular octahedron: 6 vertices, 8 triangles, 0 open boundary edges.
  const octPos = new Float32Array([
    1, 0, 0,
    -1, 0, 0,
    0, 1, 0,
    0, -1, 0,
    0, 0, 1,
    0, 0, -1
  ]);
  const octTri = new Uint32Array([
    0, 2, 4, 2, 1, 4, 1, 3, 4, 3, 0, 4,
    2, 0, 5, 1, 2, 5, 3, 1, 5, 0, 3, 5
  ]);
  const soup = unweld(octPos, octTri);
  assert.equal(soup.positions.length / 3, 24);

  // Before welding, every edge is an open boundary and vertices are disconnected.
  const soupBoundary = findBoundaryVertices(soup.triangles, soup.positions.length / 3);
  assert.equal(soupBoundary.reduce((sum, x) => sum + x, 0), 24);

  const welded = weldVertices(soup.positions, soup.triangles);
  assert.equal(welded.vertexCount, 6);
  assert.equal(welded.triangles.length / 3, 8);

  const boundary = findBoundaryVertices(welded.triangles, welded.vertexCount);
  assert.equal(boundary.reduce((sum, x) => sum + x, 0), 0);

  // Shortest path now connects opposite poles (+1,0,0) and (-1,0,0) across welded faces.
  const graph = buildAdjacency(welded.positions, welded.triangles);
  const finder = new SurfacePathfinder(graph, welded.positions);
  let posX = -1;
  let negX = -1;
  for (let v = 0; v < welded.vertexCount; v++) {
    if (welded.positions[3 * v] === 1) posX = v;
    if (welded.positions[3 * v] === -1) negX = v;
  }
  const path = finder.path(posX, negX);
  assert.ok(path && path.length === 3, 'opposite poles must be connected in two hops after welding');
});

test('welding merges -0 and +0 coordinates and drops degenerate triangles', () => {
  const positions = new Float32Array([
    -0, 0, 0,
    0, 0, 0,
    1, 0, 0,
    0, 1, 0
  ]);
  const triangles = new Uint32Array([
    0, 2, 3,
    0, 1, 2 // collapses to [0, 0, 2] after welding -0 and +0
  ]);
  const welded = weldVertices(positions, triangles);
  assert.equal(welded.vertexCount, 3);
  assert.equal(welded.triangles.length / 3, 1);
});
