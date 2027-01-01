// Server-side HTML shell & Worker exports for /gta6-transit on mikubeam.de.
// Uses static pre-bundled browser assets (scripts/transit-assets.mjs) for <0.1 ms Worker CPU
// and full compliance with mikubeam.de's strict nonce-based CSP.

import rawFeed from "./transit-data.json";
import geometry from "./transit-paths.json";
import transitAssets from "./generated/transit.json";
import { prepareTransitData } from "./transit-prepare.js";
import { computeTransitRoute } from "./transit-router.js";
import { TRANSIT_STYLES } from "./transit-styles.js";

export const transitData = prepareTransitData(rawFeed, geometry);
export { computeTransitRoute };

const DEFAULT_SITE_THEMES = [
  { name: "Miku", accent: "#39c5bb" },
  { name: "Rin & Len", accent: "#ffc81e" },
  { name: "Luka", accent: "#ff7eb6" },
];

const EXTRA_TRANSIT_THEMES = [
  { name: "Vice Sunset", accent: "#ff5ca8" },
];

function inkFor(hex) {
  const ch = (i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
  return lum > 0.45 ? "#07141a" : "#ffffff";
}

const STATION_BY_ID = new Map(transitData.stations.map((s) => [s.id, s]));
const SIGN_BY_ID = new Map(transitData.signs.map((s) => [s.id, s]));
const LINE_BY_ID = new Map(transitData.lines.map((l) => [l.id, l]));
const LINES_BY_AREA = (() => {
  const map = new Map();
  for (const trip of transitData.trips) {
    const line = LINE_BY_ID.get(trip.line);
    if (!line) continue;
    for (const stopId of trip.stops || []) {
      let arr = map.get(stopId);
      if (!arr) { arr = []; map.set(stopId, arr); }
      if (!arr.includes(line)) arr.push(line);
    }
  }
  return map;
})();
const cleanStopLabel = (name) => String(name || "").split(" (")[0].trim();

function resolveEndpoint(id) {
  if (!id || typeof id !== "string") return null;
  const sign = SIGN_BY_ID.get(id);
  if (sign) {
    const area = STATION_BY_ID.get(sign.parent);
    return { id: sign.id, areaId: sign.parent, label: cleanStopLabel(area?.name || sign.name) };
  }
  const station = STATION_BY_ID.get(id);
  if (station) return { id: station.id, areaId: station.id, label: cleanStopLabel(station.name) };
  return null;
}

const ROUTE_META_CACHE = new Map();
const ROUTE_META_MAX = 256;
function cachedRoute(fromAreaId, toAreaId, fromId, toId, crit) {
  const key = `${fromAreaId}|${toAreaId}|${crit}`;
  if (ROUTE_META_CACHE.has(key)) return ROUTE_META_CACHE.get(key);
  const route = computeTransitRoute(transitData, fromId, toId, { criteria: crit });
  if (ROUTE_META_CACHE.size >= ROUTE_META_MAX) ROUTE_META_CACHE.delete(ROUTE_META_CACHE.keys().next().value);
  ROUTE_META_CACHE.set(key, route);
  return route;
}

// Dynamic OG/meta tags for shared /gta6-transit?from=…&to=… and /gta6-transit?stop=… deep links (0 D1 reads).
function transitMeta(searchParams, siteName, { lineCount, areaCount, signCount }) {
  const fallback = {
    path: "/gta6-transit",
    title: `GTA 6 Leonida Transit Map · ${siteName}`,
    description: `Interactive GTA VI State of Leonida transit map, GTFS route planner & timetable simulation — ${lineCount} lines, ${areaCount} stop areas and ${signCount} street signs.`,
  };
  if (!searchParams) return fallback;

  const from = resolveEndpoint(searchParams.get("from"));
  const to = resolveEndpoint(searchParams.get("to"));
  if (from && to && from.areaId !== to.areaId) {
    const rawCrit = searchParams.get("crit");
    const crit = ["fastest", "fewest", "cheapest"].includes(rawCrit) ? rawCrit : "fastest";
    const route = cachedRoute(from.areaId, to.areaId, from.id, to.id, crit);
    if (route && route.legs?.length) {
      const rideLines = route.legs
        .filter((l) => l.type === "ride" && l.line)
        .map((l) => l.line.short || l.line.id);
      const xfers = route.transfers === 0 ? "direct" : `${route.transfers} ${route.transfers === 1 ? "transfer" : "transfers"}`;
      const pathParams = new URLSearchParams({ from: from.id, to: to.id });
      if (crit !== "fastest") pathParams.set("crit", crit);
      const via = rideLines.length ? ` via ${rideLines.join(" → ")}` : "";
      const fare = Number.isFinite(route.totalFare) && route.totalFare > 0 ? ` · $${route.totalFare}` : "";
      return {
        path: `/gta6-transit?${pathParams.toString()}`,
        title: `${from.label} → ${to.label} · Leonida Transit · ${siteName}`,
        description: `~${route.totalMin} min · ${xfers}${fare}${via} — GTA VI Leonida Transit Map.`,
      };
    }
  }

  const stop = resolveEndpoint(searchParams.get("stop"));
  if (stop) {
    const lines = (LINES_BY_AREA.get(stop.areaId) ?? []).map((l) => l.short || l.id);
    const shown = lines.slice(0, 6);
    const extra = lines.length > shown.length ? ` +${lines.length - shown.length} more` : "";
    const lineText = shown.length ? `Lines: ${shown.join(", ")}${extra}. ` : "";
    const pathParams = new URLSearchParams({ stop: stop.id });
    return {
      path: `/gta6-transit?${pathParams.toString()}`,
      title: `${stop.label} · Leonida Transit · ${siteName}`,
      description: `${lineText}Simulated departures & GTFS route planner on the GTA VI Leonida Transit Map.`,
    };
  }

  return fallback;
}

export function transitPage(c, { esc, jsonForScript }, searchParams = null) {
  const siteName = c.meta?.title || c.name || "mikubeam.de";
  const areaCount = transitData.stations.length;
  const signCount = transitData.signCount || transitData.signs.length;
  const lineCount = transitData.lines.length;
  const src = transitData.source || { name: "GTA6transit.com", url: "https://gta6transit.com", version: "1.5" };
  const meta = transitMeta(searchParams, siteName, { lineCount, areaCount, signCount });

  const siteThemes = (Array.isArray(c.themes) && c.themes.length ? c.themes : DEFAULT_SITE_THEMES)
    .filter((t) => t?.name && /^#[0-9a-f]{6}$/i.test(t.accent ?? ""));
  const allThemes = [...siteThemes];
  for (const extra of EXTRA_TRANSIT_THEMES) {
    if (!allThemes.some((t) => t.name === extra.name)) allThemes.push(extra);
  }
  const themeMap = Object.fromEntries(allThemes.map((t) => [t.name, [t.accent, inkFor(t.accent)]]));
  const cfg = {
    dataUrl: transitAssets?.data || "/generated/transit/data.json",
    themes: themeMap,
    siteThemes: siteThemes.map((t) => t.name),
    defaultTheme: siteThemes[0]?.name || "Miku",
  };

  return {
    path: meta.path,
    title: meta.title,
    description: meta.description,
    wide: true,
    lang: "en",
    style: TRANSIT_STYLES,
    externalScript: transitAssets?.script || "/generated/transit/app.js",
    script: `window.__TRANSIT_CFG__=${jsonForScript(cfg)};`,
    content: () => `
  <div id="app-shell" class="app-shell">
    <div id="mobile-scrim" class="mobile-scrim" hidden></div>

    <!-- Left Dual-Pane HUD (Icon Rail + Collapsible Drawer + Edge Handle) -->
    <aside class="hud-sidebar-wrap" aria-label="Transit controls">
      <nav class="icon-rail" aria-label="Primary panels">
        <a class="rail-logo" href="/" title="Back to ${esc(siteName)}">LT</a>

        <button class="rail-btn" type="button" data-tab="planner" aria-selected="true" title="Route Planner" aria-label="Route Planner">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle cx="18" cy="5" r="3"/>
          </svg>
          <span id="rail-route-dot" class="rail-dot" hidden></span>
        </button>

        <button class="rail-btn" type="button" data-tab="lines" aria-selected="false" title="Lines &amp; Layers" aria-label="Lines and Layers">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>
          </svg>
          <span id="rail-filter-dot" class="rail-dot" hidden></span>
        </button>

        <button class="rail-btn" type="button" data-tab="stops" aria-selected="false" title="Stops &amp; Favorites" aria-label="Stops and Favorites">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>
          </svg>
        </button>

        <button class="rail-btn" type="button" data-tab="settings" aria-selected="false" title="Display &amp; Settings" aria-label="Display and Settings">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
          </svg>
        </button>

        <div class="rail-spacer"></div>

        <a class="rail-btn" href="/" title="Back to ${esc(siteName)}" aria-label="Back to ${esc(siteName)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
          </svg>
        </a>

        <button id="mobile-close-drawer" class="rail-btn" type="button" title="Close Panel" aria-label="Close panel" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </nav>

      <div id="hud-drawer" class="hud-drawer">
        <header class="drawer-head">
          <div class="drawer-top-nav">
            <a class="drawer-back-btn" href="/" title="Back to ${esc(siteName)}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
              </svg>
              <span>${esc(siteName)}</span>
            </a>
            <div class="mini-swatches" role="group" aria-label="Accent color theme">
              ${allThemes.map((t, i) => `<button class="swatch" type="button" data-theme="${esc(t.name)}" style="--c:${esc(t.accent)}" aria-label="${esc(t.name)}" title="${esc(t.name)}" aria-pressed="${i === 0 ? "true" : "false"}"></button>`).join("")}
            </div>
          </div>

          <div class="drawer-title-row">
            <div>
              <span class="brand-kicker">GTA VI · STATE OF LEONIDA</span>
              <h1 class="brand-title">Leonida Transit</h1>
            </div>
          </div>

          <div class="head-meta-row">
            <span class="net-pill">
              <span id="tr-stats">${lineCount} lines · ${areaCount} areas</span>
            </span>
            <span class="sim-head-pill" title="Simulated Leonida timetable clock">
              <span id="head-sim-dot" class="sim-dot"></span>
              <span id="head-sim-clock">12:00</span>
            </span>
          </div>

          <div class="quick-search-wrap">
            <svg class="quick-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
            </svg>
            <input id="quick-search-input" class="tr-input with-icon" type="text" autocomplete="off" placeholder="Search lines, stops or street signs…" aria-label="Quick search lines, stops or signs">
            <span class="quick-search-kbd">/</span>
            <div id="quick-search-list" class="tr-suggest" role="listbox" hidden></div>
          </div>
        </header>

        <div class="drawer-body">
          <!-- TAB 1: ROUTE PLANNER -->
          <section id="pane-planner" class="tab-pane" aria-label="Route Planner">
            <div class="planner-box">
              <div class="section-label">
                <span>Route Planner</span>
                <button id="tr-clear-route" type="button" class="tr-btn sm ghost" disabled>Clear</button>
              </div>

              <div class="od-stack">
                <div class="tr-field">
                  <label for="tr-from-input"><span class="od-dot from"></span>Origin</label>
                  <div class="tr-input-wrap">
                    <input id="tr-from-input" class="tr-input" type="text" autocomplete="off" placeholder="Pick stop area or street sign…">
                    <button id="tr-from-clear" class="tr-input-clear" type="button" aria-label="Clear origin">✕</button>
                  </div>
                  <div id="tr-from-list" class="tr-suggest" role="listbox" hidden></div>
                </div>

                <div class="od-actions">
                  <span class="tr-hint">Click any map stop or label</span>
                  <button id="tr-swap" type="button" class="tr-btn sm">⇅ Swap</button>
                </div>

                <div class="tr-field">
                  <label for="tr-to-input"><span class="od-dot to"></span>Destination</label>
                  <div class="tr-input-wrap">
                    <input id="tr-to-input" class="tr-input" type="text" autocomplete="off" placeholder="Where in Leonida?">
                    <button id="tr-to-clear" class="tr-input-clear" type="button" aria-label="Clear destination">✕</button>
                  </div>
                  <div id="tr-to-list" class="tr-suggest" role="listbox" hidden></div>
                </div>
              </div>

              <div style="margin-top:11px;">
                <div class="seg-control full" role="group" aria-label="Routing priority">
                  <button type="button" data-tr-crit="fastest" aria-pressed="true">Fastest</button>
                  <button type="button" data-tr-crit="fewest" aria-pressed="false">Fewest xfers</button>
                  <button type="button" data-tr-crit="cheapest" aria-pressed="false">Cheapest</button>
                </div>
              </div>

              <details class="details-box">
                <summary>Transit modes &amp; stop detail</summary>
                <div class="details-inner">
                  <div class="seg-control full" role="group" aria-label="Stop detail level">
                    <button type="button" data-tr-detail="0" aria-pressed="true">Areas (${areaCount})</button>
                    <button type="button" data-tr-detail="1" aria-pressed="false">Signs (${signCount})</button>
                  </div>
                  <div class="mode-grid" role="group" aria-label="Transit modes">
                    <label class="mode-toggle"><input type="checkbox" data-tr-mode="rail" checked>Rail / Metro<span class="mode-count">4</span></label>
                    <label class="mode-toggle"><input type="checkbox" data-tr-mode="intercity" checked>Dashound<span class="mode-count">2</span></label>
                    <label class="mode-toggle"><input type="checkbox" data-tr-mode="bus" checked>Metrobus<span class="mode-count">13</span></label>
                    <label class="mode-toggle"><input type="checkbox" data-tr-mode="ferry" checked>Ferry<span class="mode-count">1</span></label>
                  </div>
                </div>
              </details>
            </div>

            <!-- Active Route Output -->
            <div id="route-panel" class="route-panel" hidden>
              <div class="section-label">
                <span>Connection</span>
                <span class="section-sub">Click a leg to zoom</span>
              </div>
              <div id="tr-summary" class="route-summary" aria-live="polite"></div>
              <div id="tr-route-dep" class="route-dep-bar" hidden></div>
              <div class="route-toolbar">
                <button id="tr-fit-route" type="button" class="tr-btn sm">⛶ Fit</button>
                <button id="tr-sim-ride" type="button" class="tr-btn sm" aria-pressed="false" title="Animate planned trip on map">▶ Ride</button>
                <button id="tr-share" type="button" class="tr-btn sm">⧉ Link</button>
              </div>
              <div id="tr-steps" class="leg-list"></div>
              <div id="tr-toast" class="tr-toast" aria-live="polite"></div>
            </div>

            <!-- Sample Routes -->
            <div id="samples-box">
              <div class="section-label">
                <span>Suggested Trips</span>
                <span class="section-sub">1-click preview</span>
              </div>
              <div id="tr-presets" class="preset-list"></div>
            </div>
          </section>

          <!-- TAB 2: LINES & LAYERS -->
          <section id="pane-lines" class="tab-pane" aria-label="Lines and Layers" hidden>
            <div class="section-label">
              <span>Network Lines</span>
              <span id="lines-visible-count" class="section-sub">${lineCount} active</span>
            </div>
            <div class="layer-actions">
              <button id="lines-show-all" type="button" class="tr-btn sm">Show all</button>
              <button id="lines-clear-hl" type="button" class="tr-btn sm">Clear solo</button>
            </div>
            <div id="lines-groups"></div>
          </section>

          <!-- TAB 3: STOPS & FAVORITES -->
          <section id="pane-stops" class="tab-pane" aria-label="Stops and Favorites" hidden>
            <div class="section-label">
              <span>Directory</span>
              <span id="stops-dir-count" class="section-sub">${areaCount} stops</span>
            </div>
            <div class="filter-chips" role="group" aria-label="Stop filters">
              <button type="button" class="tr-btn sm" data-stop-filter="hubs" aria-pressed="true">Hubs</button>
              <button type="button" class="tr-btn sm" data-stop-filter="all" aria-pressed="false">All (${areaCount})</button>
              <button type="button" class="tr-btn sm" data-stop-filter="vc" aria-pressed="false">Vice City</button>
              <button type="button" class="tr-btn sm" data-stop-filter="reg" aria-pressed="false">Regional</button>
              <button type="button" class="tr-btn sm" data-stop-filter="fav" aria-pressed="false">★ Favorites</button>
            </div>
            <div id="stops-directory" class="station-list"></div>
          </section>

          <!-- TAB 4: DISPLAY & SETTINGS -->
          <section id="pane-settings" class="tab-pane" aria-label="Display and Settings" hidden>
            <div class="section-label"><span>Map Preferences</span></div>

            <div class="setting-card">
              <div class="setting-title">Marker Size</div>
              <div class="seg-control full" role="group" aria-label="Marker size">
                <button type="button" data-marker-size="sm" aria-pressed="false">Small</button>
                <button type="button" data-marker-size="md" aria-pressed="true">Medium</button>
                <button type="button" data-marker-size="lg" aria-pressed="false">Large</button>
              </div>
            </div>

            <div class="setting-card">
              <div class="setting-title">Schematic Canvas Theme</div>
              <div class="seg-control full" role="group" aria-label="Schematic palette">
                <button type="button" data-sch-theme="dark" aria-pressed="true">Dark Slate</button>
                <button type="button" data-sch-theme="light" aria-pressed="false">Light Paper</button>
              </div>
            </div>

            <div class="setting-card">
              <div class="setting-title">Timetable Simulation Speed</div>
              <div class="seg-control full" role="group" aria-label="Simulation speed">
                <button type="button" data-sim-speed="1" aria-pressed="false">1× Real</button>
                <button type="button" data-sim-speed="10" aria-pressed="true">10× Cruise</button>
                <button type="button" data-sim-speed="30" aria-pressed="false">30× GTA</button>
              </div>
            </div>

            <div class="setting-card">
              <div class="setting-title">Map Overlays</div>
              <label class="toggle-row">
                <span>Timetable sim (vehicles &amp; boards)</span>
                <input id="opt-live" type="checkbox" checked>
              </label>
              <label class="toggle-row">
                <span>Station &amp; stop labels</span>
                <input id="opt-stop-labels" type="checkbox" checked>
              </label>
              <label class="toggle-row">
                <span>County &amp; region labels</span>
                <input id="opt-region-labels" type="checkbox" checked>
              </label>
              <label class="toggle-row">
                <span>Inline line badges on tracks</span>
                <input id="opt-line-badges" type="checkbox" checked>
              </label>
            </div>

            <div class="setting-card credit-box">
              <div class="setting-title">About &amp; Map Attribution</div>
              Day map &amp; landmarks: <a href="https://github.com/rolux/gtadb.org" target="_blank" rel="noopener noreferrer">gtadb.org and all contributors</a> (<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>, adapted for web &amp; night view).<br>
              Traced roads, rails &amp; stop markers: <a href="https://github.com/fbritoferreira/gta6" target="_blank" rel="noopener noreferrer">Open GTA 6 Map (fbritoferreira)</a> (<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>, simplified for transit routes).<br>
              Transit network &amp; schematic layout: GTFS (${esc(src.version)}) by <a href="${esc(src.url)}" target="_blank" rel="noopener noreferrer">${esc(src.name)}</a>.<br><br>
              Unofficial GTA VI fan map; not affiliated with or endorsed by Rockstar Games or Take-Two Interactive. Times, fares, and simulated departures are estimates.<br>
              <a href="/">← ${esc(siteName)}</a> · <a href="/datenschutz">Datenschutz</a>
            </div>
          </section>
        </div>
      </div>

      <!-- Docked edge pull-tab -->
      <button id="drawer-handle" class="drawer-handle" type="button" aria-expanded="true" aria-controls="hud-drawer" title="Toggle sidebar">
        <span id="handle-badge" class="handle-badge" hidden></span>
        <span class="handle-chevron" aria-hidden="true">‹</span>
        <span class="handle-text">Menu</span>
      </button>
    </aside>

    <!-- Full-Bleed Interactive Map Stage -->
    <div class="map-stage" aria-label="Interactive Leonida transit map">
      <div id="tr-loading-pill" class="tr-loading-pill">Loading Leonida transit network…</div>
      <button id="mobile-menu-btn" class="mobile-menu-btn" type="button" aria-label="Open planner menu">☰ Menu</button>

      <!-- Top-Center Floating HUD Pill Bar -->
      <div class="hud-top-bar" role="toolbar" aria-label="Map view controls">
        <div class="seg-control" role="group" aria-label="Map basemap style">
          <button type="button" data-map-mode="topo-day" aria-pressed="true">Topo Day</button>
          <button type="button" data-map-mode="topo-night" aria-pressed="false">Topo Night</button>
          <button type="button" data-map-mode="schematic" aria-pressed="false">Schematic</button>
        </div>
        <span class="hud-sep hud-sep-row"></span>
        <div class="hud-top-row-2">
          <div id="hud-scope-group" class="hud-scope-group" style="display:inline-flex;align-items:center;gap:2px;">
            <button id="scope-full" class="hud-pill-btn active-scope" type="button" data-scope="all">Full Map</button>
            <button id="scope-vc" class="hud-pill-btn" type="button" data-scope="vc">Vice City</button>
            <button id="scope-keys" class="hud-pill-btn scope-hide-md" type="button" data-scope="keys">Keys</button>
          </div>
          <div id="hud-sch-group" class="hud-sch-group seg-control" role="group" aria-label="Schematic diagram network" hidden>
            <button type="button" data-sch-net="region" aria-pressed="true">Leonida</button>
            <button type="button" data-sch-net="city" aria-pressed="false">Vice City</button>
          </div>
          <span class="hud-sep"></span>
          <div class="hud-sim-group" role="group" aria-label="Timetable simulation controls">
            <button id="btn-sim-toggle" class="hud-pill-btn sim-toggle-btn" type="button" aria-pressed="true" title="Play or pause timetable simulation">
              <span id="pill-sim-icon" aria-hidden="true">⏸</span>
              <span class="sim-lbl-hide-sm">Sim</span>
              <span id="hud-sim-clock" class="sim-clock-val">12:00</span>
            </button>
            <button id="btn-sim-speed" class="hud-pill-btn sim-speed-btn" type="button" title="Cycle simulation speed (1× Real-time · 10× Cruise · 30× GTA Clock)">10×</button>
          </div>
        </div>
      </div>

      <!-- Active Solo / Highlight Line Banner -->
      <div id="hud-focus-pill" class="hud-focus-pill" hidden>
        <span id="focus-badge" class="tr-badge"></span>
        <span id="focus-text" class="focus-text"></span>
        <button id="focus-clear" type="button" class="tr-btn sm">Show all ✕</button>
      </div>

      <!-- Top-Right Stacked Zoom & Map Controls -->
      <div class="hud-right-stack">
        <div class="hud-zoom-box" role="group" aria-label="Zoom controls">
          <button id="tr-zoom-in" class="hud-icon-btn" type="button" aria-label="Zoom in" title="Zoom in (+)">+</button>
          <span id="tr-zoom-val" class="hud-zoom-val">100%</span>
          <button id="tr-zoom-out" class="hud-icon-btn" type="button" aria-label="Zoom out" title="Zoom out (−)">−</button>
          <button id="tr-zoom-reset" class="hud-icon-btn bordered" type="button" aria-label="Fit entire map" title="Fit map (0)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>
            </svg>
          </button>
        </div>
        <button id="btn-labels-quick" class="hud-icon-btn solo" type="button" aria-pressed="true" aria-label="Toggle stop labels" title="Toggle stop labels">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/>
          </svg>
        </button>
      </div>

      <!-- SVG Map Viewport -->
      <div id="tr-viewport" class="tr-viewport">
        <svg id="tr-svg" viewBox="0 0 850 1100" preserveAspectRatio="xMidYMid meet" role="group" aria-label="GTA 6 Leonida Transit Network Map. Use the arrow keys to move between stops and Enter to open one.">
          <defs>
            <filter id="trGlow" x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="3.2" result="blur"/>
              <feMerge>
                <feMergeNode in="blur"/>
                <feMergeNode in="SourceGraphic"/>
              </feMerge>
            </filter>
            <filter id="topoNight" color-interpolation-filters="sRGB">
              <feColorMatrix type="matrix" values="
                0.38 0.04 0.04 0 -0.02
                0.03 0.44 0.06 0 -0.01
                0.04 0.08 0.50 0  0.02
                0    0    0    1  0
              "/>
            </filter>
          </defs>
          <g id="tr-world">
            <g id="tr-backdrop"></g>
            <g id="tr-transfers"></g>
            <g id="tr-lines"></g>
            <g id="tr-route"></g>
            <g id="tr-vehicles"></g>
            <g id="tr-stations"></g>
            <g id="tr-labels"></g>
          </g>
        </svg>
      </div>

      <!-- Docked Bottom-Left Station Detail Card -->
      <div id="tr-popover" class="tr-popover" role="group" aria-labelledby="tr-pop-name" tabindex="-1" hidden>
        <div class="pop-head">
          <div>
            <div id="tr-pop-name" class="pop-name"></div>
            <div id="tr-pop-area" class="pop-area"></div>
          </div>
          <div class="pop-head-actions">
            <button id="tr-pop-fav" class="pop-icon-btn" type="button" aria-pressed="false" title="Favorite stop" aria-label="Favorite stop">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
              </svg>
            </button>
            <button id="tr-pop-copy" class="pop-icon-btn" type="button" title="Copy stop link" aria-label="Copy stop link">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
              </svg>
            </button>
            <button id="tr-pop-close" class="pop-icon-btn" type="button" title="Close" aria-label="Close stop card">✕</button>
          </div>
        </div>
        <div id="tr-pop-lines" class="pop-lines"></div>
        <div id="tr-pop-deps" class="pop-deps" hidden>
          <div class="pop-deps-head">
            <span>Next Departures (Sim)</span>
            <span id="tr-pop-deps-clock" class="pop-deps-clock"></span>
          </div>
          <div id="tr-pop-deps-list" class="pop-deps-list"></div>
        </div>
        <div id="tr-pop-transfers" class="pop-transfers" hidden></div>
        <div id="tr-pop-signs-lbl" class="pop-signs-lbl" hidden></div>
        <div id="tr-pop-signs" class="pop-signs"></div>
        <div class="pop-actions">
          <button id="tr-pop-from" type="button" class="tr-btn primary">Plan from here</button>
          <button id="tr-pop-to" type="button" class="tr-btn">Plan to here</button>
        </div>
      </div>

      <!-- Docked Bottom-Left Vehicle Inspector Card (Timetable Sim) -->
      <div id="tr-vehicle-card" class="tr-popover tr-vehicle-card" hidden>
        <div class="pop-head">
          <div class="veh-head-main">
            <div class="veh-title-row">
              <span id="veh-badge" class="tr-badge"></span>
              <span id="veh-name" class="pop-name veh-name"></span>
            </div>
            <div id="veh-dir" class="pop-area"></div>
          </div>
          <div class="pop-head-actions">
            <button id="veh-close" class="pop-icon-btn" type="button" title="Close vehicle inspector" aria-label="Close vehicle inspector">✕</button>
          </div>
        </div>
        <div id="veh-status" class="veh-status-pill"></div>
        <div class="pop-deps-head" style="margin-top:8px;">
          <span>Upcoming Stops (Sim)</span>
          <span id="veh-clock" class="pop-deps-clock"></span>
        </div>
        <div id="veh-stops" class="veh-stops-list"></div>
        <div class="pop-actions">
          <button id="veh-follow" type="button" class="tr-btn" aria-pressed="false">◎ Follow</button>
          <button id="veh-solo" type="button" class="tr-btn">Solo Line</button>
        </div>
      </div>

      <!-- Compact Map Legend Key + CC BY 4.0 Attribution -->
      <div class="hud-bottom-right">
        <div class="hud-map-key" aria-hidden="true">
          <span class="key-item"><span class="key-sym-stop"></span>Stop</span>
          <span class="key-item"><span class="key-sym-hub"></span>Interchange</span>
          <span id="key-sign-item" class="key-item" hidden><span class="key-sym-sign"></span>Active sign</span>
          <span id="key-unassigned-item" class="key-item" hidden><span class="key-sym-sign-unassigned"></span>Unassigned</span>
          <span class="key-item">▸ One-way</span>
          <span class="key-item">┄ Walk</span>
          <span class="key-item"><span class="key-sym-sim"></span>Sim vehicle</span>
        </div>
        <div id="hud-attribution" class="hud-attribution">
          <span id="hud-attr-geo">Map: <a href="https://github.com/rolux/gtadb.org" target="_blank" rel="noopener noreferrer">gtadb.org and all contributors</a> &amp; <a href="https://github.com/fbritoferreira/gta6" target="_blank" rel="noopener noreferrer">Open GTA 6 Map</a> (<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>, adapted) · </span>Routes: <a href="${esc(src.url)}" target="_blank" rel="noopener noreferrer">GTA6transit.com</a>
        </div>
      </div>

      <!-- Hover Tooltip -->
      <div id="map-tooltip" class="map-tooltip" hidden></div>

      <!-- Mobile Active Route Quick Bar -->
      <button id="mobile-trip-bar" class="mobile-trip-bar" type="button" hidden>
        <span id="mobile-trip-text"></span>
        <span style="color:var(--accent);">Trip ›</span>
      </button>
    </div>
  </div>`,
  };
}
