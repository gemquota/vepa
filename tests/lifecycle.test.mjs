// Lifecycle + seeded-chaos determinism (node --test, no install needed).
// Full vitest suite: npm ci && npm test (not run by this milestone).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lifecycle, metricLabel } from '../src/core/lifecycle.js';
import { SplitMix32 } from '../src/core/prng.js';

test('lifecycle happy path: init -> ready -> running <-> paused -> resetting -> running', () => {
  const l = new Lifecycle();
  assert.equal(l.state, 'INITIALIZING');
  l.transition('READY'); l.transition('RUNNING'); l.transition('PAUSED');
  l.transition('RUNNING'); l.transition('RESETTING'); l.transition('RUNNING');
  assert.deepEqual(l.history, ['INITIALIZING','READY','RUNNING','PAUSED','RUNNING','RESETTING','RUNNING']);
});

test('invalid transitions rejected, not silently accepted', () => {
  const l = new Lifecycle();
  assert.throws(() => l.transition('RUNNING'), RangeError);
  assert.equal(l.tryTransition('PAUSED'), false);
  assert.equal(l.state, 'INITIALIZING');
  l.transition('FAILED'); l.transition('RECOVERING'); l.transition('READY');
  assert.throws(() => new Lifecycle('BOGUS'), RangeError);
});

test('zero metric is distinguishable from unavailable', () => {
  assert.equal(metricLabel(0), '0');
  assert.equal(metricLabel(null), 'unavailable');
  assert.equal(metricLabel(undefined), 'unavailable');
  assert.equal(metricLabel(NaN), 'unavailable');
});

test('seeded chaos sequence is reproducible; different seed differs', () => {
  const seq = (seed) => { const r = new SplitMix32(seed); return Array.from({length: 20}, () => r.next()); };
  assert.deepEqual(seq(1234), seq(1234));
  assert.notDeepEqual(seq(1234), seq(4321));
});
