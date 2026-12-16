import { describe, it, expect } from 'vitest';
import {
  PARTICLE_STRIDE, MAX_PARTICLES, STRIDE_INDEXES as S, DNA_INDEXES as D, DNA_RANGES, LAW_INDEXES,
} from '../../src/constants.js';
import { createParticleBuffer } from '../../src/state/particleBuffer.js';
import { createLawState, set, isSet } from '../../src/state/lawState.js';
import { createDNABuffer, loadDefaults } from '../../src/dna/dnaBuffer.js';
import { solve } from '../../src/physics/solver.js';

const WORLD = 2000;
const DT = 0.25;
const rng = () => 0.5;

function makeWorld(count, setup) {
  const buf = createParticleBuffer(MAX_PARTICLES, PARTICLE_STRIDE);
  const view = buf.view;
  const dna = createDNABuffer();
  loadDefaults(dna, DNA_RANGES);
  for (let i = 0; i < count; i++) {
    const b = i * PARTICLE_STRIDE;
    view[b + S.POS_X] = 1000;
    view[b + S.POS_Y] = 1000;
    view[b + S.POS_Z] = 1000;
    view[b + S.VEL_X] = 0; view[b + S.VEL_Y] = 0; view[b + S.VEL_Z] = 0;
    view[b + S.MASS] = 1.5;
    view[b + S.SPECIES_ID] = 0;
    view[b + S.DEAD] = 0;
    view[b + S.AGE] = 0;
    view[b + S.ENERGY] = 100;
    view[b + S.SIGNAL] = 0;
    view[b + S.HUNGER] = 0;
    view[b + S.ARMOR] = 0;
    view[b + S.TEMPERATURE] = 0;
    view[b + S.CHARGE] = 0;
    view[b + S.RADIUS] = 0.6;
    view[b + S.ENTANGLE_ID] = -1;
    view[b + S.ENTANGLE_PHASE] = 0;
    for (let d = 0; d < 42; d++) {
      const r = DNA_RANGES[d] || { min: -1, max: 1 };
      view[b + S.DNA_CACHE_START + d] = r.default ?? 0;
    }
    if (setup) setup(view, dna, b, i);
  }
  return { view, dna };
}

describe('Batch 22 — HORIZON / RADIATION_PRESSURE / MASS_INERTIA / FIELD (indices 84-87)', () => {
  it('HORIZON: attracts particles inside massive body capture radius', () => {
    const { view, dna } = makeWorld(2, (v, dna, b, i) => {
      if (i === 0) {
        v[b + S.POS_X] = 1000;
        v[b + S.MASS] = 1.0;
      } else {
        v[b + S.POS_X] = 1005;
        v[b + S.MASS] = 100.0;
      }
    });
    const laws = createLawState();
    set(laws, LAW_INDEXES.HORIZON);
    expect(isSet(laws, LAW_INDEXES.HORIZON)).toBe(true);
    solve(view, 2, PARTICLE_STRIDE, laws, dna, WORLD, DT, rng);
    expect(view[S.VEL_X]).toBeGreaterThan(0);
  });

  it('HORIZON gate: without HORIZON, mass separation stays zero', () => {
    const { view, dna } = makeWorld(2, (v, dna, b, i) => {
      v[b + S.POS_X] = i === 0 ? 1000 : 1005;
      if (i === 1) v[b + S.MASS] = 100.0;
    });
    const laws = createLawState();
    set(laws, LAW_INDEXES.ISOMERIZATION);
    solve(view, 2, PARTICLE_STRIDE, laws, dna, WORLD, DT, rng);
    expect(view[S.VEL_X]).toBe(0);
  });

  it('RADIATION_PRESSURE: pushes particles away from energetic neighbours', () => {
    const { view, dna } = makeWorld(2, (v, dna, b, i) => {
      if (i === 0) {
        v[b + S.POS_X] = 1000;
        v[b + S.ENERGY] = 0;
      } else {
        v[b + S.POS_X] = 1005;
        v[b + S.ENERGY] = 180;
      }
    });
    const laws = createLawState();
    set(laws, LAW_INDEXES.RADIATION_PRESSURE);
    expect(isSet(laws, LAW_INDEXES.RADIATION_PRESSURE)).toBe(true);
    solve(view, 2, PARTICLE_STRIDE, laws, dna, WORLD, DT, rng);
    expect(view[S.VEL_X]).toBeLessThan(0);
  });

  it('MASS_INERTIA: heavier bodies accelerate less under an equal applied force', () => {
    const run = (massVal) => {
      const { view, dna } = makeWorld(1, (v, dna, b) => {
        v[b + S.POS_X] = 500;
        v[b + S.MASS] = massVal;
        v[b + S.DNA_CACHE_START + D.POLARITY] = 1;
      });
      const laws = createLawState();
      set(laws, LAW_INDEXES.ELECTRIC_FIELD);
      set(laws, LAW_INDEXES.MASS_INERTIA);
      expect(isSet(laws, LAW_INDEXES.MASS_INERTIA)).toBe(true);
      solve(view, 1, PARTICLE_STRIDE, laws, dna, WORLD, DT, rng);
      return view[S.VEL_X];
    };
    expect(run(1)).toBeGreaterThan(run(20));
  });

  it('FIELD: pulls off-center particles toward the world centre independent of neighbour count', () => {
    const run = (count) => {
      const { view, dna } = makeWorld(count, (v, dna, b, i) => {
        v[b + S.POS_X] = i === 0 ? 700 : 705;
        v[b + S.POS_Y] = 1000;
        v[b + S.POS_Z] = 1000;
      });
      const laws = createLawState();
      set(laws, LAW_INDEXES.FIELD);
      expect(isSet(laws, LAW_INDEXES.FIELD)).toBe(true);
      solve(view, count, PARTICLE_STRIDE, laws, dna, WORLD, DT, rng);
      return view[S.VEL_X];
    };
    const v1 = run(1);
    const v4 = run(4);
    expect(v1).toBeGreaterThan(0);
    expect(v4).toBeCloseTo(v1, 6);
  });

  it('FIELD gate: without FIELD, no central pull', () => {
    const { view, dna } = makeWorld(1, (v, dna, b) => {
      v[b + S.POS_X] = 700;
      v[b + S.POS_Y] = 1000;
    });
    const laws = createLawState();
    set(laws, LAW_INDEXES.ISOMERIZATION);
    solve(view, 1, PARTICLE_STRIDE, laws, dna, WORLD, DT, rng);
    expect(view[S.VEL_X]).toBe(0);
    expect(view[S.POS_X]).toBe(700);
  });

  it('INERTIA (Mechanics 130): attenuates force response by particle mass in solver', () => {
    const run = (withInertia) => {
      const { view, dna } = makeWorld(1, (v, dna, b) => {
        v[b + S.POS_X] = 700;
        v[b + S.MASS] = 4.0;
        v[b + S.DNA_CACHE_START + D.POLARITY] = 1;
      });
      const laws = createLawState();
      set(laws, LAW_INDEXES.ELECTRIC_FIELD);
      if (withInertia) set(laws, LAW_INDEXES.INERTIA);
      solve(view, 1, PARTICLE_STRIDE, laws, dna, WORLD, DT, rng);
      return view[S.VEL_X];
    };
    const withoutInr = run(false);
    const withInr = run(true);
    expect(withoutInr).toBeGreaterThan(0);
    expect(withInr).toBeCloseTo(withoutInr / 4.0, 5);
  });
});
