/**
 * Generates video/pose-data.json for the demo-video renderer
 * (video/make_demo_video.py) using the *same* shot math as the live
 * Filament scene (src/scene.ts -> shotMath), so the video animates from
 * exactly the biomechanics the app uses.
 *
 * Usage (from repo root):
 *   npx esbuild video/gen_pose_data.mjs --bundle --platform=node --format=esm --outfile=/tmp/gen_pose.mjs
 *   node /tmp/gen_pose.mjs            # writes video/pose-data.json
 */
import { writeFileSync } from 'node:fs';
import { mat4, vec3 } from 'gl-matrix';
import players from '../src/data/pointGuards.json';
import { shotMath } from '../src/scene.ts';

const { buildShot, poseAt, handWorld, rootPosFor, jointMats, solveLaunch, planApexAt } = shotMath;

const RIM_Y = 3.048;
const FT = 0.3048;
const FPS = 60;

// Demo casting: clean launch plans (no error term) so the film shows each
// form at its best — the hitch misses because of its flat, late release into
// a short target, the smooth form swishes.
const CAST = {
  'stephen-curry': { distFt: 27, targetErrZ: 0 },
  'markelle-fultz-pre': { distFt: 17, targetErrZ: 0 },
  'markelle-fultz-post': { distFt: 17, targetErrZ: 0.17 }, // short: front-rim bound
  'rajon-rondo': { distFt: 16, targetErrZ: 0.05 },
};

const r4 = (v) => Math.round(v * 10000) / 10000;
const rp3 = (v) => [r4(v[0]), r4(v[1]), r4(v[2])];

function sstep(t) { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); }

function chainPoint(rootPos, scale, mats, keys, local) {
  let m = mat4.mul(
    mat4.create(),
    mat4.fromTranslation(mat4.create(), [rootPos[0], rootPos[1], rootPos[2]]),
    mat4.fromScaling(mat4.create(), [scale, scale, scale]),
  );
  for (const k of keys) m = mat4.mul(mat4.create(), m, mats[k]);
  return vec3.transformMat4(vec3.create(), vec3.fromValues(...local), m);
}

function jointsAt(shot, s) {
  const pose = poseAt(shot, s);
  const rp = rootPosFor(shot, s, 0, 0, pose);
  const jm = jointMats(shot, pose);
  const P = (keys, local) => rp3(chainPoint(rp, shot.scale, jm, keys, local));
  const joints = {
    hips: rp3(rp),
    neckBase: P(['torso', 'chest'], [0, 0.30, 0]),
    head: P(['torso', 'chest', 'neck'], [0, 0.17, 0]),
    shS: P(['torso', 'chest', 'shS'], [0, 0, 0]),
    elS: P(['torso', 'chest', 'shS', 'elS'], [0, 0, 0]),
    wrS: P(['torso', 'chest', 'shS', 'elS', 'wrS'], [0, 0, 0]),
    handS: P(['torso', 'chest', 'shS', 'elS', 'wrS'], [0, -0.12, 0]),
    shG: P(['torso', 'chest', 'shG'], [0, 0, 0]),
    elG: P(['torso', 'chest', 'shG', 'elG'], [0, 0, 0]),
    wrG: P(['torso', 'chest', 'shG', 'elG', 'wrG'], [0, 0, 0]),
    handG: P(['torso', 'chest', 'shG', 'elG', 'wrG'], [0, -0.12, 0]),
    hipS: P(['hipS'], [0, 0, 0]),
    kneeS: P(['hipS', 'kneeS'], [0, 0, 0]),
    ankS: P(['hipS', 'kneeS', 'ankS'], [0, 0, 0]),
    toeS: P(['hipS', 'kneeS', 'ankS'], [0, -0.09, -0.20]),
    hipG: P(['hipG'], [0, 0, 0]),
    kneeG: P(['hipG', 'kneeG'], [0, 0, 0]),
    ankG: P(['hipG', 'kneeG', 'ankG'], [0, 0, 0]),
    toeG: P(['hipG', 'kneeG', 'ankG'], [0, -0.09, -0.20]),
  };
  // held ball: keyframed ball centre blending to the shooting hand (as in scene.ts)
  const rootM = mat4.mul(
    mat4.create(),
    mat4.fromTranslation(mat4.create(), [rp[0], rp[1], rp[2]]),
    mat4.fromScaling(mat4.create(), [shot.scale, shot.scale, shot.scale]),
  );
  let ball = vec3.transformMat4(vec3.create(), vec3.fromValues(pose.ballX, pose.ballY, pose.ballZ), rootM);
  if (s > shot.setT && s < shot.rel) {
    const u = sstep((s - shot.setT) / Math.max(0.01, shot.rel - shot.setT));
    const hw = handWorld(shot, s, rp, shot.scale);
    ball = vec3.fromValues(
      ball[0] + (hw[0] - ball[0]) * u,
      ball[1] + (hw[1] - ball[1]) * u,
      ball[2] + (hw[2] - ball[2]) * u,
    );
  } else if (s >= shot.rel) {
    ball = handWorld(shot, shot.rel, rp, shot.scale);
  }
  return { s: r4(s), joints, ball: rp3(ball), ballKey: [r4(pose.ballX), r4(pose.ballY), r4(pose.ballZ)] };
}

const out = { fps: FPS, rimY: RIM_Y, players: {} };

for (const [id, cfg] of Object.entries(CAST)) {
  const p = players.find((x) => x.id === id);
  if (!p) throw new Error(`player not found: ${id}`);
  const shot = buildShot(p);

  // clean launch plan for the demo flight
  const poseR = poseAt(shot, shot.rel);
  const rpR = rootPosFor(shot, shot.rel, 0, 0, poseR);
  const from = handWorld(shot, shot.rel, rpR, shot.scale);
  from[1] += 0.045 * shot.scale;
  from[2] -= 0.02;
  const distM = cfg.distFt * FT;
  const target = [0, RIM_Y, -distM + cfg.targetErrZ];
  const plan = solveLaunch(from, target, p.releaseAngleDeg);
  const flight = [];
  const tmp = [0, 0, 0];
  for (let t = 0; t <= 2.4; t += 1 / FPS) {
    planApexAt(plan, t, tmp);
    flight.push(rp3(tmp));
  }

  const samples = [];
  const sEnd = shot.rel + 2.2;
  for (let s = -0.25; s <= sEnd; s += 1 / FPS) samples.push(jointsAt(shot, s));

  out.players[id] = {
    meta: {
      id: p.id, name: p.name, tier: p.tier, era: p.era, motionType: p.motionType,
      heightInches: p.heightInches, handedness: p.handedness,
      dipDepth: p.dipDepth, setPointHeight: p.setPointHeight,
      releaseTimingOffset: p.releaseTimingOffset, releaseSpeedSec: p.releaseSpeedSec,
      jumpHeightInches: p.jumpHeightInches, forwardSwayInches: p.forwardSwayInches,
      elbowFlareDeg: p.elbowFlareDeg, releaseAngleDeg: p.releaseAngleDeg,
      idealRangeFt: p.idealRangeFt, scoutingNote: p.scoutingNote,
    },
    timing: { rel: shot.rel, dipT: shot.dipT, setT: shot.setT },
    distFt: cfg.distFt,
    flight: {
      from: rp3(plan.from), vel: rp3(plan.vel), target: rp3(plan.target),
      entryAngleDeg: r4(plan.entryAngleDeg), apexM: r4(plan.apexM), pts: flight,
    },
    samples,
  };
  console.log(id, 'samples', samples.length, 'rel', shot.rel, 'entry', plan.entryAngleDeg.toFixed(1));
}

writeFileSync('video/pose-data.json', JSON.stringify(out)); // run from repo root
console.log('wrote video/pose-data.json');
