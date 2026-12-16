// ============================================================================
// VEPA4 — Field System (v8.2.0, Set E.1 "Matter & Medium")
//
// The dish is more than a box: a coarse 3D field grid (12³–24³ cells) holds
// named vector fields (WIND, EM), scalar fields (THERMAL, INFO), an
// impassable-wall flag grid, deterministic gravity wells, and paired portals.
//
//   Fields   — coarse grids advanced every tick: scalar diffusion + decay,
//              gentle vector circulation, and generalized advection (vector
//              fields carry scalar fields). Particles feel gradient forces.
//   Walls    — IMPASSABLE cell flags (presets: none / border / ring / cross);
//              velocity-only reflect response, gated by the COLL law.
//   Wells    — deterministic radial attractors (gravity-well regions).
//   Portals  — paired cells that teleport matter across the dish.
//
// Unified write API: writeField(system, name, x, y, z, delta) — the single
// entry point for laws, groups (Set F constructions) and player tools.
//
// The system is a module singleton like the spatial grid: ensureFields() on
// every solve, rebuilt only when its structural config (world size, grid dim,
// wall/well/portal layout) changes. All placement is deterministic — no PRNG.
// ============================================================================

const SCALARS = ['THERMAL', 'INFO', 'EXOTIC', 'CURVATURE'];
const VECTORS = ['WIND', 'EM'];

let _system = null;
let _fingerprint = '';

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function idx(dim, x, y, z) {
  return (z * dim + y) * dim + x;
}

/**
 * Grid resolution: user-set FIELD_GRID_DIM (12–24) wins; 0 = auto-scaled to
 * world size (clamped 12–24) so cell volume stays roughly constant.
 */
export function gridDimFor(worldSize, params = {}) {
  const set = Number(params.FIELD_GRID_DIM) || 0;
  if (set > 0) return clamp(Math.round(set), 12, 24);
  return clamp(Math.round(worldSize / 125), 12, 24);
}

/** True when any field feature is switched on via world params. */
export function fieldsEnabled(params = {}) {
  return (Number.isFinite(params.FIELD_WIND) && params.FIELD_WIND > 0)
    || (Number.isFinite(params.FIELD_THERMAL) && params.FIELD_THERMAL > 0)
    || (Number.isFinite(params.FIELD_EM) && params.FIELD_EM > 0)
    || (Number.isFinite(params.FIELD_INFO) && params.FIELD_INFO > 0)
    || (Math.round(params.PORTAL_COUNT || 0) > 0)
    || (Math.round(params.WALLS_PRESET || 0) > 0)
    || (Number.isFinite(params.WELL_STRENGTH) && params.WELL_STRENGTH > 0 && Math.round(params.WELL_COUNT || 0) > 0);
}

/** Build a fresh field system (grids, walls, wells, portals) for a world. */
export function createFieldSystem(worldSize, dim, params = {}) {
  const cell = worldSize / dim;
  const cells = dim * dim * dim;
  const system = {
    worldSize,
    dim,
    cell,
    cells,
    scalars: {
      THERMAL: new Float32Array(cells),
      INFO: new Float32Array(cells),
      EXOTIC: new Float32Array(cells), // Set L.1 — exotic zone kind (1-4) or 0
      CURVATURE: new Float32Array(cells), // Set M.1 — mass-warped spacetime curvature
    },
    vectors: {
      WIND: new Float32Array(cells * 3),
      EM: new Float32Array(cells * 3),
    },
    walls: new Uint8Array(cells),
    hasWalls: false,
    wells: [],
    portals: [],
    scratch: new Float32Array(cells),
    acc: new Float32Array(cells),
  };

  const wallsPreset = Math.round(params.WALLS_PRESET || 0);
  const wallThickness = Math.max(1, Math.round(params.WALL_THICKNESS || 2));
  if (wallsPreset > 0) {
    buildWalls(system.walls, dim, wallsPreset, wallThickness);
    system.hasWalls = true;
  }
  system.wells = buildWells(worldSize, Math.max(0, Math.round(params.WELL_COUNT || 0)));
  system.portals = buildPortals(dim, Math.max(0, Math.round(params.PORTAL_COUNT || 0)));
  return system;
}

function buildWalls(walls, dim, preset, t) {
  const mid = dim >> 1;
  for (let z = 0; z < dim; z++) {
    for (let y = 0; y < dim; y++) {
      for (let x = 0; x < dim; x++) {
        let wall = false;
        if (preset === 1) {
          // Border: outer shell on all six faces.
          wall = x < t || x >= dim - t || y < t || y >= dim - t || z < t || z >= dim - t;
        } else if (preset === 2) {
          // Ring: a square band around the centre column, mid-height.
          const d = Math.max(Math.abs(x - mid), Math.abs(y - mid));
          wall = d >= dim / 2 - t && d < dim / 2 && z >= dim / 2 - t && z < dim / 2 + t;
        } else if (preset === 3) {
          // Cross: two perpendicular slabs through the centre.
          wall = Math.abs(x - mid) < t || Math.abs(y - mid) < t;
        }
        if (wall) walls[idx(dim, x, y, z)] = 1;
      }
    }
  }
}

function buildWells(worldSize, count) {
  const wells = [];
  if (count <= 0) return wells;
  const c = worldSize / 2;
  const radius = worldSize * 0.28;
  for (let k = 0; k < count; k++) {
    const ang = (k / count) * Math.PI * 2 + 0.7;
    wells.push({
      x: c + Math.cos(ang) * radius,
      y: c + Math.sin(ang) * radius,
      z: c,
      r: worldSize * 0.25,
    });
  }
  return wells;
}

function buildPortals(dim, count) {
  const portals = [];
  for (let k = 0; k < count; k++) {
    const y = 2 + ((k * 7) % (dim - 4));
    const z = 2 + ((k * 11) % (dim - 4));
    const a = idx(dim, 1, y, z);
    const b = idx(dim, dim - 2, dim - 1 - y, dim - 1 - z);
    portals.push({ a, b });
  }
  return portals;
}

/**
 * Get (or rebuild) the singleton field system for the current world config.
 * Structural params (world size, dim, wall/well/portal layout) trigger a
 * rebuild; field strengths/diffusion are read live and never rebuild.
 */
export function ensureFields(worldSize, params = {}) {
  const dim = gridDimFor(worldSize, params);
  const fp = `${worldSize}|${dim}|${Math.round(params.WALLS_PRESET || 0)}|`
    + `${Math.round(params.WALL_THICKNESS || 2)}|${Math.round(params.WELL_COUNT || 0)}|`
    + `${Math.round(params.PORTAL_COUNT || 0)}`;
  if (_system && _fingerprint === fp) return _system;
  _system = createFieldSystem(worldSize, dim, params);
  _fingerprint = fp;
  return _system;
}

export function getFields() {
  return _system;
}

export function resetFields() {
  _system = null;
  _fingerprint = '';
}

/**
 * Swap the module-level field singleton with a caller-owned slot
 * ({ system, fp }) for per-shard field persistence in Chaos Multiplex.
 */
export function swapFieldCache(slot) {
  const prev = { system: _system, fp: _fingerprint };
  _system = slot ? slot.system : null;
  _fingerprint = slot ? slot.fp : '';
  return prev;
}

/** Commit the active field state back into a slot and restore the caller's previous state. */
export function commitFieldCache(slot, prev) {
  if (slot) {
    slot.system = _system;
    slot.fp = _fingerprint;
  }
  _system = prev ? prev.system : null;
  _fingerprint = prev ? prev.fp : '';
}

// ── Cell helpers ─────────────────────────────────────────────────────────────

function cellOf(system, px, py, pz) {
  const { cell, dim } = system;
  return {
    x: clamp(Math.floor(px / cell), 0, dim - 1),
    y: clamp(Math.floor(py / cell), 0, dim - 1),
    z: clamp(Math.floor(pz / cell), 0, dim - 1),
  };
}

function cellCenter(system, i) {
  const { dim, cell } = system;
  const x = i % dim;
  const y = Math.floor(i / dim) % dim;
  const z = Math.floor(i / (dim * dim));
  return { x: (x + 0.5) * cell, y: (y + 0.5) * cell, z: (z + 0.5) * cell };
}

// ── Unified write API ────────────────────────────────────────────────────────

/**
 * Add a delta to a field at a world position. The single write entry point for
 * laws, group constructions (Set F) and player tools. Vector fields accept a
 * [dx, dy, dz] delta; scalar fields a number.
 */
export function writeField(system, name, px, py, pz, delta) {
  if (!system) return;
  const dim = system.dim;
  const invCell = 1 / system.cell;
  const cx = clamp(Math.floor(px * invCell), 0, dim - 1);
  const cy = clamp(Math.floor(py * invCell), 0, dim - 1);
  const cz = clamp(Math.floor(pz * invCell), 0, dim - 1);
  const i = (cz * dim + cy) * dim + cx;
  if (name === 'WIND' || name === 'EM') {
    const base = i * 3;
    const v = system.vectors[name];
    if (Array.isArray(delta)) {
      v[base] += delta[0];
      v[base + 1] += delta[1];
      v[base + 2] += delta[2];
    } else {
      v[base] += delta;
    }
  } else if (name === 'THERMAL' || name === 'INFO' || name === 'EXOTIC' || name === 'CURVATURE') {
    system.scalars[name][i] += delta;
  }
}

/**
 * Set the impassable-wall flag at a world position (Set I barriers). Walls are
 * physically impassable only while the COLL law is on (the hard-matter toggle),
 * like the preset walls — this is the same wall grid, just written at runtime.
 */
export function writeWall(system, px, py, pz, on = true) {
  if (!system) return;
  const dim = system.dim;
  const invCell = 1 / system.cell;
  const cx = clamp(Math.floor(px * invCell), 0, dim - 1);
  const cy = clamp(Math.floor(py * invCell), 0, dim - 1);
  const cz = clamp(Math.floor(pz * invCell), 0, dim - 1);
  system.walls[(cz * dim + cy) * dim + cx] = on ? 1 : 0;
  if (on) system.hasWalls = true;
}

// ── Sampling (trilinear) ─────────────────────────────────────────────────────

function sampleScalarArr(s, dim, fx, fy, fz) {
  const maxIdx = dim - 2;
  const x0 = clamp(Math.floor(fx), 0, maxIdx);
  const y0 = clamp(Math.floor(fy), 0, maxIdx);
  const z0 = clamp(Math.floor(fz), 0, maxIdx);
  const tx = clamp(fx - x0, 0, 1);
  const ty = clamp(fy - y0, 0, 1);
  const tz = clamp(fz - z0, 0, 1);
  const wx0 = 1 - tx, wy0 = 1 - ty, wz0 = 1 - tz;
  const dim2 = dim * dim;
  const base00 = (z0 * dim + y0) * dim + x0;
  const c00 = s[base00] * wx0 + s[base00 + 1] * tx;
  const c10 = s[base00 + dim] * wx0 + s[base00 + dim + 1] * tx;
  const c01 = s[base00 + dim2] * wx0 + s[base00 + dim2 + 1] * tx;
  const c11 = s[base00 + dim2 + dim] * wx0 + s[base00 + dim2 + dim + 1] * tx;
  return (c00 * wy0 + c10 * ty) * wz0 + (c01 * wy0 + c11 * ty) * tz;
}

function addSampleVectorScaled(v, dim, fx, fy, fz, scale, out) {
  const maxIdx = dim - 2;
  const x0 = clamp(Math.floor(fx), 0, maxIdx);
  const y0 = clamp(Math.floor(fy), 0, maxIdx);
  const z0 = clamp(Math.floor(fz), 0, maxIdx);
  const tx = clamp(fx - x0, 0, 1);
  const ty = clamp(fy - y0, 0, 1);
  const tz = clamp(fz - z0, 0, 1);
  const wx0 = 1 - tx, wy0 = 1 - ty, wz0 = 1 - tz;
  const dim2 = dim * dim;
  const base00 = (z0 * dim + y0) * dim + x0;

  const w000 = wx0 * wy0 * wz0;
  const w100 = tx * wy0 * wz0;
  const w010 = wx0 * ty * wz0;
  const w110 = tx * ty * wz0;
  const w001 = wx0 * wy0 * tz;
  const w101 = tx * wy0 * tz;
  const w011 = wx0 * ty * tz;
  const w111 = tx * ty * tz;

  const b000 = base00 * 3;
  const b100 = (base00 + 1) * 3;
  const b010 = (base00 + dim) * 3;
  const b110 = (base00 + dim + 1) * 3;
  const b001 = (base00 + dim2) * 3;
  const b101 = (base00 + dim2 + 1) * 3;
  const b011 = (base00 + dim2 + dim) * 3;
  const b111 = (base00 + dim2 + dim + 1) * 3;

  out.ax += (v[b000] * w000 + v[b100] * w100 + v[b010] * w010 + v[b110] * w110
    + v[b001] * w001 + v[b101] * w101 + v[b011] * w011 + v[b111] * w111) * scale;
  out.ay += (v[b000 + 1] * w000 + v[b100 + 1] * w100 + v[b010 + 1] * w010 + v[b110 + 1] * w110
    + v[b001 + 1] * w001 + v[b101 + 1] * w101 + v[b011 + 1] * w011 + v[b111 + 1] * w111) * scale;
  out.az += (v[b000 + 2] * w000 + v[b100 + 2] * w100 + v[b010 + 2] * w010 + v[b110 + 2] * w110
    + v[b001 + 2] * w001 + v[b101 + 2] * w101 + v[b011 + 2] * w011 + v[b111 + 2] * w111) * scale;
}

function addScalarGradientScaled(s, dim, cell, fx, fy, fz, scale, out) {
  const inv2Cell = scale / (2 * cell);
  out.ax -= (sampleScalarArr(s, dim, fx + 1, fy, fz) - sampleScalarArr(s, dim, fx - 1, fy, fz)) * inv2Cell;
  out.ay -= (sampleScalarArr(s, dim, fx, fy + 1, fz) - sampleScalarArr(s, dim, fx, fy - 1, fz)) * inv2Cell;
  out.az -= (sampleScalarArr(s, dim, fx, fy, fz + 1) - sampleScalarArr(s, dim, fx, fy, fz - 1)) * inv2Cell;
}

/**
 * Total gradient force from the enabled fields at a world position.
 * Vector fields push along their flow; scalar fields push down-gradient.
 */
export function sampleFieldForces(system, px, py, pz, params = {}, out = null) {
  const target = out || { ax: 0, ay: 0, az: 0 };
  target.ax = 0; target.ay = 0; target.az = 0;
  if (!system) return target;
  const dim = system.dim;
  const cell = system.cell;
  const invCell = 1 / cell;
  const fx = px * invCell;
  const fy = py * invCell;
  const fz = pz * invCell;

  const windK = (Number.isFinite(params.FIELD_WIND) ? params.FIELD_WIND : 0) * 0.5;
  if (windK > 0) addSampleVectorScaled(system.vectors.WIND, dim, fx, fy, fz, windK, target);

  const emK = (Number.isFinite(params.FIELD_EM) ? params.FIELD_EM : 0) * 0.5;
  if (emK > 0) addSampleVectorScaled(system.vectors.EM, dim, fx, fy, fz, emK, target);

  const thermK = (Number.isFinite(params.FIELD_THERMAL) ? params.FIELD_THERMAL : 0) * (system.worldSize * 0.25);
  if (thermK > 0) addScalarGradientScaled(system.scalars.THERMAL, dim, cell, fx, fy, fz, thermK, target);

  const infoK = (Number.isFinite(params.FIELD_INFO) ? params.FIELD_INFO : 0) * (system.worldSize * 0.125);
  if (infoK > 0) addScalarGradientScaled(system.scalars.INFO, dim, cell, fx, fy, fz, infoK, target);

  return target;
}

/** Radial pull from gravity wells (falls off with distance). */
export function wellForce(system, px, py, pz, params = {}, out = null) {
  const target = out || { ax: 0, ay: 0, az: 0 };
  target.ax = 0; target.ay = 0; target.az = 0;
  if (!system || system.wells.length === 0) return target;
  const strength = Number.isFinite(params.WELL_STRENGTH) ? params.WELL_STRENGTH : 1;
  if (!(strength > 0)) return target;
  const wells = system.wells;
  for (let k = 0; k < wells.length; k++) {
    const w = wells[k];
    const dx = w.x - px;
    const dy = w.y - py;
    const dz = w.z - pz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > w.r || d < 1e-6) continue;
    const pull = strength * 0.5 * (1 - d / w.r) / d;
    target.ax += dx * pull;
    target.ay += dy * pull;
    target.az += dz * pull;
  }
  return target;
}

// ── Walls & portals ──────────────────────────────────────────────────────────

export function isWall(system, px, py, pz) {
  if (!system || !system.hasWalls) return false;
  const dim = system.dim;
  const invCell = 1 / system.cell;
  const cx = clamp(Math.floor(px * invCell), 0, dim - 1);
  const cy = clamp(Math.floor(py * invCell), 0, dim - 1);
  const cz = clamp(Math.floor(pz * invCell), 0, dim - 1);
  return system.walls[(cz * dim + cy) * dim + cx] === 1;
}

/**
 * Velocity-only wall response: if the position sits inside a wall cell, push it
 * back out along the axis nearest the cell edge and reflect the velocity
 * component pointing into the wall.
 */
export function resolveWall(system, px, py, pz, vx, vy, vz, out = null) {
  if (!system || !system.hasWalls) {
    if (out) { out.px = px; out.py = py; out.pz = pz; out.vx = vx; out.vy = vy; out.vz = vz; return out; }
    return { px, py, pz, vx, vy, vz };
  }
  const { dim, cell } = system;
  const invCell = 1 / cell;
  const cx = clamp(Math.floor(px * invCell), 0, dim - 1);
  const cy = clamp(Math.floor(py * invCell), 0, dim - 1);
  const cz = clamp(Math.floor(pz * invCell), 0, dim - 1);
  if (system.walls[(cz * dim + cy) * dim + cx] !== 1) {
    if (out) { out.px = px; out.py = py; out.pz = pz; out.vx = vx; out.vy = vy; out.vz = vz; return out; }
    return { px, py, pz, vx, vy, vz };
  }
  const fx = px * invCell - cx;
  const fy = py * invCell - cy;
  const fz = pz * invCell - cz;
  const dxEdge = Math.min(fx, 1 - fx);
  const dyEdge = Math.min(fy, 1 - fy);
  const dzEdge = Math.min(fz, 1 - fz);
  const minEdge = Math.min(dxEdge, dyEdge, dzEdge);
  const EPS = 0.02;
  // Push just OUTSIDE the wall cell (across the nearest face), so the escape
  // position is itself free and the particle is not re-pinned every tick.
  if (minEdge === dxEdge) {
    px = (fx < 0.5 ? cx * cell - EPS : (cx + 1) * cell + EPS);
    if ((fx < 0.5 && vx > 0) || (fx >= 0.5 && vx < 0)) vx = -vx;
  } else if (minEdge === dyEdge) {
    py = (fy < 0.5 ? cy * cell - EPS : (cy + 1) * cell + EPS);
    if ((fy < 0.5 && vy > 0) || (fy >= 0.5 && vy < 0)) vy = -vy;
  } else {
    pz = (fz < 0.5 ? cz * cell - EPS : (cz + 1) * cell + EPS);
    if ((fz < 0.5 && vz > 0) || (fz >= 0.5 && vz < 0)) vz = -vz;
  }
  if (out) { out.px = px; out.py = py; out.pz = pz; out.vx = vx; out.vy = vy; out.vz = vz; return out; }
  return { px, py, pz, vx, vy, vz };
}

/** If the position sits on a portal cell, return the paired cell's centre. */
export function portalAt(system, px, py, pz, out = null) {
  if (!system || system.portals.length === 0) return null;
  const { dim, cell, portals } = system;
  const invCell = 1 / cell;
  const cx = clamp(Math.floor(px * invCell), 0, dim - 1);
  const cy = clamp(Math.floor(py * invCell), 0, dim - 1);
  const cz = clamp(Math.floor(pz * invCell), 0, dim - 1);
  const i = (cz * dim + cy) * dim + cx;
  const dim2 = dim * dim;
  for (let k = 0; k < portals.length; k++) {
    const p = portals[k];
    const destIdx = p.a === i ? p.b : p.b === i ? p.a : -1;
    if (destIdx >= 0) {
      const dx = ((destIdx % dim) + 0.5) * cell;
      const dy = ((Math.floor(destIdx / dim) % dim) + 0.5) * cell;
      const dz = (Math.floor(destIdx / dim2) + 0.5) * cell;
      if (out) { out.x = dx; out.y = dy; out.z = dz; return out; }
      return { x: dx, y: dy, z: dz };
    }
  }
  return null;
}

// ── Per-tick evolution ───────────────────────────────────────────────────────

/**
 * Ambient seeding — relax each field toward its world-param target so the
 * FIELD_* sliders take effect LIVE (no rebuild): WIND blows uniformly +X,
 * EM drifts uniformly +Y, THERMAL runs hot→cold along X, INFO is dense at
 * the dish core. Deterministic — no PRNG. Writes from laws / groups / the
 * player (writeField) decay away at the same gentle rate, so constructions
 * persist for a while but the dish eventually returns to its ambient state.
 */
function seedAmbient(system, dt, params = {}) {
  const { dim, cells } = system;
  const windT = Number.isFinite(params.FIELD_WIND) ? params.FIELD_WIND : 0;
  const emT = Number.isFinite(params.FIELD_EM) ? params.FIELD_EM : 0;
  const thermT = Number.isFinite(params.FIELD_THERMAL) ? params.FIELD_THERMAL : 0;
  const infoT = Number.isFinite(params.FIELD_INFO) ? params.FIELD_INFO : 0;

  if (windT > 0) {
    const k = Math.min(1, 0.08 * dt);
    const wind = system.vectors.WIND;
    for (let i = 0; i < cells; i++) {
      const b = i * 3;
      wind[b] += (windT - wind[b]) * k;
      wind[b + 1] *= 1 - k * 0.5;
      wind[b + 2] *= 1 - k * 0.5;
    }
  }
  if (emT > 0) {
    const k = Math.min(1, 0.08 * dt);
    const em = system.vectors.EM;
    for (let i = 0; i < cells; i++) {
      const b = i * 3;
      em[b] *= 1 - k * 0.5;
      em[b + 1] += (emT - em[b + 1]) * k;
      em[b + 2] *= 1 - k * 0.5;
    }
  }
  if (thermT > 0) {
    const k = Math.min(1, 0.05 * dt);
    const s = system.scalars.THERMAL;
    const span = Math.max(1, dim - 1);
    for (let z = 0; z < dim; z++) {
      for (let y = 0; y < dim; y++) {
        for (let x = 0; x < dim; x++) {
          const i = idx(dim, x, y, z);
          const target = thermT * (x / span); // hot at +X, cold at 0
          s[i] += (target - s[i]) * k;
        }
      }
    }
  }
  if (infoT > 0) {
    const k = Math.min(1, 0.05 * dt);
    const s = system.scalars.INFO;
    const half = (dim - 1) / 2;
    for (let z = 0; z < dim; z++) {
      for (let y = 0; y < dim; y++) {
        for (let x = 0; x < dim; x++) {
          const i = idx(dim, x, y, z);
          const d = Math.sqrt((x - half) ** 2 + (y - half) ** 2 + (z - half) ** 2) / Math.max(0.5, half);
          const target = infoT * Math.max(0, 1 - d);
          s[i] += (target - s[i]) * k;
        }
      }
    }
  }
}

/**
 * Advance every active field one tick: ambient seeding toward the FIELD_*
 * slider targets, scalar diffusion + decay, gentle vector circulation (WIND
 * rotates, EM dissipates), and generalized advection — each vector field
 * carries each scalar field along its flow.
 */
export function advanceFields(system, dt, params = {}) {
  if (!system) return;
  seedAmbient(system, dt, params);
  const { dim, cells } = system;
  const diff = clamp((Number.isFinite(params.FIELD_DIFFUSION) ? params.FIELD_DIFFUSION : 0.1) * dt, 0, 0.16);
  const decay = 0.01 * dt;
  const advK = 0.04 * dt;
  const windRot = 0.02 * dt;
  const scratch = system.scratch;
  const acc = system.acc;

  // Scalars: decay + diffusion (clamped boundaries).
  for (const name of SCALARS) {
    const s = system.scalars[name];
    if (decay > 0) {
      for (let i = 0; i < cells; i++) s[i] *= 1 - decay;
    }
    if (diff > 0) {
      scratch.set(s);
      for (let z = 0; z < dim; z++) {
        for (let y = 0; y < dim; y++) {
          for (let x = 0; x < dim; x++) {
            const i = idx(dim, x, y, z);
            let sum = s[i] * (1 - 6 * diff);
            sum += (x > 0 ? scratch[i - 1] : scratch[i]) * diff;
            sum += (x < dim - 1 ? scratch[i + 1] : scratch[i]) * diff;
            sum += (y > 0 ? scratch[i - dim] : scratch[i]) * diff;
            sum += (y < dim - 1 ? scratch[i + dim] : scratch[i]) * diff;
            sum += (z > 0 ? scratch[i - dim * dim] : scratch[i]) * diff;
            sum += (z < dim - 1 ? scratch[i + dim * dim] : scratch[i]) * diff;
            s[i] = sum;
          }
        }
      }
    }
  }

  const wind = system.vectors.WIND;
  if (windRot > 0) {
    const c = Math.cos(windRot);
    const sn = Math.sin(windRot);
    for (let i = 0; i < cells; i++) {
      const base = i * 3;
      const wx = wind[base];
      const wy = wind[base + 1];
      wind[base] = wx * c - wy * sn;
      wind[base + 1] = wx * sn + wy * c;
    }
  }
  const em = system.vectors.EM;
  const emDecay = 1 - 0.02 * dt;
  if (emDecay < 1) {
    for (let i = 0; i < cells * 3; i++) em[i] *= emDecay;
  }

  // Generalized advection: every vector field transports every scalar.
  if (advK > 0) {
    for (const vName of VECTORS) {
      const v = system.vectors[vName];
      for (const sName of SCALARS) {
        const s = system.scalars[sName];
        acc.fill(0);
        for (let z = 0; z < dim; z++) {
          for (let y = 0; y < dim; y++) {
            for (let x = 0; x < dim; x++) {
              const i = idx(dim, x, y, z);
              const mag = Math.abs(v[i * 3]) + Math.abs(v[i * 3 + 1]) + Math.abs(v[i * 3 + 2]);
              if (mag < 1e-6) continue;
              const amount = s[i] * advK * Math.min(1, mag);
              let nx = 0, ny = 0, nz = 0;
              if (Math.abs(v[i * 3]) >= Math.abs(v[i * 3 + 1]) && Math.abs(v[i * 3]) >= Math.abs(v[i * 3 + 2])) {
                nx = v[i * 3] > 0 ? 1 : -1;
              } else if (Math.abs(v[i * 3 + 1]) >= Math.abs(v[i * 3 + 2])) {
                ny = v[i * 3 + 1] > 0 ? 1 : -1;
              } else {
                nz = v[i * 3 + 2] > 0 ? 1 : -1;
              }
              const j = idx(dim, clamp(x + nx, 0, dim - 1), clamp(y + ny, 0, dim - 1), clamp(z + nz, 0, dim - 1));
              acc[j] += amount;
              acc[i] -= amount;
            }
          }
        }
        for (let i = 0; i < cells; i++) s[i] += acc[i];
      }
    }
  }
}
