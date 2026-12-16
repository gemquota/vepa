// VEPA4 — Slate Mechanics laws
import { STRIDE_INDEXES as S } from '../../constants.js';

const clamp = (v, lo = -50, hi = 50) => Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : 0;
const mass = (view, base) => Math.max(0.001, Number.isFinite(view[base + S.MASS]) ? view[base + S.MASS] : 0.001);

export function applyContact(view, i, j, dx, dy, dz, dist, k = 1, out = null) {
  const overlap = (view[i + S.RADIUS] || 0) + (view[j + S.RADIUS] || 0) - dist;
  if (overlap <= 0) return null;
  const inv = 1 / Math.max(dist, 1e-6);
  const force = overlap * k / (mass(view, i) + mass(view, j));
  const ax = clamp(-dx * inv * force);
  const ay = clamp(-dy * inv * force);
  const az = clamp(-dz * inv * force);
  if (out) { out.ax = ax; out.ay = ay; out.az = az; return out; }
  return { ax, ay, az };
}

export function applyMomentum(view, i, j, k = 0.04, out = null) {
  const mi = mass(view, i), mj = mass(view, j);
  const scale = k * mj / (mi + mj);
  const dvx = (view[j + S.VEL_X] || 0) - (view[i + S.VEL_X] || 0);
  const dvy = (view[j + S.VEL_Y] || 0) - (view[i + S.VEL_Y] || 0);
  const dvz = (view[j + S.VEL_Z] || 0) - (view[i + S.VEL_Z] || 0);
  const ax = clamp(dvx * scale), ay = clamp(dvy * scale), az = clamp(dvz * scale);
  if (out) { out.ax = ax; out.ay = ay; out.az = az; return out; }
  return { ax, ay, az };
}

export function applyInertia(view, i, ax, ay, az, k = 0.02, out = null) {
  const m = mass(view, i);
  const fax = clamp(ax * k / m), fay = clamp(ay * k / m), faz = clamp(az * k / m);
  if (out) { out.ax = fax; out.ay = fay; out.az = faz; return out; }
  return { ax: fax, ay: fay, az: faz };
}

export function applyTorque(view, i, j, dx, dy, dz, k = 0.01, out = null) {
  const rvx = view[j + S.VEL_X] - view[i + S.VEL_X];
  const rvy = view[j + S.VEL_Y] - view[i + S.VEL_Y];
  const rvz = view[j + S.VEL_Z] - view[i + S.VEL_Z];
  const ax = clamp((dy * rvz - dz * rvy) * k);
  const ay = clamp((dz * rvx - dx * rvz) * k);
  const az = clamp((dx * rvy - dy * rvx) * k);
  if (out) { out.ax = ax; out.ay = ay; out.az = az; return out; }
  return { ax, ay, az };
}

export function applyConstraint(view, i, j, dx, dy, dz, dist, k = 0.03, out = null) {
  const target = (view[i + S.RADIUS] || 0) + (view[j + S.RADIUS] || 0) + 0.5;
  const error = dist - target;
  const inv = 1 / Math.max(dist, 1e-6);
  const force = error * k;
  const ax = clamp(dx * inv * force), ay = clamp(dy * inv * force), az = clamp(dz * inv * force);
  if (out) { out.ax = ax; out.ay = ay; out.az = az; return out; }
  return { ax, ay, az };
}

export function applyFragmentation(view, i, j, dx, dy, dz, dist, k = 0.02, out = null) {
  const rel = Math.hypot((view[i + S.VEL_X] || 0) - (view[j + S.VEL_X] || 0), (view[i + S.VEL_Y] || 0) - (view[j + S.VEL_Y] || 0), (view[i + S.VEL_Z] || 0) - (view[j + S.VEL_Z] || 0));
  const threshold = 2 + Math.min(8, (view[i + S.ARMOR] || 0) + (view[j + S.ARMOR] || 0));
  if (rel <= threshold || dist <= 0) return null;
  const inv = 1 / dist;
  const force = (rel - threshold) * k;
  const ax = clamp(-dx * inv * force), ay = clamp(-dy * inv * force), az = clamp(-dz * inv * force);
  if (out) { out.ax = ax; out.ay = ay; out.az = az; return out; }
  return { ax, ay, az };
}

export function applyTopology(view, i, j, dx, dy, dz, dist, k = 0.01, out = null) {
  const bonds = (view[i + S.BOND_COUNT] || 0) - (view[j + S.BOND_COUNT] || 0);
  const inv = 1 / Math.max(dist, 1e-6);
  const force = bonds * k;
  const ax = clamp(dx * inv * force), ay = clamp(dy * inv * force), az = clamp(dz * inv * force);
  if (out) { out.ax = ax; out.ay = ay; out.az = az; return out; }
  return { ax, ay, az };
}

export function applyAdhesion(view, i, j, dx, dy, dz, dist, k = 0.015, out = null) {
  const contact = (view[i + S.RADIUS] || 0) + (view[j + S.RADIUS] || 0) + 2;
  if (dist > contact) return null;
  const inv = 1 / Math.max(dist, 1e-6);
  const force = (contact - dist) * k;
  const ax = clamp(dx * inv * force), ay = clamp(dy * inv * force), az = clamp(dz * inv * force);
  if (out) { out.ax = ax; out.ay = ay; out.az = az; return out; }
  return { ax, ay, az };
}
