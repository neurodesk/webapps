import * as THREE from "three";
import { clearSight, lumenRadius } from "./chase.js";

export const GOALS = ["Finish", "No bumps", "All rings"];
export const MAX_SPEED = 3;
const BOOST_SECONDS = 1.6;
const UP = new THREE.Vector3(0, 1, 0);

// Blue rings alternate slightly either side of the centreline. The opening
// and its offset both scale with the local lumen, including in the Narrows.
function makeRing(volume, path, index, side) {
  const centre = path[index];
  const normal = path[index + 1].clone().sub(path[index - 1]).normalize();
  const right = normal.clone().cross(UP).normalize();
  const width = lumenRadius(volume, centre);
  const offset = width * 0.32 * side;
  const position = centre.clone().addScaledVector(right, offset);
  return { position, normal, radius: width * 0.42, collected: false };
}

// Test the swept step against the disc, not the position at the end of
// the frame. A quick crossing must count even if a frame spans the ring.
function crosses(ring, from, step, volume, offset) {
  if (ring.collected) return false;
  const along = step.dot(ring.normal);
  if (Math.abs(along) < 1e-8) return false;
  offset.subVectors(from, ring.position);
  const t = -offset.dot(ring.normal) / along;
  if (t < 0 || t > 1 || offset.addScaledVector(step, t).lengthSq() > ring.radius ** 2)
    return false;
  return clearSight(volume, ring.position, offset.add(ring.position));
}

export class Course {
  constructor({ path }, volume) {
    this.path = path;
    this.volume = volume;
    this.length = 0;
    this.segments = path.slice(1).map((end, i) => {
      const line = new THREE.Line3(path[i], end);
      const start = this.length;
      const length = line.distance();
      this.length += length;
      return { line, start, length };
    });
    // One ring roughly every 3 mm, with a short approach to the finish.
    const count = Math.round(this.length / 3);
    this.rings = Array.from({ length: count }, (_, i) => {
      const distance = ((i + 0.55) / count) * this.length;
      const index = this.segments.findIndex(({ start }) => start >= distance);
      return makeRing(volume, path, index, i % 2 ? 1 : -1);
    });
    this.collected = 0;
    this.fuel = 1;
    this.progress = 0;
    this.ahead = new THREE.Vector3();
    this.sample = new THREE.Vector3();
    this.aim = new THREE.Vector3();
    this.tangent = new THREE.Vector3();
    this.step = new THREE.Vector3();
  }

  // Project onto the polyline. Reversing decreases progress and circling
  // a branch cannot add distance toward the finish.
  locate(player) {
    let nearest = Infinity;
    let index = 0;
    for (let i = 0; i < this.segments.length; i++) {
      const { line, start, length } = this.segments[i];
      const fraction = line.closestPointToPointParameter(player, true);
      line.at(fraction, this.sample);
      const distance = this.sample.distanceToSquared(player);
      if (distance < nearest) {
        nearest = distance;
        index = fraction === 1 && i + 1 < this.segments.length ? i + 1 : i;
        this.progress = (start + length * fraction) / this.length;
        this.ahead.copy(this.sample);
      }
    }
    // Shorten the look-ahead around bends. Never aim at the end of the
    // track through a wall, even when a neighbouring branch is very close.
    this.segments[index].line.delta(this.tangent);
    for (let i = Math.min(index + 5, this.path.length - 1); i > index; i--) {
      // A hairpin may bring a later sample back into view behind the bend.
      if (this.sample.subVectors(this.path[i], this.path[index]).dot(this.tangent) <= 0)
        continue;
      if (clearSight(this.volume, player, this.path[i])) {
        this.ahead.copy(this.path[i]);
        return this.aim.subVectors(this.ahead, player).normalize();
      }
    }
    if (!clearSight(this.volume, player, this.ahead)) return null;
    return this.aim.subVectors(this.ahead, player).normalize();
  }

  collect(from, to) {
    this.step.subVectors(to, from);
    for (const ring of this.rings) {
      if (crosses(ring, from, this.step, this.volume, this.sample)) {
        this.collected++;
        ring.collected = true;
        this.fuel = 1;
        return true;
      }
    }
    return false;
  }

  boost(dt, speed, held) {
    if (!held || !this.fuel || speed >= MAX_SPEED || dt <= 0) return speed;
    const used = Math.min(dt, this.fuel * BOOST_SECONDS);
    this.fuel -= used / BOOST_SECONDS;
    if (this.fuel < 1e-9) this.fuel = 0;
    return speed + (MAX_SPEED - speed) * (used / dt);
  }
}

// Device-only goals accumulate across finishes. Never send these or a
// player's name to the leaderboard without the explicit score submission.
export function trackRecord(storage, challenge) {
  try {
    const data = JSON.parse(storage?.getItem("vessel-surfer.record." + challenge));
    if (Number.isSafeInteger(data?.best) && data.best >= 0 && Array.isArray(data.goals))
      return { best: data.best, goals: GOALS.map((_, i) => data.goals[i] === true) };
  } catch {
    // Private browsing and stale data should not prevent a race.
  }
  return { best: null, goals: GOALS.map(() => false) };
}

export function recordFinish(storage, result, course) {
  const old = trackRecord(storage, result.challenge);
  const earned = [true, result.bumps === 0, course.collected === course.rings.length];
  const record = {
    best: Math.max(old.best ?? 0, result.points),
    goals: earned.map((goal, i) => goal || old.goals[i]),
  };
  try {
    storage?.setItem("vessel-surfer.record." + result.challenge, JSON.stringify(record));
  } catch {
    // Still display this run's results when storage is full.
  }
  return { ...record, earned, improved: old.best === null || result.points > old.best };
}
