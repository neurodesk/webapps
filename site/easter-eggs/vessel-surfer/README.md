# Vessel Surfer

Pilot a small submarine through an enclosed 3D human vessel lumen and race to a marked destination. This is a homepage easter egg, not a catalog app or standalone release. The "Go surfing" link in the homepage footer opens it at `/surf/`.

## Real human brain data

The game uses the **pial arterial vasculature of Subject 02** from Bollmann and colleagues, *Imaging of the pial arterial vasculature of the human brain in vivo using high-resolution 7T time-of-flight angiography*, [eLife 2022;11:e71186](https://doi.org/10.7554/eLife.71186): a whole-brain 7T time-of-flight acquisition at 140 µm isotropic resolution with its artery segmentation, shared on OSF at [doi:10.17605/OSF.IO/NR6GC](https://doi.org/10.17605/OSF.IO/NR6GC). The derived density field, surface and route graph are bundled at build time. The original NIfTI is retained in the pinned Hugging Face dataset. No patient file is fetched from a third party during play.

See [attribution](public/data/ATTRIBUTION.md) for the citation, source revision, checksum and processing changes. The OSF project does not declare a data license; the article is CC BY 4.0. `public/data/brain.json` includes the original file checksum.

The conversion preserves native voxel spacing, reorients RAS coordinates for display, crops foreground bounds, and applies Gaussian smoothing at sigma 0.5 voxel before extracting the surface. The containment field and routes cover the largest connected arterial lumen at native resolution; the overview mesh adds the next largest components up to a voxel budget, and the remaining components appear as a half-resolution overview-only surface that is never used for collision. Links and smoothed samples are validated against the density field and refined against the actual rendered triangles with a 0.015 mm inward margin; branches too thin to hold that clearance are excluded. No vessel dilation, fabricated branches or gap bridging is used. Segmentation artifacts and acquisition resolution remain visible; this is a game rather than a diagnostic model.

To reproduce the assets, download the artery segmentation from OSF (`Subject_02/seg/arteries_seg_TOF_hm_xpace_140um_…_VENP10.nii.gz`) and run:

```sh
uv run --with numpy,scipy,scikit-image,nibabel \
  python site/easter-eggs/vessel-surfer/scripts/prepare-human-network.py /path/to/arteries.nii.gz
```

## Playing

Choose a track and press **Dive**. Steer the white centre dot through blue rings, follow the gold wall arrows and reach the double gold finish ring. The submarine below the dot shows steering and banking. The title art and course thumbnails are illustrations. The race and the interactive map use the scan.

We created the original menu illustrations (`dive.webp` and `tracks.webp`) with OpenAI’s image generator and drew `wordmark.svg` and `icons.svg` for this game. These four files ship under the [repository’s MIT licence](../../../LICENSE).

Each finish can earn three stars. Finish the race, avoid all wall bumps, and collect every blue ring. Stars accumulate across attempts. The best point total and stars live on the device under `vessel-surfer.record.<challenge>`. Each track shows its earned stars. The pause and finish screens show this attempt's goals. Ranking still uses time and bumps alone. Saving a score to the leaderboard is optional.

- **Boost** starts full. Hold E or the lightning button to race at 3× for up to 1.6 seconds. Release to conserve charge. Collecting a ring fills the meter, even if it was partly full. Braking, turning around, reversing and cruising at 3× use no charge.
- **Rings** alternate sides of the validated route and scale with the local vessel. The game checks the swept path against the ring opening, including the wall clearance to its centre. Each ring can refill boost only once in a run. A missed ring can be collected on the way back.
- **Progress** follows the nearest point along the validated route, including when reversing. The map reports remaining course length. Gold chevrons on the edge of the view indicate a visible stretch ahead on a bend. A wrong-way hint suggests a U-turn. A nearby segment across a wall cannot guide the sub.
- **Explore the 3D brain map** opens a rotatable view of the real surface with the current route, start and finish. Drag or use the arrow keys to rotate. Scroll, pinch or use + and − to zoom. Any of these actions stops automatic rotation. During the race, the map shows the whole brain by default. The cyan arrow is the player, the white dot is the start, and the gold line and sphere are the route and destination. Toggle the map to follow the player heading-up.
- **Controls** shows the cruise setting, steering instructions and scoring. The sound button toggles locally synthesized cues and remembers that choice. Reduced-motion preferences disable banking, boost zoom, map auto-rotation and other nonessential motion.

## Steering

The camera is exactly at the navigation point inside the lumen and follows the heading. Movement is swept against the source field and actual surface triangles with a small clearance around the eye. A blocked step advances only as far as is safe; turning and reversing remain available. The full network is available from the track menu.

- **Computer**: WASD or arrows turn and pitch, R turns around, Shift brakes, B reverses, Space or Escape pauses. The mouse steers only while its button is held: click and hold anywhere to raise a floating joystick under the pointer and drag; release to fly straight. A resting or moving pointer never steers, so it is free for the on-screen controls.
- **Speed**: one cruising speed from 0.25× to 3× (1× by default, remembered on the device under `vessel-surfer.speed.v1`) is shown on the menu slider and on an in-run slider at the bottom left, and changes mid-run with `+`/`-` (also `]`/`[`).
- **Phone**: tilt to steer (`src/tilt.js`). Roll the phone to turn and lean it to pitch, relative to a neutral pose captured when the run starts; tap the screen to make the current pose neutral. There is a 3-degree dead zone and full authority at 22 degrees, with a squared response in between. Steering reads the up vector in the screen frame rather than raw beta/gamma angles, so steering stays bounded at any holding angle (a sideways tilt steers a flat phone, a steering-wheel twist a raised one) and a landscape phone can pass vertical without the controls flipping. The Dive tap requests motion access where the browser requires it (iOS); if access is refused or no sensor sample arrives within 1.5 s, the run falls back to a floating drag joystick under the finger and the hint says so. Tap Turn to turn around; hold the round Stop and Back buttons to brake and reverse.
- **U-turn** (`UTurn` in `src/controls.js`): one press sweeps the heading exactly 180 degrees at a steady rate toward the more open side of the lumen while forward motion pauses, so reversing direction never depends on timing a spin.
- Turn rates ramp toward the demand (`src/controls.js`), so taps nudge and holds sweep. The full-deflection rate is about 100 degrees per second.
- The steering assist probes five rays ahead for open space. When facing forward, it blends that direction with a visible point up to five samples ahead on the course. The route guide fades above 2×. At 2.5× and faster, including during boost, only the original wall avoidance remains. You choose the branch at each fork. It never pushes against a deliberate input (inputs below a small threshold do not count) and is off while braking or reversing. Pinned on a wall, it probes 60 degrees round instead of 30, takes full strength, and only a firm input overrides it, to help negotiate sharp bends. If the sub makes less than 0.15 voxel of progress for two seconds without deliberate input, the movement controller checks swept clearance in 65 directions, including behind it, holds a safe escape heading, and moves away slowly before restoring normal assist. Steering, braking, reversing or a U-turn cancels recovery immediately. All recovery movement uses the same wall and eye-clearance checks as manual movement.
- Forward speed eases down to 30 percent as the wall ahead gets close, so bends can be taken without bumping, and stops once the nose is on the wall so turning away is free.
- The near clip plane sits far inside the eye clearance. Previously the corners of the near plane could cut through a wall the eye was pinned against, opening a dark window onto the fogged outside; the far end of the tunnel fades into the course's shadow colour.
- Roll levels gently back toward world-up so the map and the view agree, except on near-vertical headings.

## Rendering

`src/scenery.js` draws the submarine, rotating propeller, rings, chevrons, floating particles and red cells with Three.js. A shader lights the actual scan surface using a palette for each track. The cells are decorative and their motion does not simulate blood flow. The whole-brain inset caches its static surface on the GPU and draws live markers over it. The renderer can lower pixel density when frames consistently run slowly. Flight uses swept substeps no longer than 1/30 s, up to 0.24 s per rendered frame. The scoring clock still counts all active time.

## Tracks and global leaderboards

Four tracks (`TRACKS` in `src/race.js`) are fixed routes through the pial artery graph, each with its own leaderboard under its own challenge id. A track names its start (the launch point on the widest trunk, taking the longer or the shorter of its two directions, or a leaf node of the graph) and a lumen floor; `humanChallenge` in `src/navigation-map.js` then follows the longest simple path from there using only branches at least that wide, samples it every 0.25 mm and gives each sample a direction for the arrows. The graph is a forest, so the search is a plain depth-first walk, and the unit tests check that each track resolves to its declared length and is flyable end to end.

| Track | Challenge id | Start | Floor | Length |
| --- | --- | --- | --- | --- |
| Trunk run | `pial-arteries-v2` | launch point, longer direction | 0.15 mm | 33.6 mm |
| Sprint | `pial-arteries-v2-sprint` | launch point, shorter direction | 0.15 mm | 13.5 mm |
| Grand tour | `pial-arteries-v3-tour` | 1.25 mm past leaf node 144 | 0.15 mm | 39.2 mm |
| Narrows | `pial-arteries-v2-narrows` | leaf node 384 | 0.10 mm | 50.0 mm |

The track picker remembers the selection on the device under `vessel-surfer.track.v1`. Leaderboard opens the selected track's board. Cruising speed is six voxels per second at 1×, so it scales with the data's resolution. Points make the speed-versus-accuracy trade-off explicit: a **speed score** of `round(track.speedPoints / activeSeconds)` minus a **wall penalty** of `400 * wallBumps`, floored at zero (`src/race.js`). Each track's `speedPoints` is 80,000 scaled by its length over 33.6 mm, so a given average speed earns about the same on every track. At 1× the Trunk run takes about 40 s for 2,000 points; at 3× a clean run earns about 6,000, and each bump costs the equivalent of several seconds. The worker rejects times below the track's `minSeconds`. Completed zero-point runs are saved and ranked after positive scores. The finish screen lists both parts with the average speed. Time comes from the monotonic browser clock, independent of the simulation's frame-time cap. Pausing or hiding the tab stops the timer. Holding against a wall is one contact; moving away rearms the bump counter. Scores from the earlier 12 mm `pial-arteries-v1` challenge stay in the database under their own id and are no longer shown.

A run finishes only within the target radius with a clear line of sight through the lumen. The finish screen asks for a name and sends the name, time and bump count to the leaderboard worker in `../vessel-surfer-leaderboard`, which recomputes the points, validates the run and returns the world rank and top ten. The name is remembered on this device. If the server is unreachable, the run is kept in `localStorage` under `vessel-surfer.scores.v2` (five per track) and the menu shows this device's best runs for the selected track instead. The server URL is `VITE_LEADERBOARD_URL` at build time (`src/config.js`).

## Build and validation

```sh
pnpm install
pnpm --filter @neurodesk/vessel-surfer-easter-egg build
pnpm --filter @neurodesk/vessel-surfer-easter-egg test
pnpm --filter @neurodesk/vessel-surfer-easter-egg test:e2e
```

Unit tests check that all rings can be collected along the real course, verify boost accounting and saved goals, densely sample every real route against the vessel field, exercise camera containment over thousands of movement steps, reject exterior camera positions, cover junction traversal, the steering model, the U-turn, the lumen assist, a captured Narrows pose, symmetric wall-stall recovery at multiple frame rates, manual recovery cancellation, roll levelling, and the leaderboard client with and without a server. Browser tests follow the homepage link, exercise the menu states on desktop and phone, keyboard steering, that a moving mouse neither steers nor blocks the in-run speed slider while a held drag does steer, the R key U-turn, tilt steering through synthetic `deviceorientation` events with tap-to-recentre, touch hold buttons through CDP touch events, the map and its framing toggle, timer, mocked global and offline leaderboards, the absence of file-upload controls, a boosted Sprint with automatic local records, and a complete Grand tour driven by a keyboard autopilot.

The embed is assembled at `/surf/` with noindex metadata. The build downloads SHA-256-verified data from the immutable Hugging Face revision in `data-manifest.json`; the source NIfTI is retained there for provenance and is omitted from the deployed site. Rendering uses [Three.js](https://threejs.org/).
