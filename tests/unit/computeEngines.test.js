import { describe, expect, it, afterEach } from 'vitest';
import { gpuComputeForces, gpuComputeForcesSync } from '../../src/physics/gpuCompute.js';
import { fmmGravity } from '../../src/physics/fmm.js';
import { solve } from '../../src/physics/solver.js';
import { createLawState, set as lawSet } from '../../src/state/lawState.js';
import { LAW_INDEXES } from '../../src/constants.js';
import { runtimeConfig } from '../../src/state/runtimeConfig.js';
import { SplitMix32 } from '../../src/core/prng.js';
import { createWorldParams } from '../../src/state/worldParams.js';

const STRIDE = 100;
const WORLD = 100;

function cloud(count) {
  const view = new Float32Array(count * STRIDE);
  for (let i = 0; i < count; i++) {
    const b = i * STRIDE;
    view[b] = 10 + i * 7;
    view[b + 1] = 20 + i * 3;
    view[b + 2] = 30 + i * 5;
    view[b + 6] = 1 + i * 0.1;
    view[b + 56] = 1;
  }
  return view;
}

function makeMockGPU() {
  globalThis.GPUBufferUsage = globalThis.GPUBufferUsage || {
    STORAGE: 1, COPY_SRC: 2, COPY_DST: 4, MAP_READ: 8, UNIFORM: 16,
  };
  globalThis.GPUMapMode = globalThis.GPUMapMode || { READ: 1 };
  let createdBuffers = 0;
  let destroyedBuffers = 0;
  let uniformCopy = null;
  const storageBuffers = [];
  const readBuffers = [];
  const device = {
    createBuffer({ size, usage }) {
      createdBuffers++;
      const backing = new ArrayBuffer(size);
      const buf = {
        size,
        usage,
        destroyed: false,
        _backing: backing,
        destroy() { this.destroyed = true; destroyedBuffers++; },
        async mapAsync() {},
        getMappedRange(off = 0, len = size) { return backing.slice(off, off + len); },
        unmap() {},
      };
      if (usage & globalThis.GPUBufferUsage.MAP_READ) readBuffers.push(buf);
      else if (usage & globalThis.GPUBufferUsage.STORAGE) storageBuffers.push(buf);
      return buf;
    },
    createBindGroup({ entries }) {
      return { entries };
    },
    createCommandEncoder() {
      let copyIdx = 0;
      const expectedVals = [16384, -8192, 32768];
      return {
        beginComputePass() {
          return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
        },
        copyBufferToBuffer(src, srcOff, dst) {
          new Int32Array(dst._backing).fill(expectedVals[copyIdx++] || 0);
        },
        finish() { return {}; },
      };
    },
    queue: {
      writeBuffer(buf, dstOffset, src) {
        if (buf.usage & globalThis.GPUBufferUsage.UNIFORM) {
          const bytes = src instanceof ArrayBuffer ? src : src.buffer;
          uniformCopy = bytes.slice(0);
        }
      },
      submit() {},
    },
  };
  const pipeline = { getBindGroupLayout: () => ({}) };
  return {
    gpu: { device, pipeline },
    stats: () => ({ createdBuffers, destroyedBuffers, uniformCopy, readBuffers, storageBuffers }),
  };
}

afterEach(() => {
  runtimeConfig.gravEngine = 'exact';
  runtimeConfig.computeEngine = 'cpu';
});

describe('compute engine fallbacks', () => {
  it('returns finite deterministic CPU fallback forces', () => {
    const view = cloud(4);
    const pairs = [{ i: 0, j: 1 }, { i: 0, j: 2 }, { i: 1, j: 3 }];
    const a = gpuComputeForcesSync(view, 4, pairs, { worldSize: WORLD, G: 0.2 });
    const b = gpuComputeForcesSync(view, 4, pairs, { worldSize: WORLD, G: 0.2 });
    expect(Array.from(a.fx)).toEqual(Array.from(b.fx));
    expect(Array.from(a.fy)).toEqual(Array.from(b.fy));
    expect(Array.from(a.fz)).toEqual(Array.from(b.fz));
    for (const values of [a.fx, a.fy, a.fz]) {
      expect(values.every(Number.isFinite)).toBe(true);
    }
  });

  it('packs u32 uniform counts and reuses pooled GPU buffers across dispatches', async () => {
    const { gpu, stats } = makeMockGPU();
    const view = cloud(4);
    const pairs = [{ i: 0, j: 1 }, { i: 1, j: 2 }, { i: 2, j: 3 }];
    const params = { worldSize: 1200, G: 0.75, softening: 0.25, maxForce: 40 };

    const res1 = await gpuComputeForces(gpu, view, 4, pairs, params);
    const s1 = stats();
    expect(s1.createdBuffers).toBe(9);
    expect(s1.destroyedBuffers).toBe(0);
    const u32 = new Uint32Array(s1.uniformCopy, 0, 2);
    const f32 = new Float32Array(s1.uniformCopy, 8, 4);
    expect(Array.from(u32)).toEqual([4, 3]);
    expect(Array.from(f32)).toEqual([1200, 0.75, 0.25, 40]);
    expect(res1.fx[0]).toBeCloseTo(1.0, 5);
    expect(res1.fy[0]).toBeCloseTo(-0.5, 5);
    expect(res1.fz[0]).toBeCloseTo(2.0, 5);

    // Second dispatch at same capacity allocates zero new GPUBuffers
    await gpuComputeForces(gpu, view, 4, pairs, params);
    const s2 = stats();
    expect(s2.createdBuffers).toBe(9);
    expect(s2.destroyedBuffers).toBe(0);
  });
});

describe('physics fidelity under legacy quality settings', () => {
  it('keeps identical physics when retired adaptive-quality values differ', () => {
    const originalWorldParams = runtimeConfig.worldParams;
    const laws = createLawState();
    lawSet(laws, LAW_INDEXES.GRAV);

    const baseParams = {
      ...originalWorldParams,
      MAX_INTERACTIONS: 500,
      NEIGHBOR_BUF: 2000,
      AUTO_TUNE: 0,
      GRID_DIM: 12,
      CELL_CAP: 100,
    };

    try {
      runtimeConfig.worldParams = {
        ...baseParams,
        QUALITY_MODE: 1,
        TARGET_FPS: 15,
        PAIRWISE_BUDGET: 8,
      };
      const lowBudgetView = cloud(32);
      solve(lowBudgetView, 32, STRIDE, laws, null, WORLD, 0.1, new SplitMix32(7));

      runtimeConfig.worldParams = {
        ...baseParams,
        QUALITY_MODE: 0,
        TARGET_FPS: 60,
        PAIRWISE_BUDGET: 500,
      };
      const highBudgetView = cloud(32);
      solve(highBudgetView, 32, STRIDE, laws, null, WORLD, 0.1, new SplitMix32(7));

      expect(Array.from(lowBudgetView)).toEqual(Array.from(highBudgetView));
    } finally {
      runtimeConfig.worldParams = originalWorldParams;
    }
  });
});

describe('FMM solver path', () => {
  it('produces finite forces for a toroidal cloud', () => {
    const view = cloud(12);
    const fx = new Float64Array(12);
    const fy = new Float64Array(12);
    const fz = new Float64Array(12);
    const result = fmmGravity(view, STRIDE, 12, WORLD, 0.2, fx, fy, fz);
    expect(result.nCells).toBeGreaterThan(0);
    expect(result.depth).toBeGreaterThan(0);
    expect([...fx, ...fy, ...fz].every(Number.isFinite)).toBe(true);
  });

  it('runs the dedicated fmm engine without corrupting particle state', () => {
    const view = cloud(32);
    const beforeMass = view[6];
    const laws = createLawState();
    lawSet(laws, LAW_INDEXES.GRAV);
    runtimeConfig.gravEngine = 'fmm';
    solve(view, 32, STRIDE, laws, null, WORLD, 0.1, new SplitMix32(7));
    expect(view[6]).toBe(beforeMass);
    for (let i = 0; i < view.length; i++) expect(Number.isFinite(view[i])).toBe(true);
    expect(view.some((value, i) => i % STRIDE === 3 && value !== 0)).toBe(true);
  });
});

describe('physics interaction budget', () => {
  it('does not change solver output when legacy adaptive-quality settings differ', () => {
    const count = 64;
    const initial = new Float32Array(count * STRIDE);
    for (let i = 0; i < count; i++) {
      const b = i * STRIDE;
      initial[b] = 50 + (i % 8) * 0.15;
      initial[b + 1] = 50 + (Math.floor(i / 8) % 8) * 0.15;
      initial[b + 2] = 50 + (i % 4) * 0.15;
      initial[b + 6] = 1;
      initial[b + 56] = 0.6;
    }

    const baselineParams = {
      ...createWorldParams(),
      AUTO_TUNE: 0,
      GRID_DIM: 12,
      CELL_CAP: 100,
      MAX_INTERACTIONS: 500,
      NEIGHBOR_BUF: 2000,
      QUALITY_MODE: 1,
      TARGET_FPS: 15,
      PAIRWISE_BUDGET: 8,
    };
    const originalParams = runtimeConfig.worldParams;
    const originalEngine = runtimeConfig.gravEngine;
    try {
      const adaptiveConfigView = initial.slice();
      const fixedConfigView = initial.slice();
      const adaptiveLaws = createLawState();
      const fixedLaws = createLawState();
      lawSet(adaptiveLaws, LAW_INDEXES.GRAV);
      lawSet(fixedLaws, LAW_INDEXES.GRAV);
      runtimeConfig.gravEngine = 'exact';
      runtimeConfig.worldParams = { ...baselineParams, QUALITY_MODE: 1, TARGET_FPS: 15, PAIRWISE_BUDGET: 8 };
      solve(adaptiveConfigView, count, STRIDE, adaptiveLaws, null, WORLD, 0.1, new SplitMix32(11));
      runtimeConfig.worldParams = { ...baselineParams, QUALITY_MODE: 0, TARGET_FPS: 60, PAIRWISE_BUDGET: 500 };
      solve(fixedConfigView, count, STRIDE, fixedLaws, null, WORLD, 0.1, new SplitMix32(11));
      expect(Array.from(adaptiveConfigView)).toEqual(Array.from(fixedConfigView));
    } finally {
      runtimeConfig.worldParams = originalParams || createWorldParams();
      runtimeConfig.gravEngine = originalEngine;
    }
  });
});
