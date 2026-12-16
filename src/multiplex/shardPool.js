// ============================================================================
// VEPA4 — Multi-Worker Shard Pool (Shard-of-Shards Parallel Dispatcher)
// Partitions `N` Chaos Multiplex shards across `W` dedicated Web Workers
// using zero-copy SharedArrayBuffer particle views so >16× shard grids step
// concurrently across CPU cores without blocking the main animation frame.
// ============================================================================

/**
 * Check whether multi-worker SharedArrayBuffer shard pooling is supported by
 * the current runtime environment and particle storage backing.
 */
export function canUseShardPool(mx) {
  if (typeof Worker === 'undefined' || typeof SharedArrayBuffer === 'undefined') return false;
  const shards = mx && mx.shards;
  if (!shards || !shards.length) return false;
  return shards[0].buffer instanceof SharedArrayBuffer;
}

/**
 * Partition `shards` evenly across `workerCount` slices in round-robin order
 * so heterogeneous shard densities load-balance cleanly across CPU threads.
 */
export function partitionShards(shards, workerCount) {
  const count = Math.max(1, Math.round(workerCount) || 1);
  const buckets = Array.from({ length: count }, () => []);
  for (let i = 0; i < shards.length; i++) {
    buckets[i % count].push(shards[i]);
  }
  return buckets.filter((b) => b.length > 0);
}

/**
 * Compute target worker pool size from hardware concurrency and shard count.
 */
export function computeWorkerCount(totalShards) {
  const hw = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
  const maxWorkers = Math.max(2, Math.min(4, hw >= 4 ? hw - 2 : hw));
  return Math.max(2, Math.min(maxWorkers, Math.max(2, Math.ceil(totalShards / 2))));
}

/**
 * Initialize or re-sync a persistent worker pool on `mx` for the current
 * `mx.shards` generation. Returns true when workers are active.
 */
export function syncShardPool(mx, onSliceComplete) {
  if (!canUseShardPool(mx)) {
    stopShardPool(mx);
    return false;
  }

  const total = mx.shards.length;
  const targetWorkers = computeWorkerCount(total);

  if (!mx._pool) {
    mx._pool = {
      generation: 0,
      workers: [],
      failed: false,
    };
  }
  if (mx._pool.failed) return false;

  const pool = mx._pool;
  pool.generation++;
  const gen = pool.generation;

  try {
    // Grow or shrink worker list to match targetWorkers.
    while (pool.workers.length > targetWorkers) {
      const removed = pool.workers.pop();
      if (removed && removed.worker) removed.worker.terminate();
    }
    while (pool.workers.length < targetWorkers) {
      const w = new Worker(new URL('../worker/shard.worker.js', import.meta.url), { type: 'module' });
      const slot = {
        worker: w,
        ready: false,
        inFlight: false,
        shardIds: [],
        pendingResults: null,
      };
      w.onmessage = (event) => {
        const msg = event.data || {};
        if ((msg.generation | 0) !== pool.generation) return;
        if (msg.type === 'INIT_COMPLETE') {
          slot.ready = true;
          slot.inFlight = false;
        } else if (msg.type === 'STEP_COMPLETE') {
          slot.inFlight = false;
          slot.pendingResults = msg.results || [];
          if (onSliceComplete) onSliceComplete(slot.pendingResults);
        }
      };
      w.onerror = () => {
        pool.failed = true;
        stopShardPool(mx);
      };
      pool.workers.push(slot);
    }

    const slices = partitionShards(mx.shards, pool.workers.length);
    for (let wi = 0; wi < pool.workers.length; wi++) {
      const slot = pool.workers[wi];
      const slice = slices[wi] || [];
      slot.ready = false;
      slot.inFlight = false;
      slot.pendingResults = null;
      slot.shardIds = slice.map((sh) => sh.id);
      slot.worker.postMessage({
        type: 'INIT',
        generation: gen,
        shards: slice.map((sh) => ({
          id: sh.id,
          buffer: sh.buffer,
          dna: sh.dna.buffer.slice(0),
          laws: {
            low: sh.laws.lowFlags[0] || 0,
            high: sh.laws.highFlags[0] || 0,
            ext: (sh.laws.extFlags && sh.laws.extFlags[0]) || 0,
            quad: (sh.laws.quadFlags && sh.laws.quadFlags[0]) || 0,
            penta: (sh.laws.pentaFlags && sh.laws.pentaFlags[0]) || 0,
          },
          count: sh.count,
          worldSize: sh.worldSize,
          worldParams: sh.worldParams ? { ...sh.worldParams } : null,
          seed: (sh.prng && sh.prng.state) || (sh.id + 1),
        })),
      });
    }
    return true;
  } catch {
    pool.failed = true;
    stopShardPool(mx);
    return false;
  }
}

/**
 * Drain completed worker slice results without dispatching a new step yet, so
 * the caller can commit offspring/dead-slot counts before the next STEP.
 */
export function drainShardPool(mx) {
  const pool = mx._pool;
  if (!pool || !pool.workers.length || pool.failed) return [];
  const results = [];
  for (const slot of pool.workers) {
    if (slot.pendingResults) {
      results.push(...slot.pendingResults);
      slot.pendingResults = null;
    }
  }
  return results;
}

/**
 * Dispatch non-blocking `STEP` ticks to all ready, idle workers in the pool.
 */
export function dispatchShardPool(mx, dt, substeps) {
  const pool = mx._pool;
  if (!pool || !pool.workers.length || pool.failed) return 0;
  let dispatched = 0;
  for (const slot of pool.workers) {
    if (!slot.ready || slot.inFlight || !slot.shardIds.length) continue;
    slot.inFlight = true;
    dispatched++;
    const counts = slot.shardIds.map((id) => (mx.shards[id] ? mx.shards[id].count : 0));
    slot.worker.postMessage({
      type: 'STEP',
      generation: pool.generation,
      dt,
      substeps,
      counts,
    });
  }
  return dispatched;
}

/**
 * Dispatch non-blocking `STEP` ticks to idle workers in the pool and drain any
 * completed results. Returns `{ workersActive, dispatched, results }`.
 */
export function stepShardPool(mx, dt, substeps) {
  const pool = mx._pool;
  if (!pool || !pool.workers.length || pool.failed) {
    return { workersActive: false, dispatched: 0, results: [] };
  }
  const results = drainShardPool(mx);
  const dispatched = dispatchShardPool(mx, dt, substeps);
  return { workersActive: true, dispatched, results };
}

/** Tear down all workers held by a multiplex controller. */
export function stopShardPool(mx) {
  if (!mx || !mx._pool) return;
  for (const slot of mx._pool.workers) {
    if (slot && slot.worker) slot.worker.terminate();
  }
  mx._pool.workers = [];
}
