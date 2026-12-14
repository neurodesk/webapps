import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { insideMask } from "./mask.js";
import { TunnelCamera, clearSight, lumenExtent, lumenRadius } from "./chase.js";
import { loadHumanData } from "./human-data.js";
import { Flight } from "./flight.js";
import { Course, MAX_SPEED, GOALS, recordFinish, trackRecord } from "./course.js";
import { Trail, submarine, tunnelMaterial, setPalette } from "./scenery.js";
import { soundEffects } from "./sound.js";
import { bindSheets } from "./sheets.js";
import { Race, BUMP_PENALTY, TRACKS, bumpPenalty, speedScore } from "./race.js";
import { OverviewMap, humanChallenge } from "./navigation-map.js";
import { HeldInputs } from "./held-inputs.js";
import { aimFromOffset } from "./controls.js";
import { Tilt } from "./tilt.js";
import { createLeaderboard, formatTime } from "./leaderboard.js";
import { LEADERBOARD_URL } from "./config.js";
import "./style.css";
import "./race.css";

const $ = (id) => document.getElementById(id);
const coarse = matchMedia("(pointer: coarse)").matches;
if (coarse) document.body.classList.add("is-touch");
const SPEED_KEY = "vessel-surfer.speed.v1";
const TRACK_KEY = "vessel-surfer.track.v1";
let storage;
let savedTrack;
let savedSpeed;
try {
  storage = window.localStorage;
  savedTrack = storage.getItem(TRACK_KEY);
  savedSpeed = Number(storage.getItem(SPEED_KEY));
} catch {
  storage = undefined;
}
const leaderboard = createLeaderboard({ url: LEADERBOARD_URL, storage });
const SPEED_MIN = 0.25;
const SPEED_STEP = 0.25;
const playSound = soundEffects($("audio"), storage);
const sheets = bindSheets();
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

let renderer;
try {
  renderer = new THREE.WebGLRenderer({
    canvas: $("ocean"),
    antialias: false,
    alpha: false,
    powerPreference: "high-performance",
  });
} catch {
  $("menu").querySelector(".title").classList.add("is-shown");
  $("instructions").hidden = $("rankings").hidden = $("audio").hidden = true;
  $("hint").textContent =
    "3D rendering is unavailable. Enable WebGL or try another browser.";
  $("play").textContent = "WebGL unavailable";
}
if (renderer) boot();

function boot() {
  const fullResolution = Math.min(devicePixelRatio, 1.5);
  let frameCount = 0;
  let frameSeconds = 0;
  let fastFrames = 0;
  renderer.setPixelRatio(fullResolution);
  renderer.setClearColor(0x130b27);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x130b27, 0);
  const camera = new THREE.PerspectiveCamera(78, 1, 0.002, 600);
  // Keep a useful horizontal field of view on a portrait phone.
  const raceFov = () => THREE.MathUtils.clamp(116 - 38 * camera.aspect, 78, 102);
  const orbit = new OrbitControls(camera, $("ocean"));
  let slowMapFrames = 0;
  // Once the player chooses a view, let it stay still for inspection.
  orbit.addEventListener("start", () => {
    orbit.autoRotate = false;
  });
  orbit.enablePan = false;
  orbit.enabled = false;
  orbit.autoRotateSpeed = 0.5;
  orbit.minDistance = 5;
  orbit.maxDistance = 260;
  scene.add(new THREE.HemisphereLight(0xffccc4, 0x33111a, 1.2));
  const light = new THREE.DirectionalLight(0xffffff, 3);
  light.position.set(-30, 65, 60);
  scene.add(light);
  const fill = new THREE.PointLight(0x34bad5, 1800);
  fill.position.set(30, -30, -20);
  scene.add(fill);
  const vessels = new THREE.Group();
  const trail = new Trail();
  const { model: sub, rotor } = submarine();
  const shell = tunnelMaterial();
  const tunnelProps = new THREE.Group();
  scene.add(vessels, tunnelProps);
  const vesselMaterial = new THREE.MeshPhongMaterial({
    color: 0xff6e87,
    emissive: 0xa11d46,
    fog: false,
    side: THREE.DoubleSide,
    shininess: 65,
  });
  // Vessels outside the playable lumen, shown only in the overview.
  const contextMaterial = new THREE.MeshPhongMaterial({
    color: 0xdf4a72,
    emissive: 0x67163c,
    fog: false,
    side: THREE.DoubleSide,
    shininess: 30,
  });
  const tunnel = new TunnelCamera();
  const headlamp = new THREE.PointLight(0xffc6ac, 5, 12, 1);
  tunnelProps.add(sub, trail.group, headlamp);
  let bank = 0;
  let boosting = false;
  const OCEAN = 0x130b27;
  let dirty = true;
  orbit.addEventListener("change", () => {
    dirty = true;
  });

  let state = "loading";
  let course;
  let aim;
  let feedbackUntil = 0;
  const previous = new THREE.Vector3();
  let network = null;
  let human = null;
  let humanPromise = null;
  let travel = 0;
  let race = new Race();
  let lastResult = null;
  let target = null;
  let targetRadius = 0.35;
  let routeLength = 0;
  let challenge = null;
  const challenges = new Map();
  let track = TRACKS.find((item) => item.challenge ===
    (savedTrack === "pial-arteries-v2-tour" ? "pial-arteries-v3-tour" : savedTrack)) || TRACKS[0];
  const player = new THREE.Vector3();
  const direction = new THREE.Vector3(0, 1, 0);
  const swimUp = new THREE.Vector3(0, 1, 0);
  const keys = new HeldInputs();
  const flight = new Flight();
  // A held drag steers on desktop or when phone motion is unavailable.
  const stick = { yaw: 0, pitch: 0, pointer: null, x: 0, y: 0 };
  const tilt = new Tilt();
  // off | requesting | on | unavailable
  let tiltState = "off";
  let tiltTimer = 0;
  let tiltRecentres = 0;
  const overviewMap = new OverviewMap(renderer, scene, $("map"));
  let turnRequest = false;
  let coachUntil = 0;
  let vesselBounds = new THREE.Sphere(new THREE.Vector3(), 60);
  const ocean = $("ocean");
  const raceLabel = ocean.getAttribute("aria-label");
  const running = () => state === "running";

  function showMenu(next) {
    sheets.close();
    state = next;
    document.body.dataset.state = next;
    const menu = $("menu");
    menu.hidden = running() || next === "map";
    menu.dataset.state = next;
    menu.scrollTop = 0;
    for (const element of menu.querySelectorAll("[data-show]"))
      element.classList.toggle("is-shown", element.dataset.show.split(" ").includes(next));
    $("play").textContent = {
      loading: "Loading brain…",
      ready: "Dive",
      running: "Pause",
      paused: "Resume",
      complete: "Race again",
      map: "Dive",
    }[next];
    $("play").disabled = next === "loading";
    $("play").classList.remove("retry");
    $("explore").disabled = !network;
    $("rankings").disabled = !network;
    $("exit-map").hidden = $("map-info").hidden = next !== "map";
    $("quick-play").hidden = !running();
    $("stats").hidden = next !== "paused" && !running();
    $("hud").hidden = $("navigation-map").hidden = !(running() || next === "paused");
    $("hud").inert = !running();
    $("touch").hidden = $("speed-panel").hidden = $("boost").hidden = !running();
    $("cue").hidden = true;
    $("hint").textContent = "";
    $("feedback").textContent = "";
    feedbackUntil = 0;
    if (next === "complete") $("results-board").append($("board"));
    if (next === "ready") $("leaderboard").append($("board"));
    ocean.tabIndex = running() || next === "map" ? 0 : -1;
    ocean.setAttribute("aria-label", next === "map"
      ? `${track.name} brain map. Use arrow keys to rotate and plus or minus to zoom.`
      : raceLabel);
    orbit.enabled = next === "map";
    // The score, timer and canvas state change together, even if the next
    // frame is delayed or the browser stops drawing a background tab.
    if (course && next !== "map") updateHud();
    syncTelemetry();
    dirty = true;
  }

  function renderBoard(board, mine) {
    const rows = $("score-rows");
    rows.replaceChildren();
    if (!board.rows.length) {
      const cell = rows.insertRow().insertCell();
      cell.colSpan = 5;
      cell.textContent = "No completed runs yet. Be the first!";
    }
    board.rows.forEach((result, index) => {
      const row = rows.insertRow();
      if (
        mine &&
        result.name === mine.name &&
        result.points === mine.points &&
        result.bumps === mine.bumps
      )
        row.classList.add("is-you");
      for (const [text, className] of [
        [index + 1, "rank"],
        [result.name, "name"],
        [result.points.toLocaleString(), "points"],
        [formatTime(result.seconds), "time"],
        [result.bumps, "bumps"],
      ]) {
        const cell = row.insertCell();
        cell.textContent = text;
        cell.className = className;
      }
    });
    $("board-title").textContent = `${track.name} leaderboard`;
    $("board-status").textContent =
      board.scope === "global"
        ? `Top ${board.rows.length} worldwide`
        : "Leaderboard offline · best runs on this device";
    $("board-status").title = board.error || "";
  }
  let boardRequest = 0;
  async function refreshBoard(mine) {
    const token = ++boardRequest;
    $("board-title").textContent = `${track.name} leaderboard`;
    $("board-status").textContent = "Loading…";
    $("score-rows").replaceChildren();
    const board = await leaderboard.top(10, track.challenge);
    if (token === boardRequest) renderBoard(board, mine);
  }
  // Track picker: one button per track, the chosen one remembered.
  const picker = $("tracks");
  function stars(container, goals, labels = false) {
    container.replaceChildren();
    goals.forEach((earned, i) => {
      const star = document.createElement("span");
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      const use = document.createElementNS(svg.namespaceURI, "use");
      use.setAttribute("href", "icons.svg#star");
      svg.classList.add("star");
      if (earned) svg.classList.add("earned");
      svg.setAttribute("aria-hidden", "true");
      svg.append(use);
      star.append(svg);
      if (labels) {
        const status = document.createElement("span");
        status.className = "sr-only";
        status.textContent = earned ? " achieved" : " pending";
        star.append(GOALS[i], status);
      }
      container.append(star);
    });
  }

  function updateTrackButtons() {
    for (const [i, item] of TRACKS.entries()) {
      const button = picker.children[i];
      const { best, goals } = trackRecord(storage, item.challenge);
      button.setAttribute("aria-checked", String(item === track));
      button.tabIndex = item === track ? 0 : -1;
      button.title = best === null ? item.blurb : `Personal best · ${best.toLocaleString()} points`;
      button.setAttribute("aria-label",
        `${item.name}, ${item.length} mm, ${goals.filter(Boolean).length} of 3 stars. ${button.title}`);
      stars(button.querySelector(".stars"), goals);
    }
  }
  function selectTrack(item) {
    if (item === track) return;
    track = item;
    playSound("select");
    try {
      storage?.setItem(TRACK_KEY, item.challenge);
    } catch {
      /* Storage can be disabled. */
    }
    updateTrackButtons();
    if (network) reset();
  }
  for (const [i, item] of TRACKS.entries()) {
    const button = $("track-template").content.firstElementChild.cloneNode(true);
    button.dataset.track = item.challenge;
    button.querySelector("strong").textContent = item.name;
    button.querySelector(".track-meta span").textContent = `${item.length.toFixed(1)} mm`;
    button.onclick = () => selectTrack(item);
    button.onkeydown = (event) => {
      const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[event.key];
      if (!delta) return;
      event.preventDefault();
      const next = (i + delta + TRACKS.length) % TRACKS.length;
      selectTrack(TRACKS[next]);
      picker.children[next].focus();
    };
    picker.append(button);
  }
  updateTrackButtons();

  $("audio").addEventListener("click", () => {
    if (running()) ocean.focus({ preventScroll: true });
  });
  $("map-view").onclick = () => {
    const route = overviewMap.toggle() === "route";
    $("map-view").textContent = route ? "Route · show whole brain" : "Whole brain · zoom to route";
    $("map-view").setAttribute(
      "aria-label",
      `Switch map to the ${route ? "whole brain" : "route"}`,
    );
    // Hand focus back to the game so Space still pauses after the click.
    if (running()) ocean.focus({ preventScroll: true });
    dirty = true;
  };
  function volumeOf() {
    return human.volume;
  }
  // Fog, lighting and the far plane follow how roomy the vessel is, smoothed
  // over about half a second. They must not follow the distance to the
  // nearest wall: brushing one wall of a wide trunk would otherwise thicken
  // the fog until every other wall vanished into the dark.
  let viewRadius = 0;
  function updateTunnel(dt, radius, snap = false) {
    const volume = volumeOf();
    const unit = Math.min(...volume.scale);
    const extent = Math.max(unit * 1.5, lumenExtent(volume, player));
    viewRadius = snap || !viewRadius ? extent : viewRadius + (extent - viewRadius) * (1 - Math.exp(-dt * 2));
    const ahead = player
      .clone()
      .addScaledVector(direction, Math.max(unit * 0.1, radius * 0.5));
    for (let d = radius * 3; d > unit * 0.001; d *= 0.65) {
      const candidate = player.clone().addScaledVector(direction, d);
      if (clearSight(volume, player, candidate)) {
        ahead.copy(candidate);
        break;
      }
    }
    if (!clearSight(volume, player, ahead))
      ahead.copy(player).addScaledVector(direction, unit * 0.005);
    tunnel.up.copy(swimUp);
    tunnel.update(player, ahead, volume, dt, snap);
    camera.position.copy(tunnel.position);
    camera.up.copy(tunnel.up);
    camera.lookAt(tunnel.target);
    // The eye may sit a few hundredths of a millimetre from a wall, and the
    // corners of the near plane reach further than its centre. A very close
    // near plane keeps the wall from being clipped, which otherwise opens a
    // dark window onto the fogged outside. The far plane sits well inside the
    // fog so long vessels fade instead of ending at a hard edge.
    camera.near = Math.max(0.0003, radius * 0.003);
    camera.far = Math.max(4, viewRadius * 16);
    camera.updateProjectionMatrix();
    const distance = Math.min(radius * 1.25, player.distanceTo(ahead) * 0.72);
    const subPoint = player.clone()
      .addScaledVector(tunnel.heading, distance)
      .addScaledVector(tunnel.up, -distance * 0.30);
    sub.visible = distance > unit * 0.04 && clearSight(volume, player, subPoint);
    sub.position.copy(subPoint);
    sub.scale.setScalar(distance * Math.min(0.102, camera.aspect * 0.16));
    sub.up.copy(tunnel.up);
    sub.lookAt(subPoint.add(direction));
    sub.rotateZ(bank);
    headlamp.position.copy(player);
    headlamp.intensity = viewRadius * 3.1;
    headlamp.distance = Math.max(unit * 6, viewRadius * 15);
    shell.uniforms.extent.value = viewRadius;
    scene.fog.density = 0.105 / viewRadius;
    $("ocean").dataset.fogDensity = scene.fog.density.toFixed(3);
    const data = $("ocean").dataset;
    data.cameraInside = String(insideMask(volume, camera.position.toArray()));
    data.cameraPosition = JSON.stringify(camera.position.toArray());
    data.cameraTarget = JSON.stringify(tunnel.target.toArray());
    data.clearView = String(clearSight(volume, camera.position, tunnel.target));
  }
  function showSurface(overview) {
    for (const child of vessels.children)
      child.visible = (child.name === "overview-surface") === overview;
    tunnelProps.visible = !overview;
  }
  function frameOverview() {
    const width = ocean.clientWidth;
    const height = ocean.clientHeight;
    const caption = height - $("map-info").getBoundingClientRect().top;
    camera.setViewOffset(width, height, 0, caption / 2, width, height);
  }
  function explore() {
    showMenu("map");
    showSurface(true);
    slowMapFrames = 0;
    orbit.autoRotate = !reducedMotion.matches;
    scene.fog.density = 0;
    renderer.setClearColor(OCEAN);
    camera.up.set(0, 1, 0);
    camera.fov = 50;
    camera.near = 0.05;
    camera.far = vesselBounds.radius * 12;
    camera.position.set(0.42, 1, 0.68).normalize()
      .multiplyScalar(vesselBounds.radius * 1.95 / Math.min(1, camera.aspect))
      .add(vesselBounds.center);
    orbit.target.copy(vesselBounds.center);
    orbit.minDistance = vesselBounds.radius * 0.12;
    orbit.maxDistance = vesselBounds.radius * 8;
    orbit.update();
    $("map-title").textContent = `${track.name} · ${track.length} mm`;
    $("map-caption").textContent = track.blurb;
    frameOverview();
    $("exit-map").focus({ preventScroll: true });
  }
  function navigateMap(key) {
    const offset = new THREE.Spherical().setFromVector3(camera.position.clone().sub(orbit.target));
    const step = Math.PI / 18;
    if (key === "arrowleft") offset.theta += step;
    else if (key === "arrowright") offset.theta -= step;
    else if (key === "arrowup") offset.phi -= step;
    else if (key === "arrowdown") offset.phi += step;
    else if (key === "+" || key === "=") offset.radius /= 1.15;
    else if (key === "-" || key === "_") offset.radius *= 1.15;
    else return false;
    orbit.autoRotate = false;
    camera.position.setFromSpherical(offset.makeSafe()).add(orbit.target);
    orbit.update();
    return true;
  }
  $("explore").onclick = explore;
  $("exit-map").onclick = () => {
    showMenu("ready");
    $("explore").focus({ preventScroll: true });
  };
  function measureVessels() {
    const bounds = new THREE.Box3().setFromObject(vessels);
    vesselBounds = bounds.isEmpty()
      ? new THREE.Sphere(new THREE.Vector3(), 60)
      : bounds.getBoundingSphere(new THREE.Sphere());
  }
  function reset() {
    const volume = volumeOf();
    // The still map should always open at native quality after a slow race.
    if (renderer.getPixelRatio() !== fullResolution) renderer.setPixelRatio(fullResolution);
    frameCount = frameSeconds = fastFrames = 0;
    race = new Race(Math.min(...volume.scale) * 0.4, track.challenge);
    lastResult = null;
    travel = 0;
    clearInputs();
    swimUp.set(0, 1, 0);
    bank = 0;
    if (!challenges.has(track.challenge))
      challenges.set(track.challenge, humanChallenge(network, volume, track));
    challenge = challenges.get(track.challenge);
    // Spawn on the route, facing along it: the route may leave the launch
    // point against the edge's stored direction.
    player.copy(challenge.path[0]);
    direction.copy(challenge.path[1]).sub(challenge.path[0]).normalize();
    target = challenge.target.clone();
    targetRadius = 0.35;
    course = new Course(challenge, volume);
    aim = course.locate(player);
    trail.configure(course, challenge.directions);
    scene.fog.color.copy(setPalette(shell, TRACKS.indexOf(track)));
    const path = challenge.path;
    routeLength = challenge.length;
    overviewMap.configure({
      bounds: vesselBounds,
      start: player,
      target,
      path,
      minSpan: 18,
    });
    // The validated reference route, for browser verification only.
    $("ocean").dataset.path = JSON.stringify(
      path.map((p) => p.toArray().map((v) => Number(v.toFixed(3)))),
    );
    $("mission-text").replaceChildren("Race through real human brain vessels.");
    const mission = document.createElement("span");
    mission.className = "sr-only";
    mission.textContent = ` ${track.name} · ${track.length} mm. Follow the gold arrows to the finish.`;
    $("mission-text").append(mission);
    $("scoring").textContent = `${track.speedPoints.toLocaleString()} ÷ seconds, minus ${BUMP_PENALTY} per bump. Boost tops out at ${MAX_SPEED}×.`;
    $("run-breakdown").replaceChildren();
    $("race-track").textContent = track.name;
    $("track-name").textContent = `${track.name} · ${track.length} mm`;
    swimUp.addScaledVector(direction, -swimUp.dot(direction)).normalize();
    $("score").textContent = "0:00.0";
    $("bumps").textContent = "0 bumps";
    $("submit-status").textContent =
      "Only your name, time and bump count are sent to the Neurodesk leaderboard server.";
    $("submit").disabled = false;
    showMenu("ready");
    refreshBoard();
  }

  function start() {
    if (state === "loading" || !network || state === "map") return;
    if (state === "complete") reset();
    if (state === "ready") {
      showSurface(false);
      camera.clearViewOffset();
      camera.fov = raceFov();
      renderer.setClearColor(scene.fog.color);
      updateTunnel(0, lumenRadius(volumeOf(), player), true);
      playSound("start");
    }
    race.resume(performance.now());
    showMenu("running");
    coachUntil = performance.now() + 6000;
    if (coarse) enableTilt();
    $("hint").textContent = coach();
    ocean.focus({ preventScroll: true });
  }
  // Motion steering starts from a user gesture (the Dive tap) because iOS
  // only grants orientation events after DeviceOrientationEvent.requestPermission.
  // Without a sensor sample soon after, the drag joystick takes over.
  function onOrientation(event) {
    if (tiltState === "unavailable") return;
    if (tiltState !== "on") {
      tiltState = "on";
      clearTimeout(tiltTimer);
    }
    tilt.update(event, screen.orientation?.angle ?? window.orientation ?? 0);
  }
  async function enableTilt() {
    if (tiltState === "on" || tiltState === "unavailable") {
      tilt.reset();
      return;
    }
    tiltState = "requesting";
    tilt.reset();
    try {
      if (typeof DeviceOrientationEvent?.requestPermission === "function") {
        const answer = await DeviceOrientationEvent.requestPermission();
        if (answer !== "granted") throw new Error("Motion access refused.");
      }
      if (typeof DeviceOrientationEvent === "undefined")
        throw new Error("No motion sensors.");
    } catch {
      tiltState = "unavailable";
      $("hint").textContent = coach();
      return;
    }
    window.addEventListener("deviceorientation", onOrientation);
    clearTimeout(tiltTimer);
    tiltTimer = setTimeout(() => {
      if (tiltState === "requesting") {
        tiltState = "unavailable";
        window.removeEventListener("deviceorientation", onOrientation);
        if (running()) $("hint").textContent = coach();
      }
    }, 1500);
  }
  function coach() {
    if (!coarse) return "Steer with WASD or drag · Collect blue rings · Hold E to boost";
    return tiltState === "unavailable"
      ? "Drag to steer · Fly through blue rings to refill boost"
      : "Tilt to steer · Tap to recentre · Blue rings refill boost";
  }
  function clearInputs() {
    keys.clear();
    flight.reset();
    turnRequest = false;
    stick.yaw = stick.pitch = 0;
    stick.pointer = null;
    $("stick").hidden = true;
    tilt.reset();
    boosting = false;
    document.body.classList.remove("boosting");
  }
  function pause() {
    if (!running()) return;
    race.pause(performance.now());
    clearInputs();
    stars($("goals"), [false, race.bumps === 0, course.collected === course.rings.length], true);
    showMenu("paused");
    $("play").focus({ preventScroll: true });
  }
  function finish() {
    lastResult = race.finish(performance.now());
    course.progress = 1;
    clearInputs();
    playSound("finish");
    const record = recordFinish(storage, lastResult, course);
    stars($("goals"), record.earned, true);
    $("record").textContent = record.improved
      ? "New personal best!"
      : `Personal best · ${record.best.toLocaleString()} points`;
    updateTrackButtons();
    const message = `${lastResult.points.toLocaleString()} points · ${formatTime(lastResult.seconds)} · ${lastResult.bumps} wall bumps`;
    $("run-result").textContent = message;
    const breakdown = $("run-breakdown");
    breakdown.replaceChildren();
    const average = routeLength / Math.max(lastResult.seconds, 0.001);
    const rows = [
      ["Speed score", `+${speedScore(lastResult.seconds, track.challenge).toLocaleString()}`, `${track.name} · ${routeLength.toFixed(1)} mm in ${formatTime(lastResult.seconds)} · ${average.toFixed(2)} mm/s · ${track.speedPoints.toLocaleString()} ÷ seconds`, "plus"],
      ["Wall penalty", `−${bumpPenalty(lastResult.bumps).toLocaleString()}`, `${lastResult.bumps} bump${lastResult.bumps === 1 ? "" : "s"} × ${BUMP_PENALTY}`, "minus"],
      ["Points", lastResult.points.toLocaleString(), "speed score minus wall penalty", "total"],
    ];
    for (const [label, value, note, kind] of rows) {
      const row = document.createElement("div");
      row.className = `breakdown__row is-${kind}`;
      const name = document.createElement("span");
      name.className = "breakdown__label";
      name.textContent = label;
      const amount = document.createElement("strong");
      amount.className = "breakdown__value";
      amount.textContent = value;
      const detail = document.createElement("span");
      detail.className = "breakdown__note";
      detail.textContent = note;
      row.append(name, amount, detail);
      breakdown.append(row);
    }
    showMenu("complete");
    $("submit-form").hidden = false;
    $("player-name").value = leaderboard.name;
    $("play").focus({ preventScroll: true });
    refreshBoard();
  }
  $("submit-form").onsubmit = async (event) => {
    event.preventDefault();
    if (!lastResult) return;
    const result = lastResult;
    const name = $("player-name").value;
    // An earlier GET must not replace the freshly saved leaderboard.
    boardRequest++;
    $("submit").disabled = true;
    $("submit-status").textContent = "Saving…";
    try {
      const outcome = await leaderboard.submit(result, name);
      if (lastResult !== result || state !== "complete") return;
      const mine = { ...result, name: leaderboard.name };
      renderBoard(outcome, mine);
      $("submit-status").textContent = outcome.scope === "global"
        ? `Saved. You are #${outcome.rank.toLocaleString()} in the world.`
        : `Could not save online (${outcome.error}). ${outcome.savedLocally ? "Saved on this device." : "Could not save on this device."} Press Save score to retry.`;
      $("submit").disabled = outcome.scope === "global";
    } catch (error) {
      if (lastResult !== result || state !== "complete") return;
      $("submit-status").textContent = `Could not save this run: ${error.message}`;
      $("submit").disabled = false;
    }
  };
  async function loadDemo() {
    showMenu("loading");
    $("hint").textContent = "Loading the human brain vessel segmentation…";
    try {
      humanPromise ||= loadHumanData().catch((error) => {
        humanPromise = null;
        throw error;
      });
      const data = await humanPromise;
      human = data;
      network = human.network;
      challenge = null;
      challenges.clear();
      vessels.clear();
      const overviewMesh = new THREE.Mesh(human.geometry, vesselMaterial);
      overviewMesh.name = "overview-surface";
      if (human.context) {
        const contextMesh = new THREE.Mesh(human.context, contextMaterial);
        contextMesh.name = "overview-surface";
        vessels.add(contextMesh);
      }
      const detail = new THREE.Group();
      detail.name = "tunnel-surface";
      for (const geometry of human.chunks) {
        const mesh = new THREE.Mesh(geometry, shell);
        detail.add(mesh);
      }
      vessels.add(overviewMesh, detail);
      measureVessels();
      reset();
    } catch (error) {
      network = null;
      showMenu("ready");
      $("play").disabled = false;
      $("play").textContent = "Retry loading brain";
      $("play").classList.add("retry");
      $("mission-text").textContent = `Could not load brain data: ${error.message}`;
    }
  }
  $("play").onclick = () => {
    if (state === "ready" && !network) loadDemo();
    else if (state === "running") pause();
    else start();
  };
  $("quick-play").onclick = pause;
  $("reset").onclick = () => {
    if (state === "loading" || !network) return;
    reset();
    start();
  };
  $("menu-button").onclick = () => {
    if (state === "loading" || !network) return;
    reset();
    picker.querySelector('[aria-checked="true"]').focus({ preventScroll: true });
  };
  // One cruising speed, shown on the menu slider and the in-run slider, and
  // adjustable mid-run from the keyboard.
  const speedInputs = [$("speed"), $("speed-hud")];
  function setSpeed(value, announce = false) {
    const clamped = Math.min(MAX_SPEED, Math.max(SPEED_MIN, Math.round(value / SPEED_STEP) * SPEED_STEP));
    for (const input of speedInputs) input.value = String(clamped);
    for (const id of ["speed-value", "speed-hud-value"]) $(id).textContent = `${clamped}×`;
    try {
      storage?.setItem(SPEED_KEY, String(clamped));
    } catch {
      /* Storage can be full or disabled. */
    }
    if (announce && running()) feedback(`Speed ${clamped}×`, "select");
    return clamped;
  }
  const cruise = () => Number($("speed").value);
  setSpeed(savedSpeed >= SPEED_MIN && savedSpeed <= MAX_SPEED ? savedSpeed : 1);
  for (const input of speedInputs)
    input.oninput = () => setSpeed(Number(input.value));
  $("speed-hud").onchange = () => {
    if (running()) ocean.focus({ preventScroll: true });
  };
  $("turn").onpointerdown = (e) => {
    e.preventDefault();
    turnRequest = true;
  };
  $("turn").onkeydown = (e) => {
    if (e.key !== " " && e.key !== "Enter") return;
    e.preventDefault();
    if (!e.repeat) turnRequest = true;
  };
  for (const [id, key] of [
    ["boost", "e"],
    ["brake", "shift"],
    ["reverse", "b"],
  ]) {
    $(id).onpointerdown = (e) => {
      e.preventDefault();
      $(id).setPointerCapture(e.pointerId);
      keys.press(`pointer:${e.pointerId}`, key);
    };
    $(id).onpointerup =
      $(id).onpointercancel =
      $(id).onlostpointercapture =
        (e) => keys.release(`pointer:${e.pointerId}`);
    $(id).onkeydown = (e) => {
      if (e.key !== " " && e.key !== "Enter") return;
      e.preventDefault();
      if (!e.repeat) keys.press(`button:${id}:${e.key}`, key);
    };
    $(id).onkeyup = (e) => {
      if (e.key !== " " && e.key !== "Enter") return;
      e.preventDefault();
      keys.release(`button:${id}:${e.key}`);
    };
    $(id).onblur = () => {
      keys.release(`button:${id}: `);
      keys.release(`button:${id}:Enter`);
    };
  }
  const flightKeys = [
    "arrowleft",
    "arrowright",
    "arrowup",
    "arrowdown",
    "a",
    "d",
    "w",
    "s",
    "shift",
    "e",
    "b",
  ];
  window.addEventListener("keydown", (e) => {
    if (
      e.defaultPrevented ||
      e.target.closest("input,select,textarea,summary,[contenteditable=true]")
    )
      return;
    if (e.target.closest("button") && (e.key === " " || e.key === "Enter"))
      return;
    const k = e.key.toLowerCase();
    if (sheets.current()) return;
    if (state === "map" && !e.ctrlKey && !e.metaKey && !e.altKey && navigateMap(k)) {
      e.preventDefault();
      return;
    }
    if (k === "escape" && !e.repeat) {
      if (state === "map") $("exit-map").click();
      if (running()) pause();
      else if (state === "paused") start();
      return;
    }
    if (k === " ") {
      e.preventDefault();
      if (!e.repeat && state !== "loading") {
        if (running()) pause();
        else start();
      }
      return;
    }
    if (k === "r") {
      e.preventDefault();
      if (!e.repeat && running()) turnRequest = true;
      return;
    }
    if (["+", "=", "-", "_", "]", "["].includes(k)) {
      if (!running()) return;
      e.preventDefault();
      const faster = k === "+" || k === "=" || k === "]";
      setSpeed(cruise() + (faster ? SPEED_STEP : -SPEED_STEP), true);
      return;
    }
    if (running() && flightKeys.includes(k)) {
      e.preventDefault();
      keys.press(`keyboard:${k}`, k);
    }
  });
  window.addEventListener("keyup", (e) =>
    keys.release(`keyboard:${e.key.toLowerCase()}`),
  );
  window.addEventListener("blur", pause);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pause();
  });
  // A floating joystick anchored where a drag began: the mouse on a computer
  // (only while the button is held, so a resting pointer never steers and is
  // free to reach the controls) and touch on a phone without motion sensors.
  // With tilt steering, a tap on the canvas recentres the neutral pose.
  const stickRadius = 56;
  ocean.addEventListener("pointermove", (e) => {
    if (!running() || stick.pointer !== e.pointerId) return;
    const dx = e.clientX - stick.x;
    const dy = e.clientY - stick.y;
    const scale = Math.min(1, stickRadius / (Math.hypot(dx, dy) || 1));
    Object.assign(stick, aimFromOffset(dx, dy, stickRadius, 0.1));
    $("stick").firstElementChild.style.transform =
      `translate(${dx * scale}px, ${dy * scale}px)`;
  });
  ocean.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "touch") document.body.classList.add("is-touch");
    if (!running() || stick.pointer !== null) return;
    e.preventDefault();
    ocean.focus({ preventScroll: true });
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (tiltState === "on") {
      tilt.reset();
      tiltRecentres++;
      coachUntil = 0;
      $("hint").textContent = "Tilt recentred · hold the phone still here to fly straight";
      return;
    }
    ocean.setPointerCapture(e.pointerId);
    stick.pointer = e.pointerId;
    stick.x = e.clientX;
    stick.y = e.clientY;
    stick.yaw = stick.pitch = 0;
    $("stick").style.left = `${e.clientX}px`;
    $("stick").style.top = `${e.clientY}px`;
    $("stick").firstElementChild.style.transform = "";
    $("stick").hidden = false;
  });
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"])
    ocean.addEventListener(event, (e) => {
      if (stick.pointer !== e.pointerId) return;
      stick.pointer = null;
      stick.yaw = stick.pitch = 0;
      $("stick").hidden = true;
    });
  function resize() {
    dirty = true;
    const width = ocean.clientWidth;
    const height = ocean.clientHeight;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    if (state === "map") frameOverview();
    else camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(ocean);
  ocean.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    pause();
    $("play").disabled = true;
    $("hint").textContent =
      "Graphics connection lost. Reload the page to restart.";
  });
  loadDemo();
  resize();
  let last = 0;
  function feedback(message, effect) {
    playSound(effect);
    feedbackUntil = performance.now() + 1100;
    const element = $("feedback");
    element.textContent = message;
    element.dataset.effect = effect;
    if (!reducedMotion.matches)
      element.animate([{ transform: "scale(.8)" }, { transform: "scale(1.12)" }, { transform: "scale(1)" }], 240);
  }

  const viewAim = new THREE.Vector3();
  const viewRotation = new THREE.Quaternion();
  function guidance(turning, braking, blocked) {
    const cue = $("cue");
    cue.hidden = true;
    if (turning) return "Turning around…";
    if (braking) return "Braking · Steer, then release to go";
    if (blocked) return "Wall ahead · Steer away or reverse";
    if (!aim) return "Off course · Turn back to find the gold arrows";
    if (aim.dot(direction) < -0.4)
      return coarse ? "Wrong way · Tap Turn" : "Wrong way · Press R to turn around";
    // Peripheral chevrons point to a visible stretch of the route, never
    // through a wall toward the straight-line destination.
    if (aim.dot(direction) < 0.93) {
      viewAim.copy(aim).applyQuaternion(viewRotation.copy(camera.quaternion).invert());
      const angle = Math.atan2(-viewAim.y, viewAim.x);
      cue.style.transform = `rotate(${angle}rad) translateX(min(25vw, 24vh))`;
      cue.hidden = false;
    }
    if (performance.now() < coachUntil) return coach();
    return "";
  }

  function setText(element, text) {
    if (element.textContent !== text) element.textContent = text;
  }
  function updateHud() {
    setText($("score"), formatTime(race.seconds));
    setText($("bumps"), `${race.bumps} bump${race.bumps === 1 ? "" : "s"}`);
    const rings = `${course.collected}/${course.rings.length}`;
    if ($("ring-count").textContent !== rings) {
      $("ring-count").textContent = rings;
      $("ring-count").setAttribute("aria-label", `${course.collected} of ${course.rings.length} rings`);
    }
    $("progress").value = course.progress;
    setText($("percent"), `${Math.floor(100 * course.progress)}%`);
    setText($("target-distance"), `${((1 - course.progress) * routeLength).toFixed(1)} mm away`);
    $("boost").style.setProperty("--charge", `${course.fuel * 100}%`);
    setText($("boost-state"), cruise() === MAX_SPEED
      ? "Max speed" : course.fuel > 0 ? "Boost" : "Empty");
    $("boost").setAttribute("aria-pressed", String(boosting));
    if (performance.now() >= feedbackUntil && $("feedback").textContent)
      $("feedback").textContent = "";
  }

  // GPU stalls can alternate with quick catch-up frames. Average short
  // windows, capping outliers so a single shader compile won't blur a race.
  function adaptResolution(seconds) {
    frameSeconds += Math.min(seconds, 0.12);
    frameCount++;
    if (frameCount < 8) return;
    const average = frameSeconds / frameCount;
    fastFrames = average < 0.022 ? fastFrames + frameCount : 0;
    frameCount = 0;
    frameSeconds = 0;
    const current = renderer.getPixelRatio();
    if (average > 0.045 && current > 0.6) {
      renderer.setPixelRatio(Math.max(0.6, current * 0.75));
    } else if (fastFrames >= 180 && current < fullResolution) {
      renderer.setPixelRatio(Math.min(fullResolution, current + 0.15));
      fastFrames = 0;
    }
  }

  function advance(dt, playerDemand, braking, reversing) {
    const boostHeld = keys.has("e") && !braking && !reversing && !flight.uturn.active && !turnRequest;
    const speed = cruise();
    const pace = course.boost(dt, speed, boostHeld);
    if (!boosting && pace > speed) playSound("boost");
    boosting = pace > speed;
    previous.copy(player);
    const result = flight.step(
      volumeOf(), player, direction, swimUp,
      { dt, cruise: pace, braking, reversing, playerDemand, turnRequest, routeAim: aim },
    );
    turnRequest = false;
    const bumps = race.bumps;
    race.movement(Math.abs(dt * result.speed), result.moved);
    travel += result.moved;
    if (course.collect(previous, player))
      feedback(`Ring ${course.collected}/${course.rings.length} · Boost full`, "ring");
    if (race.bumps > bumps) feedback(`Bump! −${BUMP_PENALTY}`, "bump");
    aim = course.locate(player);
    if (player.distanceTo(target) <= targetRadius && clearSight(volumeOf(), player, target))
      finish();
    return result;
  }

  renderer.setAnimationLoop((time) => {
    const dt = Math.min((time - last) / 1000, 0.24);
    last = time;
    if (!dirty && !running() && !(state === "map" && orbit.autoRotate)) return;
    if (running()) {
      race.tick(performance.now());
      adaptResolution(dt);
      const braking = keys.has("shift");
      const reversing = keys.has("b");
      const playerDemand = {
        yaw:
          (keys.has("arrowright") || keys.has("d") ? 1 : 0) -
          (keys.has("arrowleft") || keys.has("a") ? 1 : 0) +
          tilt.yaw +
          stick.yaw,
        pitch:
          (keys.has("arrowup") || keys.has("w") ? 1 : 0) -
          (keys.has("arrowdown") || keys.has("s") ? 1 : 0) +
          tilt.pitch +
          stick.pitch,
      };
      // Short, swept steps keep narrow bends and ring hits consistent on
      // slower devices. The scoring clock still counts the whole frame.
      const steps = Math.max(1, Math.ceil(dt * 30));
      let motion;
      for (let i = 0; i < steps && running(); i++)
        motion = advance(dt / steps, playerDemand, braking, reversing);
      const { speed, radius, turning, blocked } = motion;
      document.body.classList.toggle("boosting", boosting && !reducedMotion.matches);
      bank += ((reducedMotion.matches ? 0 : flight.steering.yawRate * 0.26) - bank)
        * (1 - Math.exp(-dt * 9));
      rotor.rotation.z += dt * (5 + Math.abs(speed) * 11);
      const fov = raceFov() + (boosting && !reducedMotion.matches ? 9 : 0);
      camera.fov += (fov - camera.fov) * (1 - Math.exp(-dt * 6));
      updateTunnel(dt, radius);
      trail.animate(player, reducedMotion.matches ? 0 : race.seconds);
      const hint = running() ? guidance(turning, braking, blocked) : "";
      setText($("hint"), hint);
      dirty = true;
    } else if (state === "map" && orbit.autoRotate) {
      // Ignore the initial upload and shader compilation hitches.
      slowMapFrames = dt > 0.1 ? slowMapFrames + 1 : 0;
      if (slowMapFrames >= 4 || reducedMotion.matches) orbit.autoRotate = false;
      else orbit.update(Math.min(dt, 0.1));
    }
    if (running()) {
      updateHud();
      syncTelemetry();
    }
    if (dirty && state === "map") {
      ocean.dataset.cameraPosition = JSON.stringify(camera.position.toArray());
      renderer.render(scene, camera);
      overviewMap.explore(camera);
    } else if (dirty && (running() || state === "paused" || state === "complete")) {
      renderer.render(scene, camera);
      if (!$("navigation-map").hidden)
        overviewMap.render(player, direction, dt, ocean, showSurface);
    }
    dirty = false;
  });

  // Read-only telemetry for accessible integrations and browser verification.
  function syncTelemetry() {
    const data = ocean.dataset;
    data.state = state;
    data.distance = travel.toFixed(2);
    data.source = human ? "human-pial-arteries" : "loading";
    data.position = JSON.stringify(player.toArray());
    data.heading = JSON.stringify(direction.toArray());
    data.up = JSON.stringify(swimUp.toArray());
    data.elapsed = race.seconds.toFixed(3);
    data.bumps = String(race.bumps);
    data.target = target ? JSON.stringify(target.toArray()) : "";
    data.held = [...keys].join(",");
    data.turning = String(flight.uturn.active);
    data.blocked = String(flight.blocked);
    data.tilt = tiltState;
    data.track = track.challenge;
    data.tiltRecentres = String(tiltRecentres);
    data.mapZoom = overviewMap.zoom;
    data.rings = String(course?.collected ?? 0);
    data.boosting = String(boosting);
    data.fuel = String(course?.fuel ?? 0);
    for (const [id, names] of [
      ["brake", ["shift"]],
      ["reverse", ["b"]],
    ])
      $(id).setAttribute(
        "aria-pressed",
        String(names.some((key) => keys.has(key))),
      );
  }
}
