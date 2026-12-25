# PG ShotLab — Filament 3D Point-Guard Shooting Biomechanics

A runnable 3D web app built on **Google Filament** (WebGL2 / WebAssembly via the
`filament` npm package) and **Vite + TypeScript** that simulates and animates
NBA point-guard shooting biomechanics and ball physics across a dataset of
**118 real point guards**.

Click any guard in the roster and his exact dip depth, set point, jump timing,
elbow flare, launch angle and ideal range drive the articulated 3D shooter's
joint animation — then a projectile solver launches the ball at *his* angle
with an accuracy model based on distance vs. his ideal range. Live telemetry
reports the shot result, release time, entry angle and apex height.

## Run it

```bash
npm install
npm run dev      # dev server on http://0.0.0.0:5173
npm run build    # tsc + vite build → dist/ (zero errors)
npm run preview  # serve the production build on :4173
npm run validate:data   # sanity-check the 118-entry dataset
```

## What's inside

### The dataset — `src/data/pointGuards.json` (118 guards)

Hall of Famers (Magic Johnson's low push set-shot, Stockton's compact form,
Nash's one-motion, Kidd's flat-early vs. high-arc-late forms…), modern stars
(Curry's pre-apex one-motion, Dončić's lefty step-back push, Haliburton's
two-hand flick, LaMelo's chest-to-forehead push…), elite role players, and
notorious draft busts / cult favourites (Fultz pre- vs. post-hitch, Lonzo's
2017 sling vs. 2020 rework, Simmons' flat catapult, Jimmer's quick trigger…).

Every entry carries the full schema:

`id`, `name`, `era`, `tier`
(`Hall of Famer` | `All-Star` | `Role Player` | `Draft Bust` | `Cult Classic`),
`heightInches`, `handedness` (`R`|`L`), `motionType`
(`One-Motion` | `Two-Motion` | `Push-Hybrid` | `Set-Shot`), `dipDepth` (0–1),
`setPointHeight` (`chest`…`above-head`), `releaseTimingOffset`
(−0.15 s pre-apex … +0.12 s post-apex), `releaseSpeedSec` (0.32–0.65 s),
`jumpHeightInches`, `forwardSwayInches`, `elbowFlareDeg`,
`releaseAngleDeg` (42–58°), `idealRangeFt`, and a one-sentence
`scoutingNote` biomechanical breakdown.

### Roster UI

- Live search, tier filter pills (All / Hall of Famers / All-Stars /
  Role Players / Draft Busts / Cult Classics), motion-type and era filters,
  and a **Random Player** button.
- Selecting a guard rescales the rig to his height, mirrors it for
  left-handers, and re-poses every phase; the shooter also steps to his
  ideal range.
- **Compare Ghost**: a translucent cyan second skeleton (with its own ball)
  executes a second guard's shot simultaneously on a parallel spot — e.g.
  Curry vs. Fultz, Nash vs. Lonzo — with a side-by-side stat table.

### Filament engine (`src/scene.ts`)

- Boot follows Google's official filament-js examples:
  `Filament.init([assets])` → `Engine.create` → `Scene`, `SwapChain`,
  `Renderer`, `View`, physically-based `Camera`.
- Stadium **SUN** light with 2048px PCF shadow cascades, a cool directional
  fill, KTX **IBL** reflections, and **ACES** tone mapping (fallback
  ACES_LEGACY) with a vignette.
- **Procedural meshes everywhere** (`VertexBuffer`/`IndexBuffer` built in
  TS): plank hardwood half-court with painted lane/lines/3-point arc,
  glass backboard (transparent fade material) with orange shooter square,
  metallic-look rim, reactive net, support stanchion, arena boards/stands.
- PBR surfaces are `MaterialInstance`s of compiled `.filamat` materials in
  `public/materials/` (see *Materials* below).
- `filament.wasm` + `filament.js` are served **next to the page**: the Vite
  plugin in `vite.config.ts` streams them from `node_modules/filament` in
  dev/preview and emits them at the dist root on build, because Filament's
  Emscripten loader locates the WASM relative to the `filament.js` script.

### Rig, phases & physics

- A `TransformManager` parent–child rig (root → torso → chest → shoulders →
  elbows → wrists; hips → knees → ankles) plays five phases — **Stance,
  Dip & Align, Rise, Release, Follow-Through** — interpolated from keyframed
  poses generated per player. Arm angles at stance/dip/set are solved with
  two-bone IK so both hands meet the ball; elbow flare is a cos-weighted
  frontal rotation so the elbow genuinely points out at release; the jump
  profile peaks at `releaseTime − releaseTimingOffset`, so pre-apex shooters
  (Curry) visibly release on the way up.
- Ball physics: analytic launch solver (given the player's release point and
  launch angle, solve speed to hit a target near rim centre), gravity,
  rim-torus and backboard collision, net capture + sway, floor bounce/roll,
  and backspin. Accuracy error grows with |distance − ideal range| and by
  tier, so busts' flat arcs miss from deep exactly as advertised.
- Controls: shot distance 10–35 ft, playback 0.25×/0.5×/1.0×, pause,
  shoot-now, cameras (Side Biomechanical, Behind Shooter, Rim View,
  Free Orbit with drag/zoom), and a **Manual Override** panel that replaces
  any subset of the JSON biomechanics live.

## Materials provenance

`public/materials/plastic.filamat` and `nonlit.filamat` are Google's official
compiled materials from the Filament **v1.53.4** tree
(`docs/webgl/plastic.filamat`, `docs/webgl/nonlit.filamat` — the exact builds
used by the filament-js tutorials), ABI-matched to the `filament@1.53.4` WASM
runtime. Their sources are in `materials/plastic.mat` / `materials/nonlit.mat`
(recompile with `matc` if you tweak them). The transparent
`materials/litFade.mat` source (Filament's `sandboxLitFade`) is used at
runtime by harvesting an equivalent blended MaterialInstance from Filament's
built-in glTF material factory (a 1-triangle BLEND GLB); it falls back to
tinted plastic if harvesting is unavailable.

## Project layout

```
index.html                  shell + HUD + <script src="filament.js">
vite.config.ts              serves/emits filament.js + filament.wasm, hosts
package.json                filament 1.53.4, vite, typescript, gl-matrix
src/main.ts                 roster UI, filters, telemetry, overrides, boot
src/scene.ts                Filament engine, geometry, rig, physics, cameras
src/types.ts                PlayerData schema
src/data/pointGuards.json   118 guards (validated)
public/materials/*.filamat  compiled PBR materials
public/env/*.ktx            IBL environment
materials/*.mat             material sources
```
