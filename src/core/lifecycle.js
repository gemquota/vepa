/**
 * Simulation lifecycle contract (cards 16/19/29 deduped milestone).
 *
 * States: INITIALIZING -> READY -> RUNNING <-> PAUSED
 *         RUNNING/PAUSED/READY -> RESETTING -> READY/RUNNING/FAILED
 *         any -> FAILED -> RECOVERING -> READY/FAILED
 * Invalid transitions are rejected (transition throws; tryTransition
 * returns false) rather than silently manufacturing a success state.
 * This module makes no emergence/performance claim; it only names
 * which operational state the simulation is in.
 */
export const LIFECYCLE_STATES = Object.freeze([
  'INITIALIZING', 'READY', 'RUNNING', 'PAUSED', 'RESETTING', 'FAILED', 'RECOVERING',
]);

export const LIFECYCLE_TRANSITIONS = Object.freeze({
  INITIALIZING: Object.freeze(['READY', 'FAILED']),
  READY: Object.freeze(['RUNNING', 'RESETTING', 'FAILED']),
  RUNNING: Object.freeze(['PAUSED', 'RESETTING', 'FAILED']),
  PAUSED: Object.freeze(['RUNNING', 'RESETTING', 'FAILED']),
  RESETTING: Object.freeze(['READY', 'RUNNING', 'FAILED']),
  FAILED: Object.freeze(['RECOVERING', 'RESETTING']),
  RECOVERING: Object.freeze(['READY', 'FAILED']),
});

export class Lifecycle {
  constructor(initial = 'INITIALIZING') {
    if (!LIFECYCLE_STATES.includes(initial)) throw new RangeError(`unknown lifecycle state: ${initial}`);
    this.state = initial;
    this.history = [initial];
  }
  can(to) { return (LIFECYCLE_TRANSITIONS[this.state] || []).includes(to); }
  transition(to) {
    if (!this.can(to)) throw new RangeError(`invalid lifecycle transition ${this.state} -> ${to}`);
    this.state = to;
    this.history.push(to);
    return to;
  }
  /** Non-throwing variant for event handlers; returns success. */
  tryTransition(to) {
    if (to === this.state) return true;
    if (!this.can(to)) return false;
    this.transition(to);
    return true;
  }
}

/** Zero is a measurement; null/undefined/NaN is unavailable. Never conflate. */
export function metricLabel(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return 'unavailable';
  return String(value);
}
export default Lifecycle;
