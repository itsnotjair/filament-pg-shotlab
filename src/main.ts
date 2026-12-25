import './style.css';
import playersData from './data/pointGuards.json';
import { createShotLab, filamentAssetUrls, type LabState, type Phase, type ShotLabController } from './scene';
import { formatHeight, TIER_COLORS, type PlayerData } from './types';

const PLAYERS = playersData as PlayerData[];
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const byId = (id: string) => PLAYERS.find((p) => p.id === id) ?? PLAYERS[0];

/* ---------------- state ---------------- */
let basePlayer: PlayerData = byId('stephen-curry');
let ghostPlayer: PlayerData = byId('markelle-fultz-post');
let overrides: Partial<PlayerData> = {};
let overrideOn = false;

function effectivePlayer(): PlayerData {
  return overrideOn ? { ...basePlayer, ...overrides } : basePlayer;
}

const state: LabState = {
  main: basePlayer,
  ghost: null,
  ghostOn: false,
  distanceFt: clampNum(basePlayer.idealRangeFt, 10, 35),
  speed: 0.5,
  camera: 'side',
  paused: false,
};

function clampNum(v: number, a: number, b: number) { return Math.max(a, Math.min(b, v)); }

let controller: ShotLabController | null = null;

/* ---------------- roster ---------------- */
const rosterList = $('#rosterList');
const rosterCount = $('#rosterCount');
const searchInput = $<HTMLInputElement>('#searchInput');
const motionSelect = $<HTMLSelectElement>('#motionSelect');
const eraSelect = $<HTMLSelectElement>('#eraSelect');
let tierFilter = 'All';

function filteredPlayers(): PlayerData[] {
  const q = searchInput.value.trim().toLowerCase();
  return PLAYERS.filter((p) =>
    (tierFilter === 'All' || p.tier === tierFilter) &&
    (motionSelect.value === 'All' || p.motionType === motionSelect.value) &&
    (eraSelect.value === 'All' || p.era === eraSelect.value) &&
    (!q || p.name.toLowerCase().includes(q) || p.id.includes(q) || p.motionType.toLowerCase().includes(q)),
  );
}

function renderRoster() {
  const list = filteredPlayers();
  rosterCount.textContent = `${list.length} of ${PLAYERS.length} guards`;
  if (list.length === 0) {
    rosterList.innerHTML = '<div class="empty-roster">No guards match those filters.<br/>Try clearing the search.</div>';
    return;
  }
  rosterList.innerHTML = list.map((p) => `
    <button type="button" role="option" aria-selected="${p.id === basePlayer.id}" data-id="${p.id}"
      class="player-item ${p.id === basePlayer.id ? 'selected' : ''}">
      <span class="p-name"><span class="t-dot" style="background:${TIER_COLORS[p.tier]};box-shadow:0 0 8px ${TIER_COLORS[p.tier]}"></span>${escapeHtml(p.name)}</span>
      <span class="p-meta">
        <span><b>${formatHeight(p.heightInches)}</b> · ${p.era}</span>
        <span>${p.motionType}</span>
        <span>${p.handedness === 'L' ? 'Lefty' : 'Righty'}</span>
        <span class="p-angle">${p.releaseAngleDeg}° arc</span>
      </span>
    </button>`).join('');
  rosterList.querySelectorAll<HTMLButtonElement>('.player-item').forEach((btn) => {
    btn.addEventListener('click', () => selectPlayer(btn.dataset.id!, { restart: true, scroll: false }));
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

$('#tierPills').addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tier]');
  if (!btn) return;
  document.querySelectorAll('#tierPills .pill').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  tierFilter = btn.dataset.tier!;
  renderRoster();
});
searchInput.addEventListener('input', renderRoster);
motionSelect.addEventListener('change', renderRoster);
eraSelect.addEventListener('change', renderRoster);

$('#randomBtn').addEventListener('click', () => {
  const pool = filteredPlayers().filter((p) => p.id !== basePlayer.id);
  const src = pool.length ? pool : PLAYERS;
  const pick = src[Math.floor(Math.random() * src.length)];
  selectPlayer(pick.id, { restart: true, scroll: true });
});

/* ---------------- scouting report / header ---------------- */
const playerNameEl = $('#playerName');
const playerMetaEl = $('#playerMeta');
const tierBadge = $('#tierBadge');
const paramGrid = $('#paramGrid');
const scoutNoteEl = $('#scoutNote');

const fmtSigned = (v: number, unit = 's') => `${v > 0 ? '+' : ''}${v.toFixed(2)}${unit}`;

function renderScout() {
  const p = effectivePlayer();
  playerNameEl.textContent = p.name;
  playerMetaEl.textContent = `${formatHeight(p.heightInches)} · ${p.handedness === 'L' ? 'Left hand' : 'Right hand'} · ${p.motionType} · ${p.era}`;
  tierBadge.textContent = p.tier;
  tierBadge.style.background = TIER_COLORS[p.tier];
  const cells: [string, string][] = [
    ['Height', formatHeight(p.heightInches)],
    ['Dip depth', `${Math.round(p.dipDepth * 100)}%`],
    ['Set point', p.setPointHeight],
    ['Release timing', fmtSigned(p.releaseTimingOffset)],
    ['Release speed', `${p.releaseSpeedSec.toFixed(2)}s`],
    ['Jump height', `${p.jumpHeightInches} in`],
    ['Forward sway', `${p.forwardSwayInches} in`],
    ['Elbow flare', `${p.elbowFlareDeg}°`],
    ['Launch angle', `${p.releaseAngleDeg}°`],
    ['Ideal range', `${p.idealRangeFt} ft`],
  ];
  paramGrid.innerHTML = cells.map(([l, v]) => `<div class="p-cell"><span class="p-label">${l}</span><span class="p-value">${escapeHtml(v)}</span></div>`).join('');
  scoutNoteEl.textContent = p.scoutingNote;
  $('#telRelease').textContent = `${p.releaseSpeedSec.toFixed(2)}s`;
  renderCompare();
}

/* ---------------- compare ghost ---------------- */
const ghostToggle = $<HTMLInputElement>('#ghostToggle');
const ghostSelect = $<HTMLSelectElement>('#ghostSelect');
{
  const groups = new Map<string, PlayerData[]>();
  for (const p of PLAYERS) {
    if (!groups.has(p.tier)) groups.set(p.tier, []);
    groups.get(p.tier)!.push(p);
  }
  for (const [tier, ps] of groups) {
    const og = document.createElement('optgroup');
    og.label = tier;
    for (const p of ps) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.name;
      og.appendChild(o);
    }
    ghostSelect.appendChild(og);
  }
  ghostSelect.value = ghostPlayer.id;
}

function renderCompare() {
  const wrap = $('#compareWrap');
  wrap.hidden = !state.ghostOn;
  if (!state.ghostOn || !state.ghost) return;
  const m = effectivePlayer(), g = state.ghost;
  $('#ghostName').textContent = `— ${g.name}`;
  $('#cmpMain').textContent = m.name.split(' ')[0];
  $('#cmpGhost').textContent = g.name.split(' ')[0];
  const rows: [string, string, string, 'main' | 'ghost' | null][] = [
    ['Release speed', `${m.releaseSpeedSec.toFixed(2)}s`, `${g.releaseSpeedSec.toFixed(2)}s`, m.releaseSpeedSec < g.releaseSpeedSec ? 'main' : g.releaseSpeedSec < m.releaseSpeedSec ? 'ghost' : null],
    ['Launch angle', `${m.releaseAngleDeg}°`, `${g.releaseAngleDeg}°`, Math.abs(m.releaseAngleDeg - 52) < Math.abs(g.releaseAngleDeg - 52) ? 'main' : 'ghost'],
    ['Jump', `${m.jumpHeightInches} in`, `${g.jumpHeightInches} in`, m.jumpHeightInches > g.jumpHeightInches ? 'main' : 'ghost'],
    ['Dip depth', `${Math.round(m.dipDepth * 100)}%`, `${Math.round(g.dipDepth * 100)}%`, null],
    ['Set point', m.setPointHeight, g.setPointHeight, null],
    ['Timing vs apex', fmtSigned(m.releaseTimingOffset), fmtSigned(g.releaseTimingOffset), null],
    ['Ideal range', `${m.idealRangeFt} ft`, `${g.idealRangeFt} ft`, m.idealRangeFt > g.idealRangeFt ? 'main' : 'ghost'],
  ];
  $('#compareBody').innerHTML = rows.map(([l, mv, gv, better]) =>
    `<tr><td>${l}</td><td class="${better === 'main' ? 'better' : ''}">${escapeHtml(mv)}</td><td class="${better === 'ghost' ? 'better' : ''}">${escapeHtml(gv)}</td></tr>`).join('');
}

ghostToggle.addEventListener('change', () => {
  state.ghostOn = ghostToggle.checked;
  state.ghost = state.ghostOn ? ghostPlayer : null;
  renderCompare();
  controller?.paramsChanged();
});
ghostSelect.addEventListener('change', () => {
  ghostPlayer = byId(ghostSelect.value);
  if (state.ghostOn) state.ghost = ghostPlayer;
  renderCompare();
  controller?.paramsChanged();
});

/* ---------------- manual override ---------------- */
const overrideToggle = $<HTMLInputElement>('#overrideToggle');
const overridePanel = $('#overridePanel');
const overrideReset = $<HTMLButtonElement>('#overrideReset');
const ovFields = Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.ov-field'));

function ovFormat(key: string, v: number | string): string {
  switch (key) {
    case 'dipDepth': return `${Math.round(Number(v) * 100)}%`;
    case 'releaseTimingOffset': return fmtSigned(Number(v));
    case 'releaseSpeedSec': return `${Number(v).toFixed(2)}s`;
    case 'jumpHeightInches': return `${v} in`;
    case 'forwardSwayInches': return `${v} in`;
    case 'elbowFlareDeg': return `${v}°`;
    case 'releaseAngleDeg': return `${v}°`;
    default: return String(v);
  }
}

function syncOverrideInputs() {
  const p = effectivePlayer();
  for (const f of ovFields) {
    const key = f.dataset.key!;
    (f as HTMLInputElement).value = String((p as any)[key]);
    const out = document.querySelector(`#ov-${key}-out`);
    if (out) out.textContent = ovFormat(key, (p as any)[key]);
  }
}

ovFields.forEach((f) => {
  f.addEventListener('input', () => {
    const key = f.dataset.key!;
    const val = (f as HTMLSelectElement).value;
    (overrides as any)[key] = f.type === 'range' ? parseFloat(val) : val;
    const out = document.querySelector(`#ov-${key}-out`);
    if (out) out.textContent = ovFormat(key, val);
    if (overrideOn) {
      state.main = effectivePlayer();
      renderScout();
      controller?.paramsChanged();
    }
  });
});

overrideToggle.addEventListener('change', () => {
  overrideOn = overrideToggle.checked;
  overridePanel.hidden = !overrideOn;
  overrideReset.hidden = !overrideOn;
  if (overrideOn) syncOverrideInputs();
  state.main = effectivePlayer();
  renderScout();
  controller?.paramsChanged();
});

overrideReset.addEventListener('click', () => {
  overrides = {};
  state.main = effectivePlayer();
  syncOverrideInputs();
  renderScout();
  controller?.paramsChanged();
});

/* ---------------- transport / controls ---------------- */
const distSlider = $<HTMLInputElement>('#distSlider');
const distVal = $('#distVal');
distSlider.value = String(state.distanceFt);
distVal.textContent = `${state.distanceFt} ft`;
distSlider.addEventListener('input', () => {
  state.distanceFt = parseFloat(distSlider.value);
  distVal.textContent = `${state.distanceFt} ft`;
  controller?.paramsChanged();
});

$('#speedSeg').addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-speed]');
  if (!btn) return;
  document.querySelectorAll('#speedSeg button').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  state.speed = parseFloat(btn.dataset.speed!);
});

const canvas = $<HTMLCanvasElement>('#glCanvas');
const orbitHint = $('#orbitHint');
$('#camSeg').addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-cam]');
  if (!btn) return;
  document.querySelectorAll('#camSeg button').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  state.camera = btn.dataset.cam as LabState['camera'];
  canvas.classList.toggle('orbiting', state.camera === 'orbit');
  orbitHint.hidden = state.camera !== 'orbit';
});

const pauseBtn = $<HTMLButtonElement>('#pauseBtn');
pauseBtn.addEventListener('click', () => {
  state.paused = !state.paused;
  pauseBtn.textContent = state.paused ? 'Play' : 'Pause';
});
$('#shootBtn').addEventListener('click', () => {
  state.paused = false;
  pauseBtn.textContent = 'Pause';
  setResultChip('— shot live —', 'idle');
  controller?.restartShot();
});

/* ---------------- telemetry DOM ---------------- */
const PHASE_ORDER: Phase[] = ['stance', 'dip', 'rise', 'release', 'follow'];
const telResult = $('#telResult');
const telEntry = $('#telEntry');
const telApex = $('#telApex');
const telRelBar = $('#telRelBar');
const phaseEls = Array.from(document.querySelectorAll<HTMLElement>('#phaseSteps li'));

function setResultChip(text: string, kind: 'idle' | 'make' | 'miss') {
  telResult.textContent = text;
  telResult.className = `tel-result ${kind}`;
}

let bannerTimer = 0;
function showBanner(text: string, kind: 'make' | 'miss') {
  const b = $('#resultBanner');
  b.textContent = text;
  b.className = kind + ' show';
  b.hidden = false;
  window.clearTimeout(bannerTimer);
  bannerTimer = window.setTimeout(() => { b.classList.remove('show'); }, 2300);
}

/* ---------------- player selection ---------------- */
function selectPlayer(id: string, opts: { restart?: boolean; scroll?: boolean } = {}) {
  basePlayer = byId(id);
  overrides = {};
  state.main = effectivePlayer();
  // move the shooter to this guard's sweet spot
  const ideal = clampNum(basePlayer.idealRangeFt, 10, 35);
  state.distanceFt = ideal;
  distSlider.value = String(ideal);
  distVal.textContent = `${ideal} ft`;
  renderRoster();
  renderScout();
  if (overrideOn) syncOverrideInputs();
  setResultChip('— shot live —', 'idle');
  telEntry.textContent = '—';
  telApex.textContent = '—';
  if (opts.scroll) {
    document.querySelector(`.player-item[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  if (controller) {
    controller.paramsChanged();
    if (opts.restart) controller.restartShot();
  }
}

/* ---------------- boot Filament ---------------- */
const bootEl = document.querySelector('#boot');
const loadingOverlay = $('#loadingOverlay');
const errorOverlay = $('#errorOverlay');

function showError(msg: string) {
  if (bootEl) bootEl.remove();
  loadingOverlay.hidden = true;
  errorOverlay.hidden = false;
  $('#errorMsg').textContent = msg;
}

const slowTimer = window.setTimeout(() => {
  const m = document.querySelector('#loadMsg');
  if (m && !loadingOverlay.classList.contains('done')) {
    m.textContent = 'Still loading — the WASM runtime and PBR assets are downloading…';
  }
}, 9000);

function boot() {
  const F: any = (globalThis as any).Filament;
  if (!F || typeof F.init !== 'function') {
    showError('The Filament loader (filament.js) did not initialize. It is served from node_modules/filament by the Vite config — run `npm install` and reload.');
    return;
  }
  try {
    F.init(filamentAssetUrls(), () => {
      window.clearTimeout(slowTimer);
      try {
        controller = createShotLab(canvas, state, {
          onTelemetry(t) {
            const idx = PHASE_ORDER.indexOf(t.phase);
            phaseEls.forEach((li, i) => {
              li.classList.toggle('active', i === idx);
              li.classList.toggle('done', i < idx);
            });
            setResultChip(t.result, t.resultKind);
            telEntry.textContent = t.entryAngleDeg !== null ? `${t.entryAngleDeg.toFixed(1)}°` : '—';
            telApex.textContent = t.apexHeightM !== null ? `${(t.apexHeightM * 3.28084).toFixed(1)} ft` : '—';
            telRelBar.style.width = `${Math.round(t.releaseProgress * 100)}%`;
          },
          onResult(text, kind) {
            setResultChip(text, kind);
            showBanner(text, kind);
          },
        }, () => {
          loadingOverlay.classList.add('done');
          window.setTimeout(() => { loadingOverlay.hidden = true; }, 500);
          if (bootEl) bootEl.remove();
        });
      } catch (err) {
        console.error(err);
        showError(`Filament scene failed to start: ${(err as Error)?.message ?? err}`);
      }
    });
  } catch (err) {
    showError(`Filament.init failed: ${(err as Error)?.message ?? err}`);
  }
}

/* ---------------- init UI + boot ---------------- */
renderRoster();
renderScout();
syncOverrideInputs();
window.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement !== searchInput) {
    e.preventDefault();
    searchInput.focus();
  }
});
if (document.readyState === 'complete' || document.readyState === 'interactive') {
  boot();
} else {
  window.addEventListener('DOMContentLoaded', boot);
}
