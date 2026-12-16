// ============================================================================
// VEPA4 — Chaos Multiplex UI
// Owns the initial setup screen (modal with ALL multiplex settings), the
// full-screen shard grid overlay, the top metrics drawer (per-shard scores),
// and the bottom controls drawer (iterate / exit / grid stats).
// ============================================================================

import {
  createMultiplex,
  startMultiplex,
  stopMultiplex,
  iterateMultiplex,
  stepMultiplex,
  renderMultiplex,
  resizeMultiplex,
  summarizeMultiplex,
  selectShard,
  getFitnessReport,
  compareShards,
  revertMultiplex,
  MULTIPLEX_DEFAULTS,
  FITNESS_METRICS,
  MAX_SHARDS,
} from './multiplex.js';
import {
  initMultiplexHelp,
  hideTooltip,
  openMultiplexHelp,
  closeMultiplexHelp,
} from './multiplexHelp.js';
import {
  MULTIPLEX_PRESETS,
  getMultiplexPreset,
  resolveMultiplexPresetConfig,
} from './multiplexPresets.js';

const MODAL_ID = 'chaos-modal';
const PRESET_MENU_ID = 'mpx-preset-menu';
const OVERLAY_ID = 'multiplex-overlay';
const GRID_ID = 'multiplex-grid';
const DRAWER_ID = 'multiplex-drawer';

/**
 * Create the multiplex controller.
 *
 * @param {object} bus        - App event bus
 * @param {Function} getSource - Returns the current source sim:
 *   { view, count, dna, laws, speciesCount }
 * @returns Controller with { mx, openModal, closeModal, exit, iterate,
 *   isActive, step, render, resize }
 */
export function createMultiplexController(bus, getSource, applyShard) {
  const mx = createMultiplex(bus);
  let overlay = null;
  let grid = null;
  let drawer = null;
  let metricsDrawer = null;
  let metricsFrame = 0;
  let lastConfig = null;
  let domReady = false;

  // ── DOM scaffolding (created lazily on first use) ──

  function ensureDom() {
    if (domReady) return;
    domReady = true;

    overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    document.body.appendChild(overlay);

    // Metrics top drawer — collapsible per-shard scores + live stats.
    // Appended first: the overlay column stacks [metrics, grid, controls].
    metricsDrawer = document.createElement('div');
    metricsDrawer.id = 'mpx-metrics';
    metricsDrawer.className = 'expanded';
    metricsDrawer.innerHTML = `
      <button id="mpx-metrics-toggle" class="mpx-metrics-toggle" type="button" data-mpx-help="metrics">▼ METRICS</button>
      <div class="mpx-metrics-body">
        <div id="mpx-metrics-chips" class="mpx-metrics-chips"></div>
        <div id="mpx-metrics-stats" class="mpx-metrics-stats"></div>
        <button id="mpx-ch-toggle" class="mpx-ch-toggle" type="button">▸ COMPARE / HIST</button>
        <div id="mpx-ch-body" class="mpx-ch-body collapsed">
          <div id="mpx-compare" class="mpx-compare"></div>
          <div id="mpx-history" class="mpx-history"></div>
        </div>
      </div>`;
    overlay.appendChild(metricsDrawer);
    metricsDrawer.querySelector('#mpx-ch-toggle').addEventListener('click', () => {
      const body = metricsDrawer.querySelector('#mpx-ch-body');
      const toggle = metricsDrawer.querySelector('#mpx-ch-toggle');
      const collapsed = body.classList.toggle('collapsed');
      if (toggle) toggle.textContent = collapsed ? '▸ COMPARE / HIST' : '▾ COMPARE / HIST';
      if (!collapsed) updateHistTab();
    });
    metricsDrawer.querySelector('#mpx-metrics-toggle').addEventListener('click', () => {
      metricsDrawer.classList.toggle('collapsed');
      const btn = metricsDrawer.querySelector('#mpx-metrics-toggle');
      if (btn) btn.textContent = metricsDrawer.classList.contains('collapsed') ? '▲ METRICS' : '▼ METRICS';
    });

    // Full-screen grid overlay (middle of the column).
    grid = document.createElement('div');
    grid.id = GRID_ID;
    overlay.appendChild(grid);

    // COMPARE/HIST section styles — kept local so the metrics drawer stays
    // self-contained; mirrors the mpx palette (style.css vars).
    if (!document.getElementById('mpx-compare-styles')) {
      const styleEl = document.createElement('style');
      styleEl.id = 'mpx-compare-styles';
      styleEl.textContent = `
        .mpx-compare { max-height: 170px; overflow: auto; border: 1px solid var(--border); border-radius: 4px; font-size: 8px; margin-top: 6px; }
        .mpx-compare-table { border-collapse: collapse; width: 100%; }
        .mpx-compare-table th, .mpx-compare-table td { padding: 2px 5px; text-align: right; white-space: nowrap; }
        .mpx-compare-table thead th { font-family: var(--font-mono); letter-spacing: 1px; color: var(--text-secondary); cursor: pointer; user-select: none; position: sticky; top: 0; background: var(--bg-panel); }
        .mpx-compare-table thead th:hover, .mpx-compare-table thead th.selected { color: var(--accent-red); }
        .mpx-compare-table tbody td:first-child { text-align: left; color: var(--text-secondary); letter-spacing: 1px; }
        .mpx-compare-val { color: var(--text-primary); }
        .mpx-compare-val.best { color: var(--accent-red); font-weight: bold; background: rgba(255,74,74,0.10); }
        .mpx-history { display: flex; flex-direction: column; gap: 2px; max-height: 150px; overflow-y: auto; border: 1px solid var(--border); border-radius: 4px; padding: 4px; margin-top: 6px; }
        .mpx-hist-row { display: flex; align-items: center; gap: 6px; font-size: 8px; letter-spacing: 1px; color: var(--text-secondary); padding: 2px 4px; border-radius: 3px; }
        .mpx-hist-row.current { background: rgba(255,74,74,0.14); color: var(--accent-red); }
        .mpx-hist-gen { flex: 0 0 28px; color: var(--text-primary); }
        .mpx-hist-best { flex: 1; }
        .mpx-hist-revert { background: rgba(255,255,255,0.04); border: 1px solid var(--border); border-radius: 3px; color: var(--text-secondary); font-family: var(--font-mono); font-size: 8px; letter-spacing: 1px; cursor: pointer; padding: 2px 6px; }
        .mpx-hist-revert:hover:not(:disabled) { border-color: var(--accent-red); color: var(--accent-red); }
        .mpx-hist-revert:disabled { opacity: 0.4; cursor: default; }
        .mpx-ch-toggle { background: none; border: 1px solid var(--border); border-radius: 3px; color: var(--text-secondary); font-family: var(--font-mono); font-size: 8px; letter-spacing: 1px; cursor: pointer; padding: 2px 6px; margin-top: 6px; }
        .mpx-ch-toggle:hover { border-color: var(--accent-red); color: var(--accent-red); }
        .mpx-ch-body.collapsed { display: none; }
      `;
      document.head.appendChild(styleEl);
    }

    // Bottom controls drawer — slim bar with the iterate/exit actions and
    // grid stats. All settings now live in the initial setup screen.
    drawer = document.createElement('div');
    drawer.id = DRAWER_ID;
    drawer.className = 'minimized hidden';
    drawer.innerHTML = `
      <div class="mpx-strip" title="Expand multiplex controls" data-mpx-help="drawer">
        <button id="mpx-iterate-strip" class="mpx-btn mpx-icon" title="Iterate multiplex" data-mpx-help="iterate">⚡</button>
        <span class="mpx-chevron">▲</span>
      </div>
      <div class="mpx-body">
        <div class="mpx-body-header">
          <span class="mpx-title">MULTIPLEX</span>
          <span class="mpx-header-actions">
            <button id="mpx-settings" class="mpx-btn mpx-icon" title="Open the full multiplex controls" data-mpx-help="drawer">⚙</button>
            <button id="mpx-help" class="mpx-btn mpx-icon mpx-help-btn" type="button" title="Open the multiplex guide" data-mpx-help="help">?</button>
            <button id="mpx-minimize" class="mpx-btn mpx-icon" title="Minimize" data-mpx-help="drawer">▼</button>
          </span>
        </div>
        <div class="mpx-stat" id="mpx-stat-grid">—</div>
        <div class="mpx-stat" id="mpx-stat-selected">SELECTED —</div>
        <div class="mpx-stat" id="mpx-stat-iteration">ITERATION 0</div>
        <div class="mpx-actions">
          <button id="mpx-iterate" class="mpx-btn mpx-action" title="Regenerate all shards from the selected shard" data-mpx-help="iterate">⚡ ITERATE</button>
          <button id="mpx-exit" class="mpx-btn mpx-action mpx-danger" title="Exit multiplex (imports the selected shard)" data-mpx-help="exit">✕ EXIT</button>
        </div>
      </div>`;
    overlay.appendChild(drawer);

    drawer.querySelector('#mpx-iterate-strip').addEventListener('click', (e) => {
      e.stopPropagation();
      iterate();
    });
    drawer.querySelector('.mpx-strip').addEventListener('click', () => {
      drawer.classList.remove('minimized');
      drawer.classList.add('expanded');
      updateDrawer();
    });
    drawer.querySelector('#mpx-minimize').addEventListener('click', () => {
      drawer.classList.remove('expanded');
      drawer.classList.add('minimized');
    });
    drawer.querySelector('#mpx-iterate').addEventListener('click', iterate);
    drawer.querySelector('#mpx-exit').addEventListener('click', exit);
    drawer.querySelector('#mpx-help').addEventListener('click', openMultiplexHelp);
    // Reopen the full setup screen mid-run — every multiplex control lives there.
    drawer.querySelector('#mpx-settings').addEventListener('click', openModal);

    // Initial setup screen (short-click ⚛️ or long-press ☢️) + long-press preset picker.
    buildModal();
    buildPresetMenu();

    // Long-press tooltips on every [data-mpx-help] control + the ? guide.
    initMultiplexHelp(document.body);
  }

  function formatPresetSpecs(preset) {
    const c = preset.config || {};
    const specs = [
      `${Math.round((c.populationScale ?? MULTIPLEX_DEFAULTS.populationScale) * 100)}% POP`,
      (c.deriveMode || 'clone').toUpperCase(),
      `${Math.round((c.variation ?? 0.5) * 100)}% VAR`,
    ];
    if (c.shardMaxInteractions > 0) specs.push(`${c.shardMaxInteractions} INT`);
    if (c.autoIterate) specs.push('AUTO-ITER');
    return specs;
  }

  function buildPresetMenu() {
    if (document.getElementById(PRESET_MENU_ID)) return;
    const menu = document.createElement('div');
    menu.id = PRESET_MENU_ID;
    const cardsHtml = MULTIPLEX_PRESETS.map((preset) => {
      const featured = preset.highlight ? ' featured' : '';
      const specs = formatPresetSpecs(preset)
        .map((s) => `<span class="mpx-preset-spec">${s}</span>`)
        .join('');
      return `
        <div class="mpx-preset-card${featured}" data-preset-id="${preset.id}" role="button" tabindex="0">
          <div class="mpx-preset-card-head">
            <span class="mpx-preset-name">${preset.name}</span>
            <span class="mpx-preset-badge">${preset.badge}</span>
            <button class="mpx-preset-edit" data-preset-id="${preset.id}" type="button" title="Customize preset in setup">⚙</button>
          </div>
          <div class="mpx-preset-tagline">${preset.tagline}</div>
          <div class="mpx-preset-specs">${specs}</div>
        </div>`;
    }).join('');

    menu.innerHTML = `
      <div class="mpx-preset-panel">
        <div class="mpx-preset-head">
          <div>
            <div class="mpx-preset-title">MULTIPLEX PRESETS</div>
            <div class="mpx-preset-sub">Tap a preset to launch immediately, or ⚙ to customize first.</div>
          </div>
          <button id="mpx-preset-close" class="mpx-btn mpx-icon" type="button" title="Close presets">✕</button>
        </div>
        <div class="mpx-preset-list">${cardsHtml}</div>
        <div class="mpx-preset-footer">
          <button id="mpx-preset-full-setup" class="mpx-btn mpx-action" type="button">⚙ FULL SETUP</button>
          <button id="mpx-preset-cancel" class="mpx-btn mpx-action mpx-danger" type="button">CLOSE</button>
        </div>
      </div>`;
    document.body.appendChild(menu);

    menu.addEventListener('click', (e) => {
      if (e.target === menu) closePresetMenu();
    });
    menu.querySelector('#mpx-preset-close').addEventListener('click', closePresetMenu);
    menu.querySelector('#mpx-preset-cancel').addEventListener('click', closePresetMenu);
    menu.querySelector('#mpx-preset-full-setup').addEventListener('click', () => {
      closePresetMenu();
      openModal();
    });

    menu.querySelectorAll('.mpx-preset-edit').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const preset = getMultiplexPreset(btn.dataset.presetId);
        closePresetMenu();
        openModal(preset ? resolveMultiplexPresetConfig(preset, MULTIPLEX_DEFAULTS) : undefined);
      });
    });

    menu.querySelectorAll('.mpx-preset-card').forEach((card) => {
      const launch = () => {
        const preset = getMultiplexPreset(card.dataset.presetId);
        if (!preset) return;
        const cfg = resolveMultiplexPresetConfig(preset, MULTIPLEX_DEFAULTS);
        closePresetMenu();
        begin(cfg);
      };
      card.addEventListener('click', launch);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          launch();
        }
      });
    });
  }

  // ── Initial setup screen ──

  function buildModal() {
    const modal = document.createElement('div');
    modal.id = MODAL_ID;
    const modalPresetButtons = MULTIPLEX_PRESETS.map((p) => (
      `<button class="mpx-modal-preset-btn${p.highlight ? ' featured' : ''}" data-preset-id="${p.id}" type="button" title="${p.tagline}">${p.shortLabel}</button>`
    )).join('');
    modal.innerHTML = `
      <div class="chaos-modal-panel">
        <div class="chaos-modal-title-row">
          <div class="chaos-modal-title">CHAOS MULTIPLEX</div>
          <button id="mpx-fullscreen" class="mpx-btn mpx-icon mpx-fullscreen-btn" type="button" title="Open full-screen">⛶</button>
        </div>
        <p class="chaos-modal-sub">Guided evolution — X×Y concurrent futures, one shared camera.</p>

        <div class="chaos-modal-section" data-mpx-help="presets">
          <div class="chaos-modal-label" data-mpx-help="presets">PRESETS</div>
          <div class="mpx-modal-presets">${modalPresetButtons}</div>
        </div>

        <div class="chaos-modal-section">
          <div class="chaos-modal-label" data-mpx-help="grid">GRID</div>
          <div class="chaos-grid-row" data-mpx-help="grid">
            <label>Columns <input id="mpx-cols" type="number" min="1" max="32" value="${MULTIPLEX_DEFAULTS.cols}"></label>
            <label>Rows <input id="mpx-rows" type="number" min="1" max="32" value="${MULTIPLEX_DEFAULTS.rows}"></label>
            <span class="chaos-grid-count" id="mpx-shard-count">${Math.min(MAX_SHARDS, MULTIPLEX_DEFAULTS.cols * MULTIPLEX_DEFAULTS.rows)} SIMS</span>
          </div>
          <div class="mpx-grid-presets" data-mpx-help="grid">
            <button class="mpx-grid-preset" data-cols="3" data-rows="5" type="button">3×5</button>
            <button class="mpx-grid-preset" data-cols="4" data-rows="4" type="button">4×4</button>
            <button class="mpx-grid-preset" data-cols="5" data-rows="10" type="button">5×10</button>
            <button class="mpx-grid-preset" data-cols="6" data-rows="6" type="button">6×6</button>
            <button class="mpx-grid-preset" data-cols="8" data-rows="8" type="button">8×8</button>
            <button class="mpx-grid-preset" data-cols="10" data-rows="10" type="button">10×10</button>
            <button class="mpx-grid-preset" data-cols="16" data-rows="16" type="button">16×16</button>
          </div>
        </div>

        <div class="chaos-modal-section">
          <div class="chaos-modal-label" data-mpx-help="randomize">RANDOMIZE ASPECTS</div>
          <label class="chaos-check" data-mpx-help="randomize"><input id="mpx-rand-laws" type="checkbox" checked><span>Laws</span></label>
          <label class="chaos-check" data-mpx-help="randomize"><input id="mpx-rand-dna" type="checkbox" checked><span>DNA</span></label>
          <label class="chaos-check" data-mpx-help="randomize"><input id="mpx-rand-pop" type="checkbox" checked><span>Population</span></label>
          <label class="chaos-check" data-mpx-help="randomize"><input id="mpx-rand-params" type="checkbox" checked><span>Params</span></label>
        </div>

        <div class="chaos-modal-section">
          <div class="chaos-modal-label" data-mpx-help="variation">VARIATION BETWEEN SHARDS</div>
          <input id="mpx-variation" type="range" min="0" max="1" step="0.05" value="0.5" data-mpx-help="variation">
          <div class="chaos-variation-row">
            <span>IDENTICAL</span><span id="mpx-variation-value">50%</span><span>WILD</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="lawVar">
            <span class="mpx-set-label">LAW VAR</span>
            <input id="mpx-law-var" type="range" min="0" max="1" step="0.05" value="1">
            <span class="mpx-set-value" id="mpx-law-var-value">100%</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="dnaVar">
            <span class="mpx-set-label">DNA VAR</span>
            <input id="mpx-dna-var" type="range" min="0" max="1" step="0.05" value="1">
            <span class="mpx-set-value" id="mpx-dna-var-value">100%</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="popVar">
            <span class="mpx-set-label">POP VAR</span>
            <input id="mpx-pop-var" type="range" min="0" max="1" step="0.05" value="1">
            <span class="mpx-set-value" id="mpx-pop-var-value">100%</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="paramVar">
            <span class="mpx-set-label">PARAM VAR</span>
            <input id="mpx-param-var" type="range" min="0" max="1" step="0.05" value="1">
            <span class="mpx-set-value" id="mpx-param-var-value">100%</span>
          </div>
        </div>

        <div class="chaos-modal-section">
          <div class="chaos-modal-label" data-mpx-help="derive">DERIVED FROM THE SELECTED SIMULATION</div>
          <label class="chaos-radio" data-mpx-help="derive"><input type="radio" name="mpx-derive" value="clone" checked><span>Clone — copy positions, DNA &amp; laws, then vary</span></label>
          <label class="chaos-radio" data-mpx-help="derive"><input type="radio" name="mpx-derive" value="spawn"><span>Spawn — fresh population, keep DNA &amp; laws</span></label>
        </div>

        <div class="chaos-modal-section">
          <div class="chaos-modal-label" data-mpx-help="popScale">POPULATION</div>
          <div class="mpx-set-row" data-mpx-help="popScale">
            <span class="mpx-set-label">POP SCALE</span>
            <input id="mpx-pop-scale" type="range" min="0.01" max="1" step="0.01" value="${MULTIPLEX_DEFAULTS.populationScale}">
            <span class="mpx-set-value" id="mpx-pop-scale-value">${Math.round(MULTIPLEX_DEFAULTS.populationScale * 100)}%</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="seed">
            <span class="mpx-set-label">SEED</span>
            <input id="mpx-seed" type="number" min="0" max="2147483647" step="1" value="0">
            <span class="mpx-set-value" id="mpx-seed-value">RANDOM</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="substeps">
            <span class="mpx-set-label">SUBSTEPS</span>
            <input id="mpx-substeps" type="range" min="1" max="8" step="1" value="1">
            <span class="mpx-set-value" id="mpx-substeps-value">1</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="spawnSpecies">
            <span class="mpx-set-label">SPAWN SPECIES</span>
            <input id="mpx-spawn-species" type="range" min="1" max="5" step="1" value="5">
            <span class="mpx-set-value" id="mpx-spawn-species-value">5</span>
          </div>
        </div>

        <div class="chaos-modal-section">
          <div class="chaos-modal-label" data-mpx-help="autoIterate">ITERATION</div>
          <div class="mpx-set-row" data-mpx-help="autoIterate">
            <label class="mpx-check"><input id="mpx-auto-iterate" type="checkbox"><span>AUTO-ITERATE</span></label>
            <span class="mpx-set-value" id="mpx-auto-value">OFF</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="interval">
            <span class="mpx-set-label">EVERY</span>
            <input id="mpx-interval" type="range" min="50" max="2000" step="50" value="400">
            <span class="mpx-set-value" id="mpx-interval-value">400T</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="selectAfter">
            <span class="mpx-set-label">AFTER ITERATE</span>
            <select id="mpx-select-after">
              <option value="none">NONE</option>
              <option value="fittest">FITTEST</option>
              <option value="follow">FOLLOW</option>
            </select>
          </div>
          <div class="mpx-set-row" data-mpx-help="keepSelected">
            <label class="mpx-check"><input id="mpx-keep-selected" type="checkbox"><span>KEEP SELECTED</span></label>
          </div>
          <div class="mpx-set-row" data-mpx-help="maxIters">
            <span class="mpx-set-label">MAX ITERS</span>
            <input id="mpx-max-iters" type="number" min="0" max="999" value="0">
            <span class="mpx-set-value" id="mpx-max-iters-value">∞</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="drift">
            <span class="mpx-set-label">DRIFT</span>
            <input id="mpx-drift" type="range" min="0" max="0.05" step="0.005" value="0">
            <span class="mpx-set-value" id="mpx-drift-value">0</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="stagLimit">
            <span class="mpx-set-label">STAG LIMIT</span>
            <input id="mpx-stag-limit" type="range" min="0" max="20" step="1" value="5">
            <span class="mpx-set-value" id="mpx-stag-limit-value">5</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="elites">
            <span class="mpx-set-label">ELITES</span>
            <input id="mpx-elites" type="number" min="0" max="4" step="1" value="0">
            <span class="mpx-set-value" id="mpx-elites-value">0</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="cooling">
            <span class="mpx-set-label">COOLING</span>
            <input id="mpx-cooling" type="range" min="0" max="0.2" step="0.01" value="0">
            <span class="mpx-set-value" id="mpx-cooling-value">0%</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="adaptInt">
            <label class="mpx-check"><input id="mpx-adapt" type="checkbox"><span>ADAPT INT</span></label>
          </div>
          <div class="mpx-set-row" data-mpx-help="histDepth">
            <span class="mpx-set-label">HIST DEPTH</span>
            <input id="mpx-hist-depth" type="number" min="1" max="12" step="1" value="6">
            <span class="mpx-set-value" id="mpx-hist-depth-value">6</span>
          </div>
        </div>

        <div class="chaos-modal-section">
          <div class="chaos-modal-label" data-mpx-help="simSpeed">RUNTIME</div>
          <div class="mpx-set-row" data-mpx-help="simSpeed">
            <span class="mpx-set-label">SIM SPEED</span>
            <input id="mpx-sim-speed" type="range" min="0.25" max="3" step="0.25" value="1">
            <span class="mpx-set-value" id="mpx-sim-speed-value">1.00×</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="paused">
            <label class="mpx-check"><input id="mpx-paused" type="checkbox"><span>PAUSE GRID</span></label>
          </div>
          <div class="mpx-set-row" data-mpx-help="eco">
            <label class="mpx-check"><input id="mpx-eco" type="checkbox" checked><span>GPU ECO</span></label>
          </div>
          <div class="mpx-set-row" data-mpx-help="importOnExit">
            <label class="mpx-check"><input id="mpx-import-on-exit" type="checkbox" checked><span>IMPORT ON EXIT</span></label>
          </div>
          <div class="mpx-set-row" data-mpx-help="shardMode">
            <span class="mpx-set-label">SHARD MODE</span>
            <select id="mpx-shard-mode">
              <option value="auto">AUTO (&gt;16×)</option>
              <option value="workers">WORKERS</option>
              <option value="batched">BATCHED</option>
              <option value="sync">SYNC ALL</option>
            </select>
          </div>
          <div class="mpx-set-row" data-mpx-help="shardSliceSize">
            <span class="mpx-set-label">SLICE SIZE</span>
            <input id="mpx-shard-slice" type="range" min="1" max="32" step="1" value="${MULTIPLEX_DEFAULTS.shardSliceSize}">
            <span class="mpx-set-value" id="mpx-shard-slice-value">${MULTIPLEX_DEFAULTS.shardSliceSize}</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="shardBudgetMs">
            <span class="mpx-set-label">FRAME BUDGET</span>
            <input id="mpx-shard-budget" type="range" min="0" max="32" step="2" value="${MULTIPLEX_DEFAULTS.shardBudgetMs}">
            <span class="mpx-set-value" id="mpx-shard-budget-value">${MULTIPLEX_DEFAULTS.shardBudgetMs}ms</span>
          </div>
          <div class="mpx-set-row" data-mpx-help="shardMaxInteractions">
            <span class="mpx-set-label">MAX INT/SHARD</span>
            <input id="mpx-shard-max-int" type="range" min="0" max="500" step="8" value="${MULTIPLEX_DEFAULTS.shardMaxInteractions}">
            <span class="mpx-set-value" id="mpx-shard-max-int-value">${MULTIPLEX_DEFAULTS.shardMaxInteractions > 0 ? MULTIPLEX_DEFAULTS.shardMaxInteractions : 'WORLD'}</span>
          </div>
        </div>

        <div class="chaos-modal-section">
          <div class="chaos-modal-label" data-mpx-help="fitnessWeights">FITNESS WEIGHTS</div>
          <div id="mpx-fit-metrics" class="mpx-modal-fit" data-mpx-help="fitnessWeights"></div>
        </div>

        <div class="chaos-modal-actions">
          <button id="mpx-start" class="mpx-btn mpx-action">⚡ START MULTIPLEX</button>
          <button id="mpx-cancel" class="mpx-btn mpx-action mpx-danger">CANCEL</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });
    // ⛶ FULL — expand the controls to the whole viewport (v8.1).
    const fullBtn = modal.querySelector('#mpx-fullscreen');
    fullBtn.addEventListener('click', () => {
      const isFull = modal.classList.toggle('fullscreen');
      fullBtn.textContent = isFull ? '🗗' : '⛶';
      fullBtn.title = isFull ? 'Exit full-screen' : 'Open full-screen';
    });
    modal.querySelector('#mpx-cancel').addEventListener('click', closeModal);
    modal.querySelector('#mpx-start').addEventListener('click', () => {
      begin(modal._readConfig());
      closeModal();
    });

    // Live value displays.
    const cols = modal.querySelector('#mpx-cols');
    const rows = modal.querySelector('#mpx-rows');
    const count = modal.querySelector('#mpx-shard-count');
    const refreshCount = () => {
      const c = Math.max(1, Math.min(32, parseInt(cols.value, 10) || 1));
      const r = Math.max(1, Math.min(32, parseInt(rows.value, 10) || 1));
      const total = Math.min(MAX_SHARDS, c * r);
      count.textContent = total > 16 ? `${total} SIMS · ATLAS` : `${total} SIMS`;
    };
    cols.addEventListener('input', refreshCount);
    rows.addEventListener('input', refreshCount);
    modal.querySelectorAll('.mpx-grid-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        cols.value = btn.dataset.cols;
        rows.value = btn.dataset.rows;
        refreshCount();
      });
    });
    modal.querySelectorAll('.mpx-modal-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = getMultiplexPreset(btn.dataset.presetId);
        if (!preset) return;
        populateModal(resolveMultiplexPresetConfig(preset, MULTIPLEX_DEFAULTS));
        modal.querySelectorAll('.mpx-modal-preset-btn').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
      });
    });

    const wirePct = (id, valueId) => {
      const el = modal.querySelector(id);
      const out = modal.querySelector(valueId);
      el.addEventListener('input', () => {
        out.textContent = Math.round(parseFloat(el.value) * 100) + '%';
      });
    };
    wirePct('#mpx-variation', '#mpx-variation-value');
    wirePct('#mpx-law-var', '#mpx-law-var-value');
    wirePct('#mpx-dna-var', '#mpx-dna-var-value');
    wirePct('#mpx-pop-var', '#mpx-pop-var-value');
    wirePct('#mpx-param-var', '#mpx-param-var-value');
    wirePct('#mpx-pop-scale', '#mpx-pop-scale-value');

    const seed = modal.querySelector('#mpx-seed');
    const seedValue = modal.querySelector('#mpx-seed-value');
    seed.addEventListener('input', () => {
      seedValue.textContent = parseInt(seed.value, 10) > 0 ? String(parseInt(seed.value, 10)) : 'RANDOM';
    });

    const substeps = modal.querySelector('#mpx-substeps');
    const substepsValue = modal.querySelector('#mpx-substeps-value');
    substeps.addEventListener('input', () => {
      substepsValue.textContent = String(parseInt(substeps.value, 10) || 1);
    });

    const spawnSpecies = modal.querySelector('#mpx-spawn-species');
    const spawnSpeciesValue = modal.querySelector('#mpx-spawn-species-value');
    spawnSpecies.addEventListener('input', () => {
      spawnSpeciesValue.textContent = String(Math.max(1, Math.min(5, parseInt(spawnSpecies.value, 10) || 1)));
    });

    const autoIterate = modal.querySelector('#mpx-auto-iterate');
    const autoValue = modal.querySelector('#mpx-auto-value');
    autoIterate.addEventListener('change', (e) => {
      autoValue.textContent = e.target.checked ? 'ON' : 'OFF';
    });

    const interval = modal.querySelector('#mpx-interval');
    const intervalValue = modal.querySelector('#mpx-interval-value');
    interval.addEventListener('input', () => {
      intervalValue.textContent = (parseInt(interval.value, 10) || 400) + 'T';
    });

    const maxIters = modal.querySelector('#mpx-max-iters');
    const maxItersValue = modal.querySelector('#mpx-max-iters-value');
    maxIters.addEventListener('input', () => {
      maxItersValue.textContent = parseInt(maxIters.value, 10) > 0 ? String(parseInt(maxIters.value, 10)) : '∞';
    });

    const drift = modal.querySelector('#mpx-drift');
    const driftValue = modal.querySelector('#mpx-drift-value');
    drift.addEventListener('input', () => {
      driftValue.textContent = String(parseFloat(drift.value) || 0);
    });

    const stagLimit = modal.querySelector('#mpx-stag-limit');
    const stagLimitValue = modal.querySelector('#mpx-stag-limit-value');
    stagLimit.addEventListener('input', () => {
      const v = parseInt(stagLimit.value, 10) || 0;
      stagLimitValue.textContent = v > 0 ? String(v) : 'OFF';
    });

    const elites = modal.querySelector('#mpx-elites');
    const elitesValue = modal.querySelector('#mpx-elites-value');
    elites.addEventListener('input', () => {
      const v = Math.max(0, Math.min(4, parseInt(elites.value, 10) || 0));
      elites.value = v;
      elitesValue.textContent = String(v);
    });

    const cooling = modal.querySelector('#mpx-cooling');
    const coolingValue = modal.querySelector('#mpx-cooling-value');
    cooling.addEventListener('input', () => {
      coolingValue.textContent = Math.round((parseFloat(cooling.value) || 0) * 100) + '%';
    });

    const histDepth = modal.querySelector('#mpx-hist-depth');
    const histDepthValue = modal.querySelector('#mpx-hist-depth-value');
    histDepth.addEventListener('input', () => {
      const v = Math.max(1, Math.min(12, parseInt(histDepth.value, 10) || 6));
      histDepth.value = v;
      histDepthValue.textContent = String(v);
    });

    const simSpeed = modal.querySelector('#mpx-sim-speed');
    const simSpeedValue = modal.querySelector('#mpx-sim-speed-value');
    simSpeed.addEventListener('input', () => {
      simSpeedValue.textContent = (parseFloat(simSpeed.value) || 1).toFixed(2) + '×';
    });

    const shardSlice = modal.querySelector('#mpx-shard-slice');
    const shardSliceValue = modal.querySelector('#mpx-shard-slice-value');
    shardSlice.addEventListener('input', () => {
      shardSliceValue.textContent = String(Math.max(1, Math.min(32, parseInt(shardSlice.value, 10) || 16)));
    });

    const shardBudget = modal.querySelector('#mpx-shard-budget');
    const shardBudgetValue = modal.querySelector('#mpx-shard-budget-value');
    shardBudget.addEventListener('input', () => {
      const ms = Math.max(0, parseInt(shardBudget.value, 10) || 0);
      shardBudgetValue.textContent = ms > 0 ? `${ms}ms` : 'EXACT';
    });

    const shardMaxInt = modal.querySelector('#mpx-shard-max-int');
    const shardMaxIntValue = modal.querySelector('#mpx-shard-max-int-value');
    shardMaxInt.addEventListener('input', () => {
      const v = Math.max(0, parseInt(shardMaxInt.value, 10) || 0);
      shardMaxIntValue.textContent = v > 0 ? String(v) : 'WORLD';
    });

    // Fitness weights: 14 sliders + MAX/MIN mode toggles, read at start.
    const fit = { weights: { ...MULTIPLEX_DEFAULTS.fitnessWeights }, modes: { ...MULTIPLEX_DEFAULTS.fitnessModes } };
    const host = modal.querySelector('#mpx-fit-metrics');
    host.innerHTML = FITNESS_METRICS.map((key) => `
      <div class="mpx-fit-row" data-metric="${key}" data-mpx-help="metric-${key}">
        <span class="mpx-fit-label" title="${key}">${key.toUpperCase()}</span>
        <input type="range" min="0" max="1" step="0.05" data-metric="${key}">
        <span class="mpx-fit-pct" data-metric="${key}">0%</span>
        <button class="mpx-mode" data-metric="${key}" type="button" title="fitness mode">MAX</button>
      </div>`).join('');
    const syncFit = () => {
      for (const key of FITNESS_METRICS) {
        const w = Math.max(0, Math.min(1, parseFloat(fit.weights[key]) || 0));
        const mode = fit.modes[key] === 'min' ? 'MIN' : 'MAX';
        const slider = host.querySelector(`input[data-metric="${key}"]`);
        const pct = host.querySelector(`.mpx-fit-pct[data-metric="${key}"]`);
        const btn = host.querySelector(`.mpx-mode[data-metric="${key}"]`);
        if (slider) slider.value = w;
        if (pct) pct.textContent = Math.round(w * 100) + '%';
        if (btn) btn.textContent = mode;
      }
    };
    host.querySelectorAll('input[type="range"]').forEach((slider) => {
      slider.addEventListener('input', () => {
        fit.weights[slider.dataset.metric] = parseFloat(slider.value) || 0;
        const pct = host.querySelector(`.mpx-fit-pct[data-metric="${slider.dataset.metric}"]`);
        if (pct) pct.textContent = Math.round((parseFloat(slider.value) || 0) * 100) + '%';
      });
    });
    host.querySelectorAll('.mpx-mode').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.metric;
        fit.modes[key] = fit.modes[key] === 'min' ? 'max' : 'min';
        btn.textContent = fit.modes[key] === 'min' ? 'MIN' : 'MAX';
      });
    });

    modal._readConfig = () => {
      const c = Math.max(1, Math.min(32, parseInt(cols.value, 10) || 1));
      const r = Math.max(1, Math.min(32, parseInt(rows.value, 10) || 1));
      const sb = parseInt(modal.querySelector('#mpx-shard-budget').value, 10);
      return {
        cols: c,
        rows: r,
        randomizeLaws: modal.querySelector('#mpx-rand-laws').checked,
        randomizeDNA: modal.querySelector('#mpx-rand-dna').checked,
        randomizePopulation: modal.querySelector('#mpx-rand-pop').checked,
        randomizeParams: modal.querySelector('#mpx-rand-params').checked,
        variation: parseFloat(modal.querySelector('#mpx-variation').value) || 0,
        lawVariation: parseFloat(modal.querySelector('#mpx-law-var').value) || 1,
        dnaVariation: parseFloat(modal.querySelector('#mpx-dna-var').value) || 1,
        popVariation: parseFloat(modal.querySelector('#mpx-pop-var').value) || 1,
        paramVariation: parseFloat(modal.querySelector('#mpx-param-var').value) || 1,
        deriveMode: (modal.querySelector('input[name="mpx-derive"]:checked') || {}).value || 'clone',
        populationScale: (() => {
          const ps = parseFloat(modal.querySelector('#mpx-pop-scale').value);
          return Number.isFinite(ps) ? Math.max(0.01, Math.min(1, ps)) : MULTIPLEX_DEFAULTS.populationScale;
        })(),
        seed: Math.max(0, parseInt(modal.querySelector('#mpx-seed').value, 10) || 0),
        substeps: Math.max(1, Math.min(8, parseInt(modal.querySelector('#mpx-substeps').value, 10) || 1)),
        spawnSpecies: Math.max(1, Math.min(5, parseInt(modal.querySelector('#mpx-spawn-species').value, 10) || 1)),
        autoIterate: modal.querySelector('#mpx-auto-iterate').checked,
        autoIterateInterval: Math.max(1, parseInt(modal.querySelector('#mpx-interval').value, 10) || 400),
        selectAfterIterate: modal.querySelector('#mpx-select-after').value,
        keepSelected: modal.querySelector('#mpx-keep-selected').checked,
        simSpeed: parseFloat(modal.querySelector('#mpx-sim-speed').value) || 1,
        paused: modal.querySelector('#mpx-paused').checked,
        maxIterations: Math.max(0, parseInt(modal.querySelector('#mpx-max-iters').value, 10) || 0),
        variationDrift: parseFloat(modal.querySelector('#mpx-drift').value) || 0,
        stagnationLimit: Math.max(0, parseInt(modal.querySelector('#mpx-stag-limit').value, 10) || 0),
        eliteCount: Math.max(0, Math.min(4, parseInt(modal.querySelector('#mpx-elites').value, 10) || 0)),
        cooling: Math.max(0, Math.min(0.2, parseFloat(modal.querySelector('#mpx-cooling').value) || 0)),
        adaptiveInterval: modal.querySelector('#mpx-adapt').checked,
        historyDepth: Math.max(1, Math.min(12, parseInt(modal.querySelector('#mpx-hist-depth').value, 10) || 6)),
        renderQuality: modal.querySelector('#mpx-eco').checked ? 'eco' : 'full',
        importOnExit: modal.querySelector('#mpx-import-on-exit').checked,
        shardMode: modal.querySelector('#mpx-shard-mode').value || 'auto',
        shardSliceSize: Math.max(1, Math.min(32, parseInt(modal.querySelector('#mpx-shard-slice').value, 10) || 16)),
        shardBudgetMs: Number.isFinite(sb) ? Math.max(0, Math.min(32, sb)) : MULTIPLEX_DEFAULTS.shardBudgetMs,
        shardMaxInteractions: Math.max(0, parseInt(modal.querySelector('#mpx-shard-max-int').value, 10) || 0),
        fitnessWeights: { ...fit.weights },
        fitnessModes: { ...fit.modes },
      };
    };
    modal._fit = fit;
    modal._syncFit = syncFit;
  }

  function populateModal(config) {
    const modal = document.getElementById(MODAL_ID);
    if (!modal) return;
    const c = config || MULTIPLEX_DEFAULTS;
    const setVal = (id, v) => {
      const el = modal.querySelector(id);
      if (el) el.value = v;
    };
    setVal('#mpx-cols', c.cols || MULTIPLEX_DEFAULTS.cols);
    setVal('#mpx-rows', c.rows || MULTIPLEX_DEFAULTS.rows);
    const count = modal.querySelector('#mpx-shard-count');
    const totalCount = Math.min(MAX_SHARDS, (c.cols || MULTIPLEX_DEFAULTS.cols) * (c.rows || MULTIPLEX_DEFAULTS.rows));
    if (count) count.textContent = totalCount > 16 ? `${totalCount} SIMS · ATLAS` : `${totalCount} SIMS`;
    const check = (id, v) => {
      const el = modal.querySelector(id);
      if (el) el.checked = !!v;
    };
    check('#mpx-rand-laws', c.randomizeLaws !== false);
    check('#mpx-rand-dna', c.randomizeDNA !== false);
    check('#mpx-rand-pop', c.randomizePopulation !== false);
    check('#mpx-rand-params', c.randomizeParams !== false);
    setVal('#mpx-variation', c.variation || 0);
    const vv = modal.querySelector('#mpx-variation-value');
    if (vv) vv.textContent = Math.round((c.variation || 0) * 100) + '%';
    const setPct = (id, valueId, v) => {
      setVal(id, v);
      const out = modal.querySelector(valueId);
      if (out) out.textContent = Math.round(v * 100) + '%';
    };
    setPct('#mpx-law-var', '#mpx-law-var-value', c.lawVariation ?? 1);
    setPct('#mpx-dna-var', '#mpx-dna-var-value', c.dnaVariation ?? 1);
    setPct('#mpx-pop-var', '#mpx-pop-var-value', c.popVariation ?? 1);
    setPct('#mpx-param-var', '#mpx-param-var-value', c.paramVariation ?? 1);
    const derive = modal.querySelector(`input[name="mpx-derive"][value="${c.deriveMode || 'clone'}"]`);
    if (derive) derive.checked = true;
    setPct('#mpx-pop-scale', '#mpx-pop-scale-value', c.populationScale ?? MULTIPLEX_DEFAULTS.populationScale);
    setVal('#mpx-seed', c.seed || 0);
    const sv = modal.querySelector('#mpx-seed-value');
    if (sv) sv.textContent = c.seed > 0 ? String(c.seed) : 'RANDOM';
    setVal('#mpx-substeps', c.substeps ?? 1);
    const subv = modal.querySelector('#mpx-substeps-value');
    if (subv) subv.textContent = String(c.substeps ?? 1);
    setVal('#mpx-spawn-species', c.spawnSpecies ?? 5);
    const spv = modal.querySelector('#mpx-spawn-species-value');
    if (spv) spv.textContent = String(c.spawnSpecies ?? 5);
    check('#mpx-auto-iterate', c.autoIterate === true);
    const av = modal.querySelector('#mpx-auto-value');
    if (av) av.textContent = c.autoIterate === true ? 'ON' : 'OFF';
    setVal('#mpx-interval', c.autoIterateInterval ?? 400);
    const iv = modal.querySelector('#mpx-interval-value');
    if (iv) iv.textContent = (c.autoIterateInterval ?? 400) + 'T';
    setVal('#mpx-select-after', c.selectAfterIterate || (c.autoSelectFittest ? 'fittest' : 'none'));
    check('#mpx-keep-selected', c.keepSelected === true);
    setVal('#mpx-max-iters', c.maxIterations ?? 0);
    const miv = modal.querySelector('#mpx-max-iters-value');
    if (miv) miv.textContent = (c.maxIterations ?? 0) > 0 ? String(c.maxIterations) : '∞';
    setVal('#mpx-drift', c.variationDrift ?? 0);
    const drv = modal.querySelector('#mpx-drift-value');
    if (drv) drv.textContent = String(c.variationDrift ?? 0);
    setVal('#mpx-stag-limit', c.stagnationLimit ?? 5);
    const slv = modal.querySelector('#mpx-stag-limit-value');
    if (slv) slv.textContent = (c.stagnationLimit ?? 5) > 0 ? String(c.stagnationLimit ?? 5) : 'OFF';
    setVal('#mpx-elites', c.eliteCount ?? 0);
    const elv = modal.querySelector('#mpx-elites-value');
    if (elv) elv.textContent = String(c.eliteCount ?? 0);
    setVal('#mpx-cooling', c.cooling ?? 0);
    const cov = modal.querySelector('#mpx-cooling-value');
    if (cov) cov.textContent = Math.round((c.cooling ?? 0) * 100) + '%';
    check('#mpx-adapt', c.adaptiveInterval === true);
    setVal('#mpx-hist-depth', c.historyDepth ?? 6);
    const hdv = modal.querySelector('#mpx-hist-depth-value');
    if (hdv) hdv.textContent = String(c.historyDepth ?? 6);
    setVal('#mpx-sim-speed', c.simSpeed ?? 1);
    const ssv = modal.querySelector('#mpx-sim-speed-value');
    if (ssv) ssv.textContent = ((c.simSpeed ?? 1)).toFixed(2) + '×';
    check('#mpx-paused', c.paused === true);
    check('#mpx-eco', c.renderQuality !== 'full');
    check('#mpx-import-on-exit', c.importOnExit !== false);
    setVal('#mpx-shard-mode', c.shardMode || 'auto');
    setVal('#mpx-shard-slice', c.shardSliceSize ?? MULTIPLEX_DEFAULTS.shardSliceSize);
    const sslv = modal.querySelector('#mpx-shard-slice-value');
    if (sslv) sslv.textContent = String(c.shardSliceSize ?? MULTIPLEX_DEFAULTS.shardSliceSize);
    const sbvVal = c.shardBudgetMs ?? MULTIPLEX_DEFAULTS.shardBudgetMs;
    setVal('#mpx-shard-budget', sbvVal);
    const sbv = modal.querySelector('#mpx-shard-budget-value');
    if (sbv) sbv.textContent = sbvVal > 0 ? `${sbvVal}ms` : 'EXACT';
    const smiVal = c.shardMaxInteractions ?? MULTIPLEX_DEFAULTS.shardMaxInteractions;
    setVal('#mpx-shard-max-int', smiVal);
    const smiv = modal.querySelector('#mpx-shard-max-int-value');
    if (smiv) smiv.textContent = smiVal > 0 ? String(smiVal) : 'WORLD';
    if (modal._fit) {
      const weights = c.fitnessWeights || MULTIPLEX_DEFAULTS.fitnessWeights;
      const modes = c.fitnessModes || MULTIPLEX_DEFAULTS.fitnessModes;
      modal._fit.weights = { ...MULTIPLEX_DEFAULTS.fitnessWeights, ...weights };
      modal._fit.modes = { ...MULTIPLEX_DEFAULTS.fitnessModes, ...modes };
      modal._syncFit();
    }
  }

  // ── Public actions ──

  function openModal(initialConfig) {
    ensureDom();
    hideTooltip();
    closePresetMenu();
    populateModal(initialConfig || (mx.active ? mx.config : (lastConfig || MULTIPLEX_DEFAULTS)));
    document.getElementById(MODAL_ID).classList.add('open');
  }

  function closeModal() {
    hideTooltip();
    const modal = document.getElementById(MODAL_ID);
    if (modal) modal.classList.remove('open');
  }

  function openPresetMenu() {
    ensureDom();
    hideTooltip();
    closeModal();
    const menu = document.getElementById(PRESET_MENU_ID);
    if (menu) menu.classList.add('open');
  }

  function closePresetMenu() {
    hideTooltip();
    const menu = document.getElementById(PRESET_MENU_ID);
    if (menu) menu.classList.remove('open');
  }

  function begin(config) {
    ensureDom();
    // Derive from the selected simulation — the selected shard while a
    // multiplex is running, otherwise the main sim.
    const source = (mx.active && mx.shards[mx.selected]) ? mx.shards[mx.selected] : getSource();
    startMultiplex(mx, source, config, grid);
    lastConfig = {
      ...mx.config,
      fitnessWeights: { ...mx.config.fitnessWeights },
      fitnessModes: { ...mx.config.fitnessModes },
    };
    hideTooltip();
    overlay.classList.add('active');
    drawer.classList.remove('hidden');
    drawer.classList.remove('expanded');
    drawer.classList.add('minimized');
    updateDrawer();
    if (bus) bus.emit('multiplex:started', { cols: mx.config.cols, rows: mx.config.rows });
  }

  function exit() {
    if (!mx.active) return;
    const imported = mx.shards[mx.selected];
    const importOnExit = mx.config.importOnExit !== false;
    stopMultiplex(mx);
    hideTooltip();
    closeMultiplexHelp();
    overlay.classList.remove('active');
    drawer.classList.add('hidden');
    if (imported && importOnExit && applyShard) {
      applyShard(imported);
      if (bus) bus.emit('multiplex:imported', { count: imported.count, speciesCount: imported.speciesCount });
    }
    if (bus) bus.emit('multiplex:exited', {});
  }

  function iterate() {
    if (!mx.active) return;
    // Manual iterate: explicitly re-arm a run that paused on stagnation.
    iterateMultiplex(mx, { manual: true });
    updateDrawer();
  }

  /** Per-shard fitness chips + live stats in the top metrics drawer. */
  function updateMetricsDrawer() {
    if (!metricsDrawer || !mx.active || !mx.shards.length) return;
    const chips = metricsDrawer.querySelector('#mpx-metrics-chips');
    const stats = metricsDrawer.querySelector('#mpx-metrics-stats');
    const report = getFitnessReport(mx);
    const total = report.perShard.length;
    const pad = total >= 100 ? 3 : 2;
    if (chips) {
      let shown = report.perShard;
      let omitted = 0;
      if (total > 24) {
        const sorted = report.perShard.slice().sort((a, b) => b.fitness - a.fitness);
        shown = sorted.slice(0, 24);
        if (!shown.some((e) => e.id === mx.selected)) {
          const selEntry = report.perShard.find((e) => e.id === mx.selected);
          if (selEntry) shown[shown.length - 1] = selEntry;
        }
        omitted = Math.max(0, total - shown.length);
      }
      chips.innerHTML = shown.map((e) => {
        const sel = e.id === mx.selected ? ' selected' : '';
        return `<button class="mpx-metric-chip${sel}" data-shard="${e.id}" type="button">S${String(e.id + 1).padStart(pad, '0')} ${e.fitness.toFixed(2)}</button>`;
      }).join('') + (omitted > 0 ? `<span class="mpx-grid-more">+${omitted}</span>` : '');
      chips.querySelectorAll('.mpx-metric-chip').forEach((c) => {
        c.addEventListener('click', () => selectShard(mx, parseInt(c.dataset.shard, 10)));
      });
    }
    if (stats) {
      const sum = summarizeMultiplex(mx);
      const sel = report.perShard.find((e) => e.id === mx.selected);
      const ms = mx.lastTickMs === undefined ? 0 : mx.lastTickMs;
      const best = mx.bestFitness == null ? '—' : Number(mx.bestFitness).toFixed(2);
      const stag = mx.stagnantGenerations || 0;
      const limit = mx.config.stagnationLimit || 0;
      const stagTxt = limit > 0 ? `${stag}/${limit}` : String(stag);
      const sh = mx.shardingStats || {};
      const shTxt = sh.mode === 'workers'
        ? ` · W${sh.workers}`
        : (sh.mode === 'batched' ? ` · B${(sh.activeBatch || 0) + 1}/${sh.batches || 1}` : '');
      stats.textContent = `ALIVE ${sum.alive} · CAP ${sum.populationCap} · ΔSEL ${sel ? sel.metrics.delta.toFixed(2) : '—'} · ΔAVG ${report.avgDelta.toFixed(2)} · ITER ${mx.iteration} · BEST ${best} · STAG ${stagTxt}${mx.stagnantPaused ? ' · ⏸ CONVERGED' : ''}${shTxt} · MS ${ms.toFixed(2)}`;
    }
    updateHistTab();
  }

  /**
   * COMPARE/HIST section: per-metric shard comparison matrix (best cell per
   * row highlighted, honoring min/max modes) + generation history with
   * REVERT buttons. Rendered on the 24-frame metrics cadence.
   */
  function updateHistTab() {
    if (!metricsDrawer || !mx.active || !mx.shards.length) return;
    const body = metricsDrawer.querySelector('#mpx-ch-body');
    if (body && body.classList.contains('collapsed')) return;
    const compare = metricsDrawer.querySelector('#mpx-compare');
    const history = metricsDrawer.querySelector('#mpx-history');
    if (compare) {
      const matrix = compareShards(mx);
      const fmt = (v) => (Number.isFinite(v) ? (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(2)) : '—');
      compare.innerHTML = `
        <table class="mpx-compare-table">
          <thead><tr>
            <th></th>
            ${matrix.shardIds.map((id) => `
              <th class="mpx-compare-shard${id === mx.selected ? ' selected' : ''}" data-shard="${id}" title="Select S${String(id + 1).padStart(2, '0')}">S${String(id + 1).padStart(2, '0')}</th>`).join('')}
          </tr></thead>
          <tbody>
            ${matrix.rows.map((row) => `
              <tr>
                <td title="${row.key} (${row.mode})">${row.key.toUpperCase()}</td>
                ${row.values.map((v, i) => {
                  const id = matrix.shardIds[i];
                  return `<td class="mpx-compare-val${id === row.bestId ? ' best' : ''}">${fmt(v)}</td>`;
                }).join('')}
              </tr>`).join('')}
          </tbody>
        </table>`;
      compare.querySelectorAll('.mpx-compare-shard').forEach((th) => {
        th.addEventListener('click', () => selectShard(mx, parseInt(th.dataset.shard, 10)));
      });
    }
    if (history) {
      history.innerHTML = mx.history.map((entry) => {
        const current = entry.generation === mx.iteration;
        const best = entry.bestFitness == null ? '—' : Number(entry.bestFitness).toFixed(2);
        return `<div class="mpx-hist-row${current ? ' current' : ''}">
          <span class="mpx-hist-gen">G${entry.generation}</span>
          <span class="mpx-hist-best">BEST ${best}</span>
          <button class="mpx-btn mpx-hist-revert" data-gen="${entry.generation}" type="button" ${current ? 'disabled' : ''}>${current ? 'LIVE' : '◀ REVERT'}</button>
        </div>`;
      }).join('');
      history.querySelectorAll('.mpx-hist-revert').forEach((btn) => {
        btn.addEventListener('click', () => revertTo(parseInt(btn.dataset.gen, 10)));
      });
    }
  }

  /** Rebuild the grid from a recorded generation (the revert is undoable). */
  function revertTo(generation) {
    if (!mx.active) return;
    if (revertMultiplex(mx, generation)) {
      updateDrawer();
      if (bus) bus.emit('multiplex:reverted', { generation });
    }
  }

  function updateDrawer() {
    if (!drawer) return;
    const gridStat = drawer.querySelector('#mpx-stat-grid');
    const selStat = drawer.querySelector('#mpx-stat-selected');
    const iterStat = drawer.querySelector('#mpx-stat-iteration');
    const pad = mx.shards.length >= 100 ? 3 : 2;
    const sh = mx.shardingStats || {};
    const shBadge = sh.mode === 'workers'
      ? ` · ATLAS W${sh.workers}`
      : (sh.mode === 'batched' ? ` · ATLAS B${sh.batches}` : (mx.atlasMode ? ' · ATLAS' : ''));
    if (gridStat) gridStat.textContent = `${mx.config.cols}×${mx.config.rows} · ${mx.shards.length} SIMS${shBadge}`;
    if (selStat) selStat.textContent = `SELECTED S${String(mx.selected + 1).padStart(pad, '0')}`;
    if (iterStat) {
      const best = mx.bestFitness == null ? '—' : Number(mx.bestFitness).toFixed(2);
      const stag = mx.stagnantGenerations || 0;
      const limit = mx.config.stagnationLimit || 0;
      const stagTxt = limit > 0 ? `${stag}/${limit}` : String(stag);
      iterStat.textContent = `ITERATION ${mx.iteration} · BEST ${best} @G${mx.bestIteration} · STAG ${stagTxt}${mx.stagnantPaused ? ' · ⏸ CONVERGED' : ''}`;
    }
    updateMetricsDrawer();
  }

  // Re-select / stats refresh comes through the bus too.
  if (bus) {
    bus.on('multiplex:selected', updateDrawer);
    bus.on('multiplex:stagnant', updateDrawer);
    bus.on('multiplex:reverted', updateDrawer);
  }

  return {
    mx,
    openModal,
    closeModal,
    openPresetMenu,
    closePresetMenu,
    exit,
    iterate,
    isActive: () => mx.active,
    step: (dt, simSpeed, worldSize) => {
      if (!mx.active) return;
      stepMultiplex(mx, dt, simSpeed, worldSize);
      if (++metricsFrame % 24 === 0) updateMetricsDrawer();
    },
    render: (worldSize) => {
      if (mx.active) renderMultiplex(mx, worldSize);
    },
    resize: () => {
      if (mx.active) resizeMultiplex(mx);
    },
  };
}
