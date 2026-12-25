/**
 * Filament WebGL2/WASM scene for the PG ShotLab.
 *
 * Engine bootstrap follows Google's official filament-js examples:
 *   Filament.init([assets], onReady) -> Engine.create(canvas) -> Scene /
 *   SwapChain / Renderer / View / Camera, SUN light with PCF shadows, KTX IBL,
 *   ACES color grading. All geometry is procedural (VertexBuffer/IndexBuffer
 *   built in TS) textured with PBR MaterialInstances from the compiled
 *   plastic.filamat / nonlit.filamat shipped in public/materials.
 *
 * World axes: metres. Rim centre is at (0, 3.048, 0); the shooter stands at
 * z = +distance and faces -Z toward the hoop. Players are built facing -Z in
 * local space (no root yaw needed): arms/legs swing about +X, elbow flare is
 * about Z, and left-handed players mirror by negating the shooting side.
 */
import { mat4, quat, vec3 } from 'gl-matrix';
import type { PlayerData } from './types';

export type CameraView = 'side' | 'behind' | 'rim' | 'orbit';
export type Phase = 'stance' | 'dip' | 'rise' | 'release' | 'follow';

export interface LabState {
  main: PlayerData;
  ghost: PlayerData | null;
  ghostOn: boolean;
  distanceFt: number;
  speed: number;
  camera: CameraView;
  paused: boolean;
}

export interface Telemetry {
  phase: Phase;
  result: string;
  resultKind: 'idle' | 'make' | 'miss';
  entryAngleDeg: number | null;
  apexHeightM: number | null;
  releaseProgress: number; // 0..1 through the shot motion
}

export interface ShotLabHooks {
  onTelemetry(t: Telemetry): void;
  onResult(text: string, kind: 'make' | 'miss'): void;
}

export interface ShotLabController {
  restartShot(): void;
  paramsChanged(): void;
  dispose(): void;
}

/* ---------------- constants ---------------- */
const RIM_Y = 3.048;
const RIM_R = 0.2286;
const RIM_TUBE = 0.016;
const BALL_R = 0.119;
const GRAV = 9.81;
const BOARD_FRONT_Z = -0.405;
const FT = 0.3048;

// reference skeleton (built for a 6'0" / 72" guard, root-scaled by height)
const THIGH = 0.44, SHIN = 0.44, HIP_X = 0.105;
const TORSO = 0.38, CHEST = 0.30, SH_X = 0.205;
const UPPER = 0.30, FORE = 0.28;

const PLASTIC_URL = 'materials/plastic.filamat';
const NONLIT_URL = 'materials/nonlit.filamat';
const IBL_URL = 'env/default_env_ibl.ktx';

const D = Math.PI / 180;
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const sstep = (t: number) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };

function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------------- euler-free mat helpers ---------------- */
const _tmp = mat4.create();
function matTR(x: number, y: number, z: number, rx = 0, ry = 0, rz = 0, sx = 1, sy = sx, sz = sx): mat4 {
  const m = mat4.create();
  mat4.fromTranslation(m, [x, y, z]);
  if (rz) mat4.multiply(m, m, mat4.fromRotation(mat4.create(), rz, [0, 0, 1]));
  if (ry) mat4.multiply(m, m, mat4.fromRotation(mat4.create(), ry, [0, 1, 0]));
  if (rx) mat4.multiply(m, m, mat4.fromRotation(mat4.create(), rx, [1, 0, 0]));
  if (sx !== 1 || sy !== 1 || sz !== 1) {
    mat4.multiply(m, m, mat4.fromScaling(mat4.create(), [sx, sy, sz]));
  }
  return m;
}
function matMul(...ms: mat4[]): mat4 {
  const out = mat4.clone(ms[0]);
  for (let i = 1; i < ms.length; i++) mat4.multiply(out, out, ms[i]);
  return out;
}
function pointFromMat(m: mat4, x: number, y: number, z: number): vec3 {
  const v = vec3.fromValues(x, y, z);
  vec3.transformMat4(v, v, m);
  return v;
}

/* ---------------- procedural geometry builder ---------------- */
interface GeoData {
  positions: Float32Array;
  tangents: Int16Array;
  indices: Uint16Array;
  center: [number, number, number];
  half: [number, number, number];
}

class MeshBuilder {
  pos: number[] = [];
  nor: number[] = [];
  idx: number[] = [];

  vert(p: [number, number, number], n: [number, number, number]): number {
    this.pos.push(p[0], p[1], p[2]);
    this.nor.push(n[0], n[1], n[2]);
    return this.pos.length / 3 - 1;
  }
  tri(a: number, b: number, c: number, refN?: [number, number, number]) {
    if (refN) {
      // auto-orient winding so the geometric normal agrees with the shading
      // normal: guarantees outward faces regardless of authoring order.
      const ax = this.pos[a * 3], ay = this.pos[a * 3 + 1], az = this.pos[a * 3 + 2];
      const ux = this.pos[b * 3] - ax, uy = this.pos[b * 3 + 1] - ay, uz = this.pos[b * 3 + 2] - az;
      const vx = this.pos[c * 3] - ax, vy = this.pos[c * 3 + 1] - ay, vz = this.pos[c * 3 + 2] - az;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      if (nx * refN[0] + ny * refN[1] + nz * refN[2] < 0) { const t = b; b = c; c = t; }
    }
    this.idx.push(a, b, c);
  }
  quad(a: number, b: number, c: number, d: number, refN?: [number, number, number]) {
    this.tri(a, b, c, refN); this.tri(a, c, d, refN);
  }
  /** flat-shaded quad with explicit outward normal */
  flatQuad(p1: V3, p2: V3, p3: V3, p4: V3, out: V3) {
    // orient: cross(p2-p1, p3-p1) should agree with `out`
    const ux = p2[0] - p1[0], uy = p2[1] - p1[1], uz = p2[2] - p1[2];
    const vx = p3[0] - p1[0], vy = p3[1] - p1[1], vz = p3[2] - p1[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    let pts = [p1, p2, p3, p4];
    if (nx * out[0] + ny * out[1] + nz * out[2] < 0) pts = [p1, p4, p3, p2];
    const i0 = this.vert(pts[0], out), i1 = this.vert(pts[1], out), i2 = this.vert(pts[2], out), i3 = this.vert(pts[3], out);
    this.idx.push(i0, i1, i2, i0, i2, i3);
  }
  build(): GeoData {
    const n = this.pos.length / 3;
    const tangents = new Int16Array(n * 4);
    const q = quat.create();
    const zAxis = vec3.fromValues(0, 0, 1);
    for (let i = 0; i < n; i++) {
      const nx = this.nor[i * 3], ny = this.nor[i * 3 + 1], nz = this.nor[i * 3 + 2];
      const len = Math.hypot(nx, ny, nz) || 1;
      const nv = vec3.fromValues(nx / len, ny / len, nz / len);
      // shortest-arc quaternion Z -> N, encoded as normalised SHORT4
      const dot = clamp(vec3.dot(zAxis, nv), -1, 1);
      if (dot > 0.9999) quat.identity(q);
      else if (dot < -0.9999) quat.setAxisAngle(q, [1, 0, 0], Math.PI);
      else {
        const ax = vec3.cross(vec3.create(), zAxis, nv);
        vec3.normalize(ax, ax);
        quat.setAxisAngle(q, ax, Math.acos(dot));
      }
      tangents[i * 4] = Math.round(clamp(q[0], -1, 1) * 32767);
      tangents[i * 4 + 1] = Math.round(clamp(q[1], -1, 1) * 32767);
      tangents[i * 4 + 2] = Math.round(clamp(q[2], -1, 1) * 32767);
      tangents[i * 4 + 3] = Math.round(clamp(q[3], -1, 1) * 32767);
    }
    const min: [number, number, number] = [1e9, 1e9, 1e9];
    const max: [number, number, number] = [-1e9, -1e9, -1e9];
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) {
        const v = this.pos[i * 3 + k];
        if (v < min[k]) min[k] = v;
        if (v > max[k]) max[k] = v;
      }
    }
    return {
      positions: new Float32Array(this.pos),
      tangents,
      indices: new Uint16Array(this.idx),
      center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
      half: [(max[0] - min[0]) / 2 + 0.05, (max[1] - min[1]) / 2 + 0.05, (max[2] - min[2]) / 2 + 0.05],
    };
  }
}

type V3 = [number, number, number];

function boxGeo(w: number, h: number, d: number): GeoData {
  const b = new MeshBuilder();
  const x = w / 2, y = h / 2, z = d / 2;
  const faces: [V3, V3, V3, V3, V3][] = [
    // +Y
    [[-x, y, -z], [-x, y, z], [x, y, z], [x, y, -z], [0, 1, 0]],
    // -Y
    [[-x, -y, z], [-x, -y, -z], [x, -y, -z], [x, -y, z], [0, -1, 0]],
    // +X
    [[x, -y, -z], [x, y, -z], [x, y, z], [x, -y, z], [1, 0, 0]],
    // -X
    [[-x, -y, z], [-x, y, z], [-x, y, -z], [-x, -y, -z], [-1, 0, 0]],
    // +Z
    [[-x, -y, z], [x, -y, z], [x, y, z], [-x, y, z], [0, 0, 1]],
    // -Z
    [[x, -y, -z], [-x, -y, -z], [-x, y, -z], [x, y, -z], [0, 0, -1]],
  ];
  for (const f of faces) b.flatQuad(f[0], f[1], f[2], f[3], f[4]);
  return b.build();
}

/** cylinder along Y from y=0 to y=-len (limb convention) or centred if len<0 handled by caller translate */
function limbCylinder(rTop: number, rBot: number, len: number, radial = 12, sx = 1, sz = 1): GeoData {
  const b = new MeshBuilder();
  const ring = (r: number, y: number) => {
    const ids: number[] = [];
    for (let i = 0; i <= radial; i++) {
      const a = (i / radial) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const nlen = Math.hypot(ca / sx, sa / sz) || 1;
      ids.push(b.vert([r * ca * sx, y, r * sa * sz], [(ca / sx) / nlen, 0, (sa / sz) / nlen]));
    }
    return ids;
  };
  const top = ring(rTop, 0), bot = ring(rBot, -len);
  for (let i = 0; i < radial; i++) {
    const a = (i / radial) * Math.PI * 2 + Math.PI / radial;
    const ref: V3 = [Math.cos(a), 0, Math.sin(a)];
    b.quad(top[i], top[i + 1], bot[i + 1], bot[i], ref);
  }
  // caps (flat)
  const cTop = top[0], cBot = bot[0];
  const topCen = b.vert([0, 0, 0], [0, 1, 0]);
  const botCen = b.vert([0, -len, 0], [0, -1, 0]);
  for (let i = 0; i < radial; i++) {
    b.tri(topCen, top[i], top[i + 1], [0, 1, 0]);
    b.tri(botCen, bot[i], bot[i + 1], [0, -1, 0]);
  }
  void cTop; void cBot;
  return b.build();
}

function centredCylinder(rTop: number, rBot: number, h: number, radial = 16, sx = 1, sz = 1): GeoData {
  // build limb-style (0..-h) then recentre by rebuilding with offset: simpler—generate then shift positions
  const g = limbCylinder(rTop, rBot, h, radial, sx, sz);
  const p = new Float32Array(g.positions);
  for (let i = 0; i < p.length; i += 3) p[i + 1] += h / 2;
  // recompute bounds quickly via builder copy not needed: adjust center
  g.positions = p;
  g.center[1] = 0;
  return g;
}

function sphereGeo(r: number, w = 16, h = 12, cy = 0, cz = 0): GeoData {
  const b = new MeshBuilder();
  const pt = (i: number, j: number): V3 => {
    const phi = (j / h) * Math.PI;            // 0..pi top-bottom
    const th = (i / w) * Math.PI * 2;
    return [r * Math.sin(phi) * Math.cos(th), cy + r * Math.cos(phi), cz + r * Math.sin(phi) * Math.sin(th)];
  };
  const nrm = (p: V3): V3 => {
    const v: V3 = [p[0], p[1] - cy, p[2] - cz];
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  const grid: number[][] = [];
  for (let j = 0; j <= h; j++) {
    grid.push([]);
    for (let i = 0; i <= w; i++) {
      const p = pt(i, j);
      grid[j].push(b.vert(p, nrm(p)));
    }
  }
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const ref = nrm(pt(i + 0.5, j + 0.5));
      b.quad(grid[j][i], grid[j][i + 1], grid[j + 1][i + 1], grid[j + 1][i], ref);
    }
  }
  return b.build();
}

/** torus in XZ plane (axis = Y), centred on origin */
function torusGeo(R: number, tube: number, radial = 28, tseg = 10): GeoData {
  const b = new MeshBuilder();
  const pt = (i: number, j: number): { p: V3; n: V3 } => {
    const u = (i / radial) * Math.PI * 2;
    const v = (j / tseg) * Math.PI * 2;
    const cx = R * Math.cos(u), cz = R * Math.sin(u);
    const px = cx + tube * Math.cos(v) * Math.cos(u);
    const py = tube * Math.sin(v);
    const pz = cz + tube * Math.cos(v) * Math.sin(u);
    const n: V3 = [Math.cos(v) * Math.cos(u), Math.sin(v), Math.cos(v) * Math.sin(u)];
    return { p: [px, py, pz], n };
  };
  const grid: number[][] = [];
  for (let i = 0; i <= radial; i++) {
    grid.push([]);
    for (let j = 0; j <= tseg; j++) {
      const { p, n } = pt(i, j);
      grid[i].push(b.vert(p, n));
    }
  }
  for (let i = 0; i < radial; i++) {
    for (let j = 0; j < tseg; j++) {
      const ref = pt(i + 0.5, j + 0.5).n;
      b.quad(grid[i][j], grid[i + 1][j], grid[i + 1][j + 1], grid[i][j + 1], ref);
    }
  }
  return b.build();
}

/** append a 4-sided prism segment between two points into builder (net strands, braces) */
function addSegment(b: MeshBuilder, a: V3, bb: V3, r: number) {
  const axis: V3 = [bb[0] - a[0], bb[1] - a[1], bb[2] - a[2]];
  const len = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  const ax: V3 = [axis[0] / len, axis[1] / len, axis[2] / len];
  let up: V3 = Math.abs(ax[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  let u: V3 = [ax[1] * up[2] - ax[2] * up[1], ax[2] * up[0] - ax[0] * up[2], ax[0] * up[1] - ax[1] * up[0]];
  const ul = Math.hypot(u[0], u[1], u[2]) || 1; u = [u[0] / ul, u[1] / ul, u[2] / ul];
  const v: V3 = [ax[1] * u[2] - ax[2] * u[1], ax[2] * u[0] - ax[0] * u[2], ax[0] * u[1] - ax[1] * u[0]];
  const ring = (c: V3) => {
    const pts: V3[] = [];
    const dirs: V3[] = [[u[0] + v[0], u[1] + v[1], u[2] + v[2]], [u[0] - v[0], u[1] - v[1], u[2] - v[2]], [-u[0] + v[0], -u[1] + v[1], -u[2] + v[2]], [-u[0] - v[0], -u[1] - v[1], -u[2] - v[2]]];
    for (const d of dirs) {
      const dl = Math.hypot(d[0], d[1], d[2]);
      const nd: V3 = [d[0] / dl, d[1] / dl, d[2] / dl];
      pts.push([c[0] + nd[0] * r, c[1] + nd[1] * r, c[2] + nd[2] * r]);
    }
    return { pts, dirs };
  };
  const ra = ring(a), rb = ring(bb);
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    b.flatQuad(ra.pts[i], ra.pts[j], rb.pts[j], rb.pts[i], ra.dirs[i]);
  }
}

/* ---------------- shot model ---------------- */
interface Pose {
  torsoFwd: number; headUp: number;
  shPitch: number; shFlare: number; elPitch: number; wrist: number;
  gdPitch: number; gdFlare: number; gdElbow: number;
  thighS: number; kneeS: number; thighG: number; kneeG: number;
  swayF: number; ballX: number; ballY: number; ballZ: number;
}

interface ShotModel {
  p: PlayerData;
  side: number;
  scale: number;
  setFrac: number;
  rel: number; dipT: number; setT: number; followT: number; relaxT: number;
  keys: { t: number; pose: Pose }[];
  jumpM: number;
}

const SET_FRAC: Record<string, number> = {
  chest: 0.14, chin: 0.36, nose: 0.46, eyebrow: 0.54, forehead: 0.63, 'above-head': 0.80,
};
const SET_BALL_Y: Record<string, number> = {
  chest: 0.50, chin: 0.68, nose: 0.75, eyebrow: 0.80, forehead: 0.85, 'above-head': 0.98,
};
const SET_BALL_Z: Record<string, number> = {
  chest: -0.36, chin: -0.34, nose: -0.33, eyebrow: -0.32, forehead: -0.32, 'above-head': -0.30,
};

/**
 * Two-bone IK in the sagittal (Y/Z) plane: find shoulder pitch + elbow
 * flexion placing the hand (forearm + hand + ball-centre offset, L2eff) on a
 * target ball position. Elbow-down branch (natural shooting elbow).
 * Angles are degrees measured from straight-down, positive toward the hoop.
 */
function solveArm(sy: number, sz: number, by: number, bz: number, l2eff = FORE + 0.20): { sh: number; el: number } {
  const l1 = UPPER;
  let dy = by - sy, dz = bz - sz;
  let d = Math.hypot(dy, dz);
  const dMax = l1 + l2eff - 0.015;
  if (d > dMax) { const s = dMax / d; dy *= s; dz *= s; d = dMax; }
  if (d < 0.14) { const s = 0.14 / Math.max(0.001, d); dy *= s; dz *= s; d = 0.14; }
  const pitchOf = (yy: number, zz: number) => {
    let a = (Math.atan2(-zz, -yy) / D) % 360;
    if (a < 0) a += 360;
    return a;
  };
  const phiT = pitchOf(dy, dz);
  const alpha = Math.acos(clamp((l1 * l1 + d * d - l2eff * l2eff) / (2 * l1 * d), -1, 1)) / D;
  let sh = phiT - alpha;
  if (sh > 180) sh -= 360;
  sh = clamp(sh, -28, 165);
  const ey = sy - Math.cos(sh * D) * l1;
  const ez = sz - Math.sin(sh * D) * l1;
  let el = pitchOf(by - ey, bz - ez) - sh;
  while (el > 180) el -= 360;
  while (el < -180) el += 360;
  el = clamp(el, 10, 152);
  return { sh, el };
}

/** shoulder sagittal position (rel. hips) for a given torso lean */
function shoulderYZ(torsoFwdDeg: number): [number, number] {
  const len = TORSO + CHEST * 0.86;
  return [len * Math.cos(torsoFwdDeg * D), -len * Math.sin(torsoFwdDeg * D)];
}

function buildShot(p: PlayerData): ShotModel {
  const side = p.handedness === 'L' ? -1 : 1;
  const dip = p.dipDepth;
  const setFrac = SET_FRAC[p.setPointHeight] ?? 0.4;
  const rel = p.releaseSpeedSec;
  const isSet = p.motionType === 'Set-Shot';
  const dipT = rel * (isSet ? 0.48 : 0.40);
  const setT = rel * (p.motionType === 'Two-Motion' ? 0.74 : p.motionType === 'One-Motion' ? 0.66 : isSet ? 0.80 : 0.70);
  const pushLag = p.motionType === 'Push-Hybrid' ? 12 : 0;

  // Ball-centre targets (rel. hips) per phase; arm angles are solved with
  // two-bone IK so both hands actually meet the ball through the shot.
  const ballStance: [number, number] = [0.02, -0.33];
  const ballDip: [number, number] = [-0.02 - dip * 0.12, -0.34];
  const ballSet: [number, number] = [
    SET_BALL_Y[p.setPointHeight] ?? 0.65,
    SET_BALL_Z[p.setPointHeight] ?? -0.33,
  ];
  const torsoStance = 6, torsoDip = 10 + dip * 8, torsoSet = 6 + dip * 3;
  const armStance = solveArm(...shoulderYZ(torsoStance), ...ballStance);
  const armDip = solveArm(...shoulderYZ(torsoDip), ...ballDip);
  const armSet = solveArm(...shoulderYZ(torsoSet), ...ballSet);
  const ballXFor = (flareDeg: number) => side * (0.04 + Math.sin(flareDeg * D) * 0.10);

  const stance: Pose = {
    torsoFwd: torsoStance, headUp: -2,
    shPitch: armStance.sh, shFlare: p.elbowFlareDeg * 0.35, elPitch: armStance.el, wrist: 24,
    gdPitch: armStance.sh, gdFlare: 6, gdElbow: armStance.el,
    thighS: 8, kneeS: 12, thighG: 6, kneeG: 12,
    swayF: 0, ballX: ballXFor(p.elbowFlareDeg * 0.35), ballY: ballStance[0], ballZ: ballStance[1],
  };
  const dipPose: Pose = {
    torsoFwd: torsoDip, headUp: 0,
    shPitch: armDip.sh, shFlare: p.elbowFlareDeg * 0.5, elPitch: armDip.el, wrist: 18,
    gdPitch: armDip.sh, gdFlare: 8, gdElbow: armDip.el,
    thighS: 16 + dip * 16, kneeS: 24 + dip * 24, thighG: 14 + dip * 14, kneeG: 24 + dip * 22,
    swayF: 0.55, ballX: ballXFor(p.elbowFlareDeg * 0.5), ballY: ballDip[0], ballZ: ballDip[1],
  };
  const set: Pose = {
    torsoFwd: torsoSet, headUp: 10,
    shPitch: armSet.sh, shFlare: p.elbowFlareDeg * 0.72, elPitch: Math.max(12, armSet.el - pushLag), wrist: 12,
    gdPitch: armSet.sh + 4, gdFlare: 10, gdElbow: Math.max(12, armSet.el - pushLag * 0.5),
    thighS: 12 + dip * 10, kneeS: 20 + dip * 16, thighG: 11 + dip * 9, kneeG: 20 + dip * 15,
    swayF: 0.85, ballX: ballXFor(p.elbowFlareDeg * 0.72), ballY: ballSet[0], ballZ: ballSet[1],
  };
  const release: Pose = {
    torsoFwd: 1, headUp: 13,
    shPitch: 150 + setFrac * 10 - (isSet ? 20 : 0), shFlare: p.elbowFlareDeg, elPitch: 13, wrist: -16,
    gdPitch: 126, gdFlare: 5, gdElbow: 36,
    thighS: -6, kneeS: 6, thighG: -4, kneeG: 8,
    swayF: 1, ballX: side * 0.08, ballY: 0.95, ballZ: -0.34,
  };
  const follow: Pose = {
    torsoFwd: 8, headUp: 11,
    shPitch: 136, shFlare: p.elbowFlareDeg * 0.8, elPitch: 9, wrist: -44,
    gdPitch: 28, gdFlare: 7, gdElbow: 18,
    thighS: 10, kneeS: 24, thighG: 9, kneeG: 24,
    swayF: 0.8, ballX: side * 0.08, ballY: 0.9, ballZ: -0.3,
  };
  const relax: Pose = { ...stance, shPitch: 70, elPitch: 40, gdPitch: 55, gdElbow: 45, torsoFwd: 7, ballY: 0.35, ballZ: -0.33 };

  return {
    p, side, scale: (p.heightInches * 0.0254) / 1.8288, setFrac,
    rel, dipT, setT, followT: rel + 0.38, relaxT: rel + 0.95,
    keys: [
      { t: 0, pose: stance },
      { t: dipT, pose: dipPose },
      { t: setT, pose: set },
      { t: rel, pose: release },
      { t: rel + 0.38, pose: follow },
      { t: rel + 0.95, pose: relax },
      { t: rel + 1.55, pose: stance },
    ],
    jumpM: p.jumpHeightInches * 0.0254,
  };
}

function poseAt(shot: ShotModel, s: number): Pose {
  const keys = shot.keys;
  if (s <= 0) return keys[0].pose;
  for (let i = 1; i < keys.length; i++) {
    if (s <= keys[i].t) {
      const a = keys[i - 1], b = keys[i];
      const u = sstep((s - a.t) / Math.max(0.0001, b.t - a.t));
      const out = {} as Pose;
      (Object.keys(a.pose) as (keyof Pose)[]).forEach((k) => { out[k] = lerp(a.pose[k], b.pose[k], u); });
      return out;
    }
  }
  return keys[keys.length - 1].pose;
}

function jumpYAt(shot: ShotModel, s: number): number {
  const H = shot.jumpM;
  if (H < 0.02 || s <= 0) return 0;
  const tTakeoff = shot.dipT * 0.85;
  const tApex = clamp(shot.rel - shot.p.releaseTimingOffset, shot.rel * 0.35, shot.rel + 0.12);
  const tLand = Math.max(tApex + clamp(Math.sqrt((2 * H) / GRAV) * 1.1, 0.16, 0.5), shot.rel + 0.1);
  if (s < tTakeoff) return 0;
  if (s < tApex) return H * sstep((s - tTakeoff) / Math.max(0.02, tApex - tTakeoff));
  if (s < tLand) return H * (1 - sstep((s - tApex) / Math.max(0.02, tLand - tApex)));
  return 0;
}

function legVert(thighDeg: number, kneeDeg: number): number {
  return THIGH * Math.cos(thighDeg * D) + SHIN * Math.cos((thighDeg - kneeDeg) * D) + 0.10;
}

/** local (root-space) joint matrices for a pose */
interface JointMats {
  torso: mat4; chest: mat4; neck: mat4;
  shS: mat4; elS: mat4; wrS: mat4;
  shG: mat4; elG: mat4; wrG: mat4;
  hipS: mat4; kneeS: mat4; ankS: mat4;
  hipG: mat4; kneeG: mat4; ankG: mat4;
}

function jointMats(shot: ShotModel, pose: Pose): JointMats {
  const side = shot.side;
  const Rx = (a: number) => mat4.fromRotation(mat4.create(), a * D, [1, 0, 0]);
  const Rz = (a: number) => mat4.fromRotation(mat4.create(), a * D, [0, 0, 1]);
  const Ry = (a: number) => mat4.fromRotation(mat4.create(), a * D, [0, 1, 0]);
  const T = (x: number, y: number, z: number) => mat4.fromTranslation(mat4.create(), [x, y, z]);

  const torso = Rx(-pose.torsoFwd);
  const chest = matMul(T(0, TORSO, 0), Rx(-pose.torsoFwd * 0.3));
  const neck = matMul(T(0, CHEST, 0), Rx(pose.headUp - pose.torsoFwd * 0.25));

  const shS = matMul(T(side * SH_X, CHEST * 0.86, 0), Rz(side * pose.shFlare * Math.cos(pose.shPitch * D)), Rx(pose.shPitch));
  const elS = matMul(T(0, -UPPER, 0), Rx(pose.elPitch));
  const wrS = matMul(T(0, -FORE, 0), Rx(pose.wrist));
  const gs = -side;
  const shG = matMul(T(gs * SH_X, CHEST * 0.86, 0), Rz(gs * pose.gdFlare * Math.cos(pose.gdPitch * D)), Rx(pose.gdPitch));
  const elG = matMul(T(0, -UPPER, 0), Rx(pose.gdElbow));
  const wrG = matMul(T(0, -FORE, 0), Rx(pose.wrist * 0.4));

  const hipS = matMul(T(side * HIP_X, -0.03, -0.02), Rz(side * 3), Rx(pose.thighS));
  const kneeS = matMul(T(0, -THIGH, 0), Rx(-pose.kneeS));
  const ankS = matMul(T(0, -SHIN, 0), Rx(pose.kneeS - pose.thighS), Ry(-6));
  const hipG = matMul(T(gs * HIP_X, -0.03, 0.03), Rz(gs * 3), Rx(pose.thighG));
  const kneeG = matMul(T(0, -THIGH, 0), Rx(-pose.kneeG));
  const ankG = matMul(T(0, -SHIN, 0), Rx(pose.kneeG - pose.thighG), Ry(14));

  return { torso, chest, neck, shS, elS, wrS, shG, elG, wrG, hipS, kneeS, ankS, hipG, kneeG, ankG };
}

/** shooting-hand world position for a shot at shot-time s (analytic FK) */
function handWorld(shot: ShotModel, s: number, rootPos: vec3, rootScale: number): vec3 {
  const pose = poseAt(shot, s);
  const jm = jointMats(shot, pose);
  const rootM = matMul(
    mat4.fromTranslation(mat4.create(), [rootPos[0], rootPos[1], rootPos[2]]),
    mat4.fromScaling(mat4.create(), [rootScale, rootScale, rootScale]),
  );
  const chain = matMul(rootM, jm.torso, jm.chest, jm.shS, jm.elS, jm.wrS);
  return pointFromMat(chain, 0, -0.12, 0);
}

function hipsWorldY(shot: ShotModel, pose: Pose, s: number): number {
  return (legVert(pose.thighS, pose.kneeS) + jumpYAt(shot, s)) * shot.scale;
}

function rootPosFor(shot: ShotModel, s: number, baseX: number, baseZ: number, pose: Pose): vec3 {
  const swayM = shot.p.forwardSwayInches * 0.0254;
  return vec3.fromValues(baseX, hipsWorldY(shot, pose, s), baseZ - swayM * pose.swayF * shot.scale);
}

/* ---------------- launch solver ---------------- */
interface LaunchPlan {
  from: vec3;
  vel: vec3;
  entryAngleDeg: number;
  apexM: number;
  target: vec3;
}

function solveLaunch(from: vec3, target: vec3, angleDeg: number): LaunchPlan {
  const dx = target[0] - from[0], dz = target[2] - from[2];
  const dh = Math.hypot(dx, dz);
  const dy = target[1] - from[1];
  const th = angleDeg * D;
  const denom = 2 * Math.cos(th) * Math.cos(th) * (dh * Math.tan(th) - dy);
  let v2 = (GRAV * dh * dh) / Math.max(0.05, denom);
  v2 = clamp(v2, 4, 900);
  const v = Math.sqrt(v2);
  const vh = v * Math.cos(th), vv = v * Math.sin(th);
  const vel = vec3.fromValues((dx / dh) * vh, vv, (dz / dh) * vh);
  const tHit = dh / vh;
  const vyHit = vv - GRAV * tHit;
  const entry = Math.atan2(-vyHit, vh) / D;
  const apex = vv > 0 ? from[1] + (vv * vv) / (2 * GRAV) : from[1];
  return { from: vec3.clone(from), vel, entryAngleDeg: entry, apexM: apex, target: vec3.clone(target) };
}

function planApexAt(plan: LaunchPlan, t: number, out: vec3): vec3 {
  out[0] = plan.from[0] + plan.vel[0] * t;
  out[1] = plan.from[1] + plan.vel[1] * t - 0.5 * GRAV * t * t;
  out[2] = plan.from[2] + plan.vel[2] * t;
  return out;
}

/* ================================================================ */
/*  Scene controller                                                */
/* ================================================================ */
export function createShotLab(
  canvas: HTMLCanvasElement,
  state: LabState,
  hooks: ShotLabHooks,
  loaded: () => void,
): ShotLabController {
  const F: any = (globalThis as any).Filament;
  const engine: any = F.Engine.create(canvas);
  const scene: any = engine.createScene();
  const renderer: any = engine.createRenderer();
  const swapChain: any = engine.createSwapChain();
  const view: any = engine.createView();
  const cameraEntity: any = F.EntityManager.get().create();
  const camera: any = engine.createCamera(cameraEntity);
  const tm: any = engine.getTransformManager();
  const em: any = F.EntityManager.get();

  renderer.setClearOptions({ clearColor: [0.015, 0.025, 0.055, 1.0], clear: true });

  /* ----- lights: stadium SUN (PCF shadows) + fill + IBL ----- */
  const sun = em.create();
  scene.addEntity(sun);
  F.LightManager.Builder(F.LightManager$Type.SUN)
    .color([1.0, 0.96, 0.9])
    .intensity(88000)
    .direction([0.45, -1.0, -0.55])
    .castShadows(true)
    .shadowOptions({ mapSize: 2048, shadowCascades: 3, constantBias: 0.0002, normalBias: 0.06, shadowNearHint: 0.5, shadowFarHint: 80 })
    .sunAngularRadius(1.6)
    .sunHaloSize(8.0)
    .sunHaloFalloff(90.0)
    .build(engine, sun);

  const fill = em.create();
  scene.addEntity(fill);
  F.LightManager.Builder(F.LightManager$Type.DIRECTIONAL)
    .color([0.55, 0.68, 1.0])
    .intensity(26000)
    .direction([-0.7, -0.35, 0.8])
    .castShadows(false)
    .build(engine, fill);

  try {
    const ibl = engine.createIblFromKtx1(IBL_URL);
    ibl.setIntensity(17000);
    scene.setIndirectLight(ibl);
  } catch (e) { console.warn('IBL unavailable', e); }
  // (No skybox: the dark arena clear colour reads better than an env photo
  // backdrop; the KTX IBL above still drives PBR reflections.)

  try {
    const grading = F.ColorGrading.Builder()
      .toneMapping(F.ColorGrading$ToneMapping.ACES)
      .exposure(1.05)
      .build(engine);
    view.setColorGrading(grading);
  } catch (e) {
    try {
      const grading = F.ColorGrading.Builder()
        .toneMapping(F.ColorGrading$ToneMapping.ACES_LEGACY)
        .build(engine);
      view.setColorGrading(grading);
    } catch { /* default grading */ }
  }
  try { view.setVignetteOptions({ midPoint: 0.75, enabled: true }); } catch { /* noop */ }
  view.setCamera(camera);
  view.setScene(scene);

  /* ----- materials ----- */
  const plasticMat: any = engine.createMaterial(PLASTIC_URL);
  const nonlitMat: any = engine.createMaterial(NONLIT_URL);
  function pmat(color: [number, number, number], roughness = 0.5, clearCoat = 0.3, ccr = 0.3): any {
    const mi = plasticMat.createInstance();
    mi.setColor3Parameter('baseColor', F.RgbType.sRGB, color);
    mi.setFloatParameter('roughness', roughness);
    mi.setFloatParameter('clearCoat', clearCoat);
    mi.setFloatParameter('clearCoatRoughness', ccr);
    return mi;
  }

  /* harvest a true blended (fade) material instance from Filament's built-in
     glTF material factory by loading a 1-triangle GLB whose material is
     alphaMode BLEND. Falls back to cyan plastic if unavailable. */
  const gltfKeepAlive: any[] = [];
  function harvestFadeInstance(rgba: [number, number, number, number], roughness: number): any | null {
    try {
      const glb = buildFadeGlb(rgba, roughness);
      const loader = engine.createAssetLoader();
      const asset = loader.createAsset(glb);
      gltfKeepAlive.push(asset);
      asset.loadResources();
      // pop renderables so material instances get created
      for (let i = 0; i < 6; i++) {
        const e = asset.popRenderable();
        const id = e && e.getId ? e.getId() : 0;
        if (e && e.delete) { try { e.delete(); } catch { /* noop */ } }
        if (!id) break;
      }
      const inst = asset.getInstance();
      const vec = inst.getMaterialInstances();
      if (vec && vec.size() > 0) return vec.get(0);
      return null;
    } catch (e) {
      console.warn('fade material harvest failed, using plastic fallback', e);
      return null;
    }
  }
  const ghostMatInst: any = harvestFadeInstance([0.30, 0.82, 1.0, 0.34], 0.3) ?? pmat([0.25, 0.75, 1.0], 0.25, 0.8, 0.2);
  const glassMatInst: any = harvestFadeInstance([0.72, 0.87, 1.0, 0.20], 0.06) ?? pmat([0.62, 0.78, 0.88], 0.08, 1.0, 0.08);

  /* ----- renderable helpers ----- */
  const vbCache = new Map<GeoData, { vb: any; ib: any }>();
  function buffersFor(geo: GeoData) {
    let hit = vbCache.get(geo);
    if (hit) return hit;
    const vb = F.VertexBuffer.Builder()
      .vertexCount(geo.positions.length / 3)
      .bufferCount(2)
      .attribute(F.VertexAttribute.POSITION, 0, F.VertexBuffer$AttributeType.FLOAT3, 0, 0)
      .attribute(F.VertexAttribute.TANGENTS, 1, F.VertexBuffer$AttributeType.SHORT4, 0, 0)
      .normalized(F.VertexAttribute.TANGENTS)
      .build(engine);
    vb.setBufferAt(engine, 0, geo.positions);
    vb.setBufferAt(engine, 1, geo.tangents);
    const ib = F.IndexBuffer.Builder()
      .indexCount(geo.indices.length)
      .bufferType(F.IndexBuffer$IndexType.USHORT)
      .build(engine);
    ib.setBuffer(engine, geo.indices);
    hit = { vb, ib };
    vbCache.set(geo, hit);
    return hit;
  }

  function addRenderable(
    geo: GeoData, mat: any,
    matrix: mat4 | null,
    opts: { cast?: boolean; receive?: boolean; parent?: any; blendOrder?: number } = {},
  ): any {
    const e = em.create();
    const { vb, ib } = buffersFor(geo);
    let bb = F.RenderableManager.Builder(1)
      .boundingBox({ center: geo.center, halfExtent: [geo.half[0] + 1.5, geo.half[1] + 1.5, geo.half[2] + 1.5] })
      .material(0, mat)
      .geometry(0, F.RenderableManager$PrimitiveType.TRIANGLES, vb, ib)
      .castShadows(opts.cast ?? false)
      .receiveShadows(opts.receive ?? false);
    if (opts.blendOrder !== undefined) { try { bb = bb.blendOrder(0, opts.blendOrder); } catch { /* noop */ } }
    bb.build(engine, e);
    tm.create(e);
    if (opts.parent) tm.setParent(tm.getInstance(e), tm.getInstance(opts.parent));
    if (matrix) setLocal(e, matrix);
    scene.addEntity(e);
    return e;
  }

  function bareEntity(parent?: any): any {
    const e = em.create();
    tm.create(e);
    if (parent) {
      const ci = tm.getInstance(e), pi = tm.getInstance(parent);
      tm.setParent(ci, pi);
      if (ci.delete) ci.delete();
      if (pi.delete) pi.delete();
    }
    scene.addEntity(e);
    return e;
  }

  function setLocal(e: any, m: mat4) {
    const inst = tm.getInstance(e);
    tm.setTransform(inst, m);
    if (inst.delete) inst.delete();
  }

  /* ----- shared geometries ----- */
  const unitBox = boxGeo(1, 1, 1);
  const upperArmGeo = limbCylinder(0.054, 0.046, UPPER);
  const sleeveGeo = limbCylinder(0.066, 0.058, 0.13);
  const foreGeo = limbCylinder(0.046, 0.038, FORE);
  const thighGeo = limbCylinder(0.078, 0.058, THIGH);
  const shortsLegGeo = limbCylinder(0.088, 0.072, 0.19);
  const shinGeo = limbCylinder(0.054, 0.038, SHIN);
  const elbowBallGeo = sphereGeo(0.05);
  const kneeBallGeo = sphereGeo(0.06);
  const shoulderBallGeo = sphereGeo(0.072);
  const torsoGeo = (() => {
    const g = limbCylinder(0.185, 0.15, 0.72, 18, 1.16, 0.76);
    const p = new Float32Array(g.positions);
    for (let i = 0; i < p.length; i += 3) p[i + 1] += 0.72; // now spans y 0..0.72
    g.positions = p; g.center[1] = 0.36;
    return g;
  })();
  const pelvisGeo = centredCylinder(0.165, 0.175, 0.24, 16, 1.12, 0.78);
  const headGeo = sphereGeo(0.116, 18, 14, 0.17, 0);
  const hairGeo = sphereGeo(0.121, 18, 12, 0.195, 0.018);
  const handGeo = sphereGeo(0.052, 12, 10, -0.085, 0);
  const shoeGeo = (() => {
    const g = boxGeo(0.095, 0.075, 0.27);
    const p = new Float32Array(g.positions);
    for (let i = 0; i < p.length; i += 3) { p[i + 1] -= 0.055; p[i + 2] -= 0.055; }
    g.positions = p; g.center = [0, -0.055, -0.055];
    return g;
  })();
  const rimGeo = torusGeo(RIM_R, RIM_TUBE, 36, 10);
  const seamGeo = torusGeo(1.0, 0.028, 36, 6);

  /* ----- court ----- */
  const matWoodA = pmat([0.63, 0.43, 0.25], 0.36, 0.55, 0.28);
  const matWoodB = pmat([0.56, 0.37, 0.21], 0.4, 0.45, 0.3);
  const matWoodC = pmat([0.60, 0.40, 0.23], 0.38, 0.5, 0.28);
  const matLane = pmat([0.09, 0.16, 0.38], 0.42, 0.4, 0.3);
  const matLine = pmat([0.93, 0.94, 0.96], 0.5, 0.2, 0.4);
  const matDarkFloor = pmat([0.045, 0.055, 0.085], 0.95, 0, 0.5);
  const matMetal = pmat([0.17, 0.18, 0.21], 0.45, 0.5, 0.3);
  const matRim = pmat([0.96, 0.33, 0.02], 0.26, 0.9, 0.18);
  const matFrame = pmat([0.95, 0.95, 0.97], 0.35, 0.4, 0.3);
  const matNet = pmat([0.92, 0.92, 0.9], 0.85, 0, 0.5);
  const matBall = pmat([0.86, 0.39, 0.09], 0.58, 0.25, 0.4);
  const matSeam = pmat([0.15, 0.07, 0.03], 0.72, 0, 0.5);
  const matWhiteLight = pmat([1.0, 0.98, 0.93], 0.18, 0.8, 0.15);

  const courtGroup: any[] = [];
  function courtBox(mat: any, w: number, h: number, d: number, x: number, y: number, z: number, ry = 0) {
    const e = addRenderable(unitBox, mat, matTR(x, y, z, 0, ry, 0, w, h, d), { receive: true });
    courtGroup.push(e);
    return e;
  }

  // arena floor apron + hardwood slab
  courtBox(matDarkFloor, 70, 0.05, 70, 0, -0.06, 4);
  courtBox(matWoodB, 15, 0.1, 15.4, 0, -0.05, 5.5);
  // hardwood planks (running along Z)
  const plankMats = [matWoodA, matWoodB, matWoodC, matWoodB];
  for (let i = 0; i < 25; i++) {
    const x = -7.2 + i * 0.6;
    courtBox(plankMats[i % 4], 0.585, 0.008, 15.34, x, 0.004, 5.5);
  }
  // apron border
  courtBox(matLane, 15.2, 0.012, 0.5, 0, 0.006, 13.0);
  courtBox(matLane, 15.2, 0.012, 0.5, 0, 0.006, -2.0);
  courtBox(matLane, 0.5, 0.012, 15.4, -7.45, 0.006, 5.5);
  courtBox(matLane, 0.5, 0.012, 15.4, 7.45, 0.006, 5.5);

  // painted lane + lines
  courtBox(matLane, 4.9, 0.014, 4.57, 0, 0.008, 1.065); // z -1.22..3.35
  const line = (w: number, d: number, x: number, z: number, ry = 0) => courtBox(matLine, w, 0.016, d, x, 0.009, z, ry);
  line(0.07, 4.57, -2.45, 1.065); line(0.07, 4.57, 2.45, 1.065);
  line(4.95, 0.07, 0, 3.35); line(4.95, 0.07, 0, -1.22);
  // baseline (full width back line)
  line(15, 0.07, 0, -1.22);
  // 3-point corner lines + arc
  line(0.07, 2.2, -6.7, -0.15); line(0.07, 2.2, 6.7, -0.15);
  function arcLine(cx: number, cz: number, r: number, a0deg: number, a1deg: number, width = 0.07, mat: any = matLine) {
    const steps = Math.max(6, Math.round(Math.abs(a1deg - a0deg) / 6));
    for (let i = 0; i < steps; i++) {
      const a0 = (a0deg + ((a1deg - a0deg) * i) / steps) * D;
      const a1 = (a0deg + ((a1deg - a0deg) * (i + 1)) / steps) * D;
      const p0: V3 = [cx + r * Math.sin(a0), 0, cz + r * Math.cos(a0)];
      const p1: V3 = [cx + r * Math.sin(a1), 0, cz + r * Math.cos(a1)];
      const mx = (p0[0] + p1[0]) / 2, mz = (p0[2] + p1[2]) / 2;
      const len = Math.hypot(p1[0] - p0[0], p1[2] - p0[2]) + width * 0.6;
      const yaw = Math.atan2(p1[0] - p0[0], p1[2] - p0[2]);
      courtBox(mat, width, 0.016, len, mx, 0.009, mz, yaw);
    }
  }
  arcLine(0, 0, 6.75, -84, 84);            // 3-point arc
  arcLine(0, 3.35, 1.8, 0, 180);           // FT circle (shooter half)
  arcLine(0, 0, 1.25, -90, 90);            // restricted arc
  arcLine(0, 12.35, 1.8, 0, 360);          // centre circle
  line(15, 0.07, 0, 12.35);                // half-court line

  // shooter spot marker (moves with slider)
  const spotMat = pmat([1.0, 0.48, 0.08], 0.4, 0.5, 0.3);
  const spotGeo = torusGeo(0.34, 0.018, 32, 8);
  const spot = addRenderable(spotGeo, spotMat, matTR(0, 0.012, 6.7), {});
  const ghostSpotMat = pmat([0.2, 0.8, 1.0], 0.35, 0.6, 0.25);
  const ghostSpot = addRenderable(spotGeo, ghostSpotMat, matTR(0.85, 0.012, 7.75), {});

  /* ----- arena dressing ----- */
  const adColors: [number, number, number][] = [
    [0.95, 0.42, 0.05], [0.10, 0.35, 0.85], [0.05, 0.65, 0.62], [0.92, 0.92, 0.94], [0.75, 0.12, 0.45], [0.10, 0.55, 0.25],
  ];
  for (let i = 0; i < 6; i++) {
    const m = pmat(adColors[i], 0.42, 0.5, 0.25);
    courtBox(m, 2.42, 0.95, 0.08, -6.05 + i * 2.42, 0.475, -3.4);
  }
  courtBox(matWhiteLight, 14.6, 0.06, 0.1, 0, 1.0, -3.4);
  const standMats = [pmat([0.09, 0.11, 0.17], 0.9, 0, 0.5), pmat([0.12, 0.15, 0.22], 0.9, 0, 0.5), pmat([0.15, 0.18, 0.26], 0.9, 0, 0.5)];
  courtBox(standMats[0], 26, 1.1, 1.4, 0, 0.55, -5.4);
  courtBox(standMats[1], 28, 1.1, 1.4, 0, 1.65, -7.0);
  courtBox(standMats[2], 30, 1.3, 1.5, 0, 2.85, -8.7);
  courtBox(standMats[0], 1.2, 2.6, 22, -11.2, 1.3, 4);
  courtBox(standMats[0], 1.2, 2.6, 22, 11.2, 1.3, 4);
  // jumbotron
  courtBox(matMetal, 3.6, 1.7, 0.3, 0, 6.9, -4.6);
  courtBox(pmat([1.0, 0.46, 0.06], 0.3, 0.7, 0.2), 3.25, 1.35, 0.06, 0, 6.9, -4.42);
  courtBox(matMetal, 0.12, 1.6, 0.12, 0, 8.4, -4.6);
  // ceiling light rigs
  for (const z of [-1.5, 3.5, 8.5]) {
    const e = addRenderable(unitBox, matWhiteLight, matTR(0, 9.2, z, 0.5, 0, 0, 4.6, 0.1, 0.55), {});
    courtGroup.push(e);
    courtBox(matMetal, 4.8, 0.08, 0.08, 0, 9.45, z - 0.25);
  }

  /* ----- hoop ----- */
  addRenderable(boxGeo(1.83, 1.07, 0.045), glassMatInst, matTR(0, 3.435, -0.43), { cast: true, receive: true, blendOrder: 8 });
  // board border frame
  const bLine = (w: number, h: number, x: number, y: number, mat: any = matFrame) =>
    addRenderable(unitBox, mat, matTR(x, y, -0.40, 0, 0, 0, w, h, 0.02), { cast: true });
  bLine(1.83, 0.06, 0, 3.94); bLine(1.83, 0.06, 0, 2.93);
  bLine(0.06, 1.07, -0.885, 3.435); bLine(0.06, 1.07, 0.885, 3.435);
  // shooter square (orange) — bottom edge at rim height
  const sq = matRim;
  bLine(0.59, 0.045, 0, 3.50, sq); bLine(0.59, 0.045, 0, 3.06, sq);
  bLine(0.045, 0.49, -0.295, 3.28, sq); bLine(0.045, 0.49, 0.295, 3.28, sq);
  // rim + mount
  addRenderable(rimGeo, matRim, matTR(0, RIM_Y, 0), { cast: true });
  addRenderable(unitBox, matRim, matTR(0, RIM_Y - 0.03, -0.30, 0, 0, 0, 0.13, 0.09, 0.24), { cast: true });
  // support column + arm + brace
  addRenderable(unitBox, matMetal, matTR(0, 5.05, -1.55, 0, 0, 0, 0.2, 3.3, 0.2), { cast: true });
  addRenderable(unitBox, matMetal, matTR(0, 4.05, -1.0, 0, 0, 0, 0.16, 0.16, 1.15), { cast: true });
  addRenderable(unitBox, pmat([0.75, 0.25, 0.05], 0.6, 0.2, 0.4), matTR(0, 3.1, -1.52, 0, 0, 0, 0.36, 1.25, 0.3), { cast: true });
  {
    const b = new MeshBuilder();
    addSegment(b, [0, 3.55, -1.5], [0, 4.02, -0.52], 0.045);
    addRenderable(b.build(), matMetal, matTR(0, 0, 0), { cast: true });
  }
  // net (geometry local to rim centre; entity animated for sway)
  const netEntity = (() => {
    const b = new MeshBuilder();
    const N = 12;
    const ringPts = (r: number, y: number, off: number): V3[] =>
      Array.from({ length: N }, (_, i) => {
        const a = off + (i / N) * Math.PI * 2;
        return [r * Math.cos(a), y, r * Math.sin(a)] as V3;
      });
    const top = ringPts(0.205, -0.03, 0);
    const mid = ringPts(0.132, -0.21, Math.PI / N);
    const bot = ringPts(0.112, -0.41, 0);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N, k = (i - 1 + N) % N;
      addSegment(b, top[i], mid[i], 0.0058);
      addSegment(b, top[i], mid[k], 0.0058);
      addSegment(b, mid[i], bot[i], 0.0058);
      addSegment(b, mid[i], bot[j], 0.0058);
    }
    return addRenderable(b.build(), matNet, matTR(0, RIM_Y, 0), { cast: true });
  })();
  let netSway = 0; // impulse-decayed oscillation amplitude

  /* ----- ball ----- */
  const ballRoot = bareEntity();
  const ico = new F.IcoSphere(3);
  const ballGeo: GeoData = {
    positions: new Float32Array(ico.vertices),
    tangents: new Int16Array(ico.tangents),
    indices: new Uint16Array(ico.triangles),
    center: [0, 0, 0], half: [1, 1, 1],
  };
  addRenderable(ballGeo, matBall, matTR(0, 0, 0, 0, 0, 0, BALL_R), { cast: true, parent: ballRoot });
  for (const rot of [[0, 0, 0], [Math.PI / 2, 0, 0], [0, 0, Math.PI / 2]] as [number, number, number][]) {
    addRenderable(seamGeo, matSeam, matTR(0, 0, 0, rot[0], rot[1], rot[2], BALL_R * 1.005), { parent: ballRoot });
  }
  const ballSpinQ = quat.create();

  const ghostBallRoot = bareEntity();
  addRenderable(ballGeo, ghostMatInst, matTR(0, 0, 0, 0, 0, 0, BALL_R), { parent: ghostBallRoot, blendOrder: 6 });

  /* ----- trajectory line (nonlit, vertex colours) ----- */
  const TRAIL_N = 240;
  const trailPos = new Float32Array(TRAIL_N * 3);
  const trailCol = new Float32Array(TRAIL_N * 4);
  const trailVB = F.VertexBuffer.Builder()
    .vertexCount(TRAIL_N).bufferCount(2)
    .attribute(F.VertexAttribute.POSITION, 0, F.VertexBuffer$AttributeType.FLOAT3, 0, 0)
    .attribute(F.VertexAttribute.COLOR, 1, F.VertexBuffer$AttributeType.FLOAT4, 0, 0)
    .build(engine);
  const trailIB = F.IndexBuffer.Builder()
    .indexCount(TRAIL_N).bufferType(F.IndexBuffer$IndexType.USHORT).build(engine);
  trailIB.setBuffer(engine, new Uint16Array(Array.from({ length: TRAIL_N }, (_, i) => i)));
  const trailEntity = em.create();
  F.RenderableManager.Builder(1)
    .boundingBox({ center: [0, 2, 4], halfExtent: [12, 6, 12] })
    .material(0, nonlitMat)
    .geometry(0, F.RenderableManager$PrimitiveType.LINE_STRIP, trailVB, trailIB)
    .castShadows(false).receiveShadows(false)
    .build(engine, trailEntity);
  tm.create(trailEntity);
  setLocal(trailEntity, matTR(0, 0, 0));
  scene.addEntity(trailEntity);

  function pushTrailPositions() {
    trailVB.setBufferAt(engine, 0, trailPos);
    trailVB.setBufferAt(engine, 1, trailCol);
  }

  /* ----- player rig builder ----- */
  interface Rig {
    root: any; torso: any; chest: any; neck: any;
    shS: any; elS: any; wrS: any; shG: any; elG: any; wrG: any;
    hipS: any; kneeS: any; ankS: any; hipG: any; kneeG: any; ankG: any;
    skin: any; jersey: any; shorts: any; shoe: any; hair: any;
  }
  const SKIN_TONES: [number, number, number][] = [
    [0.98, 0.80, 0.66], [0.88, 0.66, 0.50], [0.72, 0.52, 0.38],
    [0.55, 0.38, 0.27], [0.42, 0.28, 0.19], [0.30, 0.19, 0.12],
  ];
  const JERSEYS: [number, number, number][] = [
    [0.10, 0.28, 0.75], [0.85, 0.20, 0.12], [0.15, 0.45, 0.28], [0.95, 0.55, 0.06],
    [0.45, 0.20, 0.65], [0.08, 0.08, 0.10], [0.92, 0.92, 0.94], [0.65, 0.12, 0.30],
  ];
  function hashStr(s: string): number { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return Math.abs(h); }

  function buildRig(ghost: boolean): Rig {
    const skin = ghost ? ghostMatInst : pmat(SKIN_TONES[0], 0.62, 0.15, 0.45);
    const jersey = ghost ? ghostMatInst : pmat(JERSEYS[0], 0.72, 0.25, 0.4);
    const shorts = ghost ? ghostMatInst : pmat([0.10, 0.11, 0.14], 0.75, 0.2, 0.4);
    const shoe = ghost ? ghostMatInst : pmat([0.94, 0.94, 0.96], 0.4, 0.6, 0.25);
    const hair = ghost ? ghostMatInst : pmat([0.08, 0.05, 0.04], 0.85, 0.1, 0.5);

    const root = bareEntity();
    const torso = bareEntity(root);
    const chest = bareEntity(torso);
    const neck = bareEntity(chest);
    const shS = bareEntity(chest), elS = bareEntity(shS), wrS = bareEntity(elS);
    const shG = bareEntity(chest), elG = bareEntity(shG), wrG = bareEntity(elG);
    const hipS = bareEntity(root), kneeS = bareEntity(hipS), ankS = bareEntity(kneeS);
    const hipG = bareEntity(root), kneeG = bareEntity(hipG), ankG = bareEntity(kneeG);

    const put = (e: any, geo: GeoData, mat: any, cast = !ghost) =>
      addRenderable(geo, mat, matTR(0, 0, 0), { cast, parent: e, blendOrder: ghost ? 5 : undefined });

    put(root, pelvisGeo, shorts);
    put(torso, torsoGeo, jersey);
    put(neck, headGeo, skin);
    put(neck, hairGeo, hair);
    put(shS, shoulderBallGeo, skin); put(shS, upperArmGeo, skin); put(shS, sleeveGeo, jersey);
    put(elS, elbowBallGeo, skin); put(elS, foreGeo, skin);
    put(wrS, handGeo, skin);
    put(shG, shoulderBallGeo, skin); put(shG, upperArmGeo, skin); put(shG, sleeveGeo, jersey);
    put(elG, elbowBallGeo, skin); put(elG, foreGeo, skin);
    put(wrG, handGeo, skin);
    put(hipS, thighGeo, skin); put(hipS, shortsLegGeo, shorts);
    put(kneeS, kneeBallGeo, skin); put(kneeS, shinGeo, skin);
    put(ankS, shoeGeo, shoe);
    put(hipG, thighGeo, skin); put(hipG, shortsLegGeo, shorts);
    put(kneeG, kneeBallGeo, skin); put(kneeG, shinGeo, skin);
    put(ankG, shoeGeo, shoe);

    return { root, torso, chest, neck, shS, elS, wrS, shG, elG, wrG, hipS, kneeS, ankS, hipG, kneeG, ankG, skin, jersey, shorts, shoe, hair };
  }

  const mainRig = buildRig(false);
  const ghostRig = buildRig(true);

  function applyJerseyColors(p: PlayerData) {
    const h = hashStr(p.id);
    const jc = JERSEYS[h % JERSEYS.length];
    const sc = SKIN_TONES[h % SKIN_TONES.length];
    try {
      mainRig.jersey.setColor3Parameter('baseColor', F.RgbType.sRGB, jc);
      mainRig.skin.setColor3Parameter('baseColor', F.RgbType.sRGB, sc);
      const shoeC: [number, number, number] = h % 3 === 0 ? [0.95, 0.45, 0.08] : [0.94, 0.94, 0.96];
      mainRig.shoe.setColor3Parameter('baseColor', F.RgbType.sRGB, shoeC);
    } catch { /* noop */ }
  }

  /* ----- GLB fade-material builder (defined below, hoisted function) ----- */
  function buildFadeGlb(rgba: [number, number, number, number], roughness: number): Uint8Array {
    const positions = new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0]);
    const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const indices = new Uint16Array([0, 1, 2]);
    const bin = new Uint8Array(36 + 36 + 6);
    bin.set(new Uint8Array(positions.buffer), 0);
    bin.set(new Uint8Array(normals.buffer), 36);
    bin.set(new Uint8Array(indices.buffer), 72);
    const json = {
      asset: { version: '2.0' },
      scene: 0, scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, name: 'fadeDummy' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
      materials: [{
        pbrMetallicRoughness: { baseColorFactor: rgba, metallicFactor: 0.0, roughnessFactor: roughness },
        alphaMode: 'BLEND', doubleSided: true,
      }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [-0.5, -0.5, 0], max: [0.5, 0.5, 0] },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 36 },
        { buffer: 0, byteOffset: 72, byteLength: 6 },
      ],
      buffers: [{ byteLength: bin.byteLength }],
    };
    const jsonStr = JSON.stringify(json);
    const jsonPad = (4 - (jsonStr.length % 4)) % 4;
    const binPad = (4 - (bin.byteLength % 4)) % 4;
    const total = 12 + 8 + jsonStr.length + jsonPad + 8 + bin.byteLength + binPad;
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546c67, true); // glTF
    dv.setUint32(4, 2, true);
    dv.setUint32(8, total, true);
    dv.setUint32(12, jsonStr.length + jsonPad, true);
    dv.setUint32(16, 0x4e4f534a, true); // JSON
    for (let i = 0; i < jsonStr.length; i++) out[20 + i] = jsonStr.charCodeAt(i);
    for (let i = 0; i < jsonPad; i++) out[20 + jsonStr.length + i] = 0x20;
    const binOff = 20 + jsonStr.length + jsonPad;
    dv.setUint32(binOff, bin.byteLength + binPad, true);
    dv.setUint32(binOff + 4, 0x004e4942, true); // BIN\0
    out.set(bin, binOff + 8);
    return out;
  }

  /* ---------------- simulation state ---------------- */
  const MOTION_START = 0.35;
  let cycleT = 0;
  let shotSeq = 0;
  let plan: LaunchPlan | null = null;
  let planForSeq = -1;
  let ghostPlan: LaunchPlan | null = null;
  let mainShot: ShotModel = buildShot(state.main);
  let ghostShot: ShotModel | null = null;
  let mainShotKey = shotKey(state.main);
  let ballMode: 'held' | 'flight' | 'return' = 'held';
  let ballPos = vec3.fromValues(0, 1, 5);
  let ballVel = vec3.create();
  let returnFrom = vec3.create();
  let resultDetermined = false;
  let madeShot = false;
  let touchedRim = false;
  let touchedBoard = false;
  let minRimDist = 9;
  let crossOffset: vec3 | null = null;
  let prevBallY = 0;
  let flightPoints: vec3[] = [];
  let netTimer = 0;

  function shotKey(p: PlayerData): string {
    return [p.id, p.dipDepth, p.setPointHeight, p.releaseTimingOffset, p.releaseSpeedSec, p.jumpHeightInches, p.forwardSwayInches, p.elbowFlareDeg, p.releaseAngleDeg, p.idealRangeFt, p.heightInches, p.handedness, p.motionType].join('|');
  }

  const shooterZ = () => state.distanceFt * FT;
  const GHOST_OFF: V3 = [0.85, 0, 1.05];

  function ensureShotModels() {
    const k = shotKey(state.main);
    if (k !== mainShotKey) {
      mainShotKey = k;
      mainShot = buildShot(state.main);
      applyJerseyColors(state.main);
      plan = null; // force replan next cycle / immediately if held
      if (ballMode === 'held' || cycleT < MOTION_START + mainShot.rel) {
        makePlan(shotSeq);
        updatePreviewTrail();
      }
    }
    if (state.ghostOn && state.ghost) {
      if (!ghostShot || ghostShot.p.id !== state.ghost.id || shotKey(state.ghost) !== (ghostShot as any)._k) {
        ghostShot = buildShot(state.ghost);
        (ghostShot as any)._k = shotKey(state.ghost);
        ghostPlan = null;
      }
    }
  }

  function gauss(rnd: () => number): number {
    let u = 0;
    while (u === 0) u = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  }

  function makePlan(seq: number) {
    const rnd = mulberry(seq * 2654435761 + 97);
    const pose = poseAt(mainShot, mainShot.rel);
    const base = vec3.fromValues(0, 0, shooterZ());
    const rp = rootPosFor(mainShot, mainShot.rel, 0, shooterZ(), pose);
    const from = handWorld(mainShot, mainShot.rel, rp, mainShot.scale);
    // nudge release point up/forward a touch (fingertips)
    from[1] += 0.045 * mainShot.scale;
    from[2] -= 0.02;

    const distFt = state.distanceFt;
    const diff = Math.abs(distFt - mainShot.p.idealRangeFt);
    const tierF = mainShot.p.tier === 'Draft Bust' ? 1.55 : mainShot.p.tier === 'Hall of Famer' ? 0.78 : mainShot.p.tier === 'All-Star' ? 0.92 : mainShot.p.tier === 'Cult Classic' ? 1.12 : 1.08;
    const sigLat = (0.034 + diff * 0.0042) * tierF * mainShot.scale;
    const sigLon = (0.041 + diff * 0.0050) * tierF * mainShot.scale;
    const target = vec3.fromValues(gauss(rnd) * sigLat, RIM_Y, shooterZ() * 0 + gauss(rnd) * sigLon * -1);
    target[2] = clamp(target[2], -0.30, 0.30);
    target[0] = clamp(target[0], -0.34, 0.34);
    plan = solveLaunch(from, target, mainShot.p.releaseAngleDeg);
    planForSeq = seq;
    void base;
  }

  function makeGhostPlan() {
    if (!ghostShot || !state.ghostOn) { ghostPlan = null; return; }
    const pose = poseAt(ghostShot, ghostShot.rel);
    const gz = shooterZ() + GHOST_OFF[2];
    const rp = rootPosFor(ghostShot, ghostShot.rel, GHOST_OFF[0], gz, pose);
    const from = handWorld(ghostShot, ghostShot.rel, rp, ghostShot.scale);
    from[1] += 0.045 * ghostShot.scale;
    from[2] -= 0.02;
    ghostPlan = solveLaunch(from, vec3.fromValues(0, RIM_Y, 0), ghostShot.p.releaseAngleDeg);
  }

  function updatePreviewTrail() {
    if (!plan) return;
    const tmp = vec3.create();
    let n = 0;
    for (let i = 0; i < TRAIL_N; i++) {
      const t = i * (1 / 60);
      planApexAt(plan, t, tmp);
      trailPos[n * 3] = tmp[0]; trailPos[n * 3 + 1] = tmp[1]; trailPos[n * 3 + 2] = tmp[2];
      const fade = Math.max(0.12, 0.55 - i * 0.004);
      trailCol[n * 4] = 1.0 * fade; trailCol[n * 4 + 1] = 0.46 * fade; trailCol[n * 4 + 2] = 0.10 * fade; trailCol[n * 4 + 3] = 1;
      n++;
      if (tmp[1] < 0.25 && t > 0.3) {
        // fill rest with final point (degenerate segment)
        for (; n < TRAIL_N; n++) {
          trailPos[n * 3] = tmp[0]; trailPos[n * 3 + 1] = tmp[1]; trailPos[n * 3 + 2] = tmp[2];
          trailCol[n * 4] = 0; trailCol[n * 4 + 1] = 0; trailCol[n * 4 + 2] = 0; trailCol[n * 4 + 3] = 1;
        }
        break;
      }
    }
    pushTrailPositions();
  }

  function startCycle() {
    shotSeq++;
    ballMode = 'held';
    resultDetermined = false;
    madeShot = false;
    touchedRim = false;
    touchedBoard = false;
    minRimDist = 9;
    crossOffset = null;
    flightPoints = [];
    makePlan(shotSeq);
    makeGhostPlan();
    updatePreviewTrail();
  }

  /* ---------------- per-frame pose application ---------------- */
  function applyRig(rig: Rig, shot: ShotModel, s: number, baseX: number, baseZ: number): { rootPos: vec3; pose: Pose } {
    const pose = poseAt(shot, s);
    const jm = jointMats(shot, pose);
    const rp = rootPosFor(shot, s, baseX, baseZ, pose);
    const rootM = matMul(
      mat4.fromTranslation(mat4.create(), [rp[0], rp[1], rp[2]]),
      mat4.fromScaling(mat4.create(), [shot.scale, shot.scale, shot.scale]),
    );
    setLocal(rig.root, rootM);
    setLocal(rig.torso, jm.torso);
    setLocal(rig.chest, jm.chest);
    setLocal(rig.neck, jm.neck);
    setLocal(rig.shS, jm.shS); setLocal(rig.elS, jm.elS); setLocal(rig.wrS, jm.wrS);
    setLocal(rig.shG, jm.shG); setLocal(rig.elG, jm.elG); setLocal(rig.wrG, jm.wrG);
    setLocal(rig.hipS, jm.hipS); setLocal(rig.kneeS, jm.kneeS); setLocal(rig.ankS, jm.ankS);
    setLocal(rig.hipG, jm.hipG); setLocal(rig.kneeG, jm.kneeG); setLocal(rig.ankG, jm.ankG);
    return { rootPos: rp, pose };
  }

  function heldBallLocal(shot: ShotModel, s: number, pose: Pose, rootPos: vec3): vec3 {
    // ball keyframed in root space, blending to the shooting hand between set & release
    let local = vec3.fromValues(pose.ballX, pose.ballY, pose.ballZ);
    if (s > shot.setT && s < shot.rel) {
      const u = sstep((s - shot.setT) / Math.max(0.01, shot.rel - shot.setT));
      const hw = handWorld(shot, s, rootPos, shot.scale);
      // convert hand world -> root local (undo root transform)
      const inv = mat4.invert(mat4.create(),
        matMul(mat4.fromTranslation(mat4.create(), [rootPos[0], rootPos[1], rootPos[2]]),
          mat4.fromScaling(mat4.create(), [shot.scale, shot.scale, shot.scale])));
      const hl = pointFromMat(inv as mat4, hw[0], hw[1], hw[2]);
      local = vec3.fromValues(lerp(local[0], hl[0], u), lerp(local[1], hl[1], u), lerp(local[2], hl[2], u));
    } else if (s >= shot.rel) {
      const hw = handWorld(shot, Math.min(s, shot.rel + 0.06), rootPos, shot.scale);
      const inv = mat4.invert(mat4.create(),
        matMul(mat4.fromTranslation(mat4.create(), [rootPos[0], rootPos[1], rootPos[2]]),
          mat4.fromScaling(mat4.create(), [shot.scale, shot.scale, shot.scale])));
      local = pointFromMat(inv as mat4, hw[0], hw[1], hw[2]);
    }
    const rootM = matMul(
      mat4.fromTranslation(mat4.create(), [rootPos[0], rootPos[1], rootPos[2]]),
      mat4.fromScaling(mat4.create(), [shot.scale, shot.scale, shot.scale]),
    );
    return pointFromMat(rootM, local[0], local[1], local[2]);
  }

  /* ---------------- ball physics ---------------- */
  function stepBall(dt: number) {
    const steps = clamp(Math.ceil(dt / 0.008), 1, 10);
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      prevBallY = ballPos[1];
      ballVel[1] -= GRAV * h;
      ballPos[0] += ballVel[0] * h;
      ballPos[1] += ballVel[1] * h;
      ballPos[2] += ballVel[2] * h;

      // backboard (front face)
      if (ballVel[2] < 0 && ballPos[2] - BALL_R < BOARD_FRONT_Z && ballPos[2] > BOARD_FRONT_Z - 0.12 &&
        Math.abs(ballPos[0]) < 0.915 && ballPos[1] > 2.90 && ballPos[1] < 3.97) {
        ballPos[2] = BOARD_FRONT_Z + BALL_R;
        ballVel[2] *= -0.52; ballVel[0] *= 0.94; ballVel[1] *= 0.94;
        touchedBoard = true;
      }

      // rim torus collision (closest point on rim circle)
      {
        const dx = ballPos[0], dz = ballPos[2];
        const dh = Math.hypot(dx, dz);
        if (dh > 1e-5 && Math.abs(ballPos[1] - RIM_Y) < 0.30) {
          const px = (dx / dh) * RIM_R, pz = (dz / dh) * RIM_R;
          const nx = ballPos[0] - px, ny = ballPos[1] - RIM_Y, nz = ballPos[2] - pz;
          const dist = Math.hypot(nx, ny, nz);
          const minD = BALL_R + RIM_TUBE;
          if (dist < minD && dist > 1e-6) {
            const ux = nx / dist, uy = ny / dist, uz = nz / dist;
            ballPos[0] = px + ux * minD; ballPos[1] = RIM_Y + uy * minD; ballPos[2] = pz + uz * minD;
            const vn = ballVel[0] * ux + ballVel[1] * uy + ballVel[2] * uz;
            if (vn < 0) {
              ballVel[0] -= 1.55 * vn * ux; ballVel[1] -= 1.55 * vn * uy; ballVel[2] -= 1.55 * vn * uz;
              ballVel[0] *= 0.88; ballVel[1] *= 0.88; ballVel[2] *= 0.88;
              touchedRim = true;
            }
          }
        }
      }

      // scoring: crossing rim plane downward inside the cylinder
      const dhC = Math.hypot(ballPos[0], ballPos[2]);
      if (!crossOffset && prevBallY > RIM_Y && ballPos[1] <= RIM_Y && ballVel[1] < 0) {
        crossOffset = vec3.fromValues(ballPos[0], 0, ballPos[2]);
      }
      if (!madeShot && prevBallY > RIM_Y && ballPos[1] <= RIM_Y && ballVel[1] < 0 && dhC < RIM_R + 0.02) {
        madeShot = true;
        netSway = 1; netTimer = 0;
        determineResult(true);
      }
      // net capture: guide through the strings
      if (madeShot && ballPos[1] < RIM_Y + 0.02 && ballPos[1] > RIM_Y - 0.48 && dhC < 0.20) {
        ballPos[0] *= 0.86; ballPos[2] *= 0.86;
        ballVel[0] *= 0.80; ballVel[2] *= 0.80;
        if (ballVel[1] < -1.7) ballVel[1] = -1.7;
      }

      // closest approach to rim centre (for miss classification)
      const dRim = Math.hypot(ballPos[0], ballPos[1] - RIM_Y, ballPos[2]);
      if (dRim < minRimDist) minRimDist = dRim;

      // miss determination once well below the rim, descending
      if (!resultDetermined && !madeShot && ballVel[1] < 0 && ballPos[1] < RIM_Y - 0.55 && prevBallY > RIM_Y - 0.55) {
        determineResult(false);
      }

      // floor
      if (ballPos[1] < BALL_R) {
        ballPos[1] = BALL_R;
        if (Math.abs(ballVel[1]) > 0.7) {
          ballVel[1] = -ballVel[1] * 0.62;
          ballVel[0] *= 0.84; ballVel[2] *= 0.84;
        } else {
          ballVel[1] = 0;
          const fr = Math.max(0, 1 - h * 2.2);
          ballVel[0] *= fr; ballVel[2] *= fr;
        }
      }
    }
    // spin (backspin around axis perpendicular to travel)
    const vh = Math.hypot(ballVel[0], ballVel[2]);
    if (vh > 0.05) {
      const axis = vec3.normalize(vec3.create(), vec3.fromValues(-ballVel[2] / vh, 0, ballVel[0] / vh));
      const q = quat.setAxisAngle(quat.create(), axis, (vh / BALL_R) * dt * 0.45);
      quat.multiply(ballSpinQ, ballSpinQ, q);
    }
  }

  function determineResult(isMake: boolean) {
    if (resultDetermined) return;
    resultDetermined = true;
    let text: string;
    if (isMake) {
      text = touchedBoard ? 'MAKE · BANK SHOT' : touchedRim ? 'MAKE · OFF THE IRON, IN' : 'MAKE · SWISH';
    } else if (!touchedRim && !touchedBoard && minRimDist > 0.42) {
      text = 'MISS · AIRBALL, WAY OFF';
    } else if (touchedBoard && !touchedRim) {
      text = 'MISS · OFF THE GLASS';
    } else if (crossOffset) {
      if (crossOffset[2] > 0.13) text = 'MISS · FRONT RIM (SHORT)';
      else if (crossOffset[2] < -0.13) text = 'MISS · BACK RIM (LONG)';
      else if (Math.abs(crossOffset[0]) > 0.13) text = crossOffset[0] > 0 ? 'MISS · OFF LEFT SIDE' : 'MISS · OFF RIGHT SIDE';
      else text = 'MISS · OFF THE IRON';
    } else {
      text = touchedRim ? 'MISS · OFF THE IRON' : 'MISS · OFF TARGET';
    }
    lastResultText = text;
    lastResultKind = isMake ? 'make' : 'miss';
    hooks.onResult(text, isMake ? 'make' : 'miss');
  }

  function phaseFor(s: number, shot: ShotModel): Phase {
    if (s < 0.05) return 'stance';
    if (s < shot.dipT) return 'dip';
    if (s < shot.rel) return 'rise';
    if (s < shot.rel + 0.14) return 'release';
    return 'follow';
  }

  /* ---------------- cameras ---------------- */
  const orbit = { yaw: 0.85, pitch: 0.32, dist: 8.5 };
  let dragging = false, lastX = 0, lastY = 0;
  canvas.addEventListener('pointerdown', (e) => {
    if (state.camera !== 'orbit') return;
    dragging = true; lastX = e.clientX; lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging || state.camera !== 'orbit') return;
    orbit.yaw -= (e.clientX - lastX) * 0.005;
    orbit.pitch = clamp(orbit.pitch + (e.clientY - lastY) * 0.005, -0.1, 1.35);
    lastX = e.clientX; lastY = e.clientY;
  });
  const endDrag = () => { dragging = false; };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('wheel', (e) => {
    if (state.camera !== 'orbit') return;
    e.preventDefault();
    orbit.dist = clamp(orbit.dist * Math.exp(e.deltaY * 0.0011), 2.6, 20);
  }, { passive: false });

  let currentFov = 40;
  function applyCamera() {
    const sz = shooterZ();
    const ghostShift = state.ghostOn ? 0.45 : 0;
    let eye: V3, target: V3, fov = 40;
    switch (state.camera) {
      case 'behind':
        eye = [(state.main.handedness === 'L' ? -0.9 : 0.9) + (state.ghostOn ? 0.42 : 0), 2.95, sz + 3.7];
        target = [0.1, 2.25, -0.5]; fov = 48;
        break;
      case 'rim':
        eye = [2.3, 3.7, -1.4]; // beside/above the glass, looking back at the shooter
        target = [0.15, 1.45, sz];
        fov = 55;
        break;
      case 'orbit': {
        const t: V3 = [0.3, 1.7, sz * 0.45 + ghostShift];
        eye = [
          t[0] + orbit.dist * Math.cos(orbit.pitch) * Math.sin(orbit.yaw),
          t[1] + orbit.dist * Math.sin(orbit.pitch),
          t[2] + orbit.dist * Math.cos(orbit.pitch) * Math.cos(orbit.yaw),
        ];
        target = t; fov = 46;
        break;
      }
      default: // side biomechanical
        eye = [3.4 + sz * 0.62, 2.15, sz * 0.5 + ghostShift];
        target = [0.0, 1.72, sz * 0.5 + ghostShift];
        fov = 40;
    }
    camera.lookAt(eye, target, [0, 1, 0]);
    if (Math.abs(fov - currentFov) > 0.01 || needsResize) {
      currentFov = fov;
      doResize(fov);
    }
  }

  /* ---------------- resize ---------------- */
  let needsResize = true;
  function doResize(fov = currentFov) {
    const w = canvas.clientWidth || canvas.parentElement?.clientWidth || 800;
    const hgt = canvas.clientHeight || canvas.parentElement?.clientHeight || 600;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.max(2, Math.round(w * dpr));
    const H = Math.max(2, Math.round(hgt * dpr));
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W; canvas.height = H;
    }
    view.setViewport([0, 0, W, H]);
    camera.setProjectionFov(fov, W / H, 0.08, 240, F.Camera$Fov.VERTICAL);
    needsResize = false;
  }
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { needsResize = true; }) : null;
  if (ro && canvas.parentElement) ro.observe(canvas.parentElement);
  window.addEventListener('resize', () => { needsResize = true; });

  /* ---------------- main loop ---------------- */
  let raf = 0;
  let lastT = performance.now();
  let disposed = false;
  let telAccum = 0;
  let lastResultText = '';
  let lastResultKind: Telemetry['resultKind'] = 'idle';

  // clamp initial camera viewport before first frame
  doResize(40);

  function frame(now: number) {
    if (disposed) return;
    raf = requestAnimationFrame(frame);
    const rawDt = clamp((now - lastT) / 1000, 0, 0.05);
    lastT = now;
    const dt = state.paused ? 0 : rawDt * state.speed;

    ensureShotModels();
    const sz = shooterZ();

    if (dt > 0) {
      cycleT += dt;
      const cycleDur = Math.max(mainShot.rel, ghostShot?.rel ?? 0) + 2.35 + MOTION_START;
      if (cycleT >= cycleDur) {
        cycleT -= cycleDur;
        startCycle();
      }
    }
    if (planForSeq !== shotSeq || !plan) {
      makePlan(shotSeq);
      updatePreviewTrail();
    }
    if (state.ghostOn && ghostShot && !ghostPlan) makeGhostPlan();

    const s = cycleT - MOTION_START;

    tm.openLocalTransformTransaction();

    // --- main player ---
    const { rootPos, pose } = applyRig(mainRig, mainShot, s, 0, sz);

    // --- ghost player ---
    let ghostS = s;
    if (state.ghostOn && ghostShot) {
      const gz = sz + GHOST_OFF[2];
      const g = applyRig(ghostRig, ghostShot, ghostS, GHOST_OFF[0], gz);
      // ghost ball
      if (ghostPlan && ghostS >= ghostShot.rel) {
        const ft = ghostS - ghostShot.rel;
        const p = planApexAt(ghostPlan, ft, vec3.create());
        if (p[1] > 0.05 && ft < 2.4) {
          setLocal(ghostBallRoot, matTR(p[0], p[1], p[2]));
        } else {
          setLocal(ghostBallRoot, matTR(0, -5, 0));
        }
      } else {
        const hp = heldBallLocal(ghostShot, ghostS, g.pose, g.rootPos);
        setLocal(ghostBallRoot, matTR(hp[0], hp[1], hp[2]));
      }
      void ghostS;
    } else {
      setLocal(ghostRig.root, matTR(0, -6, 0, 0, 0, 0, 0.001));
      setLocal(ghostBallRoot, matTR(0, -6, 0));
    }

    // --- main ball ---
    if (ballMode === 'held') {
      const hp = heldBallLocal(mainShot, s, pose, rootPos);
      ballPos = hp;
      if (s >= mainShot.rel && plan && !state.paused) {
        // launch from the solved plan (release point == FK hand point at rel)
        ballMode = 'flight';
        ballPos = vec3.clone(plan.from);
        ballVel = vec3.clone(plan.vel);
        quat.identity(ballSpinQ);
        flightPoints = [vec3.clone(ballPos)];
      } else if (s >= mainShot.rel && plan && state.paused) {
        ballPos = vec3.fromValues(plan.from[0], plan.from[1], plan.from[2]);
      }
    } else if (ballMode === 'flight') {
      if (dt > 0) stepBall(dt);
      flightPoints.push(vec3.clone(ballPos));
      if (flightPoints.length > 220) flightPoints.shift();
      // start returning the ball to the hands late in the cycle
      if (s > mainShot.rel + 1.55) {
        ballMode = 'return';
        returnFrom = vec3.clone(ballPos);
      }
    } else if (ballMode === 'return') {
      const hp = heldBallLocal(mainShot, s, pose, rootPos);
      const u = sstep((s - (mainShot.rel + 1.55)) / 0.55);
      ballPos = vec3.fromValues(
        lerp(returnFrom[0], hp[0], u),
        lerp(returnFrom[1], hp[1], u) + Math.sin(u * Math.PI) * 0.25,
        lerp(returnFrom[2], hp[2], u),
      );
      if (u >= 1) ballMode = 'held';
    }

    // ball transform with spin
    {
      const m = mat4.create();
      mat4.fromTranslation(m, [ballPos[0], ballPos[1], ballPos[2]]);
      const rot = mat4.fromQuat(mat4.create(), ballSpinQ);
      mat4.multiply(m, m, rot);
      setLocal(ballRoot, m);
    }

    // spot markers follow the shooter(s)
    setLocal(spot, matTR(0, 0.012, sz));
    if (state.ghostOn) setLocal(ghostSpot, matTR(GHOST_OFF[0], 0.012, sz + GHOST_OFF[2]));
    else setLocal(ghostSpot, matTR(0, -3, 0));

    // net sway animation
    netTimer += dt;
    if (netSway > 0.003) {
      const a = Math.sin(netTimer * 17) * 0.07 * netSway + Math.sin(netTimer * 9.3) * 0.03 * netSway;
      const stretch = 1 + Math.abs(Math.sin(netTimer * 13)) * 0.10 * netSway;
      setLocal(netEntity, matTR(0, RIM_Y, 0, a * 0.6, 0, a, 1, stretch, 1));
      netSway *= Math.pow(0.35, dt * 1.4);
    } else if (netSway !== 0) {
      netSway = 0;
      setLocal(netEntity, matTR(0, RIM_Y, 0));
    }

    // trajectory trail: preview arc before release, recorded flight after
    if (ballMode === 'flight' && flightPoints.length > 1) {
      const n = Math.min(flightPoints.length, TRAIL_N);
      for (let i = 0; i < TRAIL_N; i++) {
        const p = flightPoints[Math.min(i, n - 1)];
        trailPos[i * 3] = p[0]; trailPos[i * 3 + 1] = p[1]; trailPos[i * 3 + 2] = p[2];
        const age = (n - 1 - Math.min(i, n - 1)) / Math.max(1, n);
        const fade = 0.15 + 0.85 * (1 - age);
        trailCol[i * 4] = 1.0 * fade; trailCol[i * 4 + 1] = 0.52 * fade; trailCol[i * 4 + 2] = 0.12 * fade; trailCol[i * 4 + 3] = 1;
      }
      pushTrailPositions();
    }

    tm.commitLocalTransformTransaction();

    applyCamera();
    if (needsResize) doResize();

    // --- telemetry (throttled ~12 Hz, plus immediate result changes) ---
    telAccum += rawDt;
    const resText = resultDetermined ? lastResultText : '— in flight —';
    if (telAccum > 0.08) {
      telAccum = 0;
      hooks.onTelemetry({
        phase: phaseFor(s, mainShot),
        result: ballMode !== 'flight' && !resultDetermined ? (s < 0 ? '— warming up —' : '— shot live —') : resText,
        resultKind: resultDetermined ? lastResultKind : 'idle',
        entryAngleDeg: plan ? plan.entryAngleDeg : null,
        apexHeightM: plan ? plan.apexM : null,
        releaseProgress: clamp(s / mainShot.rel, 0, 1),
      });
    }

    if (renderer.beginFrame(swapChain)) {
      renderer.renderView(view);
      renderer.endFrame();
    }
    engine.execute();
  }
  raf = requestAnimationFrame(frame);


  // prime one plan so HUD numbers exist before first cycle
  startCycle();
  cycleT = 0;
  applyJerseyColors(state.main);
  loaded();

  return {
    restartShot() {
      cycleT = MOTION_START; // s = 0: motion starts now
      ballMode = 'held';
      startCycle();
      // startCycle bumped seq; keep cycleT at motion start
      cycleT = MOTION_START;
    },
    paramsChanged() {
      mainShotKey = ''; // force rebuild in ensureShotModels
      ghostShot = null;
      ensureShotModels();
      if (ballMode === 'held') {
        makePlan(shotSeq);
        updatePreviewTrail();
      }
      makeGhostPlan();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      if (ro) ro.disconnect();
    },
  };
}

/**
 * Pure shot-math surface (pose keyframes, FK, jump profile, launch solver).
 * Exported so tooling such as the demo-video generator (video/gen_pose_data.mjs)
 * animates from exactly the same biomechanics as the live scene.
 */
export const shotMath = {
  buildShot, poseAt, jumpYAt, handWorld, rootPosFor, jointMats,
  solveLaunch, planApexAt, solveArm, shoulderYZ, legVert, hipsWorldY,
};

export function filamentAssetUrls(): string[] {
  return [PLASTIC_URL, NONLIT_URL, IBL_URL];
}

export { PLASTIC_URL, NONLIT_URL, IBL_URL };


