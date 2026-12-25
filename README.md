# 🏀 PG ShotLab — Filament 3D Point-Guard Shooting Biomechanics

**118 real NBA point guards. One JSON dataset of shooting biomechanics. A physically-lit 3D shot lab
built on Google Filament (WebGL2 / WASM).**

Pick any guard from the roster and watch his *exact* mechanics come alive in 3D: his dip depth,
set point, jump timing, elbow flare, launch angle and ideal range drive an articulated shooter rig,
a projectile solver launches the ball at *his* angle, and a distance-aware accuracy model decides
whether it drops — front-rim rattles and flat-arc bricks included. Then put a second guard next to
him as a translucent "Compare Ghost" and watch two shooting philosophies collide in real time.

[![Watch the demo video](video/poster.jpg)](video/pg-shotlab-demo.mp4)

▶️ **[Watch the 51-second demo video](video/pg-shotlab-demo.mp4)** — an animated explainer rendered
from the app's own shot math (see [The demo video](#the-demo-video) for how it was made).

---

## Quick start

```bash
npm install
npm run dev        # dev server → http://localhost:5173
```

```bash
npm run build      # type-check + production build → dist/ (zero errors)
npm run preview    # serve the production build → http://localhost:4173
npm run validate:data   # sanity-check the 118-guard dataset
```

Requirements: a modern browser with WebGL2. That's it — no backend, no accounts, no build-time
assets to fetch. Filament's engine, materials and IBL environment ship with the repo.

---

## What you can do in the lab

### 🔍 Browse 118 point guards
- **Live search** by name, plus **tier filter pills** (Hall of Famers / All-Stars / Role Players /
  Draft Busts / Cult Classics), a **motion-type filter** (One-Motion, Two-Motion, Push-Hybrid,
  Set-Shot) and an **era filter** (1960s → 2020s).
- A **🎲 Random Player** button for instant chaos — one click can take you from Magic Johnson
  to Muggsy Bogues to the 2017–19 Fultz hitch.
- Selecting a guard **rescales the rig to his height**, **mirrors it for left-handers**
  (Dončić, Brunson, VanVleet…), and steps him out to his ideal range.

### 🎥 Watch the shot, five phases deep
Every attempt is choreographed through the classic shooting sequence —
**Stance → Dip & Align → Rise → Release → Follow-Through** — with the player's own numbers
wherever the eye lands:

- **Dip depth** decides how low the ball sinks before the rise.
- **Set point** (chest / chin / nose / eyebrow / forehead / above-head) decides where the ball
  gathers — watch Fultz's hitch-era chest-level gather vs. his smooth pre-injury forehead set.
- **Elbow flare** bows the shooting elbow outward (cos-weighted, so it reads correctly at every
  arm angle) — Curry's near-perfect 3° vs. Rondo's 28° catapult vs. Simmons' wide push.
- **Release timing offset** (−0.15 s … +0.12 s) releases the ball *before* or *after* jump apex —
  Curry lets go 0.09 s before the top; the hitch-era Fultz is still gathering at the peak.
- **Jump height** and **forward sway** move the whole body; **release speed** (0.32–0.65 s) sets
  the tempo of the entire motion.

### 👻 Compare Ghost
A translucent cyan second skeleton — with its own ball, its own physics, simultaneously in flight —
on a parallel spot. Curry vs. Fultz. Nash vs. Lonzo's sling. Pre-injury Fultz vs. the hitch.
A side-by-side stat table (set point, timing, launch, entry) tells you *why* the arcs differ
before the ball even lands.

### 🎛️ Bend the rules
- **Shot distance slider, 10–35 ft** — the launch *angle* stays the player's; only the speed is
  re-solved. Same 53° Curry launch, very different arcs (and make rates) from the top of the key
  vs. logo range.
- **Playback speed 0.25× / 0.5× / 1.0×** and **pause** — slow-motion the dip to study the gather.
- **Manual Override** — type your own dip, set point, timing, flare or angle and shoot *your*
  mechanics, not a Hall of Famer's.
- **Four cameras**: Side Biomechanical (the coach's view), Behind Shooter, Rim View (watch the
  entry angle decide everything), and Free Orbit.

### 📡 Live telemetry
Every shot reports **MAKE / MISS / AIRBALL**, release time, launch & entry angle, apex height and
distance from ideal range — because in this lab, *where* you shoot from matters as much as *how*.

---

## The dataset — 118 guards, every parameter in JSON

`src/data/pointGuards.json` covers six decades of floor generals, from Stockton's compact form and
Magic's 6′9″ chin-level push to Haliburton's two-hand flick and LaMelo's chest-to-forehead push —
plus the beloved golf swings: Jimmer's quick trigger, Lonzo's 2017 side-sling **and** his 2020
rework, and Markelle Fultz captured twice (pre-injury smooth vs. 2017–19 hitch).

| Tier | Count | Motion type | Count |
|---|---|---|---|
| All-Star | 45 | Two-Motion | 58 |
| Role Player | 22 | One-Motion | 30 |
| Draft Bust | 18 | Push-Hybrid | 25 |
| Cult Classic | 17 | Set-Shot | 5 |
| Hall of Famer | 16 | **Total** | **118** |

### Schema (per player)

| Field | Type | Range / values | What it drives in 3D |
|---|---|---|---|
| `id`, `name` | string | — | Roster identity |
| `era` | string | `1960s`–`2020s` | Era filter |
| `tier` | enum | Hall of Famer · All-Star · Role Player · Draft Bust · Cult Classic | Filter pills, art color |
| `heightInches` | number | ~63–80 | Rig scale (Muggsy → Magic) |
| `handedness` | enum | `R` / `L` | Full rig mirroring |
| `motionType` | enum | One-Motion · Two-Motion · Push-Hybrid · Set-Shot | Shot choreography style |
| `dipDepth` | 0.0–1.0 | | How low the ball sinks |
| `setPointHeight` | enum | chest · chin · nose · eyebrow · forehead · above-head | Gather position |
| `releaseTimingOffset` | seconds | −0.15 … +0.12 rel. to jump apex | Pre-/post-apex release |
| `releaseSpeedSec` | seconds | 0.32–0.65 | Total motion tempo |
| `jumpHeightInches` | number | | Vertical lift |
| `forwardSwayInches` | number | | Forward lean into the shot |
| `elbowFlareDeg` | degrees | 0–40 | Shooting-elbow bow |
| `releaseAngleDeg` | degrees | 42–58 | Launch angle (speed is solved) |
| `idealRangeFt` | feet | ~10–35 | Sweet-spot distance |
| `scoutingNote` | sentence | | One-line biomechanical breakdown in the UI |

---

## Under the hood

### Google Filament rendering (`src/scene.ts`)
- Real Filament pipeline: `Engine / Scene / SwapChain / Renderer / View`, physical camera, frame
  loop via `beginFrame → renderView → endFrame`.
- **Lighting**: a SUN directional light with 2048² PCF shadow cascades, image-based lighting from
  a KTX environment (`default_env_ibl`), ACES tone mapping and a subtle vignette.
- **Procedural world**: hardwood half-court with painted lines and lane, glass backboard,
  metallic-orange rim, a reactive net that sways when the ball passes through, and a seamed
  basketball — all generated meshes with PBR material instances (official v1.53.4 precompiled
  `.filamat` assets, checked into `public/materials/`).
- One honest gotcha, documented in code: the shipped `plastic.filamat` has no alpha parameter,
  so the ghost/glass blended material is harvested at runtime from a tiny BLEND-mode GLB
  (`buildFadeGlb`), with a plastic fallback.

### The rig — keyframes + IK, not mocap
A `TransformManager` hierarchy (hips → torso → head, shoulders → elbows → hands, hips → knees →
feet) is posed by per-phase keyframes sampled every frame. The arms use a two-bone IK solve aimed
from shoulder to ball, which guarantees the hands actually *meet* the ball at stance, dip and set
point for all 118 players (worst-case hand-to-ball error ≈ 0.3 m at stance across the whole
dataset, most far tighter) — while elbow flare rotates the elbow pole outward so each player's
signature elbow shape survives the solve.

### Ball physics — solver first, then chaos
1. **Launch solver**: the player's release angle is sacred. Given release position and target
   distance, the solver computes the exact launch speed that drops the ball through the rim
   center — so *every* guard's arc is his own.
2. **Dispersion**: a Box–Muller gaussian (σ scaled by tier and by distance-from-ideal-range)
   perturbs the perfect shot. This tuned proxy produces believable make rates: at ideal range the
   median guard hits ~87% of lab shots (Curry ~90%, the hitch-era Fultz ~65%); drift to 22 ft and
   the median falls to ~60% while Curry still drops ~68%; at 35 ft, ~29% vs. Curry's 57%.
3. **Collision sim**: substepped integration against rim torus, backboard plane, net drag and
   floor, with a dotted trajectory preview once the ball is away.

Deliberately flat modern profiles (Rondo, Rubio, the Fultz hitch…) enter the rim at 20–32° and
rim out constantly. That's not a bug — that's their scouting reports, rendered honestly.

---

## Controls

| Control | What it does |
|---|---|
| Roster click / search / filters / 🎲 Random | Load a guard (height, handedness, mechanics, ideal range) |
| Distance slider (10–35 ft) | Player steps to the spot; speed re-solves at *his* angle |
| Speed 0.25× / 0.5× / 1.0×, Pause, Shoot | Playback control |
| Compare Ghost + ghost selector | Second translucent shooter & ball, side-by-side table |
| Manual Override fields | Your own dip / set point / timing / flare / angle |
| Camera: Side · Behind · Rim · Orbit | Biomechanics / first-person / entry-angle / free views |

---

## Project structure

```
index.html                  App shell: roster sidebar, HUD, telemetry, control deck
package.json                filament 1.53.4 · gl-matrix · vite · typescript
vite.config.ts              Serves /filament.js + /filament.wasm at site root (dev + build)
src/
  main.ts                   Roster UI, filters, overrides, cameras, app wiring
  scene.ts                  Filament engine, rig, IK, solver, physics, telemetry
  types.ts                  PlayerData schema helpers
  style.css                 Dark glass UI theme
  data/pointGuards.json     The 118-guard biomechanics dataset
public/
  materials/                Official Filament v1.53.4 .filamat (plastic, nonlit)
  env/                      KTX IBL environment
materials/                  .mat sources for the compiled materials
video/                      Demo-video pipeline (see below)
```

Two Vite details worth stealing: `filament.js`/`filament.wasm` must sit at the **site root**
(Emscripten locates the WASM next to its script), and `optimizeDeps.exclude: ['filament']` keeps
the raw Emscripten glue out of the optimizer.

---

## The demo video

`video/pg-shotlab-demo.mp4` (51 s, 1280×720, with a synthesized ambient soundtrack) is an animated
explainer built from the app's **own shot computations**, not a screen recording:

1. `video/gen_pose_data.mjs` imports the pure shot math exported from `src/scene.ts`
   (`shotMath`: keyframe builder, pose sampler, launch solver…) and bakes 60 Hz joint + ball
   samples for the cast — Curry at 27 ft, Fultz pre/post at 17 ft, Rondo — into
   `video/pose-data.json`.
2. `video/make_demo_video.py` replays those samples with a Pillow renderer (title → Curry close-up
   with jump-apex timing → Fultz Compare Ghost → dataset tour → 10/22/35 ft arcs → outro), runs
   its own 2D rim/board/net flight sim, time-warps to linger on the dip and release, and encodes
   with ffmpeg.

Regenerate it any time:

```bash
npx esbuild video/gen_pose_data.mjs --bundle --platform=node --format=esm --outfile=/tmp/gen_pose.mjs
node /tmp/gen_pose.mjs                       # → video/pose-data.json
pip install pillow numpy imageio-ffmpeg      # (once)
python3 video/make_demo_video.py             # → video/pg-shotlab-demo.mp4 + poster.jpg
```

---

## Honest limitations

- Proportions are stylized (built for readability at biomechanics-camera distance, not likeness).
- The accuracy model is a **tuned proxy**, not calibrated to real NBA FG data — it exists to make
  mechanics *feel* consequential, not to scout anyone.
- Set-shot giants shoot from their listed ideal range by default; drag the distance slider to
  punish them from deep.

## Credits

Built with **Google Filament 1.53** (WebGL2/WASM), **Vite**, **TypeScript** and **gl-matrix**.
Precompiled `.filamat` materials and the default IBL environment are from the Filament v1.53.4
release (`docs/webgl/`). Player parameters are hand-authored biomechanical estimates from public
shooting profiles — see each `scoutingNote` in the dataset. See `LICENSE`.
