import * as THREE from "three";
import { lumenRadius } from "./chase.js";
import { freeDistance } from "./assist.js";
import { createRouteArrowGeometry } from "./route-arrow.js";

// The shell and the collision guard share the same scan vertices. All colour
// variation is in the lighting, with a different palette for each course.
const palettes = [
  [0x310c33, 0xb51c48, 0xff786c],
  [0x170d43, 0x105499, 0x28dbe8],
  [0x230d39, 0x722ca7, 0xfb74db],
  [0x330e2c, 0xc63424, 0xffac42],
];

export function tunnelMaterial() {
  return new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: {
      extent: { value: 1 },
      shade: { value: new THREE.Color() },
      middle: { value: new THREE.Color() },
      light: { value: new THREE.Color() },
    },
    vertexShader: `
      varying vec3 surface;
      varying vec3 viewNormal;
      varying vec3 eye;
      void main() {
        surface = position;
        viewNormal = normalMatrix * normal;
        vec4 view = modelViewMatrix * vec4(position, 1.0);
        eye = -view.xyz;
        gl_Position = projectionMatrix * view;
      }
    `,
    fragmentShader: `
      uniform float extent;
      uniform vec3 shade, middle, light;
      varying vec3 surface, viewNormal, eye;
      void main() {
        vec3 n = normalize(viewNormal);
        vec3 ray = normalize(eye);
        if (dot(n, ray) < 0.0) n = -n;
        float depth = length(eye) / extent;
        // Fine ripples are fixed to the vessel, even when turning in place.
        vec3 p = surface * 17.0;
        vec3 ripple = sin(p + 1.3 * sin(p.zxy * 0.57));
        float grain = dot(ripple, sin(p.yzx * 2.1 + ripple)) * 0.045;
        n = normalize(n + 0.045 * ripple);
        float glow = max(0.0, dot(n, normalize(ray + vec3(-0.6, -0.8, 0.2))));
        float side = 1.0 - clamp(dot(n, ray), 0.0, 1.0);
        float value = 0.23 + 0.53 * glow + 0.2 * side + grain;
        vec3 colour = mix(shade, middle, smoothstep(0.05, 0.58, value));
        colour = mix(colour, light, smoothstep(0.48, 1.05, value));
        float glint = pow(max(0.0, dot(reflect(-ray, n), vec3(-0.44, -0.49, 0.75))), 18.0);
        colour += 0.28 * glint * vec3(0.75, 0.88, 1.0);
        colour += light * 0.55 * pow(side, 3.0);
        colour = mix(shade, colour, 0.21 + 0.79 * smoothstep(0.0, 1.5, depth));
        colour = mix(colour, shade, smoothstep(2.0, 12.0, depth));
        gl_FragColor = vec4(colour, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
}

export function setPalette(material, index) {
  const { shade, middle, light } = material.uniforms;
  const colours = palettes[index];
  shade.value.setHex(colours[0]);
  middle.value.setHex(colours[1]);
  light.value.setHex(colours[2]);
  return shade.value;
}

// The model looks down its local +Z. Its fins bank with the pilot's input
// independently of the camera so the horizon stays steady.
export function submarine() {
  const model = new THREE.Group();
  const paint = (color, emissive) =>
    new THREE.MeshPhongMaterial({ color, emissive, shininess: 55, specular: 0xffeac0 });
  const gold = paint(0xffbc04, 0x8a3b00);
  const orange = paint(0xff5511, 0x611000);
  const navy = paint(0x161c40, 0x0c0d21);
  const glass = paint(0x0b86dc, 0x072968);
  const blue = new THREE.MeshBasicMaterial({ color: 0x70faff });
  const white = new THREE.MeshBasicMaterial({ color: 0xfffbd6 });
  const sphere = new THREE.SphereGeometry(1, 24, 16);
  const part = (geometry, material, x, y, z, parent = model) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    parent.add(mesh);
    return mesh;
  };
  const oval = (material, x, y, z, a, b, c) => {
    const mesh = part(sphere, material, x, y, z);
    mesh.scale.set(a, b, c);
    return mesh;
  };
  oval(orange, 0, -0.13, 0, 0.77, 0.62, 1.18);
  oval(gold, 0, 0.04, 0, 0.8, 0.68, 1.22);
  oval(navy, 0, 0.41, 0.35, 0.69, 0.39, 0.88);
  oval(glass, 0, 0.47, 0.36, 0.66, 0.4, 0.84);
  part(new THREE.CylinderGeometry(0.1, 0.12, 0.46), orange, 0, 0.83, -0.31);
  oval(gold, 0, 1.06, -0.21, 0.17, 0.16, 0.3);
  oval(blue, 0, 1.06, -0.48, 0.09, 0.09, 0.04);
  for (const side of [-1, 1]) {
    oval(orange, side * 0.86, -0.08, -0.36, 0.64, 0.12, 0.42).rotation.y = side * 0.36;
    oval(gold, side * 0.8, -0.045, -0.33, 0.59, 0.13, 0.42).rotation.y = side * 0.36;
    oval(white, side * 1.34, -0.04, -0.59, 0.1, 0.07, 0.14);
    oval(navy, side * 0.49, 0.08, -0.85, 0.13, 0.13, 0.14);
    oval(blue, side * 0.49, 0.08, -0.94, 0.095, 0.095, 0.085);
  }
  oval(navy, 0, -0.06, -1.04, 0.42, 0.42, 0.22);
  part(new THREE.TorusGeometry(0.38, 0.054, 10, 36), gold, 0, -0.06, -1.16);
  part(new THREE.TorusGeometry(0.31, 0.027, 8, 32), blue, 0, -0.06, -1.21);
  const rotor = new THREE.Group();
  rotor.position.set(0, -0.06, -1.31);
  model.add(rotor);
  for (let i = 0; i < 3; i++) {
    const angle = (i * 2 * Math.PI) / 3;
    const blade = part(sphere, glass, Math.cos(angle) * 0.17, Math.sin(angle) * 0.17, 0, rotor);
    blade.scale.set(0.16, 0.074, 0.04);
    blade.rotation.z = angle + 0.32;
  }
  oval(white, 0, -0.06, -1.36, 0.095, 0.095, 0.072);
  return { model, rotor };
}

function bloodCell() {
  // Revolve a biconcave profile. These small drifting cells are decorative.
  const profile = [];
  for (let i = 0; i <= 16; i++) {
    const angle = Math.PI * i / 16;
    const r = Math.sin(angle);
    profile.push(new THREE.Vector2(r, -Math.cos(angle) * (0.14 + 0.7 * r * r)));
  }
  return new THREE.LatheGeometry(profile, 16);
}

const Z = new THREE.Vector3(0, 0, 1);
const DOWN = new THREE.Vector3(0, -1, 0);

// One draw call each for the wall arrows, red cells and suspended motes.
// Keep shared assets for the next dive, even when the course changes.
export class Trail {
  constructor() {
    this.group = new THREE.Group();
    this.arrows = new THREE.InstancedMesh(createRouteArrowGeometry(),
      new THREE.MeshBasicMaterial({ color: 0xffcf36, side: THREE.DoubleSide }), 256);
    this.cells = new THREE.InstancedMesh(bloodCell(),
      new THREE.MeshPhongMaterial({ color: 0xf51839, emissive: 0x630015, shininess: 34 }), 128);
    this.motes = new THREE.Points(new THREE.BufferGeometry(), new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      vertexShader: `
        varying float alpha;
        void main() {
          vec4 p = modelViewMatrix * vec4(position, 1.0);
          alpha = smoothstep(0.1, 0.42, -p.z) * (1.0 - smoothstep(1.2, 3.5, -p.z));
          gl_Position = projectionMatrix * p;
          gl_PointSize = clamp(4.0 / -p.z, 1.0, 10.0);
        }
      `,
      fragmentShader: `
        varying float alpha;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          float ring = smoothstep(0.26, 0.4, d) * (1.0 - smoothstep(0.4, 0.5, d));
          gl_FragColor = vec4(0.9, 0.97, 1.0, alpha * (ring * 0.5 + max(0.0, 0.45 - d)));
        }
      `,
    }));
    this.gates = new THREE.Group();
    this.group.add(this.arrows, this.cells, this.motes, this.gates);
    this.rim = new THREE.TorusGeometry(1, 0.062, 10, 48);
    this.aura = new THREE.TorusGeometry(1, 0.16, 10, 48);
    this.cyan = new THREE.MeshBasicMaterial({ color: 0x84ffff });
    this.gold = new THREE.MeshBasicMaterial({ color: 0xffdf4b });
    this.halo = new THREE.MeshBasicMaterial({
      color: 0x11ccff, transparent: true, opacity: 0.4, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    this.matrix = new THREE.Matrix4();
    this.object = new THREE.Object3D();
  }

  configure(course, directions) {
    const { volume, path } = course;
    if (path.length > this.arrows.instanceMatrix.count ||
        Math.ceil(path.length / 2) > this.cells.instanceMatrix.count)
      throw new RangeError("Course exceeds the trail's arrow or blood cell capacity.");
    this.gates.clear();
    this.rings = course.rings.map((ring) => {
      const gate = new THREE.Mesh(this.rim, this.cyan);
      gate.add(new THREE.Mesh(this.aura, this.halo));
      gate.position.copy(ring.position);
      gate.quaternion.setFromUnitVectors(Z, ring.normal);
      gate.scale.setScalar(ring.radius);
      this.gates.add(gate);
      return gate;
    });
    this.finish = new THREE.Mesh(this.rim, this.gold);
    this.finish.position.copy(course.path.at(-1));
    this.finish.add(new THREE.Mesh(this.rim, this.gold));
    this.finish.children[0].scale.setScalar(0.76);
    this.gates.add(this.finish);
    this.course = course;
    const unit = Math.min(...volume.scale);
    const motes = [];
    this.cellSpots = [];
    this.points = path.map((p, i) => {
      const forward = directions[i];
      const radius = lumenRadius(volume, p);
      const down = DOWN.clone().addScaledVector(forward, -DOWN.dot(forward));
      if (down.lengthSq() < 0.05) down.set(1, 0, 0).cross(forward);
      down.normalize();
      const normal = down.clone().negate();
      const right = normal.clone().cross(forward).normalize();
      const floor = freeDistance(volume, p, down, unit * 8);
      const spot = p.clone().addScaledVector(down, Math.max(0, floor - unit * 0.42));
      if (i % 2 === 0)
        this.cellSpots.push({ p, right, normal, radius, angle: i * 2.4 });
      for (let k = 0; k < 9; k++) {
        const angle = (k + 9 * i) * 2.4;
        const distance = radius * (0.2 + ((k * 7 + i) % 9) * 0.08);
        const mote = p.clone().addScaledVector(normal, distance * Math.sin(angle))
          .addScaledVector(right, distance * Math.cos(angle))
          .addScaledVector(forward, k / 40);
        motes.push(...mote.toArray());
      }
      return { spot, size: Math.min(radius * 0.44, unit * 1.25), right, normal, forward };
    });
    this.arrows.count = path.length;
    this.cells.count = this.cellSpots.length;
    this.cells.frustumCulled = this.arrows.frustumCulled = false;
    this.motes.geometry.dispose();
    this.motes.geometry = new THREE.BufferGeometry();
    this.motes.geometry.setAttribute("position", new THREE.Float32BufferAttribute(motes, 3));
  }

  animate(player, time) {
    const obj = this.object;
    this.points.forEach(({ spot, size, right, normal, forward }, i) => {
      const fade = THREE.MathUtils.smoothstep(player.distanceTo(spot), 0.3, 0.65);
      obj.scale.setScalar(size * fade * (0.9 + 0.1 * Math.cos(time * 6 - i)));
      this.matrix.makeBasis(right, normal, forward).scale(obj.scale).setPosition(spot);
      this.arrows.setMatrixAt(i, this.matrix);
    });
    this.arrows.instanceMatrix.needsUpdate = true;
    this.cellSpots.forEach(({ p, right, normal, radius, angle }, i) => {
      const phase = angle + 0.32 * Math.sin(time + angle);
      obj.position.copy(p).addScaledVector(right, radius * 0.7 * Math.cos(phase))
        .addScaledVector(normal, radius * 0.7 * Math.sin(phase));
      obj.rotation.set(angle, time * 0.65 + angle, phase);
      const fade = THREE.MathUtils.smoothstep(player.distanceTo(obj.position), 0.18, 0.44);
      obj.scale.setScalar(Math.max(1e-6, radius * 0.145 * fade));
      obj.updateMatrix();
      this.cells.setMatrixAt(i, obj.matrix);
    });
    this.cells.instanceMatrix.needsUpdate = true;
    this.rings.forEach((gate, i) => {
      gate.visible = !this.course.rings[i].collected;
    });
    this.finish.lookAt(player);
    this.finish.scale.setScalar(Math.min(0.15, this.finish.position.distanceTo(player) * 0.17));
  }
}
