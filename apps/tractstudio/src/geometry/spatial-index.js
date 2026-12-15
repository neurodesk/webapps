// Segment-aware 3D uniform spatial hash grid for fast brush, ROI, and picking queries.
// Indexes every streamline segment `[v, v+1]` into all 3D cells its AABB overlaps,
// ensuring long segments spanning multiple cells are never missed even if their
// endpoints lie far outside the query region.

export class SegmentSpatialIndex {
  constructor(vertices, offsets, bounds, cellSize = null) {
    this.vertices = vertices;
    this.offsets = offsets;
    this.streamlineCount = offsets.length - 1;
    const maxSpan = Math.max(
      bounds.size[0] || 0,
      bounds.size[1] || 0,
      bounds.size[2] || 0,
      1e-3,
    );
    // Auto-scale cell size to specimen dimensions (works for 2 mm ex-vivo blocks and 200 mm brains).
    this.cellSize = cellSize && cellSize > 0 ? cellSize : Math.max(maxSpan / 28, 0.25);
    this.invCellSize = 1 / this.cellSize;
    this.originX = bounds.min[0];
    this.originY = bounds.min[1];
    this.originZ = bounds.min[2];
    this.cells = new Map();
    this._build();
  }

  _key(ix, iy, iz) {
    return `${ix},${iy},${iz}`;
  }

  _build() {
    const { vertices, offsets, invCellSize, originX, originY, originZ, cells } = this;
    const n = this.streamlineCount;
    // Cap per-segment cell rasterization to guard against degenerate infinite/huge segments.
    const maxCellsPerAxis = 64;
    for (let s = 0; s < n; s += 1) {
      const start = offsets[s];
      const end = offsets[s + 1];
      if (end - start < 2) continue;
      for (let v = start; v < end - 1; v += 1) {
        const a = v * 3;
        const b = a + 3;
        const x0 = vertices[a], y0 = vertices[a + 1], z0 = vertices[a + 2];
        const x1 = vertices[b], y1 = vertices[b + 1], z1 = vertices[b + 2];
        const minIx = Math.floor((Math.min(x0, x1) - originX) * invCellSize);
        const maxIx = Math.min(minIx + maxCellsPerAxis, Math.floor((Math.max(x0, x1) - originX) * invCellSize));
        const minIy = Math.floor((Math.min(y0, y1) - originY) * invCellSize);
        const maxIy = Math.min(minIy + maxCellsPerAxis, Math.floor((Math.max(y0, y1) - originY) * invCellSize));
        const minIz = Math.floor((Math.min(z0, z1) - originZ) * invCellSize);
        const maxIz = Math.min(minIz + maxCellsPerAxis, Math.floor((Math.max(z0, z1) - originZ) * invCellSize));

        for (let ix = minIx; ix <= maxIx; ix += 1) {
          for (let iy = minIy; iy <= maxIy; iy += 1) {
            for (let iz = minIz; iz <= maxIz; iz += 1) {
              const key = this._key(ix, iy, iz);
              let bucket = cells.get(key);
              if (!bucket) {
                bucket = [];
                cells.set(key, bucket);
              }
              // Deduplicate consecutive entries of the same streamline in the same cell.
              if (bucket.length === 0 || bucket[bucket.length - 1] !== s) {
                bucket.push(s);
              }
            }
          }
        }
      }
    }
  }

  /**
   * Return candidate streamline indices whose segments pass through cells overlapping
   * the axis-aligned box `[minX..maxX, minY..maxY, minZ..maxZ]`.
   */
  queryBox(minX, minY, minZ, maxX, maxY, maxZ) {
    const { invCellSize, originX, originY, originZ, cells } = this;
    const minIx = Math.floor((minX - originX) * invCellSize);
    const maxIx = Math.floor((maxX - originX) * invCellSize);
    const minIy = Math.floor((minY - originY) * invCellSize);
    const maxIy = Math.floor((maxY - originY) * invCellSize);
    const minIz = Math.floor((minZ - originZ) * invCellSize);
    const maxIz = Math.floor((maxZ - originZ) * invCellSize);

    const seen = new Set();
    for (let ix = minIx; ix <= maxIx; ix += 1) {
      for (let iy = minIy; iy <= maxIy; iy += 1) {
        for (let iz = minIz; iz <= maxIz; iz += 1) {
          const bucket = cells.get(this._key(ix, iy, iz));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i += 1) {
            seen.add(bucket[i]);
          }
        }
      }
    }
    return seen;
  }
}
