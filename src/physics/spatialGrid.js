// ============================================================================
// VEPA4 — Spatial Hash Grid
// Coarse N³ partitioning for O(N) neighbor lookups in the N-body simulation.
// Resolution (dim), the per-cell insert cap (cellCap) and the neighbor gather
// cap are runtime-tunable performance knobs (SETUP > WORLD > PERFORMANCE);
// the exported defaults preserve the classic 12³ / 100 / unlimited behaviour.
// ============================================================================

import { WORLD_SIZE } from '../constants.js';

export const GRID_DIM = 12;           // default resolution (12³ cells)
export const DEFAULT_CELL_CAP = 100;  // default per-cell insert cap

/**
 * Create an empty spatial grid.
 * @param {number} [dim] - Grid resolution (dim³ cells). Default 12.
 * @param {number} [cellCap] - Max particles retained per cell. Default 100.
 */
export function createGrid(dim = GRID_DIM, cellCap = DEFAULT_CELL_CAP, worldSize = WORLD_SIZE) {
  const effWorldSize = Number.isFinite(worldSize) && worldSize > 0 ? worldSize : WORLD_SIZE;
  const cellSize = effWorldSize / dim;
  const totalCells = dim * dim * dim;
  const cells = new Array(totalCells);
  for (let i = 0; i < totalCells; i++) {
    cells[i] = [];
  }
  return {
    cells,
    counts: new Int32Array(totalCells),
    // Only cells receiving particles need clearing. At high AUTO_TUNE grid
    // dimensions most cells are empty, so tracking the active set avoids a
    // full dim³ scan on every solver tick.
    touched: new Int32Array(totalCells),
    touchedCount: 0,
    cellSize,
    _worldSize: effWorldSize,
    _invCellSize: dim / effWorldSize,
    dim,
    _dim2: dim * dim,
    cellCap,
  };
}

/** Sync grid cell size whenever the caller passes a different worldSize. */
function syncWorldSize(grid, worldSize) {
  if (Number.isFinite(worldSize) && worldSize > 0 && worldSize !== grid._worldSize) {
    grid._worldSize = worldSize;
    grid.cellSize = worldSize / grid.dim;
    grid._invCellSize = grid.dim / worldSize;
  }
}

/**
 * Clear all cells back to empty.
 */
export function clear(grid) {
  const touched = grid.touched;
  const touchedCount = grid.touchedCount;
  const cells = grid.cells;
  const counts = grid.counts;
  for (let i = 0; i < touchedCount; i++) {
    const cellIndex = touched[i];
    cells[cellIndex].length = 0;
    counts[cellIndex] = 0;
  }
  grid.touchedCount = 0;
}

/**
 * Map a world coordinate to a cell coordinate (toroidal) using precomputed 1/cellSize.
 */
function toCellInv(coord, invCellSize, dim) {
  if (!Number.isFinite(coord) || !Number.isFinite(invCellSize) || invCellSize <= 0) return 0;
  let c = Math.floor(coord * invCellSize);
  if (c >= 0 && c < dim) return c | 0;
  c = ((c % dim) + dim) % dim;
  return c | 0;
}

/**
 * Insert a particle into the grid.
 * @param {object} grid - Grid returned by createGrid()
 * @param {number} index - Particle index in the buffer
 * @param {number} px - Particle X position
 * @param {number} py - Particle Y position
 * @param {number} pz - Particle Z position
 * @param {number} worldSize - World size for toroidal wrapping
 */
export function insert(grid, index, px, py, pz, worldSize) {
  syncWorldSize(grid, worldSize);
  const dim = grid.dim;
  const inv = grid._invCellSize || (dim / (grid.cellSize || 1));
  const cx = toCellInv(px, inv, dim);
  const cy = toCellInv(py, inv, dim);
  const cz = toCellInv(pz, inv, dim);
  const dim2 = grid._dim2 || (dim * dim);
  const ci = cz * dim2 + cy * dim + cx;
  const cell = grid.cells[ci];
  if (!cell) return;
  const len = cell.length;
  if (len === 0) grid.touched[grid.touchedCount++] = ci;
  if (len < grid.cellCap) {
    cell.push(index);
    grid.counts[ci]++;
  }
}

/**
 * Get all neighbor indices from the 27-cell neighborhood.
 * Writes into preallocated output array for zero GC pressure.
 *
 * @param {object} grid
 * @param {number} px - Query particle X
 * @param {number} py - Query particle Y
 * @param {number} pz - Query particle Z
 * @param {number} worldSize
 * @param {number[]} out - Preallocated output array
 * @param {number} [maxNeighbors] - Gather cap (truncates the neighbourhood;
 *        the performance knob NEIGHBOR_BUF). Defaults to unlimited.
 * @returns {number} number of neighbors written to out
 */
export function getNeighbors(grid, px, py, pz, worldSize, out, maxNeighbors = Infinity) {
  if (maxNeighbors <= 0) return 0;
  syncWorldSize(grid, worldSize);
  const dim = grid.dim;
  const inv = grid._invCellSize || (dim / (grid.cellSize || 1));
  const cx = toCellInv(px, inv, dim);
  const cy = toCellInv(py, inv, dim);
  const cz = toCellInv(pz, inv, dim);
  const cells = grid.cells;
  const dim2 = grid._dim2 || (dim * dim);

  const x0 = cx === 0 ? dim - 1 : cx - 1;
  const x2 = cx === dim - 1 ? 0 : cx + 1;
  const y0 = (cy === 0 ? dim - 1 : cy - 1) * dim;
  const y1 = cy * dim;
  const y2 = (cy === dim - 1 ? 0 : cy + 1) * dim;
  const z0 = (cz === 0 ? dim - 1 : cz - 1) * dim2;
  const z1 = cz * dim2;
  const z2 = (cz === dim - 1 ? 0 : cz + 1) * dim2;

  let count = 0;

  for (let zi = 0; zi < 3; zi++) {
    const zBase = zi === 0 ? z0 : (zi === 1 ? z1 : z2);
    for (let yi = 0; yi < 3; yi++) {
      const yzBase = zBase + (yi === 0 ? y0 : (yi === 1 ? y1 : y2));
      for (let xi = 0; xi < 3; xi++) {
        const ci = yzBase + (xi === 0 ? x0 : (xi === 1 ? cx : x2));
        const cell = cells[ci];
        if (!cell) continue;
        const len = cell.length;
        if (len === 0) continue;
        if (count + len <= maxNeighbors) {
          for (let k = 0; k < len; k++) out[count++] = cell[k];
        } else {
          const rem = maxNeighbors - count;
          for (let k = 0; k < rem; k++) out[count++] = cell[k];
          return count;
        }
      }
    }
  }
  return count;
}
