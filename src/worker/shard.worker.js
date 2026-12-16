// ============================================================================
// VEPA4 — Shard Slice Worker (Multi-Worker Shard Sharding)
// Executes physics ticks for an assigned slice of Chaos Multiplex shards in
// parallel off the main thread over SharedArrayBuffer particle views.
// ============================================================================

import { solve, drainOffspring, resetOffspringRing } from '../physics/solver.js';
import { createLawState } from '../state/lawState.js';
import { PARTICLE_STRIDE, WORLD_SIZE } from '../constants.js';
import { runtimeConfig } from '../state/runtimeConfig.js';
import { SplitMix32 } from '../core/prng.js';
import { swapFieldCache, commitFieldCache } from '../physics/fields.js';

let generation = 0;
let shards = []; // [{ id, view, dna, laws, count, worldSize, worldParams, prng, fieldSlot }]
let shardById = new Map();

self.onmessage = function onShardWorkerMessage(event) {
  const msg = event.data;
  if (!msg || !msg.type) return;

  if (msg.type === 'INIT') {
    generation = msg.generation | 0;
    shards = (msg.shards || []).map((s) => {
      const laws = createLawState();
      laws.lowFlags[0] = (s.laws && s.laws.low) || 0;
      laws.highFlags[0] = (s.laws && s.laws.high) || 0;
      laws.extFlags[0] = (s.laws && s.laws.ext) || 0;
      laws.quadFlags[0] = (s.laws && s.laws.quad) || 0;
      if (laws.pentaFlags && s.laws && s.laws.penta !== undefined) {
        laws.pentaFlags[0] = s.laws.penta || 0;
      }
      return {
        id: s.id | 0,
        view: new Float32Array(s.buffer),
        dna: new Uint16Array(s.dna),
        laws,
        count: s.count | 0,
        worldSize: s.worldSize || WORLD_SIZE,
        worldParams: s.worldParams ? { ...s.worldParams } : null,
        prng: new SplitMix32(s.seed | 0),
        fieldSlot: { system: null, fp: '' },
      };
    });
    shardById = new Map(shards.map((sh) => [sh.id, sh]));
    self.postMessage({ type: 'INIT_COMPLETE', generation, count: shards.length });
    return;
  }

  if (msg.type === 'STEP') {
    if ((msg.generation | 0) !== generation) return;
    const substeps = Math.max(1, Math.min(8, Math.round(msg.substeps) || 1));
    const subDt = (msg.dt || 0.25) / substeps;
    const counts = msg.counts || null;
    const savedWP = runtimeConfig.worldParams;
    const results = [];

    try {
      for (let idx = 0; idx < shards.length; idx++) {
        const sh = shards[idx];
        const count = counts && counts[idx] !== undefined ? (counts[idx] | 0) : sh.count;
        sh.count = count;
        if (count <= 0) continue;
        if (sh.worldParams) runtimeConfig.worldParams = sh.worldParams;
        const prevFields = swapFieldCache(sh.fieldSlot);
        const allOffspring = [];
        try {
          for (let step = 0; step < substeps; step++) {
            resetOffspringRing();
            solve(
              sh.view,
              count,
              PARTICLE_STRIDE,
              sh.laws,
              sh.dna,
              sh.worldSize,
              subDt,
              () => sh.prng.next(),
            );
            const spawned = drainOffspring();
            if (spawned.length) {
              for (let o = 0; o < spawned.length; o++) allOffspring.push(spawned[o]);
            }
          }
        } finally {
          commitFieldCache(sh.fieldSlot, prevFields);
        }
        results.push({ id: sh.id, offspring: allOffspring });
      }
    } finally {
      runtimeConfig.worldParams = savedWP;
    }

    self.postMessage({ type: 'STEP_COMPLETE', generation, results });
    return;
  }

  if (msg.type === 'CLEAR') {
    generation++;
    shards = [];
    shardById.clear();
  }
};
