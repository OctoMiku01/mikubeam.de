// Stylesheet for the GTA 6 Leonida Transit Map & Timetable Simulation on mikubeam.de.
// Full-bleed dark tactical HUD + dual-pane collapsible sidebar integrated cleanly into worker.js's page shell.

export const TRANSIT_STYLES = `
:root {
  --text: #f3f7fc;
  --text-muted: rgba(226, 238, 250, 0.66);
  --text-dim: rgba(204, 220, 238, 0.46);
  --accent-glow: color-mix(in srgb, var(--accent) 26%, transparent);
  --accent-soft: color-mix(in srgb, var(--accent) 16%, transparent);
  --accent-border: color-mix(in srgb, var(--accent) 54%, rgba(255, 255, 255, 0.14));

  --bg-rail: #090d14;
  --bg-drawer: rgba(13, 18, 28, 0.94);
  --bg-hud: rgba(11, 16, 25, 0.90);
  --bg-card: rgba(255, 255, 255, 0.045);
  --bg-card-hover: rgba(255, 255, 255, 0.085);
  --bg-input: rgba(5, 9, 16, 0.72);

  --border: rgba(255, 255, 255, 0.09);
  --border-strong: rgba(255, 255, 255, 0.17);
  --shadow-hud: 0 12px 32px rgba(0, 0, 0, 0.44), inset 0 1px 0 rgba(255, 255, 255, 0.09);
  --shadow-pop: 0 20px 50px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.12);
  --blur: blur(20px) saturate(155%);
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
  --radius: 12px;
  --radius-lg: 16px;
  --font: 'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  --font-display: 'Barlow Condensed', 'Inter', system-ui, sans-serif;
  --rail-w: 54px;
  --drawer-w: 348px;
}

* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  overflow: hidden;
  background: #08131f;
  color: var(--text);
  font-family: var(--font);
  -webkit-font-smoothing: antialiased;
}
body::before, body::after { display: none !important; }
body > .themes { display: none !important; }
main.wide {
  max-width: none !important;
  width: 100vw !important;
  height: 100dvh !important;
  margin: 0 !important;
  padding: 0 !important;
  text-align: left !important;
}
.admin-chip {
  top: auto !important;
  bottom: 58px !important;
  left: 5px !important;
  z-index: 35 !important;
  padding: 4px 7px !important;
  font-size: 0.68rem !important;
}

.tr-loading-pill {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  z-index: 16;
  padding: 9px 16px;
  border-radius: 999px;
  background: var(--bg-hud);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-hud);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.tr-loading-pill[hidden] { display: none !important; }

/* Custom subtle dark scrollbars */
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.16); border-radius: 99px; }
::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.28); }

.app-shell {
  position: relative;
  display: flex;
  width: 100vw;
  height: 100dvh;
  overflow: hidden;
}

/* ================= LEFT DUAL-PANE HUD (gta6map.io-inspired) ================= */
.hud-sidebar-wrap {
  position: relative;
  z-index: 25;
  display: flex;
  height: 100%;
  flex: none;
  transition: transform 0.28s var(--ease);
}

.icon-rail {
  width: var(--rail-w);
  height: 100%;
  background: var(--bg-rail);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 10px 0 12px;
  gap: 6px;
  flex: none;
  z-index: 3;
}

.rail-logo {
  width: 36px;
  height: 36px;
  border-radius: 11px;
  display: grid;
  place-items: center;
  margin-bottom: 6px;
  background: linear-gradient(135deg, var(--accent), #ff5ca8);
  color: #07121b;
  font-family: var(--font-display);
  font-weight: 800;
  font-size: 1rem;
  letter-spacing: 0.03em;
  text-decoration: none;
  box-shadow: 0 4px 14px var(--accent-glow);
}

.rail-btn {
  position: relative;
  width: 40px;
  height: 40px;
  border: 0;
  border-radius: 11px;
  background: transparent;
  color: var(--text-muted);
  display: grid;
  place-items: center;
  cursor: pointer;
  text-decoration: none;
  transition: background 0.16s ease, color 0.16s ease;
}
.rail-btn[hidden] { display: none !important; }
.rail-btn svg { width: 19px; height: 19px; }
.rail-btn:hover { background: rgba(255, 255, 255, 0.07); color: var(--text); }
.rail-btn[aria-selected="true"], .rail-btn.active {
  background: var(--accent-soft);
  color: var(--accent);
}
.rail-btn[aria-selected="true"]::before {
  content: "";
  position: absolute;
  left: -7px;
  top: 9px;
  bottom: 9px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--accent);
}
.rail-dot {
  position: absolute;
  top: 7px;
  right: 7px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #ff5ca8;
  box-shadow: 0 0 0 2px var(--bg-rail);
}
.rail-dot[hidden] { display: none; }

.rail-spacer { flex: 1; }

.hud-drawer {
  width: var(--drawer-w);
  height: 100%;
  background: var(--bg-drawer);
  border-right: 1px solid var(--border);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: width 0.26s var(--ease), opacity 0.2s ease, border-color 0.2s ease;
}
.app-shell.drawer-collapsed .hud-drawer {
  width: 0;
  opacity: 0;
  border-right-color: transparent;
  pointer-events: none;
}

/* Signature mid-left vertical Menu collapse pull-tab (gta6map.io style) */
.drawer-handle {
  position: absolute;
  top: 50%;
  right: -28px;
  transform: translateY(-50%);
  width: 28px;
  height: 82px;
  border: 1px solid var(--border-strong);
  border-left: 0;
  border-radius: 0 11px 11px 0;
  background: var(--bg-hud);
  color: var(--text);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  box-shadow: 6px 0 20px rgba(0, 0, 0, 0.34);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 0;
  font: inherit;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  transition: background 0.16s ease, color 0.16s ease, border-color 0.16s ease;
}
.drawer-handle:hover { color: var(--accent); border-color: var(--accent-border); }
.drawer-handle .handle-text {
  writing-mode: vertical-rl;
  text-orientation: mixed;
  line-height: 1;
}
.drawer-handle .handle-chevron {
  font-size: 13px;
  line-height: 1;
  transition: transform 0.24s var(--ease);
}
.app-shell.drawer-collapsed .drawer-handle .handle-chevron {
  transform: rotate(180deg);
}
.handle-badge {
  position: absolute;
  top: 6px;
  right: 5px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent);
}
.handle-badge[hidden] { display: none; }

/* Drawer header */
.drawer-head {
  padding: 12px 16px 12px;
  border-bottom: 1px solid var(--border);
  flex: none;
}
.drawer-top-nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
}
.drawer-back-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px 4px 8px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: rgba(255, 255, 255, 0.06);
  color: var(--text);
  font-size: 12px;
  font-weight: 650;
  text-decoration: none;
  line-height: 1.25;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease, transform 0.15s ease;
}
.drawer-back-btn svg { width: 13px; height: 13px; flex: none; }
.drawer-back-btn:hover, .drawer-back-btn:focus-visible {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent);
  transform: translateX(-1px);
}
.drawer-title-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.brand-kicker {
  display: inline-block;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  background: linear-gradient(90deg, var(--accent), #ff70b8, #ffb35c);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.brand-title {
  margin: 1px 0 0;
  font-family: var(--font-display);
  font-size: 1.72rem;
  font-weight: 800;
  letter-spacing: 0.02em;
  line-height: 1.04;
  text-transform: uppercase;
}
.head-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
}
.net-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.055);
  border: 1px solid var(--border);
  font-variant-numeric: tabular-nums;
}
.sim-head-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  color: var(--text);
  background: rgba(255, 255, 255, 0.055);
  border: 1px solid var(--border);
  font-variant-numeric: tabular-nums;
}
.sim-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent-glow);
}
.sim-dot.paused {
  background: #64748b;
  box-shadow: none;
}

.mini-swatches {
  display: inline-flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: 4px;
  max-width: 152px;
}
.swatch {
  width: 15px;
  height: 15px;
  padding: 0;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.35);
  background: var(--c);
  cursor: pointer;
  transition: transform 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}
.swatch:hover { transform: scale(1.16); }
.swatch[aria-pressed="true"] {
  border-color: #ffffff;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--c) 65%, transparent);
}

/* Unified Quick Search inside drawer header */
.quick-search-wrap {
  position: relative;
  margin-top: 10px;
}
.quick-search-icon {
  position: absolute;
  left: 11px;
  top: 50%;
  transform: translateY(-50%);
  width: 15px;
  height: 15px;
  color: var(--text-dim);
  pointer-events: none;
}
.quick-search-kbd {
  position: absolute;
  right: 9px;
  top: 50%;
  transform: translateY(-50%);
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 700;
  color: var(--text-dim);
  border: 1px solid var(--border-strong);
  background: rgba(255, 255, 255, 0.04);
  pointer-events: none;
}
.tr-input {
  width: 100%;
  padding: 9px 34px 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-input);
  color: var(--text);
  font: inherit;
  font-size: 0.84rem;
  transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
}
.tr-input.with-icon { padding-left: 34px; }
.tr-input::placeholder { color: var(--text-dim); }
.tr-input:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-glow);
  background: rgba(5, 10, 18, 0.92);
}

/* Drawer tab panes */
.drawer-body {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 14px 16px 18px;
}
.tab-pane[hidden] { display: none; }

.section-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--accent);
  margin: 0 0 10px;
}
.section-sub {
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0;
  text-transform: none;
  color: var(--text-muted);
}

/* Planner Inputs & Connectors */
.planner-box {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px;
  margin-bottom: 12px;
}
.od-stack {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tr-field { position: relative; }
.tr-field label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-muted);
  margin-bottom: 4px;
}
.od-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
}
.od-dot.from { background: #34d399; box-shadow: 0 0 8px rgba(52, 211, 153, 0.65); }
.od-dot.to { background: #fb7185; box-shadow: 0 0 8px rgba(251, 113, 133, 0.65); }

.tr-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}
.tr-input-clear {
  position: absolute;
  right: 6px;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
}
.tr-input-clear:hover { background: rgba(255, 255, 255, 0.12); color: var(--text); }
.tr-input:placeholder-shown + .tr-input-clear { display: none; }

.od-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 2px 0;
}
.tr-hint { font-size: 11.5px; color: var(--text-dim); }

/* Grouped Suggest Dropdown (gta6map.io style) */
.tr-suggest {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(100% + 5px);
  z-index: 45;
  max-height: 310px;
  overflow-y: auto;
  border-radius: 12px;
  padding: 6px;
  background: rgba(11, 16, 26, 0.98);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-pop);
}
.tr-suggest[hidden] { display: none; }
.sg-group-head {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--text-dim);
  padding: 6px 8px 4px;
}
.sg-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: 0;
  background: transparent;
  color: var(--text);
  text-align: left;
  padding: 7px 8px;
  border-radius: 8px;
  cursor: pointer;
  font: inherit;
}
.sg-row:hover, .sg-row.active { background: rgba(255, 255, 255, 0.09); }
.sg-main { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.sg-name {
  font-size: 0.82rem;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sg-name mark {
  background: transparent;
  color: var(--accent);
  font-weight: 800;
}
.sg-sub {
  font-size: 0.71rem;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sg-badges {
  display: flex;
  gap: 3px;
  flex-wrap: wrap;
  justify-content: flex-end;
  max-width: 112px;
  flex: none;
}

/* Buttons, Pills, Segmented Controls */
.tr-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.055);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease, transform 0.15s ease;
  white-space: nowrap;
}
.tr-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.12);
  border-color: var(--border-strong);
}
.tr-btn:disabled { opacity: 0.38; cursor: default; }
.tr-btn.primary, .tr-btn[aria-pressed="true"] {
  background: var(--accent);
  color: var(--accent-ink);
  border-color: var(--accent);
  box-shadow: 0 2px 12px var(--accent-glow);
}
.tr-btn.primary:hover:not(:disabled), .tr-btn[aria-pressed="true"]:hover:not(:disabled) {
  background: var(--accent);
  color: var(--accent-ink);
  border-color: var(--accent);
  filter: brightness(1.09);
}
.tr-btn.ghost {
  background: transparent;
  border-color: transparent;
  color: var(--text-muted);
}
.tr-btn.ghost:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
  color: var(--text);
}
.tr-btn.sm { padding: 4px 8px; font-size: 11px; border-radius: 7px; }

.seg-control {
  display: inline-flex;
  padding: 3px;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid var(--border);
  gap: 2px;
}
.seg-control.full { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; width: 100%; }
.seg-control button {
  border: 0;
  background: transparent;
  color: var(--text-muted);
  font: inherit;
  font-size: 12px;
  font-weight: 650;
  padding: 6px 10px;
  border-radius: 7px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, color 0.15s ease;
}
.seg-control button:hover { color: var(--text); background: rgba(255, 255, 255, 0.07); }
.seg-control button[aria-pressed="true"] {
  background: var(--accent);
  color: var(--accent-ink);
  box-shadow: 0 2px 10px var(--accent-glow);
}

.mode-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  margin-top: 10px;
}
.mode-toggle {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.04);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  user-select: none;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.mode-toggle:hover { background: rgba(255, 255, 255, 0.08); }
.mode-toggle input { accent-color: var(--accent); margin: 0; }
.mode-count { margin-left: auto; font-size: 11px; color: var(--text-dim); font-variant-numeric: tabular-nums; }

.details-box {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.details-box summary {
  cursor: pointer;
  font-size: 12px;
  font-weight: 650;
  color: var(--text-muted);
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.details-box summary::-webkit-details-marker { display: none; }
.details-box summary::after { content: "▾"; font-size: 12px; transition: transform 0.16s ease; }
.details-box[open] summary::after { transform: rotate(180deg); }
.details-inner { margin-top: 10px; display: flex; flex-direction: column; gap: 8px; }

/* Line Badge */
.tr-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.02em;
  line-height: 1.3;
  flex-shrink: 0;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.18);
}
.tr-badge.clickable { cursor: pointer; transition: transform 0.12s ease, filter 0.12s ease; }
.tr-badge.clickable:hover { transform: translateY(-1px); filter: brightness(1.12); }

/* Sample routes */
.preset-list { display: flex; flex-direction: column; gap: 6px; }
.preset-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-card);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, transform 0.15s ease;
}
.preset-btn:hover {
  background: var(--bg-card-hover);
  border-color: var(--accent-border);
  transform: translateX(2px);
}
.preset-arrow { color: var(--accent); font-size: 13px; flex: none; }

/* Route Summary & Interactive Timeline */
.route-panel {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px;
  margin-bottom: 12px;
}
.route-panel[hidden] { display: none; }
.route-summary {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 7px;
  margin-bottom: 10px;
}
.stat-tile {
  background: rgba(255, 255, 255, 0.045);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 8px 6px;
  text-align: center;
}
.stat-val {
  font-size: 1.02rem;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
}
.stat-val.accent { color: var(--accent); }
.stat-lbl { font-size: 10.5px; color: var(--text-muted); margin-top: 2px; }

.route-dep-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  margin-bottom: 9px;
  border-radius: 9px;
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  font-size: 11.5px;
  line-height: 1.3;
}
.route-dep-bar[hidden] { display: none !important; }
.route-dep-main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--text);
  font-weight: 600;
}
.route-dep-meta {
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  font-size: 11px;
}

.route-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
}
.route-toolbar .tr-btn { flex: 1; }

.leg-list { display: flex; flex-direction: column; gap: 8px; }
.leg-card {
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid var(--border);
  border-radius: 11px;
  padding: 10px 11px;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.leg-card:hover { background: rgba(255, 255, 255, 0.08); border-color: var(--border-strong); }
.leg-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}
.leg-title {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 700;
}
.leg-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.leg-time {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.leg-dir { font-size: 11px; color: var(--text-dim); margin-bottom: 7px; }
.leg-track {
  border-left: 3px solid var(--accent);
  padding-left: 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
}
.leg-stop-row { line-height: 1.35; }
.sign-tag {
  display: inline-block;
  margin-left: 5px;
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 10.5px;
  font-weight: 600;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.13);
  color: var(--text-muted);
}
.leg-mid-toggle {
  border: 0;
  background: transparent;
  color: var(--accent);
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 0;
  cursor: pointer;
  text-align: left;
  width: fit-content;
}
.leg-mid-toggle:hover { text-decoration: underline; }
.leg-mid-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 4px 0 4px 6px;
  font-size: 11.5px;
  color: var(--text-muted);
}
.leg-mid-list[hidden] { display: none !important; }

.tr-toast {
  font-size: 11.5px;
  color: var(--accent);
  text-align: right;
  min-height: 16px;
  margin-top: 6px;
}
.tr-toast:empty { display: none; }

/* ================= LINES & LAYERS TAB (gta6map.io "Only" + gta6transit pills) ================= */
.layer-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  margin-bottom: 12px;
}
.layer-group { margin-bottom: 12px; }
.layer-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 4px;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--text-muted);
}
.line-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 6px 3px 3px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text);
  transition: background 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
  margin-bottom: 3px;
}
.line-row-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  padding: 4px 5px;
  cursor: pointer;
}
.line-row:hover { background: var(--bg-card-hover); border-color: var(--border); }
.line-row.active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
}
.line-row.dimmed { opacity: 0.45; }
.line-row-info { flex: 1; min-width: 0; }
.line-row-name {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.line-row-meta {
  display: block;
  font-size: 10.5px;
  color: var(--text-dim);
}
.only-btn {
  opacity: 0;
  padding: 3px 7px;
  border-radius: 6px;
  border: 1px solid var(--border-strong);
  background: rgba(11, 16, 25, 0.85);
  color: var(--text);
  font: inherit;
  font-size: 10.5px;
  font-weight: 700;
  cursor: pointer;
  transition: opacity 0.14s ease, background 0.14s ease, color 0.14s ease;
}
.line-row:hover .only-btn, .line-row.active .only-btn, .only-btn:focus-visible { opacity: 1; }
.only-btn:hover { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }

/* ================= STATIONS & FAVORITES TAB ================= */
.filter-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-bottom: 10px;
}
.station-list { display: flex; flex-direction: column; gap: 4px; }
.station-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 9px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: var(--bg-card);
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}
.station-item:hover { background: var(--bg-card-hover); border-color: var(--border); }
.station-item-main { flex: 1; min-width: 0; }
.station-item-name {
  display: block;
  font-size: 12.5px;
  font-weight: 650;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.station-item-sub {
  display: block;
  font-size: 11px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hub-tag {
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  padding: 2px 5px;
  border-radius: 5px;
  background: var(--accent-soft);
  color: var(--accent);
  border: 1px solid var(--accent-border);
}

/* ================= SETTINGS TAB ================= */
.setting-card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px;
  margin-bottom: 10px;
}
.setting-title {
  font-size: 12px;
  font-weight: 700;
  margin-bottom: 8px;
  color: var(--text);
}
.toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 0;
  font-size: 12.5px;
  color: var(--text-muted);
  cursor: pointer;
}
.toggle-row + .toggle-row { border-top: 1px solid var(--border); }
.toggle-row input { accent-color: var(--accent); width: 16px; height: 16px; cursor: pointer; }
.credit-box {
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-muted);
}
.credit-box a { color: var(--accent); text-decoration: none; }
.credit-box a:hover { text-decoration: underline; }

/* ================= FULL-BLEED MAP STAGE ================= */
.map-stage {
  position: relative;
  flex: 1;
  min-width: 0;
  height: 100%;
  overflow: hidden;
  isolation: isolate;
}
.tr-viewport {
  position: absolute;
  inset: 0;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
  user-select: none;
  background: #2f90af;
}
.tr-viewport.dragging { cursor: grabbing; }
.tr-viewport svg { width: 100%; height: 100%; display: block; }

/* Top-Center Floating Map HUD Bar */
.hud-top-bar {
  position: absolute;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 12;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 5px;
  border-radius: 14px;
  background: var(--bg-hud);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-hud);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  max-width: calc(100% - 134px);
  overflow-x: auto;
  scrollbar-width: none;
}
.hud-top-bar::-webkit-scrollbar { display: none; }
.hud-top-bar > *, .hud-top-row-2 > * { flex: none; }
.hud-top-row-2 { display: contents; }
.hud-top-bar .seg-control { border: 0; background: transparent; padding: 0; }
.hud-sep { width: 1px; height: 22px; background: var(--border-strong); flex: none; }
.hud-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  font: inherit;
  font-size: 12px;
  font-weight: 650;
  padding: 6px 10px;
  border-radius: 9px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, color 0.15s ease;
}
.hud-pill-btn:hover { background: rgba(255, 255, 255, 0.08); color: var(--text); }
.hud-sim-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.sim-toggle-btn[aria-pressed="true"] {
  background: var(--accent-soft);
  color: var(--accent);
}
.sim-clock-val {
  font-variant-numeric: tabular-nums;
  font-weight: 750;
  letter-spacing: 0.02em;
}
.sim-speed-btn {
  padding: 5px 8px;
  font-size: 11px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  background: rgba(255, 255, 255, 0.07);
  color: var(--text);
}
.sim-speed-btn:hover {
  background: var(--accent-soft);
  color: var(--accent);
}
.hud-pill-btn.active-scope {
  background: rgba(255, 255, 255, 0.13);
  color: var(--text);
}

/* Active Line Focus Pill (below top bar) */
.hud-focus-pill {
  position: absolute;
  top: 64px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 12;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 12px;
  border-radius: 999px;
  background: var(--bg-hud);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-hud);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  font-size: 12.5px;
  font-weight: 600;
  max-width: calc(100% - 48px);
}
.hud-focus-pill[hidden] { display: none; }
.focus-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* Top-Right Stacked Zoom Controls (gta6map.io style) */
.hud-right-stack {
  position: absolute;
  top: 14px;
  right: 14px;
  z-index: 12;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hud-zoom-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  border-radius: 13px;
  background: var(--bg-hud);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-hud);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  overflow: hidden;
}
.hud-icon-btn {
  width: 40px;
  height: 38px;
  border: 0;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 19px;
  display: grid;
  place-items: center;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.hud-icon-btn:hover { background: rgba(255, 255, 255, 0.09); color: var(--accent); }
.hud-icon-btn svg { width: 17px; height: 17px; }
.hud-icon-btn.bordered { border-top: 1px solid var(--border); }
.hud-icon-btn.solo {
  border-radius: 12px;
  background: var(--bg-hud);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-hud);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
}
.hud-icon-btn.solo[aria-pressed="false"] { color: var(--text-dim); }
.hud-zoom-val {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--text-muted);
  padding: 2px 0;
  font-variant-numeric: tabular-nums;
}

/* Bottom-Right Compact Map Key + Attribution */
.hud-bottom-right {
  position: absolute;
  right: 14px;
  bottom: 12px;
  z-index: 10;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 5px;
}
.hud-map-key {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: 6px 9px;
  padding: 5px 10px;
  border-radius: 10px;
  background: var(--bg-hud);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-hud);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  font-size: 11px;
  color: var(--text-muted);
  max-width: calc(100vw - var(--rail-w) - var(--drawer-w) - 36px);
  transition: opacity 0.16s ease;
}
.app-shell.drawer-collapsed .hud-map-key {
  max-width: calc(100vw - var(--rail-w) - 48px);
}
@media (max-width: 1380px) {
  .map-stage.card-open .hud-bottom-right { opacity: 0; pointer-events: none; }
}
.hud-attribution {
  font-size: 10px;
  color: rgba(236, 246, 255, 0.8);
  background: rgba(8, 16, 26, 0.72);
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.08);
}
.hud-attribution a { color: inherit; text-decoration: none; }
.hud-attribution a:hover { text-decoration: underline; }
.hud-attribution[hidden] { display: none; }
.hud-scope-group[hidden], .hud-sch-group[hidden] { display: none !important; }
.key-item { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.key-item[hidden] { display: none !important; }
.key-sym-stop {
  width: 8px; height: 8px; border-radius: 50%; background: #fff; border: 2px solid #0f172a;
}
.key-sym-hub {
  width: 14px; height: 9px; border-radius: 4px; background: #fff; border: 2px solid #0f172a;
}
.key-sym-sign {
  width: 8px; height: 8px; border-radius: 2px; transform: rotate(45deg);
  background: var(--accent); border: 1.5px solid #071420;
}
.key-sym-sign-unassigned {
  width: 8px; height: 8px; border-radius: 2px; transform: rotate(45deg);
  background: rgba(11, 20, 32, 0.9); border: 1.5px solid #cbd5e1;
}
.key-sym-sim {
  width: 11px; height: 7px; border-radius: 99px; background: var(--accent); border: 1.5px solid #ffffff;
}

/* ================= DOCKED STATION DETAIL CARD (gta6transit + gta6map hybrid) ================= */
.tr-popover {
  position: absolute;
  left: 14px;
  bottom: 14px;
  z-index: 20;
  width: 326px;
  max-width: calc(100% - 28px);
  max-height: calc(100% - 96px);
  overflow-y: auto;
  background: rgba(12, 17, 26, 0.96);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  padding: 15px;
  box-shadow: var(--shadow-pop);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  animation: popRise 0.18s var(--ease);
}
.tr-popover[hidden] { display: none; }
@keyframes popRise {
  from { opacity: 0; transform: translateY(10px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

.pop-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.pop-name {
  font-family: var(--font-display);
  font-size: 1.48rem;
  font-weight: 800;
  line-height: 1.08;
  letter-spacing: 0.01em;
}
.pop-area {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 3px;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.pop-head-actions { display: flex; gap: 4px; flex: none; }
.pop-icon-btn {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.05);
  color: var(--text-muted);
  display: grid;
  place-items: center;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.pop-icon-btn:hover { background: rgba(255, 255, 255, 0.12); color: var(--text); }
.pop-icon-btn[aria-pressed="true"] {
  background: rgba(251, 113, 133, 0.18);
  border-color: rgba(251, 113, 133, 0.5);
  color: #fb7185;
}
.pop-icon-btn svg { width: 15px; height: 15px; }

.pop-lines { display: flex; flex-wrap: wrap; gap: 5px; margin: 11px 0 8px; }

/* Simulated Station Departure Board */
.pop-deps {
  margin: 8px 0 10px;
  padding: 9px 10px;
  border-radius: 11px;
  background: rgba(5, 10, 18, 0.66);
  border: 1px solid var(--border);
}
.pop-deps[hidden] { display: none !important; }
.pop-deps-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.11em;
  text-transform: uppercase;
  color: var(--accent);
  margin-bottom: 6px;
}
.pop-deps-clock {
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.04em;
}
.pop-deps-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.dep-row {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 5px 6px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.03);
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.13s ease, border-color 0.13s ease;
}
.dep-row:hover {
  background: rgba(255, 255, 255, 0.09);
  border-color: var(--border-strong);
}
.dep-dest {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dep-eta-col {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  font-variant-numeric: tabular-nums;
}
.dep-eta {
  font-size: 11.5px;
  font-weight: 800;
  color: var(--text);
}
.dep-eta.is-now {
  padding: 1px 6px;
  border-radius: 99px;
  background: var(--accent);
  color: var(--accent-ink);
  font-size: 10.5px;
}
.dep-clock {
  font-size: 10.5px;
  color: var(--text-dim);
}
.dep-empty {
  font-size: 11.5px;
  color: var(--text-dim);
  padding: 3px 2px;
}

/* Vehicle Inspector Card */
.veh-head-main { min-width: 0; flex: 1; }
.veh-title-row {
  display: flex;
  align-items: center;
  gap: 7px;
}
.veh-name { font-size: 1.32rem; }
.veh-status-pill {
  margin-top: 9px;
  padding: 6px 9px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.055);
  border: 1px solid var(--border);
  font-size: 12px;
  font-weight: 650;
  color: var(--text);
}
.veh-status-pill.boarding {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent);
}
.veh-stops-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-bottom: 10px;
}
.veh-stop-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 5px 7px;
  border: 0;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.03);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.veh-stop-row:hover { background: rgba(255, 255, 255, 0.09); }
.veh-stop-name {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 600;
}

.pop-transfers { display: flex; flex-direction: column; gap: 4px; margin: 6px 0 8px; }
.pop-transfers[hidden] { display: none; }
.pop-transfer-link {
  border: 0;
  background: transparent;
  color: #5eead4;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  padding: 2px 0;
  text-align: left;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.pop-transfer-link:hover { text-decoration: underline; }

.pop-signs-lbl { font-size: 11px; color: var(--text-dim); margin: 8px 0 5px; font-weight: 600; }
.pop-signs-lbl[hidden] { display: none; }
.pop-signs { display: flex; flex-wrap: wrap; gap: 4px; max-height: 88px; overflow-y: auto; margin-bottom: 12px; }
.pop-sign-btn {
  border: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.06);
  color: var(--text-muted);
  border-radius: 6px;
  padding: 2px 7px;
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.pop-sign-btn:hover { border-color: var(--accent-border); color: var(--text); }
.pop-sign-btn.selected {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
}

.pop-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px; }
.pop-actions .tr-btn { padding: 9px 10px; font-size: 12.5px; }

/* Hover Cursor Tooltip */
.map-tooltip {
  position: absolute;
  z-index: 30;
  pointer-events: none;
  padding: 6px 10px;
  border-radius: 9px;
  background: rgba(9, 14, 22, 0.94);
  border: 1px solid var(--border-strong);
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.48);
  font-size: 12px;
  line-height: 1.3;
  max-width: 240px;
  transform: translate(12px, -110%);
}
.map-tooltip[hidden] { display: none; }
.tt-title { font-weight: 700; color: var(--text); }
.tt-sub { font-size: 11px; color: var(--text-muted); margin-top: 2px; }
.tt-dots { display: flex; gap: 4px; margin-top: 5px; flex-wrap: wrap; }

/* Mobile-only triggers */
.mobile-menu-btn {
  display: none;
  position: absolute;
  top: 12px;
  left: 12px;
  z-index: 15;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-radius: 12px;
  border: 1px solid var(--border-strong);
  background: var(--bg-hud);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  font-weight: 700;
  box-shadow: var(--shadow-hud);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  cursor: pointer;
}
.mobile-trip-bar {
  display: none;
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 14px;
  z-index: 15;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 14px;
  border-radius: 14px;
  border: 1px solid var(--accent-border);
  background: rgba(10, 16, 26, 0.95);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  font-weight: 700;
  box-shadow: var(--shadow-pop);
  cursor: pointer;
}
.mobile-trip-bar[hidden] { display: none !important; }
.mobile-scrim {
  display: none;
  position: fixed;
  inset: 0;
  z-index: 22;
  background: rgba(3, 7, 14, 0.62);
  -webkit-backdrop-filter: blur(4px);
  backdrop-filter: blur(4px);
}
.mobile-scrim[hidden] { display: none !important; }

/* SVG interactive elements & animations */
/* Line widths and dashes are screen pixels, so they stay constant while zooming */
#tr-transfers path, #tr-lines path, #tr-route path { vector-effect: non-scaling-stroke; }
/* No opacity on large groups and no animated transform/opacity inside the map: browsers give each of them
   its own graphics layer and split the map around it. Phones run out of graphics memory while zooming
   and leave whole layers blank. Hover effects are therefore limited to devices with a mouse. */
.tr-line-group { cursor: pointer; }
.tr-station { cursor: pointer; }
.tr-station .tr-node-shape {
  transform-box: fill-box;
  transform-origin: center;
}
.tr-station:focus, .tr-popover:focus { outline: none; }
.tr-focus-ring { display: none; pointer-events: none; }
.tr-station:focus-visible { opacity: 1; }
.tr-station:focus-visible .tr-focus-ring { display: block; }
.tr-sign-pin { cursor: pointer; }
.tr-sign-pin .tr-pin-mark {
  transform-box: fill-box;
  transform-origin: center;
}
.tr-label-hit { cursor: pointer; }
@media (hover: hover) {
  .tr-line-group:hover { filter: brightness(1.22); }
  .tr-station:hover .tr-node-shape { transform: scale(1.28); }
  .tr-sign-pin:hover .tr-pin-mark { transform: scale(1.38); }
  .tr-label-hit:hover text { filter: brightness(1.18); }
}

.tr-vehicle { cursor: pointer; }
.veh-ring { display: none; }
.tr-vehicle.selected .veh-ring { display: inline; stroke-opacity: 0.9; }
.tr-vehicle.boarding .veh-halo { fill-opacity: 0.9; animation: trPulse 1.5s ease-out infinite; }

@keyframes trFlow { to { stroke-dashoffset: -56; } }
.tr-route-flow { stroke-dasharray: 16 12; animation: trFlow 1.05s linear infinite; }

/* Animates the radius instead of transform/opacity, see above; --pulse-r is set by pulseTo() */
@keyframes trPulse {
  to { r: var(--pulse-r); fill-opacity: 0; stroke-opacity: 0; }
}
.tr-pulse {
  fill-opacity: 0.9;
  stroke-opacity: 0.9;
  animation: trPulse 1.65s ease-out infinite;
}

@media (prefers-reduced-motion: reduce) {
  .tr-route-flow, .tr-pulse, .tr-vehicle.boarding .veh-halo { animation: none !important; }
  * { transition-duration: 0.01ms !important; }
}

/* ================= RESPONSIVE / MOBILE ================= */
@media (max-width: 1180px) {
  :root { --drawer-w: 300px; }
  .hud-top-bar {
    left: 12px;
    right: 62px;
    transform: none;
    width: fit-content;
    margin-inline: auto;
    max-width: calc(100% - 74px);
    gap: 4px;
    padding: 3px 4px;
  }
  .hud-top-bar .seg-control button,
  .hud-top-bar .hud-pill-btn {
    padding: 5px 7px;
    font-size: 11.5px;
  }
  .seg-control.full { grid-auto-columns: minmax(0, auto); }
  .seg-control.full button { padding: 6px 6px; font-size: 11px; }
  .scope-hide-md { display: none; }
}

@media (max-width: 820px) {
  .hud-sidebar-wrap {
    position: fixed;
    top: 0;
    left: 0;
    bottom: 0;
    width: min(380px, calc(100vw - 38px));
    transform: translateX(-105%);
    visibility: hidden;
    transition: transform 0.28s var(--ease), visibility 0s 0.28s;
  }
  .app-shell.mobile-drawer-open .hud-sidebar-wrap {
    transform: translateX(0);
    visibility: visible;
    box-shadow: 16px 0 48px rgba(0, 0, 0, 0.65);
    transition: transform 0.28s var(--ease);
  }
  .app-shell.mobile-drawer-open .mobile-scrim { display: block; }
  body:has(.app-shell.mobile-drawer-open) .admin-chip { display: none !important; }
  .hud-drawer { width: calc(100% - var(--rail-w)) !important; opacity: 1 !important; pointer-events: auto !important; }
  .drawer-handle { display: none; }
  .mobile-menu-btn { display: inline-flex; height: 34px; padding: 0 12px; }
  .mobile-trip-bar { display: flex; }

  .hud-top-bar {
    top: 12px;
    left: 12px;
    right: 12px;
    width: auto;
    margin-inline: 0;
    max-width: none;
    transform: none;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    overflow: visible;
    pointer-events: none;
  }
  .hud-top-bar > .seg-control,
  .hud-top-row-2 {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 4px;
    min-height: 34px;
    border-radius: 14px;
    background: var(--bg-hud);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-hud);
    -webkit-backdrop-filter: var(--blur);
    backdrop-filter: var(--blur);
    pointer-events: auto;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior-x: contain;
    scrollbar-width: none;
  }
  .hud-top-bar > .seg-control::-webkit-scrollbar,
  .hud-top-row-2::-webkit-scrollbar { display: none; }
  .hud-top-bar > .seg-control {
    margin-left: 90px;
    max-width: calc(100% - 90px);
    gap: 2px;
  }
  .hud-top-row-2 { max-width: 100%; }
  .hud-sep-row { display: none; }
  .hud-top-bar .seg-control button,
  .hud-top-bar .hud-pill-btn {
    padding: 5px 8px;
    font-size: 11.5px;
  }
  .sim-lbl-hide-sm { display: none; }
  .hud-focus-pill {
    top: 96px;
    left: 12px;
    right: 60px;
    transform: none;
    width: fit-content;
    max-width: calc(100% - 72px);
  }
  .hud-right-stack { top: 96px; right: 10px; }
  .scope-hide-md { display: inline-flex; }
  .hud-map-key { display: none; }
  /* Blurring the map behind the panels is costly on phones and shows wrong colors while zooming */
  .map-stage * { -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
  .hud-bottom-right { left: 12px; right: 12px; bottom: 8px; align-items: center; }
  .map-stage:has(.mobile-trip-bar:not([hidden])) .hud-bottom-right { bottom: 64px; }
  .hud-attribution { font-size: 9px; line-height: 1.35; text-align: center; }
  .tr-popover { left: 12px; right: 12px; width: auto; bottom: 14px; }
  .tr-input { font-size: 16px; }
}

@media (max-width: 400px) {
  .hud-top-bar > .seg-control button {
    padding: 5px 6px;
    font-size: 11px;
  }
}
`;
