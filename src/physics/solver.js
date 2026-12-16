// ============================================================================
// VEPA v3 — Physics Solver
// Processes one tick of the simulation: grid → pairwise forces → integration
// → lifecycle. All particle state lives in the Float32Array buffer.
// ============================================================================

import {
  PARTICLE_STRIDE,
  STRIDE_INDEXES,
  DNA_INDEXES,
  LAW_INDEXES,
  LAW_COUNT,
  WORLD_SIZE,
} from '../constants.js';
import { runtimeConfig } from '../state/runtimeConfig.js';
import { isAlive } from '../state/particleBuffer.js';
import { isSet } from '../state/lawState.js';
import { createGrid, clear, insert, getNeighbors } from './spatialGrid.js';
// v8.17 — Barnes–Hut long-range gravity engine (opt-in via runtimeConfig.gravEngine)
import { createOctree, buildOctree, octreeGravity } from './octree.js';
import { fmmGravity } from './fmm.js';
import { gpuComputeForcesSync } from './gpuCompute.js';
import {
  applyGravity,
  applyCollision,
  applyAccretion,
  applyPlanetary,
  applyLifeCycle,
  applySignalDecay,
  applyAffinity,
  applyReproduction,
  applyChemistry,
  applyPolymer,
  applyHeatTransfer,
  applyThermalJitter,
  applyColdDamping,
  applyConvection,
  applyTimeDilation,
  applyDimensionality,
  applyChaos,
  applyOrder,
  applyFate,
  advanceFateClock,
  applyWill,
  applySoul,
  applySoulDecay,
  applyMind,
  applyVoid,
  applyBuoyancy,
  applyBond,
  applyReduction,
  applyTelepathy,
  applyClairvoyance,
  applyPrecognition,
  applyMelt,
  applyBoil,
  applyCondense,
  applyDeposit,
  applyExothermic,
  applyAstral,
  applyAstralInfluence,
  applyGlowEffect,
  applyEnergyTransfer,
  applyRadiationDamage,
  applyTrackingBehavior,
  applyPredation,
  applyGenotypeMutation,
  applyPhenotype,
  applySolvation,
  applySolvationEffect,
  applyAcidityEffect,
  applyOxidationEffect,
  applyIsomerization,
  applyChirality,
  applyCrystallization,
  applyPhaseRadiation,
  applySublimation,
  applySignalExchange,
  applyChargeForce,
  applyFieldDrift,
  applyCurrentTransfer,
  applyResistance,
  applyCapacitanceStore,
  applyStoredChargeForce,
  applyInductance,
  applyMagneticForce,
  applyResonanceForce,
  applyFluxForce,
  applyIonization,
  applyDischarge,
  applyPlasma,
  applySuperconductivity,
  applyMemoryRefresh,
  applyMemoryDecay,
  applyPatternForce,
  applyTrailWrite,
  applyStigmergyForce,
  applySignalBoost,
  applyLearnAlign,
  applySymbolForce,
  applyMetricForce,
  applyPredictForce,
  applyCodeBlend,
  applyProtocolSync,
  applyFeedback,
  applyLanguage,
  applyCulture,
  applySingularityForce,
  applySingularityAbsorb,
  applyEntanglePair,
  applyEntanglement,
  applyHistoryWrite,
  applyHistoryForce,
  applyHistoryCalc,
  setBuffer,
} from './laws.js';
import { createSynergyCache } from './synergy.js';
import { applyAlloy, adjoinParticles, isBondedPair, mergeParticles } from './mergePhysics.js';
import { applyTide, applyFriction, applyHorizon, applyRadiationPressure, applyMassInertia, applyField } from './lawgroups/physicsLaws.js';
import { applyContact, applyMomentum, applyInertia, applyTorque, applyConstraint, applyFragmentation, applyTopology, applyAdhesion } from './lawgroups/mechanicsLaws.js';
import { applyAdiabatic, applyCompression, applyExpansion, applyEquilibrium, applyLatentHeat, applyRunaway } from './lawgroups/thermoLaws.js';
import { applySymbiosis, applyParasite, applyHibernation, applyImmunity } from './lawgroups/biologyLaws.js';
import { applyElectrolysis, applyPhotolysis, applyPrecipitation, applyNeutralization, applyStoichiometry, applyAutocatalysis } from './lawgroups/chemistryLaws.js';
import { applyAntenna, applyShielding, applyPolarization } from './lawgroups/emLaws.js';
import { applyNavigation, applyEncryption } from './lawgroups/infoLaws.js';
import { applyConsciousness, applyPerception, applySynchronicity } from './lawgroups/metaLaws.js';
import { applySuperposition, applyTunneling, applyDecoherence, applyWaveParticle, applyUncertainty, applyTeleport, applyObserver, applyPlanck, applyCoherence, applyBosonic, applyFermionic, applySpin, applySpectral, applyWavefunction, applyHyperplane, applyAntimatter } from './lawgroups/quantumLaws.js';
import { ensureFields, fieldsEnabled, advanceFields, sampleFieldForces, wellForce, resolveWall, portalAt } from './fields.js';

// ── Solver Constants ──

const MAX_FORCE = 50.0;
const DEFAULT_MAX_INTERACTIONS = 500; // live override: WP.MAX_INTERACTIONS
const MAX_VELOCITY = 10.0;
// Gravity scaled with world size so gravitational pull stays effective at the
// larger inter-particle distances of a bigger world (baseline: 240³ world).
const G = 0.2 * (WORLD_SIZE / 240) ** 2;   // lower gravity so particles don't instantly clump
const DEFAULT_DT = 1.0;

// Preallocated neighbor buffer (avoids GC during solve)
const DEFAULT_NEIGHBOR_BUF = 2000;    // live override: WP.NEIGHBOR_BUF
let _neighborBuf = new Array(DEFAULT_NEIGHBOR_BUF);
function ensureNeighborBuf(cap) {
  if (_neighborBuf.length < cap) _neighborBuf = new Array(cap);
  return _neighborBuf;
}

// Per-tick scratch buffers, reused across solves to avoid GC pressure in the
// O(N) / pairwise hot loops (at 100k particles a fresh Float32Array + three
// per-pair force objects every tick adds up to hundreds of MB of churn).
let _localDt = new Float32Array(0);
function ensureLocalDt(n) {
  if (_localDt.length < n) _localDt = new Float32Array(n);
  return _localDt;
}
const _gravOut = { ax: 0, ay: 0, az: 0 };
// v8.17: Barnes–Hut engine state — module-persistent tree, zero allocation per
// tick after warm-up. Only used when runtimeConfig.gravEngine === 'bh'.
let _bhTree = null;
let _bhTheta = 0.5;
let _bhActive = false; // per-tick flag set during engine selection
let _fmmFx = new Float64Array(0);
let _fmmFy = new Float64Array(0);
let _fmmFz = new Float64Array(0);
function ensureFmmOutputs(n) {
  if (_fmmFx.length < n) {
    _fmmFx = new Float64Array(n);
    _fmmFy = new Float64Array(n);
    _fmmFz = new Float64Array(n);
  }
  return [_fmmFx, _fmmFy, _fmmFz];
}
const _affOut = { ax: 0, ay: 0, az: 0 };
const _stigOut = { ax: 0, ay: 0, az: 0 };
const _lawOut = { ax: 0, ay: 0, az: 0 };
const _mindOut = { ax: 0, ay: 0, az: 0, signalBoost: 0 };
const _fieldOut = { ax: 0, ay: 0, az: 0 };
const _wellOut = { ax: 0, ay: 0, az: 0 };
const _wallOut = { px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0 };
const _portalOut = { x: 0, y: 0, z: 0 };
const _dnaI = new Float32Array(42);
const _dnaJ = new Float32Array(42);

// ── Per-law timing instrumentation (bench mode) ──
// When BENCH_LAW_TIMING is enabled, the solver records per-law elapsed time
// in microseconds.  The flag is toggled by the bench runner; production code
// sees a compile-time-false branch that the JIT will eliminate.
let _benchMode = false;
const _lawTimings = new Float64Array(LAW_COUNT); // µs per law, reset each tick
let _tickStart = 0;
let _lastTickUs = 0; // total µs of last completed tick

export function enableBenchMode(on) { _benchMode = !!on; }
export function getLawTimings() { return _lawTimings; }
export function getLastTickUs() { return _lastTickUs; }

// ── Persistent caches (recomputed only when the law flags actually change) ──
let _activeCache = new Uint8Array(0);
let _activeLo = -1, _activeHi = -1, _activeEx = -1, _activeQu = -1, _activePe = -1;
let _synCache = null;

// ── Spatial Grid (module-scoped, reused across ticks) ──

let _grid = null;
let _gridFingerprint = '';

function ensureGrid(dim, cellCap) {
  const fp = dim + '|' + cellCap;
  if (!_grid || _gridFingerprint !== fp) {
    _grid = createGrid(dim, cellCap);
    _gridFingerprint = fp;
  }
  return _grid;
}

// ── Read DNA cache from particle stride ──

function readDNAFromCache(view, base, dnaOut) {
  const start = STRIDE_INDEXES.DNA_CACHE_START;
  for (let d = 0; d < 42; d++) {
    dnaOut[d] = view[base + start + d];
  }
}

// ── Main Solver Entry ──

/**
 * Run one full physics tick.
 *
 * @param {Float32Array} particleBuffer - Particle state buffer (writable directly)
 * @param {number} particleCount - Number of particles in the buffer
 * @param {number} stride - Floats per particle (PARTICLE_STRIDE)
 * @param {{ lowFlags: Uint32Array, highFlags: Uint32Array, extFlags: Uint32Array }} lawState - Active laws
 * @param {Uint16Array} dnaBuffer - Species DNA buffer [64 × 64] (unused — DNA read from stride cache)
 * @param {number} worldSize - World boundary size
 * @param {number} dt - Time step (default 1.0)
 * @param {Function} prng - PRNG function returning [0,1)
 */
export function solve(particleBuffer, particleCount, stride, lawState, dnaBuffer, worldSize, dt, prng) {
  setBuffer(particleBuffer);
  const view = particleBuffer; // Float32Array or SharedArrayBuffer view
  const S = STRIDE_INDEXES;
  const halfWorld = worldSize * 0.5;
  dt = dt || DEFAULT_DT;

  // Zero laws active → hard freeze. Nothing moves, decays, reproduces, or
  // interacts: no integration, no friction, no signal emission/exchange, no
  // lifecycle. Movement and interaction only exist while a law governs them.
  if (
    lawState.lowFlags[0] === 0 &&
    lawState.highFlags[0] === 0 &&
    (lawState.extFlags ? lawState.extFlags[0] === 0 : true) &&
    (lawState.quadFlags ? lawState.quadFlags[0] === 0 : true) &&
    (lawState.pentaFlags ? lawState.pentaFlags[0] === 0 : true)
  ) {
    // Bench mode: the early return skips the tick clock below, so record an
    // explicit zero — otherwise getLastTickUs() would report the previous
    // (stale) tick's duration for the zero-laws freeze row.
    if (_benchMode) _lastTickUs = 0;
    return;
  }

  // Per-tick law cache — the law state is fixed for the whole tick, so the
  // synergy multipliers and on/off flags are pure functions of it. Computing
  // them once (128 entries) instead of per particle/pair removes tens of
  // thousands of branch chains per tick from the hot loops.
  //
  // v8.16: These caches persist across ticks and are only recomputed when
  // the actual law flags change. The key is content-addressed (the flag
  // words themselves), NOT a mutation counter — a counter collides across
  // distinct lawState instances (tests / deserialize) that happen to have
  // performed the same number of set/toggle calls.
  const lo = lawState.lowFlags[0] | 0;
  const hi = lawState.highFlags[0] | 0;
  const ex = lawState.extFlags ? lawState.extFlags[0] | 0 : 0;
  const qu = lawState.quadFlags ? lawState.quadFlags[0] | 0 : 0;
  const pe = lawState.pentaFlags ? lawState.pentaFlags[0] | 0 : 0;
  let syn, active;
  if (_synCache && lo === _activeLo && hi === _activeHi && ex === _activeEx && qu === _activeQu && pe === _activePe) {
    syn = _synCache;
    active = _activeCache;
  } else {
    syn = createSynergyCache(lawState);
    if (_activeCache.length !== LAW_COUNT) _activeCache = new Uint8Array(LAW_COUNT);
    for (let i = 0; i < LAW_COUNT; i++) _activeCache[i] = isSet(lawState, i) ? 1 : 0;
    active = _activeCache;
    _synCache = syn;
    _activeLo = lo; _activeHi = hi; _activeEx = ex; _activeQu = qu; _activePe = pe;
  }

  // World parameters (WORLD panel sliders) — read live from runtimeConfig.
  const WP = runtimeConfig.worldParams || {};
  const effG = G * (Number.isFinite(WP.GLOBAL_G) ? WP.GLOBAL_G : 1);

  // Performance knobs (SETUP > WORLD > PERFORMANCE) — read live; the grid is
  // rebuilt only when its resolution / cell cap changes. AUTO_TUNE (default
  // on) scales the grid resolution with population density so the 27-cell
  // neighbour gather — and therefore total pairwise work — stays ~flat as N
  // grows (dim ≈ ∛(N / 0.5), clamped to the slider range). The density target
  // is ~0.5 particles/cell, which keeps the 27-cell gather sparse at every
  // population: ~17³ at 2.5k, ~27³ at 10k, ~37³ at 25k, ~59³ at 100k. The
  // finer grid reduces pairwise work at larger populations, with diminishing
  // returns once grid rebuild cost dominates. The classic 12³ floor remains
  // the minimum, so tiny populations stay bounded.
  const configuredInteractions = Math.max(8, Math.round(WP.MAX_INTERACTIONS ?? DEFAULT_MAX_INTERACTIONS));
  // Physics work is controlled by the explicit MAX_INTERACTIONS parameter.
  // Do not silently scale solver interactions with population or target FPS:
  // that changes simulation semantics when performance pressure changes.
  // Legacy QUALITY_MODE / TARGET_FPS / PAIRWISE_BUDGET values are ignored;
  // performance adaptation must be implemented in rendering, not physics.
  const maxInteractions = configuredInteractions;
  const neighborCap = Math.max(24, Math.round(WP.NEIGHBOR_BUF ?? DEFAULT_NEIGHBOR_BUF));
  const autoTune = (WP.AUTO_TUNE ?? 1) !== 0;
  const gridDim = autoTune
    ? Math.max(12, Math.min(64, Math.round(Math.cbrt(Math.max(1, particleCount) / 1.4))))
    : Math.max(6, Math.min(64, Math.round(WP.GRID_DIM ?? 12)));
  const cellCap = Math.max(1, Math.min(500, Math.round(WP.CELL_CAP ?? 100)));
  const grid = ensureGrid(gridDim, cellCap);
  const nb = ensureNeighborBuf(neighborCap);

  // Field system (v8.2 E.1 — Matter & Medium): the dish itself. Rebuilt only
  // when its structural config (world size, dim, wall/well/portal layout)
  // changes; field strengths are read live. Ambient medium features (wind /
  // thermal / EM / info fields, gravity wells, portals) are active whenever
  // the sim runs (any law on — the zero-laws freeze above still applies);
  // walls are additionally gated by the COLL hard-matter toggle.
  const fieldsOn = fieldsEnabled(WP);
  let fieldSystem = null;
  if (fieldsOn) {
    fieldSystem = ensureFields(worldSize, WP);
    // Advance the medium once per solve (ambient seeding + diffusion/decay + advection).
    advanceFields(fieldSystem, dt, WP);
  }

  // Fate clock — advances once per tick so species destiny points wander.
  advanceFateClock(dt);

  const dnaI = _dnaI;

  // Per-law timing: start the tick clock if bench mode is active.
  if (_benchMode) {
    _lawTimings.fill(0);
    _tickStart = performance.now();
  }
  const _lt = _benchMode ? performance.now.bind(performance) : null;
  function _lawStart() { return _lt ? _lt() : 0; }
  function _lawEnd(idx, t0) { if (t0) _lawTimings[idx] += (performance.now() - t0) * 1000; }

  // ── Phase 1: Build spatial grid from alive particles ──

  clear(grid);

  for (let i = 0; i < particleCount; i++) {
    const base = i * stride;
    if (view[base + S.DEAD] >= 0.5) continue; // skip dead/soul
    if (view[base + S.MASS] <= 0) continue;

    const px = view[base + S.POS_X];
    const py = view[base + S.POS_Y];
    const pz = view[base + S.POS_Z];

    if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
      insert(grid, i, px, py, pz, worldSize);
    }
  }

  // ── Phase 2: Compute time dilation per particle ──
  // v4.6.29: gravitational time dilation — the grid snapshot from Phase 1
  // feeds a softened potential (capped neighbourhood) so local time slows
  // beside massive bodies. Empty space runs at full speed.

  const localDt = ensureLocalDt(particleCount);
  const timeDilActive = active[LAW_INDEXES.TIME_DILATION];
  if (!timeDilActive) {
    // TIME_DILATION is normally off. A bulk fill is materially cheaper than
    // calling the law helper and probing the grid once per particle.
    localDt.fill(1, 0, particleCount);
  } else {
    for (let i = 0; i < particleCount; i++) {
      const base = i * stride;
      let nBuf = null, nCount = 0;
      const px = view[base + S.POS_X];
      const py = view[base + S.POS_Y];
      const pz = view[base + S.POS_Z];
      if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
        nCount = Math.min(getNeighbors(grid, px, py, pz, worldSize, nb, neighborCap), 24);
        nBuf = nb;
      }
      localDt[i] = applyTimeDilation(
        lawState, view, base,
        syn[LAW_INDEXES.TIME_DILATION], nBuf, nCount, worldSize
      );
    }
  }

  // ── Phase 2b: Astral souls — ghosts persist and fade. Soul particles
  //    (DEAD=0.5) are excluded from the pairwise/integration loop, so they
  //    are processed here when the ASTRAL law governs them. ──
  if (active[LAW_INDEXES.ASTRAL]) {
    const astralSynergy = syn[LAW_INDEXES.ASTRAL];
    for (let i = 0; i < particleCount; i++) {
      const base = i * stride;
      if (view[base + S.DEAD] >= 0.5) {
        applyAstral(lawState, view, base, dt, astralSynergy);
        // Ghost influence on living neighbours (bounded by the spatial grid,
        // which only contains alive particles).
        const gx = view[base + S.POS_X];
        const gy = view[base + S.POS_Y];
        const gz = view[base + S.POS_Z];
        if (!Number.isFinite(gx) || !Number.isFinite(gy) || !Number.isFinite(gz)) continue;
        const soul = view[base + S.SOUL];
        if (!Number.isFinite(soul) || soul < 0.01) continue;
        const gCount = getNeighbors(grid, gx, gy, gz, worldSize, nb, neighborCap);
        const gLimit = Math.min(gCount, maxInteractions);
        for (let n = 0; n < gLimit; n++) {
          const l = nb[n];
          const lBase = l * stride;
          if (view[lBase + S.DEAD] >= 0.5) continue;
          let gdx = view[lBase + S.POS_X] - gx;
          let gdy = view[lBase + S.POS_Y] - gy;
          let gdz = view[lBase + S.POS_Z] - gz;
          if (gdx > halfWorld) gdx -= worldSize;
          else if (gdx < -halfWorld) gdx += worldSize;
          if (gdy > halfWorld) gdy -= worldSize;
          else if (gdy < -halfWorld) gdy += worldSize;
          if (gdz > halfWorld) gdz -= worldSize;
          else if (gdz < -halfWorld) gdz += worldSize;
          const gDist = Math.sqrt(gdx * gdx + gdy * gdy + gdz * gdz);
          if (gDist < 1 || gDist > 80) continue;
          applyAstralInfluence(lawState, view, base, lBase, gdx, gdy, gdz, gDist, astralSynergy, dt);
        }
      }
    }
  }

  // ── Phase 3: Pairwise interactions + integration ──

  // v8.17 — gravity engine selection. 'bh' swaps the pairwise GRAV term for
  // one Barnes–Hut octree query per particle (O(N log N)); the tree is built
  // once per tick over all alive, positive-mass particles. Far-field
  // aggregates drop per-pair DNA modifiers (FORCE/TIDAL/HIDDEN_MASS) and the
  // star-collapse boost — documented approximation; 'exact' stays the default.
  _bhActive = false;
  let _fmmActive = false;
  if (active[LAW_INDEXES.GRAV] && runtimeConfig.gravEngine === 'fmm' && particleCount > 0) {
    const [fx, fy, fz] = ensureFmmOutputs(particleCount);
    fx.fill(0, 0, particleCount);
    fy.fill(0, 0, particleCount);
    fz.fill(0, 0, particleCount);
    fmmGravity(view, stride, particleCount, worldSize, effG * syn[LAW_INDEXES.GRAV], fx, fy, fz);
    _fmmActive = true;
  }
  if (
    active[LAW_INDEXES.GRAV] &&
    runtimeConfig.gravEngine === 'bh' &&
    particleCount > 0
  ) {
    const theta = Number(runtimeConfig.gravTheta);
    _bhTheta = Number.isFinite(theta) ? Math.max(0, theta) : 0.5;
    if (!_bhTree) _bhTree = createOctree(Math.max(1024, particleCount));
    buildOctree(_bhTree, view, stride, particleCount, worldSize);
    _bhTree.useQuadrupole = runtimeConfig.gravEngine === 'fmm';
    _bhActive = true;
  }

  // v8.17 — solo-gravity fast path: when the BH engine is running and GRAV is
  // the ONLY active law, every force comes from the octree query below, so the
  // 27-cell neighbour gather and the whole pairwise loop are dead weight.
  // Popcount over the four flag words detects the single-law case in O(1).
  let bhSoloGravity = false;
  if (_bhActive) {
    let pc = lo - ((lo >> 1) & 0x55555555);
    pc = (pc & 0x33333333) + ((pc >> 2) & 0x33333333);
    let bits = (pc + (pc >> 4)) & 0x0f0f0f0f;
    pc = hi - ((hi >> 1) & 0x55555555);
    pc = (pc & 0x33333333) + ((pc >> 2) & 0x33333333);
    bits += (pc + (pc >> 4)) & 0x0f0f0f0f;
    pc = ex - ((ex >> 1) & 0x55555555);
    pc = (pc & 0x33333333) + ((pc >> 2) & 0x33333333);
    bits += (pc + (pc >> 4)) & 0x0f0f0f0f;
    pc = qu - ((qu >> 1) & 0x55555555);
    pc = (pc & 0x33333333) + ((pc >> 2) & 0x33333333);
    bits += (pc + (pc >> 4)) & 0x0f0f0f0f;
    bhSoloGravity = (((bits * 0x01010101) >> 24) & 0xff) === 1;
  }

  // ── v9.0 GPU compute pre-pass ──
  // When computeEngine='gpu', build all neighbour pairs from the grid and
  // offload gravity + collision to the GPU (or CPU fallback in Node.js).
  // The per-particle loop below adds these precomputed forces and skips the
  // GRAV/COLL blocks in the pairwise loop.
  let _gpuFx = null, _gpuFy = null, _gpuFz = null;
  // The GPU force kernel is a separate opt-in backend. The synchronous solver
  // must retain the complete law semantics (DNA modifiers and non-GRAV laws),
  // so do not silently replace its exact pairwise dispatch based on the UI
  // compute preference.
  const _useGPU = false;
  if (_useGPU && !bhSoloGravity) {
    // Build all neighbour pairs
    const _gpuPairs = [];
    for (let i = 0; i < particleCount; i++) {
      const ib = i * stride;
      if (view[ib + S.DEAD] >= 0.5 || view[ib + S.MASS] <= 0) continue;
      const nCount = getNeighbors(grid, view[ib + S.POS_X], view[ib + S.POS_Y], view[ib + S.POS_Z], worldSize, nb, neighborCap);
      const lim = Math.min(nCount, maxInteractions);
      for (let n = 0; n < lim; n++) {
        const j = nb[n];
        if (j === i) continue;
        const jb = j * stride;
        if (view[jb + S.DEAD] >= 0.5 || view[jb + S.MASS] <= 0) continue;
        _gpuPairs.push({ i, j });
      }
    }
    const _gpuRes = gpuComputeForcesSync(view, particleCount, _gpuPairs, {
      worldSize, G: effG, softening: 0.5, maxForce: MAX_FORCE,
    });
    _gpuFx = _gpuRes.fx; _gpuFy = _gpuRes.fy; _gpuFz = _gpuRes.fz;
  }

  // Hoisted per-tick law flags, synergies, category group guards, and runtime/WP scalars
  const on_GRAV = active[LAW_INDEXES.GRAV];
  const on_COLL = active[LAW_INDEXES.COLL];
  const on_ACCR = active[LAW_INDEXES.ACCR];
  const on_STOICHIOMETRY = active[LAW_INDEXES.STOICHIOMETRY];
  const on_WAVE_PARTICLE = active[LAW_INDEXES.WAVE_PARTICLE];
  const on_BOND = active[LAW_INDEXES.BOND];
  const on_POLYMER = active[LAW_INDEXES.POLYMER];
  const hasBondOrPolymer = on_BOND || on_POLYMER;
  const on_AFFINITY = active[LAW_INDEXES.AFFINITY];
  const on_CATALYSIS_LAW = active[LAW_INDEXES.CATALYSIS_LAW];
  const on_SOLVATION = active[LAW_INDEXES.SOLVATION];
  const on_ACIDITY = active[LAW_INDEXES.ACIDITY];
  const on_CRYSTALLIZATION = active[LAW_INDEXES.CRYSTALLIZATION];
  const hasChemMod = on_CATALYSIS_LAW || on_SOLVATION || on_ACIDITY || on_CRYSTALLIZATION;
  const on_REDUCTION = active[LAW_INDEXES.REDUCTION];
  const on_ALLOY = active[LAW_INDEXES.ALLOY];
  const on_HEAT = active[LAW_INDEXES.HEAT];
  const on_COLD = active[LAW_INDEXES.COLD];
  const on_ORDER = active[LAW_INDEXES.ORDER];
  const on_SOUL_LAW = active[LAW_INDEXES.SOUL_LAW];
  const on_MIND = active[LAW_INDEXES.MIND];
  const on_ENERGY = active[LAW_INDEXES.ENERGY];
  const on_CHIRALITY = active[LAW_INDEXES.CHIRALITY];
  const on_COMMS = active[LAW_INDEXES.COMMS];
  const on_TRACK = active[LAW_INDEXES.TRACK];
  const on_PREDATION = active[LAW_INDEXES.PREDATION];
  const on_TELEPATHY = active[LAW_INDEXES.TELEPATHY];
  const on_CLAIRVOYANCE = active[LAW_INDEXES.CLAIRVOYANCE];
  const on_PRECOGNITION = active[LAW_INDEXES.PRECOGNITION];
  const on_CHARGE_LAW = active[LAW_INDEXES.CHARGE_LAW];
  const on_CAPACITANCE = active[LAW_INDEXES.CAPACITANCE];
  const on_MAGNETISM = active[LAW_INDEXES.MAGNETISM];
  const on_RESONANCE = active[LAW_INDEXES.RESONANCE];
  const on_FLUX = active[LAW_INDEXES.FLUX];
  const on_INDUCTANCE = active[LAW_INDEXES.INDUCTANCE];
  const on_CURRENT = active[LAW_INDEXES.CURRENT];
  const on_IONIZATION = active[LAW_INDEXES.IONIZATION];
  const on_DISCHARGE = active[LAW_INDEXES.DISCHARGE];
  const on_SYMBOL = active[LAW_INDEXES.SYMBOL];
  const on_METRIC = active[LAW_INDEXES.METRIC];
  const on_PREDICT = active[LAW_INDEXES.PREDICT];
  const on_PATTERN = active[LAW_INDEXES.PATTERN];
  const on_STIGMERGY = active[LAW_INDEXES.STIGMERGY];
  const on_LEARN = active[LAW_INDEXES.LEARN];
  const on_MEMORY = active[LAW_INDEXES.MEMORY];
  const on_CODE = active[LAW_INDEXES.CODE];
  const on_PROTOCOL = active[LAW_INDEXES.PROTOCOL];
  const on_SIGNAL_BOOST = active[LAW_INDEXES.SIGNAL_BOOST];
  const on_SUPERCONDUCTIVITY = active[LAW_INDEXES.SUPERCONDUCTIVITY];
  const on_LANGUAGE = active[LAW_INDEXES.LANGUAGE];
  const on_CULTURE = active[LAW_INDEXES.CULTURE];
  const on_TIDE = active[LAW_INDEXES.TIDE];
  const on_HORIZON = active[LAW_INDEXES.HORIZON];
  const on_RADIATION_PRESSURE = active[LAW_INDEXES.RADIATION_PRESSURE];
  const on_CONTACT = active[LAW_INDEXES.CONTACT];
  const on_MOMENTUM = active[LAW_INDEXES.MOMENTUM];
  const on_TORQUE = active[LAW_INDEXES.TORQUE];
  const on_CONSTRAINT = active[LAW_INDEXES.CONSTRAINT];
  const on_FRAGMENTATION = active[LAW_INDEXES.FRAGMENTATION];
  const on_TOPOLOGY = active[LAW_INDEXES.TOPOLOGY];
  const on_ADHESION = active[LAW_INDEXES.ADHESION];
  const on_SYMBIOSIS = active[LAW_INDEXES.SYMBIOSIS];
  const on_PARASITE = active[LAW_INDEXES.PARASITE];
  const on_ELECTROLYSIS = active[LAW_INDEXES.ELECTROLYSIS];
  const on_PRECIPITATION = active[LAW_INDEXES.PRECIPITATION];
  const on_NEUTRALIZATION = active[LAW_INDEXES.NEUTRALIZATION];
  const on_AUTOCATALYSIS = active[LAW_INDEXES.AUTOCATALYSIS];
  const on_COMPRESSION = active[LAW_INDEXES.COMPRESSION];
  const on_EQUILIBRIUM = active[LAW_INDEXES.EQUILIBRIUM];
  const on_POLARIZATION = active[LAW_INDEXES.POLARIZATION];
  const on_NAVIGATION = active[LAW_INDEXES.NAVIGATION];
  const on_PERCEPTION = active[LAW_INDEXES.PERCEPTION];
  const on_SYNCHRONICITY = active[LAW_INDEXES.SYNCHRONICITY];
  const on_COHERENCE = active[LAW_INDEXES.COHERENCE];
  const on_BOSONIC = active[LAW_INDEXES.BOSONIC];
  const on_FERMIONIC = active[LAW_INDEXES.FERMIONIC];
  const on_OBSERVER = active[LAW_INDEXES.OBSERVER];
  const on_ANTIMATTER = active[LAW_INDEXES.ANTIMATTER];
  const on_SINGULARITY = active[LAW_INDEXES.SINGULARITY];
  const on_ENTANGLEMENT = active[LAW_INDEXES.ENTANGLEMENT];

  const hasEMPair = on_CHARGE_LAW || on_CAPACITANCE || on_MAGNETISM || on_RESONANCE ||
    on_FLUX || on_INDUCTANCE || on_CURRENT || on_IONIZATION || on_DISCHARGE;
  const hasInfoPair = on_SYMBOL || on_METRIC || on_PREDICT || on_PATTERN || on_STIGMERGY ||
    on_LEARN || on_MEMORY || on_CODE || on_PROTOCOL || on_SIGNAL_BOOST ||
    on_SUPERCONDUCTIVITY || on_LANGUAGE || on_CULTURE;
  const hasMechPair = on_TIDE || on_HORIZON || on_RADIATION_PRESSURE || on_CONTACT ||
    on_MOMENTUM || on_TORQUE || on_CONSTRAINT || on_FRAGMENTATION || on_TOPOLOGY || on_ADHESION;
  const hasExtraPair = on_SYMBIOSIS || on_PARASITE || on_ELECTROLYSIS || on_PRECIPITATION ||
    on_NEUTRALIZATION || on_STOICHIOMETRY || on_AUTOCATALYSIS || on_COMPRESSION ||
    on_EQUILIBRIUM || on_POLARIZATION || on_NAVIGATION || on_PERCEPTION ||
    on_SYNCHRONICITY || on_COHERENCE || on_BOSONIC || on_FERMIONIC ||
    on_OBSERVER || on_ANTIMATTER;

  const on_PLANETARY = active[LAW_INDEXES.PLANETARY];
  const on_VOID = active[LAW_INDEXES.VOID];
  const on_BUOYANCY = active[LAW_INDEXES.BUOYANCY];
  const on_DIMENSIONALITY = active[LAW_INDEXES.DIMENSIONALITY];
  const on_CHAOS = active[LAW_INDEXES.CHAOS];
  const on_FATE = active[LAW_INDEXES.FATE];
  const on_ELECTRIC_FIELD = active[LAW_INDEXES.ELECTRIC_FIELD];
  const on_RESISTANCE = active[LAW_INDEXES.RESISTANCE];
  const on_PLASMA = active[LAW_INDEXES.PLASMA];
  const on_FEEDBACK = active[LAW_INDEXES.FEEDBACK];
  const on_FRICTION = active[LAW_INDEXES.FRICTION];
  const on_FIELD = active[LAW_INDEXES.FIELD];
  const on_HIBERNATION = active[LAW_INDEXES.HIBERNATION];
  const on_IMMUNITY = active[LAW_INDEXES.IMMUNITY];
  const on_PHOTOLYSIS = active[LAW_INDEXES.PHOTOLYSIS];
  const on_ADIABATIC = active[LAW_INDEXES.ADIABATIC];
  const on_LATENT_HEAT = active[LAW_INDEXES.LATENT_HEAT];
  const on_RUNAWAY = active[LAW_INDEXES.RUNAWAY];
  const on_CONSCIOUSNESS = active[LAW_INDEXES.CONSCIOUSNESS];
  const on_ANTENNA = active[LAW_INDEXES.ANTENNA];
  const on_SHIELDING = active[LAW_INDEXES.SHIELDING];
  const on_ENCRYPTION = active[LAW_INDEXES.ENCRYPTION];
  const on_SUPERPOSITION = active[LAW_INDEXES.SUPERPOSITION];
  const on_TUNNELING = active[LAW_INDEXES.TUNNELING];
  const on_DECOHERENCE = active[LAW_INDEXES.DECOHERENCE];
  const on_UNCERTAINTY = active[LAW_INDEXES.UNCERTAINTY];
  const on_TELEPORT = active[LAW_INDEXES.TELEPORT];
  const on_PLANCK = active[LAW_INDEXES.PLANCK];
  const on_SPIN = active[LAW_INDEXES.SPIN];
  const on_SPECTRAL = active[LAW_INDEXES.SPECTRAL];
  const on_WAVEFUNCTION = active[LAW_INDEXES.WAVEFUNCTION];
  const on_HYPERPLANE = active[LAW_INDEXES.HYPERPLANE];
  const on_HISTORY = active[LAW_INDEXES.HISTORY];
  const on_DRAG = active[LAW_INDEXES.DRAG];
  const on_ENTR = active[LAW_INDEXES.ENTR];
  const on_MASS_INERTIA = active[LAW_INDEXES.MASS_INERTIA];
  const on_INERTIA = active[LAW_INDEXES.INERTIA];
  const on_WILL = active[LAW_INDEXES.WILL];
  const on_LIFE = active[LAW_INDEXES.LIFE];
  const on_GLOW = active[LAW_INDEXES.GLOW];
  const on_GENOTYPE = active[LAW_INDEXES.GENOTYPE];
  const on_RADIATION = active[LAW_INDEXES.RADIATION];
  const on_PHENOTYPE = active[LAW_INDEXES.PHENOTYPE];
  const on_OXIDATION = active[LAW_INDEXES.OXIDATION];
  const on_ISOMERIZATION = active[LAW_INDEXES.ISOMERIZATION];
  const on_PHASE_RADIATION = active[LAW_INDEXES.PHASE_RADIATION];
  const on_SUBLIMATION = active[LAW_INDEXES.SUBLIMATION];
  const on_CONVECTION = active[LAW_INDEXES.CONVECTION];
  const on_REPRO = active[LAW_INDEXES.REPRO];
  const on_EXPANSION = active[LAW_INDEXES.EXPANSION];
  const on_MELT = active[LAW_INDEXES.MELT];
  const on_BOIL = active[LAW_INDEXES.BOIL];
  const on_CONDENSE = active[LAW_INDEXES.CONDENSE];
  const on_DEPOSIT = active[LAW_INDEXES.DEPOSIT];
  const on_EXOTHERMIC = active[LAW_INDEXES.EXOTHERMIC];
  const on_ASTRAL = active[LAW_INDEXES.ASTRAL];
  const ghostPass = on_TUNNELING || on_TELEPORT || on_ASTRAL;

  const gravSynergy = syn[LAW_INDEXES.GRAV];
  const gravEff = effG * gravSynergy;
  const affSynergy = syn[LAW_INDEXES.AFFINITY];
  const catSynergy = syn[LAW_INDEXES.CATALYSIS_LAW];
  const polySynergy = syn[LAW_INDEXES.POLYMER];
  const bondSynergy = syn[LAW_INDEXES.BOND];
  const redSynergy = syn[LAW_INDEXES.REDUCTION];
  const alloySynergy = syn[LAW_INDEXES.ALLOY];
  const heatSynergy = syn[LAW_INDEXES.HEAT];
  const orderSynergy = syn[LAW_INDEXES.ORDER];
  const soulSynergy = syn[LAW_INDEXES.SOUL_LAW];
  const mindSynergy = syn[LAW_INDEXES.MIND];
  const energySynergy = syn[LAW_INDEXES.ENERGY];
  const solvSynergy = syn[LAW_INDEXES.SOLVATION];
  const acidSynergy = syn[LAW_INDEXES.ACIDITY];
  const chirSynergy = syn[LAW_INDEXES.CHIRALITY];
  const crysSynergy = syn[LAW_INDEXES.CRYSTALLIZATION];
  const trackSynergy = syn[LAW_INDEXES.TRACK];
  const telepathySynergy = syn[LAW_INDEXES.TELEPATHY];
  const clairvoyanceSynergy = syn[LAW_INDEXES.CLAIRVOYANCE];
  const precogSynergy = syn[LAW_INDEXES.PRECOGNITION];
  const chargeK = 0.8 * syn[LAW_INDEXES.CHARGE_LAW];
  const magK = 0.4 * syn[LAW_INDEXES.MAGNETISM];
  const indK = 0.05 * syn[LAW_INDEXES.INDUCTANCE];
  const curK = 0.05 * syn[LAW_INDEXES.CURRENT];
  const ionK = 0.6 * syn[LAW_INDEXES.IONIZATION];
  const symK = 0.3 * syn[LAW_INDEXES.SYMBOL];
  const predK = 0.3 * syn[LAW_INDEXES.PREDICT];
  const stigK = 0.3 * syn[LAW_INDEXES.STIGMERGY];
  const learnK = 0.05 * syn[LAW_INDEXES.LEARN];
  const codeK = 0.05 * syn[LAW_INDEXES.CODE];
  const protoK = 0.1 * syn[LAW_INDEXES.PROTOCOL];
  const sbK = 0.08 * syn[LAW_INDEXES.SIGNAL_BOOST];
  const scK = 0.05 * syn[LAW_INDEXES.SUPERCONDUCTIVITY];
  const langK = 0.25 * syn[LAW_INDEXES.LANGUAGE];
  const cultK = 0.5 * syn[LAW_INDEXES.CULTURE];
  const horK = 0.08 * syn[LAW_INDEXES.HORIZON];
  const radPressK = 0.12 * syn[LAW_INDEXES.RADIATION_PRESSURE];
  const singSynergy = syn[LAW_INDEXES.SINGULARITY];

  const wpViscosity = Number.isFinite(WP.VISCOSITY) ? WP.VISCOSITY : 1;
  const wpEntropy = Number.isFinite(WP.ENTROPY) ? WP.ENTROPY : 1;
  const wpDampingBase = 1 - (Number.isFinite(WP.DAMPING) ? WP.DAMPING : 0) / 100;
  const globalWorldDamp = Math.pow(wpDampingBase, dt);
  const wpWind = WP.WIND || 0;
  const wpToroidal = !Number.isFinite(WP.TOROIDAL) || WP.TOROIDAL !== 0;
  const wpWallReflect = Number.isFinite(WP.WALL_REFLECT) ? WP.WALL_REFLECT : 1;
  const starMassCfg = runtimeConfig.starMass;
  const forceScaleCfg = runtimeConfig.forceScale;
  const forceCapCfg = Math.min(MAX_FORCE, Math.max(0.1, runtimeConfig.maxForce));
  const dragMultCfg = runtimeConfig.dragMultiplier;
  const lifeDeathRate = syn[LAW_INDEXES.LIFE] * runtimeConfig.deathRate;
  const reproBirthRate = syn[LAW_INDEXES.REPRO] * runtimeConfig.birthRate;
  const tickNow = (on_GENOTYPE || on_RADIATION) ? (_benchMode ? _tickStart : performance.now()) : 0;

  for (let i = 0; i < particleCount; i++) {
    const iBase = i * stride;

    // Skip dead particles
    if (view[iBase + S.DEAD] >= 0.5) continue;
    if (view[iBase + S.MASS] <= 0) continue;

    const localTimeStep = dt * localDt[i];
    if (localTimeStep <= 0) continue;

    // Read particle i DNA from stride cache (already decoded floats)
    readDNAFromCache(view, iBase, dnaI);

    // Current position and velocity
    let px = view[iBase + S.POS_X];
    let py = view[iBase + S.POS_Y];
    let pz = view[iBase + S.POS_Z];
    let vx = view[iBase + S.VEL_X];
    let vy = view[iBase + S.VEL_Y];
    let vz = view[iBase + S.VEL_Z];
    let mass = view[iBase + S.MASS];
    if (mass <= 0) mass = 0.001;
    // Defensive: reset any corrupted position before grid lookups
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
      px = halfWorld + (prng() - 0.5) * 10;
      py = halfWorld + (prng() - 0.5) * 10;
      pz = halfWorld + (prng() - 0.5) * 10;
      vx = 0; vy = 0; vz = 0;
    }

    // Accumulated force
    let ax = 0;
    let ay = 0;
    let az = 0;
    // DISCHARGE aim: net direction toward the most opposite stored charge.
    let ddx = 0;
    let ddy = 0;
    let ddz = 0;
    let iAbsorbed = false; // consumed by a singularity's event horizon

    // v8.17 — Barnes–Hut gravity ('bh' engine): one O(log N) tree query per
    // particle replaces the pairwise GRAV term in the loop below.
    if (_bhActive) {
      octreeGravity(_bhTree, px, py, pz, gravEff, _bhTheta, _gravOut, i);
      ax += _gravOut.ax;
      ay += _gravOut.ay;
      az += _gravOut.az;
    } else if (_fmmActive) {
      ax += _fmmFx[i];
      ay += _fmmFy[i];
      az += _fmmFz[i];
    }

    // v9.0 — GPU-computed gravity + collision forces
    if (_useGPU && _gpuFx) {
      ax += _gpuFx[i];
      ay += _gpuFy[i];
      az += _gpuFz[i];
    }

    // ── Pairwise neighbor loop ──

    // v8.17: solo-gravity BH skips the neighbour gather entirely — the octree
    // query above already produced the full gravitational acceleration.
    const nCount = bhSoloGravity ? 0 : getNeighbors(grid, px, py, pz, worldSize, nb, neighborCap);
    const limit = Math.min(nCount, maxInteractions);

    // v8.16: save neighbor list + count so the bond/polymer writeback block
    // can skip the redundant second getNeighbors call.
    const savedLimit = limit;

    for (let n = 0; n < limit; n++) {
      const j = nb[n];
      if (j === i) continue;

      const jBase = j * stride;

      // Skip dead neighbors
      if (view[jBase + S.DEAD] >= 0.5) continue;
      if (view[jBase + S.MASS] <= 0) continue;

      // Toroidal distance
      let dx = view[jBase + S.POS_X] - px;
      let dy = view[jBase + S.POS_Y] - py;
      let dz = view[jBase + S.POS_Z] - pz;

      // Wrap distance to [-halfWorld, halfWorld]
      if (dx > halfWorld) dx -= worldSize;
      else if (dx < -halfWorld) dx += worldSize;
      if (dy > halfWorld) dy -= worldSize;
      else if (dy < -halfWorld) dy += worldSize;
      if (dz > halfWorld) dz -= worldSize;
      else if (dz < -halfWorld) dz += worldSize;

      const distSq = dx * dx + dy * dy + dz * dz;
      const dist = Math.sqrt(distSq);

      // ── Distance-tier fidelity (v8.17) ──
      const near = dist < 30;
      const mid = dist < 200;

      // ── Gravity ──
      // 'bh' engine: gravity was already applied above from the octree
      // far-field query; skip the per-pair exact term to avoid double counting.
      if (on_GRAV && !_bhActive && !_fmmActive && !_useGPU) {
        const gravForce = applyGravity(iBase, jBase, dx, dy, dz, dist, gravEff, _gravOut);
        if (gravForce) {
          // Gravitational collapse: stars pull nearby matter much harder
          const mI = view[iBase + S.MASS];
          const mJ = view[jBase + S.MASS];
          const bigM = mI > mJ ? mI : mJ;
          if (bigM > starMassCfg) {
            const collapseMult = 1.0 + (bigM - starMassCfg) * 0.08;
            ax += gravForce.ax * collapseMult;
            ay += gravForce.ay * collapseMult;
            az += gravForce.az * collapseMult;
          } else {
            ax += gravForce.ax;
            ay += gravForce.ay;
            az += gravForce.az;
          }
        }
      }

      // ── Collision + Accretion (contact laws) ──
      if (near && (on_COLL || on_ACCR) && !_useGPU) {
        const m1 = view[iBase + S.MASS];
        const m2 = view[jBase + S.MASS];
        if (m1 <= 0 || m2 <= 0) continue;
        const r1 = view[iBase + S.RADIUS];
        const r2 = view[jBase + S.RADIUS];
        const overlap = (r1 + r2) - dist;

        // ACCR proximity-dwell bookkeeping: reset the timer whenever the
        // tracked partner leaves overlap range so "very close proximity"
        // means continuous contact, not a sum of separate grazes.
        if (on_ACCR) {
          const dwellPartner = view[iBase + S.PARTNER_ID] || -1;
          if (dwellPartner === j && !(overlap > 0 && dist > 0.01)) {
            view[iBase + S.MITOSIS_TIMER] = 0;
            view[iBase + S.PARTNER_ID] = -1;
          }
        }

        if (overlap > 0 && dist > 0.01) {
          // Collision normal (i → j)
          const invDist = 1.0 / dist;
          const nx = dx * invDist;
          const ny = dy * invDist;
          const nz = dz * invDist;

          // Relative velocity along normal
          const dvx = view[iBase + S.VEL_X] - view[jBase + S.VEL_X];
          const dvy = view[iBase + S.VEL_Y] - view[jBase + S.VEL_Y];
          const dvz = view[iBase + S.VEL_Z] - view[jBase + S.VEL_Z];
          const relVelN = dvx * nx + dvy * ny + dvz * nz;
          const relSpeed = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);

          // ── ACCR fusion gating (confirmed batch-02 semantics) ──
          // FUSION_MOMENTUM (DNA 16): minimum relative momentum to fuse on
          // impact; below it the pair bounces. FUSION_TIME (DNA 17): seconds
          // of continuous close proximity required for sub-threshold pairs
          // to fuse anyway.
          let fusing = false;
          let adjoined = false;
          let dwellFused = false;
          if (on_ACCR) {
            const fusionMom = dnaI[DNA_INDEXES.FUSION_MOMENTUM] ?? 1.0;
            const fusionTime = dnaI[DNA_INDEXES.FUSION_TIME] ?? 2;
            const relMomentum = relSpeed * Math.min(m1, m2);
            fusing = relMomentum >= fusionMom;
            let dwell = view[iBase + S.MITOSIS_TIMER] || 0;
            if (!fusing) {
              if ((view[iBase + S.PARTNER_ID] || -1) === j) {
                dwell += localTimeStep;
              } else {
                dwell = localTimeStep;
                view[iBase + S.PARTNER_ID] = j;
              }
              if (dwell >= fusionTime) {
                fusing = true;
                dwellFused = true;
              }
            } else {
              dwell = 0;
              view[iBase + S.PARTNER_ID] = -1;
            }
            view[iBase + S.MITOSIS_TIMER] = dwell;

            if (!fusing && dwell >= fusionTime * 0.5) {
              adjoinParticles(view, iBase, jBase, stride);
            }
            adjoined = isBondedPair(view, iBase, jBase, stride);
          }

          // ── COLL: softbody push + elastic bounce ──
          if (on_COLL && !fusing && !adjoined) {
            const isStarI = m1 > starMassCfg;
            const isStarJ = m2 > starMassCfg;
            const push = overlap * (isStarI || isStarJ ? 0.2 : 0.5);
            px -= nx * push;
            py -= ny * push;
            pz -= nz * push;

            if (relVelN > 0) {
              const elasticity = dnaI[DNA_INDEXES.ELASTICITY] || 0.5;
              const impulse = -(1 + elasticity) * relVelN / (m1 + m2);
              const bounceForce = impulse * m2;
              ax += bounceForce * nx;
              ay += bounceForce * ny;
              az += bounceForce * nz;
              // A collision is a measurement — collapse the wave (v4.6.29).
              if (on_WAVE_PARTICLE) {
                view[iBase + S.WAVE_MEASURED] = 1;
                view[jBase + S.WAVE_MEASURED] = 1;
              }
            }
          } else if (on_ACCR && !on_COLL && relVelN > 0 && !adjoined) {
            const elasticity = dnaI[DNA_INDEXES.ELASTICITY] || 0.5;
            const impulse = -(1 + elasticity) * relVelN / (m1 + m2);
            const bounceForce = impulse * m2;
            ax += bounceForce * nx;
            ay += bounceForce * ny;
            az += bounceForce * nz;
          }

          if (adjoined) {
            const dampImpulse = -relVelN / (m1 + m2);
            ax += dampImpulse * m2 * nx;
            ay += dampImpulse * m2 * ny;
            az += dampImpulse * m2 * nz;
            const spring = (dist - (r1 + r2)) * 0.05;
            ax += nx * spring;
            ay += ny * spring;
            az += nz * spring;
          }

          if (on_ACCR && fusing) {
            const fusionMult = 0.5 + (dnaI[DNA_INDEXES.FUSION] || 0.5);
            const eff = on_STOICHIOMETRY ? 1.0 : fusionMult;
            const allowAccrDwellMerge = dwellFused && !hasBondOrPolymer;
            if (!isBondedPair(view, iBase, jBase, stride) || allowAccrDwellMerge) {
              mergeParticles(view, iBase, jBase, stride, { fusionMult: eff, worldSize });
              px = view[iBase + S.POS_X];
              py = view[iBase + S.POS_Y];
              pz = view[iBase + S.POS_Z];
              vx = view[iBase + S.VEL_X];
              vy = view[iBase + S.VEL_Y];
              vz = view[iBase + S.VEL_Z];
              mass = view[iBase + S.MASS];
            }
          }
        }
      }

      // ── Affinity (mid-range, falls off with distance) ──
      if (mid && on_AFFINITY) {
        const affinityForce = applyAffinity(lawState, view, iBase, jBase, dx, dy, dz, distSq, affSynergy, _affOut);
        if (affinityForce) {
          ax += affinityForce.ax;
          ay += affinityForce.ay;
          az += affinityForce.az;
        }
      }

      // ── Chemistry modifier (near) ──
      if (near && hasChemMod) {
        const chemMult = applyChemistry(lawState, view, iBase, jBase, distSq, catSynergy);
        if (chemMult !== 1.0) {
          ax *= chemMult;
          ay *= chemMult;
          az *= chemMult;
        }
      }

      // ── Polymer (contact) ──
      if (near && on_POLYMER) {
        applyPolymer(lawState, view, iBase, jBase, dx, dy, dz, dist, polySynergy, stride);
      }

      // ── Bond (contact) ──
      if (near && on_BOND) {
        const bondForce = applyBond(lawState, view, iBase, jBase, stride, dx, dy, dz, dist, bondSynergy, nCount, _lawOut);
        if (bondForce) {
          ax += bondForce.ax;
          ay += bondForce.ay;
          az += bondForce.az;
        }
      }

      // ── Reduction (mid-range charge neutralisation) ──
      if (mid && on_REDUCTION) {
        applyReduction(iBase, jBase, stride, redSynergy);
      }

      // ── Alloy (contact) ──
      if (near && on_ALLOY) {
        applyAlloy(lawState, view, iBase, jBase, stride, dist, alloySynergy);
      }

      // ── Heat Transfer (near) ──
      if (near && (on_HEAT || on_COLD)) {
        applyHeatTransfer(lawState, view, iBase, jBase, dist, localTimeStep, heatSynergy);
      }

      // ── Order (mid) ──
      if (mid && on_ORDER) {
        const orderForce = applyOrder(lawState, view, iBase, jBase, distSq, orderSynergy, _lawOut);
        if (orderForce) {
          ax += orderForce.ax;
          ay += orderForce.ay;
          az += orderForce.az;
        }
      }

      // ── Soul (mid) ──
      if (mid && on_SOUL_LAW) {
        applySoul(lawState, view, iBase, jBase, distSq, soulSynergy);
      }

      // ── Mind (mid) ──
      if (mid && on_MIND) {
        const mindEffect = applyMind(lawState, view, iBase, jBase, distSq, mindSynergy, _mindOut);
        if (mindEffect && mindEffect.signalBoost) {
          view[iBase + S.SIGNAL] += mindEffect.signalBoost;
        }
      }

      // ── Energy Transfer (mid) ──
      if (mid && on_ENERGY) {
        applyEnergyTransfer(lawState, view, iBase, jBase, distSq, energySynergy);
      }

      // ── Solvation (near) ──
      if (near && on_SOLVATION) {
        const solvMult = applySolvationEffect(lawState, view, iBase, jBase, distSq, solvSynergy);
        if (solvMult !== 1.0) {
          ax *= solvMult;
          ay *= solvMult;
          az *= solvMult;
        }
        const solvForce = applySolvation(iBase, jBase, stride, dx, dy, dz, dist, solvSynergy, _lawOut);
        if (solvForce) {
          ax += solvForce.ax;
          ay += solvForce.ay;
          az += solvForce.az;
        }
      }

      // ── Acidity (near) ──
      if (near && on_ACIDITY) {
        applyAcidityEffect(lawState, view, iBase, jBase, localTimeStep, acidSynergy);
      }

      // ── Chirality (near) ──
      if (near && on_CHIRALITY) {
        const chirForce = applyChirality(lawState, view, iBase, jBase, dx, dy, dz, dist, chirSynergy, _lawOut);
        if (chirForce) {
          ax += chirForce.ax;
          ay += chirForce.ay;
          az += chirForce.az;
        }
      }

      // ── Crystallization (near) ──
      if (near && on_CRYSTALLIZATION) {
        const crysForce = applyCrystallization(lawState, view, iBase, jBase, dx, dy, dz, dist, crysSynergy, _lawOut);
        if (crysForce) {
          ax += crysForce.ax;
          ay += crysForce.ay;
          az += crysForce.az;
        }
      }

      // ── Signal exchange (mid) ──
      if (mid && on_COMMS && ((view[iBase + S.SIGNAL] || 0) > 0.01 || (view[jBase + S.SIGNAL] || 0) > 0.01)) {
        readDNAFromCache(view, jBase, _dnaJ);
        const sigForce = applySignalExchange(lawState, view, iBase, jBase, dx, dy, dz, dist, dnaI, _dnaJ, localTimeStep, _lawOut);
        if (sigForce) {
          ax += sigForce.ax;
          ay += sigForce.ay;
          az += sigForce.az;
        }
      }

      // ── Track (mid) ──
      if (mid && on_TRACK) {
        const trackForce = applyTrackingBehavior(lawState, view, iBase, jBase, dx, dy, dz, dist, trackSynergy, _lawOut);
        if (trackForce) {
          ax += trackForce.ax;
          ay += trackForce.ay;
          az += trackForce.az;
        }
      }

      // ── Predation (mid-range pursuit) ──
      if (mid && on_PREDATION) {
        const predForce = applyPredation(iBase, jBase, stride, dx, dy, dz, dist, prng, _lawOut);
        if (predForce) {
          ax += predForce.ax;
          ay += predForce.ay;
          az += predForce.az;
        }
      }

      // Telepathy (mid)
      if (mid && on_TELEPATHY) {
        applyTelepathy(lawState, view, iBase, jBase, distSq, telepathySynergy, localTimeStep);
      }

      // Clairvoyance (near)
      if (near && on_CLAIRVOYANCE) {
        const clairForce = applyClairvoyance(lawState, view, iBase, jBase, dx, dy, dz, dist, clairvoyanceSynergy, localTimeStep, _lawOut);
        if (clairForce) {
          ax += clairForce.ax;
          ay += clairForce.ay;
          az += clairForce.az;
        }
      }

      // Precognition (mid)
      if (mid && on_PRECOGNITION) {
        const precogForce = applyPrecognition(lawState, view, iBase, jBase, dx, dy, dz, dist, precogSynergy, localTimeStep, _lawOut);
        if (precogForce) {
          ax += precogForce.ax;
          ay += precogForce.ay;
          az += precogForce.az;
        }
      }

      // ── Electromagnetism (pairwise) ──
      if (hasEMPair) {
        if (on_CHARGE_LAW) {
          const chargeForce = applyChargeForce(iBase, jBase, dx, dy, dz, dist, chargeK, _lawOut);
          if (chargeForce) {
            ax += chargeForce.ax;
            ay += chargeForce.ay;
            az += chargeForce.az;
          }
        }
        if (on_CAPACITANCE) {
          const capForce = applyStoredChargeForce(iBase, jBase, dx, dy, dz, dist, 0.4, _lawOut);
          if (capForce) {
            ax += capForce.ax;
            ay += capForce.ay;
            az += capForce.az;
          }
        }
        if (on_MAGNETISM) {
          const magForce = applyMagneticForce(iBase, jBase, dx, dy, dz, dist, magK, _lawOut);
          if (magForce) {
            ax += magForce.ax;
            ay += magForce.ay;
            az += magForce.az;
          }
        }
        if (on_RESONANCE) {
          const resForce = applyResonanceForce(iBase, jBase, dx, dy, dz, dist, 0.2, _lawOut);
          if (resForce) {
            ax += resForce.ax;
            ay += resForce.ay;
            az += resForce.az;
          }
        }
        if (on_FLUX) {
          const fluxForce = applyFluxForce(iBase, jBase, dx, dy, dz, dist, 0.4, _lawOut);
          if (fluxForce) {
            ax += fluxForce.ax;
            ay += fluxForce.ay;
            az += fluxForce.az;
          }
        }
        if (on_INDUCTANCE) applyInductance(iBase, jBase, dist, indK);
        if (on_CURRENT) applyCurrentTransfer(iBase, jBase, distSq, curK);
        if (on_IONIZATION) {
          const dvix = view[iBase + S.VEL_X] - view[jBase + S.VEL_X];
          const dviy = view[iBase + S.VEL_Y] - view[jBase + S.VEL_Y];
          const dviz = view[iBase + S.VEL_Z] - view[jBase + S.VEL_Z];
          const relSpeed = Math.sqrt(dvix * dvix + dviy * dviy + dviz * dviz);
          applyIonization(iBase, jBase, dist, relSpeed, ionK);
        }
        if (on_DISCHARGE) {
          const ci = view[iBase + S.CHARGE] || 0;
          if (Math.abs(ci) >= 0.5) {
            const cj = view[jBase + S.CHARGE] || 0;
            const dq = cj - ci;
            const weight = (ci > 0 ? -dq : dq) / (dist + 1.0);
            if (weight > 0) {
              ddx += dx * weight;
              ddy += dy * weight;
              ddz += dz * weight;
            }
          }
        }
      }

      // ── Information (pairwise) ──
      if (hasInfoPair) {
        if (on_SYMBOL) {
          const symForce = applySymbolForce(iBase, jBase, dx, dy, dz, dist, symK, _lawOut);
          if (symForce) {
            ax += symForce.ax;
            ay += symForce.ay;
            az += symForce.az;
          }
        }
        if (on_METRIC) {
          const metForce = applyMetricForce(iBase, jBase, dx, dy, dz, dist, 0.2, _lawOut);
          if (metForce) {
            ax += metForce.ax;
            ay += metForce.ay;
            az += metForce.az;
          }
        }
        if (on_PREDICT) {
          const predForce = applyPredictForce(iBase, jBase, dx, dy, dz, dist, predK, _lawOut);
          if (predForce) {
            ax += predForce.ax;
            ay += predForce.ay;
            az += predForce.az;
          }
        }
        if (on_PATTERN) {
          const patForce = applyPatternForce(iBase, jBase, dx, dy, dz, dist, 0.2, _lawOut);
          if (patForce) {
            ax += patForce.ax;
            ay += patForce.ay;
            az += patForce.az;
          }
        }
        if (on_STIGMERGY) {
          const stigForce = applyStigmergyForce(iBase, jBase, stigK, _stigOut);
          if (stigForce) {
            ax += stigForce.ax;
            ay += stigForce.ay;
            az += stigForce.az;
          }
        }
        if (on_LEARN) applyLearnAlign(iBase, jBase, learnK);
        if (on_MEMORY) applyMemoryRefresh(iBase, jBase);
        if (on_CODE) applyCodeBlend(iBase, jBase, distSq, codeK);
        if (on_PROTOCOL) applyProtocolSync(iBase, jBase, protoK);
        if (on_SIGNAL_BOOST) applySignalBoost(iBase, jBase, sbK);
        if (on_SUPERCONDUCTIVITY) {
          const scForce = applySuperconductivity(iBase, jBase, scK, _lawOut);
          if (scForce) {
            ax += scForce.ax;
            ay += scForce.ay;
            az += scForce.az;
          }
        }
        if (on_LANGUAGE) applyLanguage(iBase, jBase, langK);
        if (on_CULTURE) applyCulture(iBase, jBase, cultK);
      }

      // ── 8x16 expansion (pairwise) ──
      if (hasMechPair) {
        if (on_TIDE) {
          const tideForce = applyTide(view, iBase, jBase, dx, dy, dz, dist, 0.3, _lawOut);
          if (tideForce) { ax += tideForce.ax; ay += tideForce.ay; az += tideForce.az; }
        }
        if (on_HORIZON) {
          const f = applyHorizon(view, iBase, jBase, dx, dy, dz, dist, horK, _lawOut);
          if (f) { ax += f.ax; ay += f.ay; az += f.az; }
        }
        if (on_RADIATION_PRESSURE) {
          const f = applyRadiationPressure(view, iBase, jBase, dx, dy, dz, dist, radPressK, _lawOut);
          if (f) { ax += f.ax; ay += f.ay; az += f.az; }
        }
        if (on_CONTACT) {
          const f = applyContact(view, iBase, jBase, dx, dy, dz, dist, 1.0, _lawOut);
          if (f) { ax += f.ax; ay += f.ay; az += f.az; }
        }
        if (on_MOMENTUM) {
          const f = applyMomentum(view, iBase, jBase, 0.04, _lawOut);
          ax += f.ax; ay += f.ay; az += f.az;
        }
        if (on_TORQUE) {
          const f = applyTorque(view, iBase, jBase, dx, dy, dz, 0.01, _lawOut);
          ax += f.ax; ay += f.ay; az += f.az;
        }
        if (on_CONSTRAINT) {
          const f = applyConstraint(view, iBase, jBase, dx, dy, dz, dist, 0.03, _lawOut);
          ax += f.ax; ay += f.ay; az += f.az;
        }
        if (on_FRAGMENTATION) {
          const f = applyFragmentation(view, iBase, jBase, dx, dy, dz, dist, 0.02, _lawOut);
          if (f) { ax += f.ax; ay += f.ay; az += f.az; }
        }
        if (on_TOPOLOGY) {
          const f = applyTopology(view, iBase, jBase, dx, dy, dz, dist, 0.01, _lawOut);
          ax += f.ax; ay += f.ay; az += f.az;
        }
        if (on_ADHESION) {
          const f = applyAdhesion(view, iBase, jBase, dx, dy, dz, dist, 0.015, _lawOut);
          if (f) { ax += f.ax; ay += f.ay; az += f.az; }
        }
      }

      if (hasExtraPair) {
        if (on_SYMBIOSIS) applySymbiosis(view, iBase, jBase, 0.5);
        if (on_PARASITE) applyParasite(view, iBase, jBase, 0.5);
        if (on_ELECTROLYSIS) applyElectrolysis(view, iBase, jBase, 0.5);
        if (on_PRECIPITATION) applyPrecipitation(view, iBase, jBase, 0.5);
        if (on_NEUTRALIZATION) applyNeutralization(view, iBase, jBase, 0.5);
        if (on_STOICHIOMETRY) applyStoichiometry(view, iBase, jBase, 0.5);
        if (on_AUTOCATALYSIS) applyAutocatalysis(view, iBase, jBase, 0.5);
        if (on_COMPRESSION) applyCompression(view, iBase, jBase, dist, 0.5);
        if (on_EQUILIBRIUM) applyEquilibrium(view, iBase, jBase, 0.3);
        if (on_POLARIZATION) applyPolarization(view, iBase, jBase, 0.5);
        if (on_NAVIGATION) {
          const navForce = applyNavigation(view, iBase, jBase, dx, dy, dz, dist, 0.5, _lawOut);
          if (navForce) { ax += navForce.ax; ay += navForce.ay; az += navForce.az; }
        }
        if (on_PERCEPTION) {
          const perForce = applyPerception(view, iBase, jBase, dist, 0.5, _lawOut);
          if (perForce) { ax += perForce.ax; ay += perForce.ay; az += perForce.az; }
        }
        if (on_SYNCHRONICITY) {
          const syncForce = applySynchronicity(view, iBase, jBase, 0.5, _lawOut);
          if (syncForce) { ax += syncForce.ax; ay += syncForce.ay; az += syncForce.az; }
        }
        if (on_COHERENCE) {
          const cohForce = applyCoherence(view, iBase, jBase, 0.5, _lawOut);
          if (cohForce) { ax += cohForce.ax; ay += cohForce.ay; az += cohForce.az; }
        }
        if (on_BOSONIC) {
          const bosForce = applyBosonic(view, iBase, jBase, dx, dy, dz, dist, 0.5, _lawOut);
          if (bosForce) { ax += bosForce.ax; ay += bosForce.ay; az += bosForce.az; }
        }
        if (on_FERMIONIC) {
          const ferForce = applyFermionic(view, iBase, jBase, dx, dy, dz, dist, 0.5, _lawOut);
          if (ferForce) { ax += ferForce.ax; ay += ferForce.ay; az += ferForce.az; }
        }
        if (on_OBSERVER) {
          if (on_WAVE_PARTICLE && (view[iBase + S.MEMORY] || 0) > 0.5) {
            view[jBase + S.WAVE_MEASURED] = 1;
          }
          applyObserver(view, iBase, jBase, 0.5);
        }
        if (on_ANTIMATTER) applyAntimatter(view, iBase, jBase, 0.5);
      }

      // ── New law types (pairwise) ──
      if (on_SINGULARITY) {
        const singForce = applySingularityForce(iBase, jBase, dx, dy, dz, dist, 0.5 * singSynergy, _lawOut);
        if (singForce) {
          ax += singForce.ax;
          ay += singForce.ay;
          az += singForce.az;
        }
        if (applySingularityAbsorb(iBase, jBase, dist, singSynergy)) {
          iAbsorbed = true;
          break; // i was consumed — stop interacting with neighbours
        }
      }

      if (on_ENTANGLEMENT) {
        applyEntanglePair(iBase, jBase, dist);
      }
    }

    // Consumed by an event horizon this tick — skip integration/lifecycle.
    if (iAbsorbed) continue;

    // Pairwise laws may mutate mass in-place (PREDATION absorption); fold any
    // such change into the local mass before integration and writeback.
    mass = view[iBase + S.MASS];
    if (!Number.isFinite(mass) || mass <= 0) mass = 0.001;

    // The collision/softbody pass pushes the local position directly; capture
    // that delta so per-particle position mutations can be folded in later
    // without discarding the push.
    const softbodyDX = px - view[iBase + S.POS_X];
    const softbodyDY = py - view[iBase + S.POS_Y];
    const softbodyDZ = pz - view[iBase + S.POS_Z];

    // Per-law timing: record pairwise phase elapsed for each law that fired.
    // The individual law timers are accumulated in the pairwise loop above;
    // this is just the checkpoint before we enter per-particle phase.

    // ── Non-pairwise laws ──

    // Planetary gravity
    if (on_PLANETARY) {
      const planetForce = applyPlanetary(lawState, view, iBase, px, py, pz, worldSize, syn[LAW_INDEXES.PLANETARY], _lawOut);
      if (planetForce) {
        ax += planetForce.ax;
        ay += planetForce.ay;
        az += planetForce.az;
      }
    }

    // Void
    if (on_VOID) {
      const voidForce = applyVoid(lawState, view, iBase, px, py, pz, worldSize, syn[LAW_INDEXES.VOID], _lawOut);
      if (voidForce) {
        ax += voidForce.ax;
        ay += voidForce.ay;
        az += voidForce.az;
      }
    }

    // Buoyancy (thermal lift — replaced WRAP at bit 3)
    if (on_BUOYANCY) {
      const buoyForce = applyBuoyancy(lawState, view, iBase, _lawOut);
      if (buoyForce) az += buoyForce.az;
    }

    // Dimensionality
    if (on_DIMENSIONALITY) {
      vz += applyDimensionality(lawState, view, iBase, prng, localTimeStep, syn[LAW_INDEXES.DIMENSIONALITY]);
    }

    // Chaos (deterministic Lorenz map — v4.6.29, no PRNG)
    if (on_CHAOS) {
      applyChaos(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.CHAOS]);
    }

    // Soul decay — souls dissipate slowly unless replenished
    if (on_SOUL_LAW) {
      applySoulDecay(lawState, view, iBase, localTimeStep, soulSynergy);
    }

    // Fate — per-species drifting destiny point
    if (on_FATE) {
      const fateForce = applyFate(lawState, view, iBase, px, py, pz, worldSize, syn[LAW_INDEXES.FATE], _lawOut);
      if (fateForce) {
        ax += fateForce.ax;
        ay += fateForce.ay;
        az += fateForce.az;
      }
    }

    // ── Electromagnetism (per-particle) ──
    if (on_ELECTRIC_FIELD) {
      const fieldForce = applyFieldDrift(iBase, 0.3 * syn[LAW_INDEXES.ELECTRIC_FIELD], _lawOut);
      if (fieldForce) {
        ax += fieldForce.ax;
        ay += fieldForce.ay;
        az += fieldForce.az;
      }
    }
    if (on_RESISTANCE) {
      const resForce = applyResistance(iBase, vx, vy, vz, 0.03 * syn[LAW_INDEXES.RESISTANCE], _lawOut);
      if (resForce) {
        ax += resForce.ax;
        ay += resForce.ay;
        az += resForce.az;
      }
    }
    if (on_CAPACITANCE) {
      applyCapacitanceStore(iBase, 0.002);
    }
    if (on_DISCHARGE) {
      const discForce = applyDischarge(iBase, prng, 0.8 * syn[LAW_INDEXES.DISCHARGE], ddx, ddy, ddz, _lawOut);
      if (discForce) {
        ax += discForce.ax;
        ay += discForce.ay;
        az += discForce.az;
      }
    }
    if (on_PLASMA) {
      applyPlasma(iBase, 0.02 * syn[LAW_INDEXES.PLASMA]);
    }

    // ── Information (per-particle) ──
    if (on_STIGMERGY) {
      applyTrailWrite(iBase, px, py, pz, vx, vy, vz);
    }
    if (on_MEMORY) {
      applyMemoryDecay(iBase, 0.995, 0.5);
    }
    if (on_FEEDBACK) {
      const fbForce = applyFeedback(iBase, 0.5 * syn[LAW_INDEXES.FEEDBACK], _lawOut);
      if (fbForce) {
        ax += fbForce.ax;
        ay += fbForce.ay;
        az += fbForce.az;
      }
    }

    // ── 8x16 expansion (per-particle) ──

    // Physics
    if (on_FRICTION) {
      const frForce = applyFriction(view, iBase, 0.05, _lawOut);
      if (frForce) { ax += frForce.ax; ay += frForce.ay; az += frForce.az; }
    }
    if (on_FIELD) {
      const f = applyField(view, iBase, halfWorld, halfWorld, halfWorld, 0.02 * syn[LAW_INDEXES.FIELD], _lawOut);
      if (f) { ax += f.ax; ay += f.ay; az += f.az; }
    }

    // Biology
    if (on_HIBERNATION) {
      const hibForce = applyHibernation(view, iBase, 0.5, _lawOut);
      if (hibForce) { ax += hibForce.ax; ay += hibForce.ay; az += hibForce.az; }
    }
    if (on_IMMUNITY) applyImmunity(view, iBase, 0.5);

    // Chemistry
    if (on_PHOTOLYSIS) applyPhotolysis(view, iBase, 0.5);

    // Thermodynamics
    if (on_ADIABATIC) {
      const adForce = applyAdiabatic(view, iBase, 0.1, _lawOut);
      if (adForce) { ax += adForce.ax; ay += adForce.ay; az += adForce.az; }
    }
    if (on_LATENT_HEAT) applyLatentHeat(view, iBase, 0.1);
    if (on_RUNAWAY) applyRunaway(view, iBase, 0.1);

    // Metaphysics
    if (on_CONSCIOUSNESS) applyConsciousness(view, iBase, 0.5);

    // Electromagnetism
    if (on_ANTENNA) applyAntenna(view, iBase, 0.5);
    if (on_SHIELDING) applyShielding(view, iBase, 0.5);

    // Information
    if (on_ENCRYPTION) applyEncryption(view, iBase, 0.5);

    // Quantum
    if (on_SUPERPOSITION) {
      const supForce = applySuperposition(view, iBase, 0.05, prng, _lawOut);
      if (supForce) { ax += supForce.ax; ay += supForce.ay; az += supForce.az; }
    }
    if (on_TUNNELING) applyTunneling(view, iBase, 0.5, prng);
    if (on_DECOHERENCE) {
      const decForce = applyDecoherence(view, iBase, 0.1, _lawOut);
      if (decForce) { ax += decForce.ax; ay += decForce.ay; az += decForce.az; }
    }
    if (on_WAVE_PARTICLE) {
      const wpForce = applyWaveParticle(view, iBase, 0.1, _lawOut);
      if (wpForce) { ax += wpForce.ax; ay += wpForce.ay; az += wpForce.az; }
    }
    if (on_UNCERTAINTY) {
      const uncForce = applyUncertainty(view, iBase, 0.1, prng, _lawOut);
      if (uncForce) { ax += uncForce.ax; ay += uncForce.ay; az += uncForce.az; }
    }
    if (on_TELEPORT) applyTeleport(view, iBase, 0.5, prng);
    if (on_PLANCK) applyPlanck(view, iBase, 0.5);
    if (on_SPIN) {
      const spinForce = applySpin(view, iBase, 0.05, prng, _lawOut);
      if (spinForce) { ax += spinForce.ax; ay += spinForce.ay; az += spinForce.az; }
    }
    if (on_SPECTRAL) applySpectral(view, iBase, 0.5);
    if (on_WAVEFUNCTION) applyWavefunction(view, iBase, 0.5);
    if (on_HYPERPLANE) {
      const hypForce = applyHyperplane(view, iBase, 1.0, _lawOut);
      if (hypForce) { ax += hypForce.ax; ay += hypForce.ay; az += hypForce.az; }
    }

    px = view[iBase + S.POS_X] + softbodyDX;
    py = view[iBase + S.POS_Y] + softbodyDY;
    pz = view[iBase + S.POS_Z] + softbodyDZ;

    // ── New law types (per-particle) ──
    if (on_ENTANGLEMENT) {
      applyEntanglement(iBase);
    }

    if (on_HISTORY) {
      applyHistoryWrite(iBase, px, py, pz, worldSize);
      const histForce = applyHistoryForce(iBase, px, py, pz, worldSize, 0.8 * syn[LAW_INDEXES.HISTORY], _lawOut);
      if (histForce) {
        ax += histForce.ax;
        ay += histForce.ay;
        az += histForce.az;
      }
    }

    // ── Field system (v8.2 E.1): ambient medium forces ──
    if (fieldsOn) {
      const ff = sampleFieldForces(fieldSystem, px, py, pz, WP, _fieldOut);
      ax += ff.ax;
      ay += ff.ay;
      az += ff.az;
      const wf = wellForce(fieldSystem, px, py, pz, WP, _wellOut);
      ax += wf.ax;
      ay += wf.ay;
      az += wf.az;
    }

    // ── Drag ──
    if (on_DRAG) {
      const viscosity = (dnaI[DNA_INDEXES.VISCOSITY] || 0.98) * wpViscosity;
      const dragFactor = localTimeStep === 1 ? viscosity : Math.pow(viscosity, localTimeStep);
      const dragCoeff = (1 - dragFactor) * 10;
      const friction = dnaI[DNA_INDEXES.FRICTION] || 0.01;
      const totalDrag = dragCoeff + friction;
      ax -= vx * totalDrag;
      ay -= vy * totalDrag;
      az -= vz * totalDrag;
    }

    // Entropy (jitter)
    if (on_ENTR) {
      const jitter = (dnaI[DNA_INDEXES.JITTER] || 0.05) * wpEntropy;
      const jitterMult = syn[LAW_INDEXES.ENTR];
      ax += (prng() - 0.5) * jitter * jitterMult * localTimeStep;
      ay += (prng() - 0.5) * jitter * jitterMult * localTimeStep;
      az += (prng() - 0.5) * jitter * jitterMult * 0.3 * localTimeStep;
    }

    // ── Inertial force scaling (MASS_INERTIA / Mechanics INERTIA) ──
    if (on_MASS_INERTIA) {
      const mi = applyMassInertia(view, iBase, ax, ay, az, 0.5 * syn[LAW_INDEXES.MASS_INERTIA], _lawOut);
      if (mi) { ax = mi.ax; ay = mi.ay; az = mi.az; }
    }
    if (on_INERTIA) {
      const inr = applyInertia(view, iBase, ax, ay, az, 1.0, _lawOut);
      if (inr) { ax = inr.ax; ay = inr.ay; az = inr.az; }
    }

    // ── Force clamping ──
    ax *= forceScaleCfg;
    ay *= forceScaleCfg;
    az *= forceScaleCfg;
    const forceMagSq = ax * ax + ay * ay + az * az;
    if (forceMagSq > forceCapCfg * forceCapCfg) {
      const scale = forceCapCfg / Math.sqrt(forceMagSq);
      ax *= scale;
      ay *= scale;
      az *= scale;
    }

    // ── Integration: velocity (apply forces) ──
    const inertia = dnaI[DNA_INDEXES.INERTIA] || 1.0;
    const invMassInertia = localTimeStep / (mass * inertia);
    vx = view[iBase + S.VEL_X];
    vy = view[iBase + S.VEL_Y];
    vz = view[iBase + S.VEL_Z];
    vx += ax * invMassInertia;
    vy += ay * invMassInertia;
    vz += az * invMassInertia;

    // Will — self-propulsion (applies boost along current velocity)
    if (on_WILL) {
      const preWillVx = view[iBase + S.VEL_X];
      const preWillVy = view[iBase + S.VEL_Y];
      const preWillVz = view[iBase + S.VEL_Z];
      applyWill(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.WILL]);
      vx += view[iBase + S.VEL_X] - preWillVx;
      vy += view[iBase + S.VEL_Y] - preWillVy;
      vz += view[iBase + S.VEL_Z] - preWillVz;
    }

    // ── Global drag multiplier (goal-engine tunable) — gated by DRAG ──
    if (on_DRAG) {
      vx *= dragMultCfg;
      vy *= dragMultCfg;
      vz *= dragMultCfg;
    }

    // ── World params: WIND (constant +X drift) + DAMPING (global decay) ──
    const worldDamp = localTimeStep === dt ? globalWorldDamp : Math.pow(wpDampingBase, localTimeStep);
    if (worldDamp !== 1) {
      vx *= worldDamp;
      vy *= worldDamp;
      vz *= worldDamp;
    }
    if (wpWind) vx += wpWind * 0.5 * localTimeStep;

    // ── TORQUE DNA: rotational momentum ──
    const torque = dnaI[DNA_INDEXES.TORQUE] || 0;
    if (torque > 0.001 || torque < -0.001) {
      const ang = torque * 0.02 * localTimeStep;
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const tvx = vx * c - vy * s;
      const tvy = vx * s + vy * c;
      vx = tvx;
      vy = tvy;
    }

    // ── Integration: position ──
    px += vx * localTimeStep;
    py += vy * localTimeStep;
    pz += vz * localTimeStep;

    // ── Velocity clamping ──
    const dnaMaxVel = dnaI[DNA_INDEXES.MAX_VELOCITY] || MAX_VELOCITY;
    const velLimit = dnaMaxVel < MAX_VELOCITY ? dnaMaxVel : MAX_VELOCITY;
    const speedSq = vx * vx + vy * vy + vz * vz;
    if (speedSq > velLimit * velLimit) {
      const vScale = velLimit / Math.sqrt(speedSq);
      vx *= vScale;
      vy *= vScale;
      vz *= vScale;
    }

    // ── Toroidal wrapping ──
    if (wpToroidal) {
      if (px < 0 || px >= worldSize) px = ((px % worldSize) + worldSize) % worldSize;
      if (py < 0 || py >= worldSize) py = ((py % worldSize) + worldSize) % worldSize;
      if (pz < 0 || pz >= worldSize) pz = ((pz % worldSize) + worldSize) % worldSize;
    } else {
      if (px < 0) { px = 0; vx = Math.abs(vx) * wpWallReflect; }
      else if (px >= worldSize) { px = worldSize - 0.01; vx = -Math.abs(vx) * wpWallReflect; }
      if (py < 0) { py = 0; vy = Math.abs(vy) * wpWallReflect; }
      else if (py >= worldSize) { py = worldSize - 0.01; vy = -Math.abs(vy) * wpWallReflect; }
      if (pz < 0) { pz = 0; vz = Math.abs(vz) * wpWallReflect; }
      else if (pz >= worldSize) { pz = worldSize - 0.01; vz = -Math.abs(vz) * wpWallReflect; }
    }

    // ── Field medium: portals + hard walls (v8.2 E.1) ──
    if (fieldsOn && fieldSystem.portals.length > 0) {
      const dest = portalAt(fieldSystem, px, py, pz, _portalOut);
      if (dest) {
        px = dest.x;
        py = dest.y;
        pz = dest.z;
      }
    }
    if (on_COLL && fieldsOn && fieldSystem.hasWalls && !ghostPass) {
      const w = resolveWall(fieldSystem, px, py, pz, vx, vy, vz, _wallOut);
      px = w.px;
      py = w.py;
      pz = w.pz;
      vx = w.vx;
      vy = w.vy;
      vz = w.vz;
    }

    // ── NaN guard ──
    if (
      !Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz) ||
      !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz) ||
      !Number.isFinite(mass)
    ) {
      px = halfWorld + (prng() - 0.5) * 10;
      py = halfWorld + (prng() - 0.5) * 10;
      pz = halfWorld + (prng() - 0.5) * 10;
      vx = 0;
      vy = 0;
      vz = 0;
      mass = 1.0;
    }

    // ── Write back to buffer ──

    // Bond/Polymer non-overlap constraint
    if (hasBondOrPolymer) {
      const sI = view[iBase + S.SPECIES_ID];
      const aff = dnaI[DNA_INDEXES.SPECIES_AFFINITY] || 0;
      const bondAngle = dnaI[DNA_INDEXES.BOND_ANGLE] || 0;
      const angleScale = 1 + Math.min(1, Math.abs(bondAngle) / 120);
      const baseRadI = (dnaI[DNA_INDEXES.BASE_RADIUS] || 5) * 2.5;
      const stiffness = dnaI[DNA_INDEXES.STIFFNESS] || 0.5;
      const rA = view[iBase + S.RADIUS] || 1.0;

      for (let n2 = 0; n2 < savedLimit; n2++) {
        const bj = nb[n2];
        if (bj === i) continue;
        const bPtr = bj * stride;
        if (view[bPtr + S.DEAD] >= 0.5) continue;

        let bx = view[bPtr + S.POS_X] - px;
        let by = view[bPtr + S.POS_Y] - py;
        let bz = view[bPtr + S.POS_Z] - pz;

        if (bx > halfWorld) bx -= worldSize; else if (bx < -halfWorld) bx += worldSize;
        if (by > halfWorld) by -= worldSize; else if (by < -halfWorld) by += worldSize;
        if (bz > halfWorld) bz -= worldSize; else if (bz < -halfWorld) bz += worldSize;

        const bd2 = bx * bx + by * by + bz * bz;
        const bd = Math.sqrt(bd2 + 0.001);
        const rB = view[bPtr + S.RADIUS] || 1.0;
        const minDist = rA + rB;

        if (bd < minDist) {
          const overlap = minDist - bd;
          const mB = view[bPtr + S.MASS];
          const mTotal = mass + mB;
          const ratio = mB / (mTotal > 0.001 ? mTotal : 0.001);
          const invBd = overlap * ratio / bd;
          px -= bx * invBd;
          py -= by * invBd;
          pz -= bz * invBd;
        }

        if (on_BOND) {
          const sB = view[bPtr + S.SPECIES_ID];
          if ((sI === sB && aff >= 0) || (sI !== sB && aff < 0)) {
            const eqDist = (baseRadI + (view[bPtr + S.DNA_CACHE_START + DNA_INDEXES.BASE_RADIUS] || 5) * 2.5) * angleScale;
            if (bd > eqDist && bd > 0.1) {
              const pull = (bd - eqDist) * stiffness * 0.075 / bd;
              px += bx * pull;
              py += by * pull;
              pz += bz * pull;
            }
          }
        }
      }
    }

    // Final NaN guard — the bond/polymer block runs after the first guard
    if (
      !Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz) ||
      !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz) ||
      !Number.isFinite(mass)
    ) {
      px = halfWorld; py = halfWorld; pz = halfWorld;
      vx = 0; vy = 0; vz = 0; mass = 1.0;
    }
    view[iBase + S.POS_X] = px;
    view[iBase + S.POS_Y] = py;
    view[iBase + S.POS_Z] = pz;
    view[iBase + S.VEL_X] = vx;
    view[iBase + S.VEL_Y] = vy;
    view[iBase + S.VEL_Z] = vz;
    mass = view[iBase + S.MASS];
    view[iBase + S.MASS] = mass;
    view[iBase + S.AGE] = (view[iBase + S.AGE] || 0) + localTimeStep;

    // ── Signal decay (emission + decay, gated by COMMS law) ──
    if (on_COMMS) {
      applySignalDecay(lawState, view, iBase, dnaI, localTimeStep);
    }

    // ── Life cycle ──
    if (on_LIFE) {
      applyLifeCycle(lawState, view, iBase, dnaI, localTimeStep, prng, lifeDeathRate, dnaBuffer);
    }

    // ── Glow ──
    if (on_GLOW) {
      applyGlowEffect(lawState, view, iBase, dnaI, localTimeStep, syn[LAW_INDEXES.GLOW]);
    }

    // ── Genotype ──
    if (on_GENOTYPE) {
      applyGenotypeMutation(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.GENOTYPE], prng, dnaBuffer, tickNow);
    }

    // ── Radiation ──
    if (on_RADIATION) {
      applyRadiationDamage(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.RADIATION], prng, tickNow);
    }

    // ── Phenotype ──
    if (on_PHENOTYPE) {
      applyPhenotype(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.PHENOTYPE]);
    }

    // ── Oxidation ──
    if (on_OXIDATION) {
      applyOxidationEffect(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.OXIDATION]);
    }

    // ── Isomerization ──
    if (on_ISOMERIZATION) {
      applyIsomerization(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.ISOMERIZATION], prng, stride);
    }

    // ── Phase Radiation ──
    if (on_PHASE_RADIATION) {
      applyPhaseRadiation(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.PHASE_RADIATION]);
    }

    // ── Sublimation ──
    if (on_SUBLIMATION) {
      applySublimation(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.SUBLIMATION], prng);
    }

    // ── Thermal jitter (HEAT) ──
    if (on_HEAT) {
      applyThermalJitter(lawState, view, iBase, localTimeStep, heatSynergy, prng);
    }

    // ── Cold damping (COLD) ──
    if (on_COLD) {
      applyColdDamping(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.COLD]);
    }

    // ── Convection ──
    if (on_CONVECTION) {
      applyConvection(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.CONVECTION]);
    }

    // ── Reproduction ──
    if (on_REPRO) {
      const offspring = applyReproduction(lawState, view, iBase, dnaI, prng, reproBirthRate, dnaBuffer, localTimeStep);
      if (offspring) {
        _offspringRing[_ringWrite] = offspring;
        _ringWrite = (_ringWrite + 1) % OFFSPRING_RING_SIZE;
      }
    }

    // ── Update radius from mass ──
    const baseRadius = dnaI[DNA_INDEXES.BASE_RADIUS] || 2.0;
    let radiusOut = baseRadius * Math.cbrt(mass);
    if (on_PHENOTYPE) {
      const energy = view[iBase + S.ENERGY];
      if (Number.isFinite(energy)) {
        radiusOut *= 1 + (energy / 200 - 0.5) * 0.5 * syn[LAW_INDEXES.PHENOTYPE];
      }
    }
    view[iBase + S.RADIUS] = radiusOut;

    // ── Expansion ──
    if (on_EXPANSION) applyExpansion(view, iBase, 0.1);

    // ── Melt / Boil / Condense / Deposit / Exothermic ──
    if (on_MELT) applyMelt(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.MELT], dnaBuffer);
    if (on_BOIL) applyBoil(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.BOIL], prng);
    if (on_CONDENSE) applyCondense(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.CONDENSE]);
    if (on_DEPOSIT) applyDeposit(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.DEPOSIT]);
    if (on_EXOTHERMIC) applyExothermic(lawState, view, iBase, localTimeStep, syn[LAW_INDEXES.EXOTHERMIC]);

  }

  // ── History — advance the memory-field clock once per solve ──
  if (active[LAW_INDEXES.HISTORY]) {
    applyHistoryCalc();
  }

  // Per-law timing: record total tick time.
  if (_benchMode) {
    _lastTickUs = (performance.now() - _tickStart) * 1000;
  }
}

// ── Offspring Ring Buffer ──

const OFFSPRING_RING_SIZE = 256;
const _offspringRing = new Array(OFFSPRING_RING_SIZE);
let _ringWrite = 0;
let _ringRead = 0;

/**
 * Drain any offspring produced during the last solve tick.
 * @returns {object[]} Array of offspring data objects
 */
export function drainOffspring() {
  const result = [];
  while (_ringRead !== _ringWrite) {
    const offspring = _offspringRing[_ringRead];
    if (offspring) result.push(offspring);
    _offspringRing[_ringRead] = null;
    _ringRead = (_ringRead + 1) % OFFSPRING_RING_SIZE;
  }
  return result;
}

/**
 * Reset the offspring ring (call on init/restart).
 */
export function resetOffspringRing() {
  _ringWrite = 0;
  _ringRead = 0;
  for (let i = 0; i < OFFSPRING_RING_SIZE; i++) {
    _offspringRing[i] = null;
  }
}

/**
 * Read DNA parameters for a species from the DNA buffer.
 * Returns an array of 42 float values.
 *
 * @param {Uint16Array} dnaBuffer - Species DNA buffer [64 × 64]
 * @param {number} speciesId - Species index (0-63)
 * @returns {number[]}
 */
export function readSpeciesDNA(dnaBuffer, speciesId) {
  const base = speciesId * 64;
  const dna = new Array(42);
  for (let d = 0; d < 42; d++) {
    dna[d] = dnaBuffer[base + d] || 0;
  }
  return dna;
}
