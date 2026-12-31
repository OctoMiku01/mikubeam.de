// Client-side interactive Transit Map, GTFS Route Planner & Timetable Simulation engine.
// Supports 4K gtadb.org CC BY 4.0 Full Map (Topo Day & Topo Night) with road/rail-traced paths
// and 100% authentic gta6transit.com octilinear Schematic diagrams (Leonida Regional & Vice City).

import { computeTransitRoute } from "./transit-router.js";
import {
  buildSimulationSchedule,
  evaluateVehicle,
  formatEta,
  formatSimClock,
  getNextRouteDeparture,
  getStationDepartures,
  getVehicleUpcomingStops,
} from "./transit-simulation.js";
import {
  isCityLine,
  isLightCanvas,
  isSchematicMode,
  offsetPolyline,
  renderBackdrop,
  roundedPathD,
  stationCoord,
  svgEl,
  tripEdgePoints,
} from "./transit-basemap.js";

async function bootTransitApp() {
  const CFG = window.__TRANSIT_CFG__ || {};
  const THEMES = CFG.themes || {};
  const SITE_THEMES = new Set(CFG.siteThemes || []);
  const loadingPill = document.getElementById("tr-loading-pill");

  let DATA = window.__TRANSIT_DATA__;
  if (!DATA) {
    try {
      const res = await fetch(CFG.dataUrl || "/generated/transit/data.json");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      DATA = await res.json();
    } catch (err) {
      if (loadingPill) {
        loadingPill.textContent = `Could not load transit network (${err.message}). Please reload.`;
      }
      return;
    }
  }
  if (loadingPill) loadingPill.hidden = true;

  const SCHEDULE = buildSimulationSchedule(DATA);
  const toDict = (entries) => Object.assign(Object.create(null), Object.fromEntries(entries));
  const stationById = toDict(DATA.stations.map((s) => [s.id, s]));
const signById = toDict(DATA.signs.map((s) => [s.id, s]));
const lineById = toDict(DATA.lines.map((l) => [l.id, l]));
const tripById = toDict(DATA.trips.map((t) => [t.id, t]));

const signsByArea = new Map();
for (const sg of DATA.signs) {
  let arr = signsByArea.get(sg.parent);
  if (!arr) {
    arr = [];
    signsByArea.set(sg.parent, arr);
  }
  arr.push(sg);
}

const linesBySign = new Map();
for (const trip of DATA.trips) {
  const line = lineById[trip.line];
  if (!line) continue;
  for (const sgId of trip.signs || []) {
    const baseId = sgId.split("@")[0];
    for (const key of [sgId, baseId]) {
      let arr = linesBySign.get(key);
      if (!arr) {
        arr = [];
        linesBySign.set(key, arr);
      }
      if (!arr.includes(line)) arr.push(line);
    }
  }
}

const transfersByArea = new Map();
for (const tr of DATA.transfers || []) {
  let arr = transfersByArea.get(tr.from);
  if (!arr) {
    arr = [];
    transfersByArea.set(tr.from, arr);
  }
  if (!arr.some((x) => x.to === tr.to)) arr.push(tr);
}

const LIGHT_BG = new Set([
  "#e3b505", "#4aa3df", "#39c919", "#f28c28", "#8fcf9a",
  "#e0a800", "#e58fb6", "#f08c1a", "#94a3b8", "#6aa82a",
]);
const badgeInk = (color) => (LIGHT_BG.has(String(color).toLowerCase()) ? "#08101c" : "#ffffff");
const cleanStopName = (name) => String(name || "").split(" (")[0].trim();

const readPref = (k, fallback) => {
  try {
    const v = localStorage.getItem(k);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
};
const savePref = (k, v) => {
  try {
    localStorage.setItem(k, String(v));
  } catch {}
};
const readFavorites = () => {
  try {
    const parsed = JSON.parse(localStorage.getItem("transitFavs") || "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((id) => stationById[id]) : []);
  } catch {
    return new Set();
  }
};
const saveFavorites = (set) => {
  try {
    localStorage.setItem("transitFavs", JSON.stringify([...set]));
  } catch {}
};

const validEndpoint = (id) => Boolean(stationById[id] || signById[id]);
const areaOfEndpoint = (id) => signById[id]?.parent ?? (stationById[id] ? id : null);
const labelOfEndpoint = (id) => (
  signById[id]
    ? `${signById[id].name} (${stationById[signById[id].parent]?.name || ""})`
    : (stationById[id]?.name || "")
);

const params = new URLSearchParams(location.search);
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const mobileMQ = matchMedia("(max-width: 820px)");

const initModeParam = params.get("mode");
const savedMode = readPref("transitMapMode", "topo-day");
const initMapMode = ["topo-day", "topo-night", "schematic"].includes(initModeParam)
  ? initModeParam
  : (["topo-day", "topo-night", "schematic"].includes(savedMode) ? savedMode : "topo-day");

const savedSimSpeed = Number(readPref("transitSimSpeed", "10"));
const initSimSpeed = [1, 10, 30].includes(savedSimSpeed) ? savedSimSpeed : 10;
const nowDate = new Date();
const initSimMin = nowDate.getHours() * 60 + nowDate.getMinutes() + nowDate.getSeconds() / 60;

const state = {
  tab: "planner",
  mapMode: initMapMode,
  schematicTheme: readPref("transitSchTheme", "dark") === "light" ? "light" : "dark",
  schematicNet: params.get("net") === "city" ? "city" : "region", // region | city (used in Schematic mode)
  scope: "all", // all | vc | keys (camera focus in Geographic mode)
  detail: params.has("detail") ? params.get("detail") === "1" : readPref("transitDetail", "0") === "1",
  criteria: ["fastest", "fewest", "cheapest"].includes(params.get("crit")) ? params.get("crit") : "fastest",
  modes: { rail: true, intercity: true, bus: true, ferry: true },
  hiddenLines: new Set(),
  highlightLine: params.get("line") && lineById[params.get("line")] ? params.get("line") : null,
  from: validEndpoint(params.get("from")) ? params.get("from") : "",
  to: validEndpoint(params.get("to")) ? params.get("to") : "",
  selectedStation: stationById[params.get("stop")] ? params.get("stop") : null,
  selectedSign: null,
  selectedVehicleId: null,
  followVehicleId: null,
  favorites: readFavorites(),
  stopFilter: "hubs",
  markerSize: readPref("transitMarkerSize", "md"),
  showStopLabels: readPref("transitStopLabels", "1") !== "0",
  showRegionLabels: readPref("transitRegionLabels", "1") !== "0",
  showLineBadges: readPref("transitLineBadges", "1") !== "0",
  showSimVehicles: readPref("transitSim", "1") !== "0",
  simRunning: !reducedMotion.matches && readPref("transitSim", "1") !== "0",
  simSpeed: initSimSpeed,
  simMin: initSimMin,
  ridePreviewActive: false,
  drawerCollapsed: false,
  mobileDrawerOpen: false,
  zoom: 1,
  panX: 0,
  panY: 0,
  route: null,
};

if (params.has("modes")) {
  const allowed = new Set(params.get("modes").split(","));
  for (const key of Object.keys(state.modes)) state.modes[key] = allowed.has(key);
}

// DOM handles
const appShell = document.getElementById("app-shell");
const mapStage = document.querySelector(".map-stage");
const mobileScrim = document.getElementById("mobile-scrim");
const drawerHandle = document.getElementById("drawer-handle");
const handleBadge = document.getElementById("handle-badge");
const railRouteDot = document.getElementById("rail-route-dot");
const railFilterDot = document.getElementById("rail-filter-dot");
const mobileCloseDrawer = document.getElementById("mobile-close-drawer");
const mobileMenuBtn = document.getElementById("mobile-menu-btn");
const mobileTripBar = document.getElementById("mobile-trip-bar");
const mobileTripText = document.getElementById("mobile-trip-text");
const hudScopeGroup = document.getElementById("hud-scope-group");
const hudSchGroup = document.getElementById("hud-sch-group");
const hudAttribution = document.getElementById("hud-attribution");
const hudAttrGeo = document.getElementById("hud-attr-geo");

const vp = document.getElementById("tr-viewport");
const svg = document.getElementById("tr-svg");
const mapWorld = document.getElementById("tr-world");
const layerBackdrop = document.getElementById("tr-backdrop");
const layerTransfers = document.getElementById("tr-transfers");
const layerLines = document.getElementById("tr-lines");
const layerRoute = document.getElementById("tr-route");
const layerVehicles = document.getElementById("tr-vehicles");
const layerStations = document.getElementById("tr-stations");
const layerLabels = document.getElementById("tr-labels");

const zoomReadout = document.getElementById("tr-zoom-val");
const tooltipEl = document.getElementById("map-tooltip");
const popover = document.getElementById("tr-popover");
const vehicleCard = document.getElementById("tr-vehicle-card");
const focusPill = document.getElementById("hud-focus-pill");
const focusBadge = document.getElementById("focus-badge");
const focusText = document.getElementById("focus-text");
const toastEl = document.getElementById("tr-toast");
const hudSimClock = document.getElementById("hud-sim-clock");
const headSimClock = document.getElementById("head-sim-clock");
const headSimDot = document.getElementById("head-sim-dot");
const btnSimToggle = document.getElementById("btn-sim-toggle");
const pillSimIcon = document.getElementById("pill-sim-icon");
const btnSimSpeed = document.getElementById("btn-sim-speed");
const btnSimRide = document.getElementById("tr-sim-ride");
const routeDepBar = document.getElementById("tr-route-dep");

const measureCtx = document.createElement("canvas").getContext("2d");

// Derived helpers
function resolvedMapStyle() {
  if (state.mapMode === "schematic") {
    return state.schematicTheme === "dark" ? "schematic-dark" : "schematic-light";
  }
  return state.mapMode;
}

function trackColor(line) {
  return isLightCanvas(resolvedMapStyle()) ? (line.paperColor || line.color) : line.color;
}

function coordOf(st) {
  return stationCoord(st, state.mapMode, state.schematicNet);
}

function activeLinesAll() {
  return DATA.lines.filter((l) => state.modes[l.mode] && !state.hiddenLines.has(l.id));
}

function visibleLines() {
  const all = activeLinesAll();
  if (state.mapMode !== "schematic") return all;
  const wantCity = state.schematicNet === "city";
  return all.filter((l) => isCityLine(l) === wantCity);
}

function visibleTrips() {
  const allowed = new Set(visibleLines().map((l) => l.id));
  return DATA.trips.filter((t) => allowed.has(t.line));
}

function stationLinesMap(trips = visibleTrips()) {
  const map = new Map();
  for (const trip of trips) {
    const line = lineById[trip.line];
    if (!line) continue;
    for (const sid of new Set(trip.stops)) {
      let arr = map.get(sid);
      if (!arr) {
        arr = [];
        map.set(sid, arr);
      }
      if (!arr.includes(line)) arr.push(line);
    }
  }
  return map;
}

function lineTitle(line) {
  return line.short.toLowerCase() === line.name.toLowerCase()
    ? line.name
    : `${line.short} · ${line.name}`;
}

function tripPolyline(trip) {
  const out = [];
  for (let i = 0; i < trip.stops.length - 1; i++) {
    const seg = tripEdgePoints(
      DATA,
      stationById,
      trip.id,
      trip.stops[i],
      trip.stops[i + 1],
      i,
      state.mapMode,
      state.schematicNet
    );
    if (!seg.length) continue;
    if (!out.length) out.push(...seg);
    else out.push(...seg.slice(1));
  }
  return out;
}

function legPolyline(leg) {
  if (leg.type === "walk") {
    const a = stationById[leg.from];
    const b = stationById[leg.to];
    return a && b ? [coordOf(a), coordOf(b)] : [];
  }
  const out = [];
  for (let i = 0; i < leg.stops.length - 1; i++) {
    const edgeIdx = leg.edgeIndexes?.[i] ?? i;
    const seg = tripEdgePoints(
      DATA,
      stationById,
      leg.tripId,
      leg.stops[i],
      leg.stops[i + 1],
      edgeIdx,
      state.mapMode,
      state.schematicNet
    );
    if (!seg.length) continue;
    if (!out.length) out.push(...seg);
    else out.push(...seg.slice(1));
  }
  return out;
}

// Viewport & SVG coordinate helpers (world reference: 850x1100 centered at [425, 550])
const WORLD_CX = 425;
const WORLD_CY = 550;
let viewBox = { x: 0, y: 0, w: 850, h: 1100 };

function syncViewBox() {
  const w = Math.max(1, vp.clientWidth);
  const h = Math.max(1, vp.clientHeight);
  const aspect = w / h;
  const vbH = 1100;
  const vbW = Math.max(850, vbH * aspect);
  const vbX = WORLD_CX - vbW / 2;
  viewBox = { x: vbX, y: 0, w: vbW, h: vbH };
  svg.setAttribute("viewBox", `${vbX.toFixed(1)} 0 ${vbW.toFixed(1)} ${vbH.toFixed(1)}`);
}

function svgUnitsPerPx() {
  const w = Math.max(1, vp.clientWidth);
  const h = Math.max(1, vp.clientHeight);
  const scale = Math.min(w / viewBox.w, h / viewBox.h);
  return 1 / Math.max(0.05, scale * state.zoom);
}

function clientToSvg(clientX, clientY) {
  const rect = svg.getBoundingClientRect();
  const nx = (clientX - rect.left) / Math.max(1, rect.width);
  const ny = (clientY - rect.top) / Math.max(1, rect.height);
  return {
    x: viewBox.x + nx * viewBox.w,
    y: viewBox.y + ny * viewBox.h,
  };
}

// Between two redraws, zooming only scales the world. Lines keep their width (non-scaling-stroke) and
// markers, labels and vehicles are scaled back here, so nothing grows and then snaps back.
let renderedZoom = 1;
let appliedScale = 1;
let screenSizedNodes = [];
const zoomScale = () => renderedZoom / state.zoom;

// Keeps `node` at its on-screen size while zooming, anchored at map position (x, y)
function keepScreenSize(node, x, y) {
  screenSizedNodes.push({ node, at: `translate(${x.toFixed(2)} ${y.toFixed(2)})`, back: ` translate(${(-x).toFixed(2)} ${(-y).toFixed(2)})` });
}

// Same for a node that is drawn around its own origin and placed by the transform `at`
function keepScreenSizeAt(node, at) {
  node.setAttribute("transform", at);
  screenSizedNodes.push({ node, at, back: "" });
}

function syncScreenSizes() {
  const k = zoomScale();
  if (Math.abs(k - appliedScale) < 1e-4) return;
  appliedScale = k;
  const scale = ` scale(${k.toFixed(4)})`;
  for (const { node, at, back } of screenSizedNodes) node.setAttribute("transform", at + scale + back);
  for (const entry of vehicleEntries) placeVehicle(entry);
}

function applyTransform() {
  syncScreenSizes();
  mapWorld.setAttribute(
    "transform",
    `translate(${state.panX.toFixed(2)}, ${state.panY.toFixed(2)}) scale(${state.zoom.toFixed(4)})`
  );
  zoomReadout.textContent = `${Math.round(state.zoom * 100)}%`;
}

// Smooth camera animations
let camAnimId = 0;
function cancelCameraAnim() {
  if (camAnimId) {
    cancelAnimationFrame(camAnimId);
    camAnimId = 0;
  }
}

function animateCameraTo(targetCx, targetCy, targetZoom, duration = 320) {
  cancelCameraAnim();
  const clampedZ = Math.max(0.65, Math.min(12, targetZoom));
  const targetPanX = WORLD_CX - targetCx * clampedZ;
  const targetPanY = WORLD_CY - targetCy * clampedZ;
  if (reducedMotion.matches || duration <= 0) {
    state.zoom = clampedZ;
    state.panX = targetPanX;
    state.panY = targetPanY;
    renderMap();
    return;
  }
  const startZoom = state.zoom;
  const startPanX = state.panX;
  const startPanY = state.panY;
  const t0 = performance.now();

  const tick = (now) => {
    const raw = Math.min(1, (now - t0) / duration);
    const ease = 1 - (1 - raw) ** 3;
    state.zoom = startZoom + (clampedZ - startZoom) * ease;
    state.panX = startPanX + (targetPanX - startPanX) * ease;
    state.panY = startPanY + (targetPanY - startPanY) * ease;
    applyTransform();
    if (raw < 1) {
      camAnimId = requestAnimationFrame(tick);
    } else {
      camAnimId = 0;
      renderMap();
    }
  };
  camAnimId = requestAnimationFrame(tick);
}

function fitPoints(pts, { animate = true, maxZoom = 6.5, padTop = 86, padBottom = 78, padSide = 68 } = {}) {
  if (!pts || !pts.length) return fitFullMap(animate);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = Math.max(40, maxX - minX);
  const spanY = Math.max(40, maxY - minY);

  const wPx = Math.max(240, vp.clientWidth);
  const hPx = Math.max(240, vp.clientHeight);
  const baseScale = Math.min(wPx / viewBox.w, hPx / viewBox.h);
  const availW = Math.max(120, (wPx - padSide * 2) / baseScale);
  const availH = Math.max(120, (hPx - padTop - padBottom) / baseScale);
  const zoom = Math.max(0.75, Math.min(maxZoom, availW / spanX, availH / spanY));
  const verticalShift = ((padBottom - padTop) / 2) / (baseScale * zoom);
  animateCameraTo((minX + maxX) / 2, (minY + maxY) / 2 + verticalShift, zoom, animate ? 340 : 0);
}

function fitFullMap(animate = true) {
  state.scope = "all";
  syncScopeButtons();
  if (state.mapMode === "schematic") {
    const trips = visibleTrips();
    const stopIds = new Set(trips.flatMap((t) => t.stops));
    const pts = [...stopIds].filter((id) => stationById[id]).map((id) => coordOf(stationById[id]));
    fitPoints(pts, { animate, maxZoom: 1.5, padTop: 74, padBottom: 62, padSide: 84 });
    return;
  }
  // Full 4K Leonida landmass framing (Hyde Island -> Mile Zero Air Station & Leonida Keys)
  fitPoints([[150, 118], [735, 985]], { animate, maxZoom: 1.5, padTop: 72, padBottom: 52, padSide: 44 });
}

function focusViceCity(animate = true) {
  state.scope = "vc";
  syncScopeButtons();
  const pts = DATA.stations.filter((st) => st.zone === "vc").map((st) => coordOf(st));
  fitPoints(pts, { animate, maxZoom: 3.9, padTop: 84, padBottom: 70, padSide: 56 });
}

function focusKeys(animate = true) {
  state.scope = "keys";
  syncScopeButtons();
  const keyIds = new Set(["s_hamlet", "s_watson", "s_bogwood", "s_keylento1", "s_keylento2", "s_southwind"]);
  const pts = DATA.stations.filter((st) => keyIds.has(st.id)).map((st) => coordOf(st));
  fitPoints(pts, { animate, maxZoom: 3.2, padTop: 84, padBottom: 70, padSide: 56 });
}

function fitRoute(animate = true) {
  if (!state.route) return fitFullMap(animate);
  state.scope = "";
  syncScopeButtons();
  const pts = state.route.legs.flatMap(legPolyline);
  fitPoints(pts, { animate, maxZoom: 5.2, padTop: 94, padBottom: 88, padSide: 70 });
}

function fitLine(lineId, animate = true) {
  state.scope = "";
  syncScopeButtons();
  const pts = DATA.trips
    .filter((t) => t.line === lineId)
    .flatMap(tripPolyline);
  fitPoints(pts, { animate, maxZoom: 5.0, padTop: 112, padBottom: 86, padSide: 74 });
}

let redrawTimer = 0;
function scheduleRedraw(delay = 85) {
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(() => {
    if (pinch) return; // a full redraw in the middle of a gesture stutters; touchend schedules it
    renderMap();
  }, delay);
}

function setZoom(newZoom, pivotX = WORLD_CX, pivotY = WORLD_CY, immediateRedraw = false) {
  cancelCameraAnim();
  const clamped = Math.max(0.65, Math.min(12, newZoom));
  const factor = clamped / state.zoom;
  state.panX = pivotX - (pivotX - state.panX) * factor;
  state.panY = pivotY - (pivotY - state.panY) * factor;
  state.zoom = clamped;
  applyTransform();
  if (immediateRedraw) renderMap();
  else scheduleRedraw(90);
}

// ================= TOOLTIP HELPERS =================
function showTooltip(ev, title, subtitle = "", badges = []) {
  if (pinch) return;
  const stageRect = vp.getBoundingClientRect();
  tooltipEl.innerHTML = "";
  const t = document.createElement("div");
  t.className = "tt-title";
  t.textContent = title;
  tooltipEl.appendChild(t);
  if (subtitle) {
    const s = document.createElement("div");
    s.className = "tt-sub";
    s.textContent = subtitle;
    tooltipEl.appendChild(s);
  }
  if (badges.length) {
    const row = document.createElement("div");
    row.className = "tt-dots";
    for (const l of badges.slice(0, 6)) {
      const b = document.createElement("span");
      b.className = "tr-badge";
      b.style.background = l.color;
      b.style.color = badgeInk(l.color);
      b.textContent = l.short;
      row.appendChild(b);
    }
    tooltipEl.appendChild(row);
  }
  const x = Math.min(stageRect.width - 180, Math.max(12, ev.clientX - stageRect.left));
  const y = Math.max(54, ev.clientY - stageRect.top);
  tooltipEl.style.left = `${x}px`;
  tooltipEl.style.top = `${y}px`;
  tooltipEl.hidden = false;
}

function hideTooltip() {
  tooltipEl.hidden = true;
}

// ================= TIMETABLE SIMULATION & RIDE PREVIEW ENGINE =================
let vehicleEntries = [];
let vehicleByEntryId = new Map();
let renderedSegTracks = new Map();
let simRafId = 0;
let lastSimFrameTs = 0;
let lastUiRefreshTs = 0;
let lastClockMinute = -1;
let followRedrawAccum = 0;
let lastFollowPos = null;

// Dedicated active-route Ride Preview state
let ridePreview = null;

function samplePolylineArc(pts) {
  const cum = [0];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    cum.push(total);
  }
  return { pts, cum, total };
}

function pointAtArc(arc, dist) {
  if (!arc.pts.length) return { x: 0, y: 0, angle: 0 };
  if (arc.total <= 0) return { x: arc.pts[0][0], y: arc.pts[0][1], angle: 0 };
  const target = Math.max(0, Math.min(arc.total, dist));
  let lo = 0;
  let hi = arc.cum.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (arc.cum[mid] <= target) lo = mid;
    else hi = mid;
  }
  const segLen = Math.max(1e-6, arc.cum[lo + 1] - arc.cum[lo]);
  const f = (target - arc.cum[lo]) / segLen;
  const a = arc.pts[lo];
  const b = arc.pts[lo + 1];
  return {
    x: a[0] + (b[0] - a[0]) * f,
    y: a[1] + (b[1] - a[1]) * f,
    angle: (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI,
  };
}

function getSegmentArc(seg) {
  if (seg.sameStop) {
    const st = stationById[seg.from];
    const p = st ? coordOf(st) : [0, 0];
    return samplePolylineArc([p, p]);
  }
  const track = renderedSegTracks.get(`${seg.tripId}|${seg.edgeIdx}`);
  if (track && track.length >= 2) return samplePolylineArc(track);
  const raw = tripEdgePoints(
    DATA,
    stationById,
    seg.tripId,
    seg.from,
    seg.to,
    seg.edgeIdx,
    state.mapMode,
    state.schematicNet
  );
  return samplePolylineArc(raw.length >= 2 ? raw : [coordOf(stationById[seg.from]), coordOf(stationById[seg.to])]);
}

function syncClockReadouts(force = false) {
  const m = ((Math.floor(state.simMin) % 1440) + 1440) % 1440;
  if (!force && m === lastClockMinute) return;
  lastClockMinute = m;
  const txt = formatSimClock(state.simMin);
  hudSimClock.textContent = txt;
  headSimClock.textContent = txt;
}

function placeVehicle({ node, lastPos: pos }) {
  node.setAttribute("transform", `translate(${pos.x.toFixed(2)} ${pos.y.toFixed(2)}) rotate(${pos.angle.toFixed(1)}) scale(${zoomScale().toFixed(4)})`);
}

function positionVehicleEntry(entry, simMin) {
  const ev = evaluateVehicle(entry.vehicle, simMin);
  const arc = entry.segArcs[ev.segIndex];
  const dist = ev.status === "boarding" ? 0 : ev.frac * arc.total;
  const pos = pointAtArc(arc, dist);
  entry.lastEval = ev;
  entry.lastPos = pos;
  placeVehicle(entry);
  entry.node.classList.toggle("boarding", ev.status === "boarding");
  entry.node.classList.toggle("selected", state.selectedVehicleId === entry.vehicle.id);
  return pos;
}

// End radius of the pulse animation (trPulse) of a circle
function pulseTo(circle) {
  circle.style.setProperty("--pulse-r", `${(Number(circle.getAttribute("r")) * 2.35).toFixed(3)}px`);
  return circle;
}

function rebuildRidePreviewNode(u) {
  if (!ridePreview) return;
  const g = svgEl("g", { class: "tr-ride-preview" });
  g.appendChild(pulseTo(svgEl("circle", { r: 10 * u, fill: "var(--accent)", opacity: 0.3, class: "tr-pulse" })));
  g.appendChild(svgEl("circle", { r: 6.2 * u, fill: "#ffffff", stroke: "var(--accent)", "stroke-width": 2.4 * u }));
  g.appendChild(svgEl("circle", { r: 2.4 * u, fill: "#071420" }));
  layerVehicles.appendChild(g);
  ridePreview.node = g;

  // Rebuild segment arcs for current mapMode/schematicNet
  ridePreview.steps = [];
  for (const leg of state.route.legs) {
    if (leg.type === "walk") {
      const a = stationById[leg.from];
      const b = stationById[leg.to];
      if (!a || !b) continue;
      ridePreview.steps.push({
        type: "walk",
        leg,
        fromName: cleanStopName(a.name),
        toName: cleanStopName(b.name),
        arc: samplePolylineArc([coordOf(a), coordOf(b)]),
        durSec: 1.4,
      });
    } else {
      for (let i = 0; i < leg.stops.length - 1; i++) {
        const edgeIdx = leg.edgeIndexes?.[i] ?? i;
        const pts = tripEdgePoints(
          DATA,
          stationById,
          leg.tripId,
          leg.stops[i],
          leg.stops[i + 1],
          edgeIdx,
          state.mapMode,
          state.schematicNet
        );
        if (pts.length < 2) continue;
        ridePreview.steps.push({
          type: "ride",
          leg,
          fromName: cleanStopName(stationById[leg.stops[i]]?.name),
          toName: cleanStopName(stationById[leg.stops[i + 1]]?.name),
          arc: samplePolylineArc(pts),
          durSec: leg.line.mode === "rail" ? 1.05 : leg.line.mode === "intercity" ? 1.25 : 0.9,
        });
      }
    }
  }
  ridePreview.totalSec = ridePreview.steps.reduce((s, st) => s + st.durSec, 0) || 1;
}

function stopRidePreview(quiet = false) {
  state.ridePreviewActive = false;
  if (ridePreview?.node) ridePreview.node.remove();
  ridePreview = null;
  if (btnSimRide) {
    btnSimRide.setAttribute("aria-pressed", "false");
    btnSimRide.textContent = "▶ Ride";
  }
  if (!quiet) {
    renderRouteDepBar();
    renderMap();
  }
}

function startRidePreview() {
  if (!state.route) return;
  if (state.ridePreviewActive) {
    stopRidePreview();
    return;
  }
  closeVehicleCard();
  state.ridePreviewActive = true;
  ridePreview = { elapsedSec: 0, steps: [], totalSec: 1, node: null };
  btnSimRide.setAttribute("aria-pressed", "true");
  btnSimRide.textContent = "■ Stop";
  if (mobileMQ.matches) setMobileDrawer(false);
  fitRoute(true);
  renderMap();
  startSimLoop();
}

function updateRidePreview(dtSec) {
  if (!state.ridePreviewActive || !ridePreview || !ridePreview.node || !ridePreview.steps.length) return;
  ridePreview.elapsedSec += dtSec;
  if (ridePreview.elapsedSec >= ridePreview.totalSec) {
    const lastStep = ridePreview.steps[ridePreview.steps.length - 1];
    const endPos = pointAtArc(lastStep.arc, lastStep.arc.total);
    ridePreview.node.setAttribute("transform", `translate(${endPos.x.toFixed(2)} ${endPos.y.toFixed(2)}) scale(${zoomScale().toFixed(4)})`);
    if (ridePreview.elapsedSec >= ridePreview.totalSec + 1.4) {
      ridePreview.elapsedSec = 0; // loop preview smoothly until user stops
    }
    return;
  }

  let acc = 0;
  let active = ridePreview.steps[0];
  let localT = 0;
  for (const step of ridePreview.steps) {
    if (ridePreview.elapsedSec <= acc + step.durSec) {
      active = step;
      localT = (ridePreview.elapsedSec - acc) / Math.max(0.05, step.durSec);
      break;
    }
    acc += step.durSec;
  }
  // Brief 18% dwell at stop, smooth move for remaining 82%
  const moveT = localT < 0.18 ? 0 : (localT - 0.18) / 0.82;
  const eased = moveT < 0.5 ? 2 * moveT * moveT : 1 - ((-2 * moveT + 2) ** 2) / 2;
  const pos = pointAtArc(active.arc, eased * active.arc.total);
  ridePreview.node.setAttribute("transform", `translate(${pos.x.toFixed(2)} ${pos.y.toFixed(2)}) scale(${zoomScale().toFixed(4)})`);

  // Live leg progress inside route departure bar
  if (routeDepBar) {
    routeDepBar.hidden = false;
    routeDepBar.replaceChildren();
    const main = document.createElement("span");
    main.className = "route-dep-main";
    if (active.type === "walk") {
      main.textContent = `⇄ Walking: ${active.fromName} → ${active.toName}`;
    } else {
      const b = document.createElement("span");
      b.className = "tr-badge";
      b.style.background = active.leg.line.color;
      b.style.color = badgeInk(active.leg.line.color);
      b.textContent = active.leg.line.short;
      const t = document.createElement("span");
      t.textContent = `${active.fromName} → ${active.toName}`;
      main.append(b, t);
    }
    const pct = document.createElement("span");
    pct.className = "route-dep-meta";
    pct.textContent = `${Math.round((ridePreview.elapsedSec / ridePreview.totalSec) * 100)}%`;
    routeDepBar.append(main, pct);
  }
}

function rebuildVehicles(trips, u) {
  layerVehicles.replaceChildren();
  vehicleEntries = [];
  vehicleByEntryId = new Map();

  if (state.ridePreviewActive && state.route) {
    rebuildRidePreviewNode(u);
    startSimLoop();
    return;
  }

  if (!state.showSimVehicles) {
    if (!state.simRunning) stopSimLoop();
    return;
  }

  const visibleLineIds = new Set(visibleLines().map((l) => l.id));
  const hl = state.highlightLine;
  const hasRoute = Boolean(state.route && !hl);
  const routeLines = hasRoute
    ? new Set(state.route.legs.filter((l) => l.type === "ride").map((l) => l.line.id))
    : null;

  for (const cycle of SCHEDULE.cycles) {
    const line = cycle.line;
    if (!visibleLineIds.has(line.id)) continue;
    if (hl && line.id !== hl) continue;
    if (hasRoute && !routeLines.has(line.id)) continue;

    // Keep Full Map crisp at wide zoom by hiding local Vice City buses until zoomed in (unless selected/solo/route)
    const hasSelectedHere = cycle.vehicles.some((v) => v.id === state.selectedVehicleId);
    if (state.mapMode !== "schematic" && isCityLine(line) && !hl && !hasRoute && !hasSelectedHere && state.zoom < 1.55) {
      continue;
    }

    const segArcs = cycle.segments.map((seg) => getSegmentArc(seg));
    const col = trackColor(line);
    const w = line.mode === "rail" ? 12.2 : line.mode === "ferry" ? 11.4 : line.mode === "intercity" ? 11.2 : 9.8;
    const h = line.mode === "ferry" ? 7.2 : line.mode === "rail" ? 6.8 : 6.0;

    for (const veh of cycle.vehicles) {
      const g = svgEl("g", { class: "tr-vehicle", "data-veh": veh.id });
      const halo = pulseTo(svgEl("circle", { class: "veh-halo", r: (w * 0.65) * u, fill: col, opacity: 0.32 }));
      const ring = svgEl("circle", {
        class: "veh-ring",
        r: (w * 0.88) * u,
        fill: "none",
        stroke: "#ffffff",
        "stroke-width": 2.0 * u,
        opacity: 0,
      });
      const body = svgEl("rect", {
        x: (-w / 2) * u,
        y: (-h / 2) * u,
        width: w * u,
        height: h * u,
        rx: (h / 2) * u,
        fill: col,
        stroke: "#ffffff",
        "stroke-width": 1.35 * u,
      });
      const nose = svgEl("circle", { cx: (w * 0.24) * u, cy: 0, r: 1.25 * u, fill: "#ffffff" });
      g.append(halo, ring, body, nose);

      const entry = { vehicle: veh, node: g, segArcs, lastEval: null, lastPos: null };

      g.addEventListener("pointermove", (ev) => {
        const info = entry.lastEval || evaluateVehicle(veh, state.simMin);
        const curName = cleanStopName(stationById[info.currentStopId]?.name || info.currentStopId);
        const nextName = cleanStopName(stationById[info.nextStopId]?.name || info.nextStopId);
        const sub = info.status === "boarding"
          ? `Boarding at ${curName} · → ${info.headsign}`
          : `→ ${info.headsign} · Next: ${nextName} (${formatEta(info.etaNextMin)})`;
        showTooltip(ev, veh.label, sub, [line]);
      });
      g.addEventListener("pointerleave", hideTooltip);
      g.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openVehicleCard(veh.id);
      });

      layerVehicles.appendChild(g);
      vehicleEntries.push(entry);
      vehicleByEntryId.set(veh.id, entry);
      positionVehicleEntry(entry, state.simMin);
    }
  }

  if (state.simRunning || state.ridePreviewActive) startSimLoop();
}

function updateSimTick(now) {
  if (!lastSimFrameTs) lastSimFrameTs = now;
  const dtSec = Math.min(0.1, Math.max(0, (now - lastSimFrameTs) / 1000));
  lastSimFrameTs = now;

  if (state.simRunning) {
    state.simMin = (state.simMin + (dtSec / 60) * state.simSpeed) % 1440;
    syncClockReadouts();
  }

  if (state.ridePreviewActive) {
    updateRidePreview(dtSec);
  } else if (vehicleEntries.length) {
    for (const entry of vehicleEntries) {
      positionVehicleEntry(entry, state.simMin);
    }
    // Smoothly track followed vehicle
    if (state.followVehicleId) {
      const followed = vehicleByEntryId.get(state.followVehicleId);
      if (followed?.lastPos && !dragging && !pinch && !camAnimId) {
        const targetPanX = WORLD_CX - followed.lastPos.x * state.zoom;
        const targetPanY = WORLD_CY - followed.lastPos.y * state.zoom;
        state.panX += (targetPanX - state.panX) * Math.min(1, dtSec * 8);
        state.panY += (targetPanY - state.panY) * Math.min(1, dtSec * 8);
        applyTransform();
        if (lastFollowPos) {
          followRedrawAccum += Math.hypot(followed.lastPos.x - lastFollowPos.x, followed.lastPos.y - lastFollowPos.y) * state.zoom;
        }
        lastFollowPos = followed.lastPos;
        if (followRedrawAccum > 130) {
          followRedrawAccum = 0;
          renderMap();
        }
      }
    }
  }

  // Refresh open departure board / vehicle inspector / route next-dep at ~1.5 Hz
  if (now - lastUiRefreshTs >= 650) {
    lastUiRefreshTs = now;
    if (!popover.hidden && state.selectedStation) renderStationDepartures(state.selectedStation);
    if (!vehicleCard.hidden && state.selectedVehicleId) refreshVehicleCard();
    if (state.route && !state.ridePreviewActive) renderRouteDepBar();
  }
}

function startSimLoop() {
  if (simRafId || document.hidden) return;
  if (!state.simRunning && !state.ridePreviewActive) return;
  lastSimFrameTs = 0;
  const loop = (now) => {
    if ((!state.simRunning && !state.ridePreviewActive) || document.hidden) {
      simRafId = 0;
      return;
    }
    updateSimTick(now);
    simRafId = requestAnimationFrame(loop);
  };
  simRafId = requestAnimationFrame(loop);
}

function stopSimLoop() {
  if (simRafId) {
    cancelAnimationFrame(simRafId);
    simRafId = 0;
  }
  lastSimFrameTs = 0;
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopSimLoop();
  else startSimLoop();
});

// ================= KEYBOARD ACCESS TO MAP STOPS =================
// The map is a single Tab stop: arrow keys move between stops, Enter or Space opens the stop card.
const ARROW_DIRS = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };
let stationNodes = new Map();
let mapFocusId = null;
let restoringFocus = false;

function stationTooltipAt(st, linesHere, pos) {
  showTooltip(pos, st.name, `${st.area}${st.hub ? " · Interchange Hub" : ""}`, linesHere);
}

function setMapTabStop(id) {
  stationNodes.get(mapFocusId)?.setAttribute("tabindex", "-1");
  mapFocusId = id;
  stationNodes.get(id)?.setAttribute("tabindex", "0");
}

function focusStation(id) {
  stationNodes.get(id)?.focus({ preventScroll: true });
}

function nextStationInDirection(fromId, [dx, dy]) {
  const [x0, y0] = coordOf(stationById[fromId]);
  let best = null;
  let bestCost = Infinity;
  for (const id of stationNodes.keys()) {
    if (id === fromId) continue;
    const [x, y] = coordOf(stationById[id]);
    const along = (x - x0) * dx + (y - y0) * dy;
    const across = Math.abs((x - x0) * dy) + Math.abs((y - y0) * dx);
    if (along <= 0 || across > along) continue;
    const cost = along + across * 1.5;
    if (cost < bestCost) {
      best = id;
      bestCost = cost;
    }
  }
  return best;
}

function wireStationKeyboard(g, st, linesHere) {
  const lineText = linesHere.length ? `, lines ${linesHere.map((l) => l.short).join(", ")}` : "";
  g.setAttribute("role", "button");
  g.setAttribute("tabindex", "-1");
  g.setAttribute("aria-label", `${st.name}, ${st.area}${st.hub ? ", interchange" : ""}${lineText}`);
  g.addEventListener("focus", () => {
    setMapTabStop(st.id);
    if (!g.matches(":focus-visible")) return;
    const box = g.getBoundingClientRect();
    const view = vp.getBoundingClientRect();
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const inView = cx > view.left + 40 && cx < view.right - 40 && cy > view.top + 90 && cy < view.bottom - 60;
    if (!inView && !restoringFocus) {
      state.followVehicleId = null;
      animateCameraTo(...coordOf(st), state.zoom); // re-renders, which shows the tooltip in place
    } else {
      stationTooltipAt(st, linesHere, { clientX: cx, clientY: cy });
    }
  });
  g.addEventListener("blur", hideTooltip);
  g.addEventListener("keydown", (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      openStationCard(st);
      popover.focus({ preventScroll: true });
    } else if (ARROW_DIRS[ev.key]) {
      ev.preventDefault();
      const next = nextStationInDirection(st.id, ARROW_DIRS[ev.key]);
      if (next) focusStation(next);
    }
  });
}

// ================= MAIN SVG MAP RENDERER =================
let lastBackdropKey = "";

function renderMap() {
  const style = resolvedMapStyle();
  const schematic = isSchematicMode(style);
  const lightCanvas = isLightCanvas(style);

  vp.style.background = style === "topo-day"
    ? "#2f90af"
    : style === "topo-night"
      ? "#0b2233"
      : style === "schematic-light"
        ? "#d6e7ef"
        : "#08131f";

  if (hudAttrGeo) hudAttrGeo.hidden = schematic;

  const zoomBucket = state.zoom >= 3.2 ? 3 : state.zoom >= 2.2 ? 2 : state.zoom >= 1.45 ? 1 : 0;
  const backdropKey = `${style}|${state.schematicNet}|${state.showRegionLabels}|${schematic ? "" : zoomBucket}`;
  if (backdropKey !== lastBackdropKey) {
    lastBackdropKey = backdropKey;
    renderBackdrop(layerBackdrop, style, state.schematicNet, state.showRegionLabels, state.zoom);
  }

  // Re-rendering replaces every stop, so remember which one had the keyboard focus
  const hadMapFocus = layerStations.contains(document.activeElement);
  stationNodes = new Map();
  screenSizedNodes = [];
  renderedZoom = state.zoom;
  appliedScale = 1;
  layerTransfers.replaceChildren();
  layerLines.replaceChildren();
  layerRoute.replaceChildren();
  layerStations.replaceChildren();
  layerLabels.replaceChildren();

  const u = svgUnitsPerPx();
  const trips = visibleTrips();
  const hl = state.highlightLine;
  const route = hl ? null : state.route;
  const hasRoute = Boolean(route);
  const stLines = stationLinesMap(trips);
  const fromArea = areaOfEndpoint(state.from);
  const toArea = areaOfEndpoint(state.to);
  const routeStations = new Set();
  const transferStations = new Set();
  if (route) {
    route.legs.forEach((leg, idx) => {
      leg.stops.forEach((sid) => routeStations.add(sid));
      if (idx > 0 && leg.stops[0]) transferStations.add(leg.stops[0]);
    });
  }

  // 1. Walking transfer connectors
  if (!hl && !hasRoute) {
    const seenWalk = new Set();
    for (const tr of DATA.transfers || []) {
      const key = [tr.from, tr.to].sort().join("|");
      if (seenWalk.has(key) || !stLines.has(tr.from) || !stLines.has(tr.to)) continue;
      seenWalk.add(key);
      const a = coordOf(stationById[tr.from]);
      const b = coordOf(stationById[tr.to]);
      layerTransfers.appendChild(svgEl("path", {
        d: `M ${a[0].toFixed(2)} ${a[1].toFixed(2)} L ${b[0].toFixed(2)} ${b[1].toFixed(2)}`,
        stroke: lightCanvas ? "#6c8194" : "rgba(220,242,255,0.68)",
        "stroke-width": 1.8,
        "stroke-dasharray": "3 3",
        fill: "none",
      }));
    }
  }

  // 2. Build shared corridor segments so parallel lines offset side-by-side cleanly in BOTH Schematic AND Geographic!
  const segments = new Map();
  const directions = new Set();
  const lineTrackSamples = [];
  renderedSegTracks = new Map();

  for (const trip of trips) {
    const stops = trip.stops;
    for (let i = 0; i < stops.length - 1; i++) {
      const a = stops[i];
      const b = stops[i + 1];
      if (a === b || !stationById[a] || !stationById[b]) continue;
      let edgePts = tripEdgePoints(DATA, stationById, trip.id, a, b, i, state.mapMode, state.schematicNet);
      if (!edgePts || edgePts.length < 2) continue;

      let segKey;
      let canonicalFwd;
      if (schematic) {
        canonicalFwd = a < b;
        const pair = canonicalFwd ? [a, b] : [b, a];
        segKey = `${pair[0]}|${pair[1]}`;
        if (!canonicalFwd) edgePts = edgePts.slice().reverse();
      } else {
        // Key by actual road/rail endpoints & midpoint so outbound/return legs on different streets
        // (e.g. Route 1024 via NW 8th Ave - A vs NW 9th St - B) stay on their real streets while
        // shared corridors still offset side-by-side cleanly!
        const modeKind = lineById[trip.line].mode === "rail" ? "rail" : lineById[trip.line].mode === "ferry" ? "ferry" : "road";
        const sPt = `${Math.round(edgePts[0][0])},${Math.round(edgePts[0][1])}`;
        const ePt = `${Math.round(edgePts[edgePts.length - 1][0])},${Math.round(edgePts[edgePts.length - 1][1])}`;
        const midPt = edgePts.length > 2
          ? `${Math.round(edgePts[Math.floor(edgePts.length / 2)][0] / 3)},${Math.round(edgePts[Math.floor(edgePts.length / 2)][1] / 3)}`
          : "";
        canonicalFwd = sPt <= ePt;
        if (!canonicalFwd) edgePts = edgePts.slice().reverse();
        segKey = `${modeKind}|${canonicalFwd ? sPt : ePt}|${canonicalFwd ? ePt : sPt}|${midPt}`;
      }

      directions.add(`${trip.line}|${segKey}|${canonicalFwd ? "f" : "r"}`);
      let entry = segments.get(segKey);
      if (!entry) {
        entry = { segKey, basePts: edgePts, lines: new Set(), refs: [] };
        segments.set(segKey, entry);
      }
      entry.lines.add(trip.line);
      entry.refs.push({ tripId: trip.id, edgeIdx: i, lineId: trip.line, canonicalFwd });
    }
  }

  const linePaths = new Map();
  const chevrons = [];
  const lineSpacing = (schematic ? (state.schematicNet === "city" ? 4.4 : 5.4) : 3.2) * u;

  for (const { segKey, basePts, lines, refs } of segments.values()) {
    if (!basePts || basePts.length < 2) continue;
    const sortedLineIds = [...lines].sort();
    sortedLineIds.forEach((lid, idx) => {
      const offset = (idx - (sortedLineIds.length - 1) / 2) * lineSpacing;
      const track = offsetPolyline(basePts, offset);
      const d = roundedPathD(track, (schematic ? 12 : 4) * u, schematic);
      linePaths.set(lid, (linePaths.get(lid) || "") + d);
      for (const ref of refs) {
        if (ref.lineId === lid) {
          renderedSegTracks.set(`${ref.tripId}|${ref.edgeIdx}`, ref.canonicalFwd ? track : track.slice().reverse());
        }
      }

      // Sample points for label collision avoidance
      if (!hl || hl === lid) {
        const stride = schematic ? 1 : Math.max(1, Math.floor(track.length / 10));
        for (let i = stride; i < track.length; i += stride) {
          const [x1, y1] = track[i - stride];
          const [x2, y2] = track[i];
          const len = Math.hypot(x2 - x1, y2 - y1);
          const steps = Math.min(18, Math.ceil(len / (14 * u)));
          for (let j = 0; j < steps; j++) {
            lineTrackSamples.push([x1 + ((x2 - x1) * j) / steps, y1 + ((y2 - y1) * j) / steps]);
          }
        }
      }

      // One-way directional chevron on stretches served only in one direction (e.g. MD Courthouse vs Shoreline Park bypass!)
      const fwd = directions.has(`${lid}|${segKey}|f`);
      const rev = directions.has(`${lid}|${segKey}|r`);
      if (fwd !== rev && (!hl || hl === lid) && !hasRoute) {
        let bestSpan = null;
        if (schematic) {
          for (let i = 1; i < track.length; i++) {
            const [x1, y1] = track[i - 1];
            const [x2, y2] = track[i];
            const len = Math.hypot(x2 - x1, y2 - y1);
            if (!bestSpan || len > bestSpan.len) {
              bestSpan = {
                x: (x1 + x2) / 2,
                y: (y1 + y2) / 2,
                angle: (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI + (fwd ? 0 : 180),
                len,
              };
            }
          }
        } else {
          // Geographic traced polyline: sample midpoint along arc
          const arc = samplePolylineArc(track);
          if (arc.total > 44 * u) {
            const mid = pointAtArc(arc, arc.total * 0.5);
            bestSpan = { x: mid.x, y: mid.y, angle: mid.angle + (fwd ? 0 : 180), len: arc.total };
          }
        }
        if (bestSpan && bestSpan.len > 42 * u) {
          chevrons.push({ ...bestSpan, lineId: lid });
        }
      }
    });
  }

  // Draw buses underneath rail/intercity, highlighted line always on top
  const zOrder = (lid) => (lid === hl ? 3 : isCityLine(lineById[lid]) ? 0 : lineById[lid].mode === "intercity" ? 1 : 2);
  const casingColor = lightCanvas ? "#fffef8" : "#071420";

  for (const lid of [...linePaths.keys()].sort((a, b) => zOrder(a) - zOrder(b))) {
    const line = lineById[lid];
    const col = trackColor(line);
    const isHl = hl === lid;
    const isLocalBus = isCityLine(line) && line.mode === "bus";
    let opacity = !schematic && isLocalBus && state.zoom < 1.5 ? 0.56 : 0.96;
    if (hl) opacity = isHl ? 1 : 0.14;
    else if (hasRoute) opacity = isLocalBus ? 0.14 : 0.24;

    const baseW = isHl
      ? 5.2
      : line.mode === "rail"
        ? (schematic ? 5.0 : 3.8)
        : line.mode === "intercity"
          ? (schematic ? 4.2 : 3.4)
          : line.mode === "ferry"
            ? 3.8
            : (schematic ? 3.5 : state.zoom < 1.7 ? 2.1 : 3.0);

    const g = svgEl("g", { class: "tr-line-group", opacity, "data-line": lid });
    const d = linePaths.get(lid);
    const common = { d, fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round" };

    g.appendChild(svgEl("path", { ...common, stroke: "transparent", "stroke-width": Math.max(12, baseW + 8) }));
    g.appendChild(svgEl("path", { ...common, stroke: casingColor, "stroke-width": baseW + 2.2 }));
    const strokePath = svgEl("path", {
      ...common,
      stroke: col,
      "stroke-width": baseW,
      filter: isHl ? "url(#trGlow)" : undefined,
    });
    if (line.dashed) strokePath.setAttribute("stroke-dasharray", "7 5");
    g.appendChild(strokePath);

    g.addEventListener("pointermove", (ev) => {
      showTooltip(ev, lineTitle(line), `${line.agency} · Click to solo line`, [line]);
    });
    g.addEventListener("pointerleave", hideTooltip);
    g.addEventListener("click", (ev) => {
      ev.stopPropagation();
      selectLine(lid);
    });
    layerLines.appendChild(g);
  }

  // Inline white directional chevrons on one-way stretches
  for (const ch of chevrons) {
    const line = lineById[ch.lineId];
    if (!schematic && isCityLine(line) && !hl && state.zoom < 1.75) continue;
    const chevron = svgEl("path", {
      d: `M ${-2.6 * u} ${-2.4 * u} L ${1.4 * u} 0 L ${-2.6 * u} ${2.4 * u}`,
      fill: "none",
      stroke: "#ffffff",
      "stroke-width": 1.8,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "pointer-events": "none",
    });
    keepScreenSizeAt(chevron, `translate(${ch.x.toFixed(2)} ${ch.y.toFixed(2)}) rotate(${ch.angle.toFixed(1)})`);
    layerLines.appendChild(chevron);
  }

  // Terminal turnaround loop rings in Leonida Schematic (gta6transit.com signature detail at Shoreline Park & Southwind Town)
  if (schematic && state.schematicNet === "region" && !hasRoute) {
    const loops = [
      { id: "s_shore", lineId: "MD", dx: 0, dy: 9 },
      { id: "s_southwind", lineId: "KEYS", dx: -9, dy: 0 },
    ];
    for (const lp of loops) {
      if (hl && hl !== lp.lineId) continue;
      const l = lineById[lp.lineId];
      if (!l || !visibleLines().includes(l)) continue;
      const [sx, sy] = coordOf(stationById[lp.id]);
      const ring = svgEl("circle", {
        cx: sx + lp.dx * u,
        cy: sy + lp.dy * u,
        r: 5.5 * u,
        fill: "none",
        stroke: trackColor(l),
        "stroke-width": 2.4 * u,
        "pointer-events": "none",
      });
      keepScreenSize(ring, sx, sy);
      layerLines.appendChild(ring);
    }
  }

  // 3. Active Route Overlay (follows exact traced road/rail or schematic segments!)
  if (route) {
    for (const leg of route.legs) {
      const pts = legPolyline(leg);
      if (pts.length < 2) continue;
      const d = roundedPathD(pts, (schematic ? 12 : 4) * u, schematic);
      const base = { d, fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round" };
      if (leg.type === "walk") {
        layerRoute.appendChild(svgEl("path", { ...base, stroke: "#071320", "stroke-width": 7.5 }));
        layerRoute.appendChild(svgEl("path", {
          ...base,
          stroke: "#ffffff",
          "stroke-width": 3.4,
          "stroke-dasharray": "3.5 6",
        }));
      } else {
        const col = trackColor(leg.line);
        layerRoute.appendChild(svgEl("path", {
          ...base,
          stroke: col,
          "stroke-width": 11,
          opacity: 0.34,
          filter: "url(#trGlow)",
        }));
        layerRoute.appendChild(svgEl("path", { ...base, stroke: "#071320", "stroke-width": 8.8 }));
        layerRoute.appendChild(svgEl("path", { ...base, stroke: col, "stroke-width": 5.8 }));
        layerRoute.appendChild(svgEl("path", {
          ...base,
          stroke: "#ffffff",
          "stroke-width": 2.0,
          opacity: 0.92,
          class: "tr-route-flow",
        }));
      }
    }
  }

  // 4. Station Nodes (interchange capsules + single stops + pulsing A/B endpoints)
  const sizeMul = state.markerSize === "sm" ? 0.8 : state.markerSize === "lg" ? 1.24 : 1;
  const labelCandidates = [];
  const occupied = [];

  for (const st of DATA.stations) {
    const linesHere = stLines.get(st.id) || [];
    const isStart = st.id === fromArea;
    const isEnd = st.id === toArea;
    const onRoute = routeStations.has(st.id);
    const isXfer = transferStations.has(st.id);
    const isHlStop = Boolean(hl && linesHere.some((l) => l.id === hl));
    if (!linesHere.length && !isStart && !isEnd && !onRoute) continue;

    const [x, y] = coordOf(st);
    const isDense = st.zone === "vc" || st.id.startsWith("s_h_") || st.id.startsWith("s_c_");
    const isInterchange = st.hub || linesHere.length >= 2 || isXfer;
    const endpoint = isStart || isEnd;

    let opacity = 1;
    if (hl && !isHlStop) opacity = 0.14;
    else if (hasRoute && !onRoute && !endpoint) opacity = isDense && !st.hub ? 0.2 : 0.38;

    const g = svgEl("g", { class: "tr-station", opacity });
    g.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openStationCard(st);
    });
    g.addEventListener("pointermove", (ev) => stationTooltipAt(st, linesHere, ev));
    g.addEventListener("pointerleave", hideTooltip);
    wireStationKeyboard(g, st, linesHere);
    stationNodes.set(st.id, g);

    if (endpoint) {
      g.appendChild(pulseTo(svgEl("circle", {
        cx: x,
        cy: y,
        r: 9.5 * u * sizeMul,
        fill: "none",
        stroke: isStart ? "#34d399" : "#fb7185",
        "stroke-width": 2.4 * u,
        class: "tr-pulse",
      })));
    }

    const r = (endpoint ? 6.6 : isInterchange ? 5.2 : isDense && !schematic && state.zoom < 1.8 ? 2.2 : 3.4) * sizeMul;
    g.appendChild(svgEl("circle", { cx: x, cy: y, r: Math.max(r + 4, 9) * u, fill: "transparent" }));
    g.appendChild(svgEl("circle", {
      cx: x,
      cy: y,
      r: Math.max(r + 6, 11) * u,
      fill: "#071420",
      stroke: "var(--accent)",
      "stroke-width": 3 * u,
      class: "tr-focus-ring",
    }));

    if (isInterchange && !endpoint && (schematic || st.hub || linesHere.length >= 3)) {
      const cw = (linesHere.length >= 3 ? 13 : 10.5) * u * sizeMul;
      const ch = 8.4 * u * sizeMul;
      g.appendChild(svgEl("rect", {
        x: x - cw / 2,
        y: y - ch / 2,
        width: cw,
        height: ch,
        rx: 4.2 * u * sizeMul,
        fill: "#ffffff",
        stroke: isXfer ? "var(--accent)" : "#0d1b2a",
        "stroke-width": (isXfer ? 2.5 : 2.1) * u,
        class: "tr-node-shape",
      }));
      if (state.favorites.has(st.id)) {
        g.appendChild(svgEl("circle", { cx: x, cy: y, r: 2.1 * u, fill: "#fb7185", "pointer-events": "none" }));
      }
    } else {
      const fill = isStart ? "#34d399" : isEnd ? "#fb7185" : "#ffffff";
      const stroke = isStart
        ? "#052e16"
        : isEnd
          ? "#4c0519"
          : hl && isHlStop
            ? trackColor(lineById[hl])
            : "#0d1b2a";
      g.appendChild(svgEl("circle", {
        cx: x,
        cy: y,
        r: r * u,
        fill,
        stroke,
        "stroke-width": (endpoint ? 2.4 : 1.8) * u,
        class: "tr-node-shape",
      }));
      if (endpoint) {
        g.appendChild(svgEl("text", {
          x,
          y: y + 3.2 * u * sizeMul,
          "text-anchor": "middle",
          "font-size": 8.5 * u * sizeMul,
          "font-weight": 900,
          fill: "#07131d",
          "pointer-events": "none",
        }, isStart ? "A" : "B"));
      }
    }

    keepScreenSize(g, x, y);
    layerStations.appendChild(g);
    if (opacity < 0.5) continue;

    occupied.push([x - (r + 2) * u, y - (r + 2) * u, x + (r + 2) * u, y + (r + 2) * u]);

    const shouldLabel = state.showStopLabels && (
      endpoint
      || isXfer
      || st.hub
      || isHlStop
      || onRoute
      || schematic
      || (!isDense && state.zoom >= 1.3)
      || (isDense && state.zoom >= 2.2)
    );
    if (shouldLabel) {
      labelCandidates.push({
        st,
        x,
        y,
        r,
        linesHere,
        isStart,
        isEnd,
        important: endpoint || isXfer || st.hub,
        priority: endpoint
          ? 10
          : isXfer
            ? 8
            : st.hub
              ? 5 + Math.min(2.5, linesHere.length * 0.35)
              : onRoute || isHlStop
                ? 3.5
                : !isDense
                  ? 2
                  : 1 + Math.min(0.8, linesHere.length * 0.15),
      });
    }
  }

  // 4b. Individual in-game street-sign pins when Signs (350) detail mode is active on Geographic map!
  // Visually distinguishes active route signs (◆ filled accent) from unassigned in-game signs (◇ hollow muted).
  if (!schematic && state.detail && state.zoom >= 2.0 && DATA.pins) {
    const shownPts = new Set();
    const basePinR = (state.zoom >= 4.2 ? 4.6 : 3.6) * u * sizeMul;
    for (const sign of DATA.signs) {
      const pt = DATA.pins[sign.id];
      if (!pt) continue;
      const parent = stationById[sign.parent];
      if (!parent) continue;
      const parentLines = stLines.get(sign.parent) || [];
      if (!parentLines.length) continue;

      const signLines = (linesBySign.get(sign.id) || []).filter((l) => visibleLines().includes(l));
      const isServedSign = signLines.length > 0;
      if (hl && !signLines.some((l) => l.id === hl)) continue;
      if (hasRoute && !routeStations.has(sign.parent)) continue;

      const ptKey = `${pt[0].toFixed(2)},${pt[1].toFixed(2)}`;
      if (shownPts.has(ptKey)) continue;
      shownPts.add(ptKey);

      const [cx, cy] = pt;
      const [px, py] = coordOf(parent);
      const isSelectedSign = state.selectedSign === sign.id;
      const pinR = isServedSign ? basePinR : basePinR * 0.82;
      const g = svgEl("g", { class: "tr-sign-pin", opacity: isServedSign || isSelectedSign ? 1 : 0.78 });

      // Subtle hairline connector linking nearby street-side signs to their parent stop area
      const distToParent = Math.hypot(cx - px, cy - py);
      if (isServedSign && state.zoom >= 3.2 && distToParent > 4 * u && distToParent < 18) {
        g.appendChild(svgEl("line", {
          x1: px,
          y1: py,
          x2: cx,
          y2: cy,
          stroke: "var(--accent)",
          "stroke-width": 1.1 * u,
          "stroke-dasharray": `${2 * u} ${2 * u}`,
          opacity: 0.42,
          "pointer-events": "none",
        }));
      }

      // Touch-friendly transparent hit circle
      g.appendChild(svgEl("circle", { cx, cy, r: Math.max(pinR + 4 * u, 8 * u), fill: "transparent" }));
      // Crisp diamond street-sign marker drawn directly as a <polygon>
      const diamondPts = [
        `${cx.toFixed(2)},${(cy - pinR).toFixed(2)}`,
        `${(cx + pinR).toFixed(2)},${cy.toFixed(2)}`,
        `${cx.toFixed(2)},${(cy + pinR).toFixed(2)}`,
        `${(cx - pinR).toFixed(2)},${cy.toFixed(2)}`,
      ].join(" ");
      g.appendChild(svgEl("polygon", {
        points: diamondPts,
        fill: isSelectedSign ? "#ffffff" : isServedSign ? "var(--accent)" : "rgba(11, 20, 32, 0.85)",
        stroke: isSelectedSign ? "var(--accent)" : isServedSign ? "#071420" : "#cbd5e1",
        "stroke-width": (isSelectedSign ? 2.1 : 1.5) * u,
        "stroke-linejoin": "round",
        class: "tr-pin-mark",
      }));
      if (isServedSign || isSelectedSign) {
        g.appendChild(svgEl("circle", {
          cx,
          cy,
          r: 1.25 * u * sizeMul,
          fill: isSelectedSign ? "var(--accent)" : "#071420",
          "pointer-events": "none",
        }));
      }

      g.addEventListener("pointermove", (ev) => {
        showTooltip(
          ev,
          sign.name,
          isServedSign
            ? `Active street sign · ${cleanStopName(parent.name)} (${parent.area})`
            : `Unassigned in-game sign (no confirmed route yet) · Area: ${cleanStopName(parent.name)}`,
          isServedSign ? signLines : []
        );
      });
      g.addEventListener("pointerleave", hideTooltip);
      g.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openStationCard(parent, sign);
      });

      keepScreenSize(g, cx, cy);
      layerStations.appendChild(g);
      occupied.push([cx - pinR, cy - pinR, cx + pinR, cy + pinR]);

      if (state.showStopLabels && state.zoom >= 5.2) {
        labelCandidates.push({
          st: { ...parent, name: sign.name },
          sign,
          x: cx,
          y: cy,
          r: pinR / u,
          linesHere: isServedSign ? signLines : parentLines,
          isStart: false,
          isEnd: false,
          important: false,
          priority: isSelectedSign ? 7 : isServedSign ? 0.8 : 0.4,
        });
      }
    }
  }

  // 5. Collision-free CLICKABLE station labels with viewport safety & track avoidance
  const visLeft = (viewBox.x - state.panX) / state.zoom;
  const visTop = (viewBox.y - state.panY) / state.zoom;
  const visRight = (viewBox.x + viewBox.w - state.panX) / state.zoom;
  const visBottom = (viewBox.y + viewBox.h - state.panY) / state.zoom;
  const padX = 12 * u;
  const padTop = 64 * u;
  const padBot = 24 * u;

  const fitsBox = ([l, t, r, b]) => (
    l >= visLeft + padX
    && r <= visRight - padX
    && t >= visTop + padTop
    && b <= visBottom - padBot
    && !occupied.some(([a, c, d, e]) => l < d && r > a && t < e && b > c)
  );

  for (const item of labelCandidates.sort((a, b) => b.priority - a.priority)) {
    const name = cleanStopName(item.st.name);
    const fontSizePx = item.important ? 12.2 : 10.6;
    measureCtx.font = `${item.important ? "700" : "500"} ${fontSizePx}px Inter, system-ui, sans-serif`;
    const w = (measureCtx.measureText(name).width + 7) * u;
    const h = (fontSizePx + 5) * u;
    const gap = (item.r + 3.5) * u;

    const dirs = [[1, 0], [-1, 0], [0, -1], [0, 1], [1, -1], [-1, -1], [1, 1], [-1, 1]];
    let best = null;
    let bestCost = Infinity;

    for (const [sx, sy] of dirs) {
      const cx = item.x + sx * (gap + w / 2);
      const cy = item.y + sy * (gap + h / 2);
      const box = [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
      if (!fitsBox(box)) continue;
      let hits = 0;
      for (const [px, py] of lineTrackSamples) {
        if (px > box[0] && px < box[2] && py > box[1] && py < box[3]) {
          hits++;
          if (hits >= bestCost) break;
        }
      }
      if (hits < bestCost) {
        best = { box, cx, cy };
        bestCost = hits;
        if (!hits) break;
      }
    }

    if (!best) continue;
    occupied.push(best.box);

    const fillColor = item.isStart
      ? (lightCanvas ? "#047857" : "#6ee7b7")
      : item.isEnd
        ? (lightCanvas ? "#be123c" : "#fda4af")
        : (lightCanvas ? "#102438" : "#f5fbff");
    const haloColor = lightCanvas ? "rgba(255,254,248,0.95)" : "rgba(6,15,24,0.92)";

    const hitGroup = svgEl("g", { class: "tr-label-hit" });
    hitGroup.appendChild(svgEl("text", {
      x: best.cx,
      y: best.cy + fontSizePx * u * 0.34,
      "text-anchor": "middle",
      "font-family": "'Inter', system-ui, sans-serif",
      "font-size": fontSizePx * u,
      "font-weight": item.important ? 700 : 500,
      fill: fillColor,
      stroke: haloColor,
      "stroke-width": 4.0 * u,
      "paint-order": "stroke",
      "stroke-linejoin": "round",
    }, name));

    hitGroup.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openStationCard(item.sign ? stationById[item.sign.parent] : item.st, item.sign || null);
    });
    hitGroup.addEventListener("pointermove", (ev) => {
      showTooltip(ev, item.st.name, item.st.area, item.linesHere);
    });
    hitGroup.addEventListener("pointerleave", hideTooltip);
    keepScreenSize(hitGroup, item.x, item.y);
    layerLabels.appendChild(hitGroup);
  }

  // 6. Inline Route-Code Pill Badges along clear stretches
  if (state.showLineBadges) {
    const tagged = new Set();
    const badgeSources = route
      ? route.legs.filter((l) => l.type === "ride").map((l) => ({ line: l.line.id, pts: legPolyline(l) }))
      : trips.map((t) => ({ line: t.line, pts: tripPolyline(t) }));

    for (const src of badgeSources) {
      const lid = src.line;
      const line = lineById[lid];
      if (!line || tagged.has(lid)) continue;
      if (hl && hl !== lid) continue;
      if (!hl && !route && !schematic && isCityLine(line) && state.zoom < 1.9) continue;

      const pts = src.pts;
      if (pts.length < 2) continue;

      const candidates = [];
      if (schematic) {
        for (let i = 1; i < pts.length; i++) {
          const [x1, y1] = pts[i - 1];
          const [x2, y2] = pts[i];
          candidates.push({ x: (x1 + x2) / 2, y: (y1 + y2) / 2, len: Math.hypot(x2 - x1, y2 - y1) });
        }
        candidates.sort((a, b) => b.len - a.len);
      } else {
        const arc = samplePolylineArc(pts);
        for (const frac of [0.5, 0.35, 0.65, 0.25, 0.75]) {
          const p = pointAtArc(arc, arc.total * frac);
          candidates.push({ x: p.x, y: p.y, len: arc.total });
        }
      }

      const col = trackColor(line);
      measureCtx.font = "800 10.5px Inter, system-ui, sans-serif";
      const bw = (measureCtx.measureText(line.short).width + 14) * u;
      const bh = 18 * u;

      for (const sp of candidates) {
        const box = [sp.x - bw / 2, sp.y - bh / 2, sp.x + bw / 2, sp.y + bh / 2];
        if (sp.len < bw + 12 * u || !fitsBox(box)) continue;

        const tag = svgEl("g", { cursor: "pointer", "data-line": lid });
        tag.appendChild(svgEl("rect", {
          x: box[0],
          y: box[1],
          width: bw,
          height: bh,
          rx: 5 * u,
          fill: col,
          stroke: lightCanvas ? "#fffef8" : "#081420",
          "stroke-width": 1.6 * u,
        }));
        tag.appendChild(svgEl("text", {
          x: sp.x,
          y: sp.y + 3.6 * u,
          "text-anchor": "middle",
          fill: badgeInk(col),
          "font-family": "'Inter', system-ui, sans-serif",
          "font-size": 10.5 * u,
          "font-weight": 800,
        }, line.short));
        tag.addEventListener("click", (ev) => {
          ev.stopPropagation();
          selectLine(lid);
        });
        keepScreenSize(tag, sp.x, sp.y);
        layerLabels.appendChild(tag);
        occupied.push(box);
        tagged.add(lid);
        break;
      }
    }
  }

  rebuildVehicles(trips, u);
  applyTransform();

  const tabStop = [mapFocusId, state.selectedStation, fromArea, "s_vcc"].find((id) => stationNodes.has(id))
    ?? stationNodes.keys().next().value;
  setMapTabStop(tabStop ?? null);
  if (hadMapFocus) {
    restoringFocus = true;
    focusStation(tabStop);
    restoringFocus = false;
  }
}

// ================= STATION DETAIL CARD & SIMULATED DEPARTURE BOARD =================
function renderStationDepartures(stationId) {
  const wrap = document.getElementById("tr-pop-deps");
  const clockEl = document.getElementById("tr-pop-deps-clock");
  const listEl = document.getElementById("tr-pop-deps-list");
  if (!wrap || !listEl) return;

  const allowedLineIds = new Set(activeLinesAll().map((l) => l.id));
  const deps = getStationDepartures(SCHEDULE, stationId, state.simMin, { allowedLineIds, limit: 5 });

  clockEl.textContent = `${formatSimClock(state.simMin)}${state.simRunning ? "" : " · Paused"}`;
  listEl.replaceChildren();

  if (!deps.length) {
    wrap.hidden = false;
    const empty = document.createElement("div");
    empty.className = "dep-empty";
    empty.textContent = "No active lines at this stop with current mode filters.";
    listEl.appendChild(empty);
    return;
  }

  for (const dep of deps) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "dep-row";
    row.title = `Inspect & follow ${dep.vehicleLabel} (${dep.headsign})`;

    const badge = document.createElement("span");
    badge.className = "tr-badge";
    badge.style.background = dep.line.color;
    badge.style.color = badgeInk(dep.line.color);
    badge.textContent = dep.line.short;

    const dest = document.createElement("span");
    dest.className = "dep-dest";
    dest.textContent = `→ ${dep.headsign}`;

    const right = document.createElement("span");
    right.className = "dep-eta-col";
    const eta = document.createElement("span");
    eta.className = `dep-eta${dep.boarding || dep.etaMin <= 0.12 ? " is-now" : ""}`;
    eta.textContent = formatEta(dep.etaMin, dep.boarding);
    const tm = document.createElement("span");
    tm.className = "dep-clock";
    tm.textContent = dep.depTimeStr;
    right.append(eta, tm);

    row.append(badge, dest, right);
    row.addEventListener("click", () => {
      inspectAndFocusVehicle(dep.vehicleId, true);
    });
    listEl.appendChild(row);
  }
  wrap.hidden = false;
}

function openStationCard(st, chosenSign = null) {
  closeVehicleCard();
  state.selectedStation = st.id;
  state.selectedSign = chosenSign?.id || null;
  const linesHere = stationLinesMap(DATA.trips).get(st.id) || [];

  document.getElementById("tr-pop-name").textContent = cleanStopName(st.name);
  const areaEl = document.getElementById("tr-pop-area");
  areaEl.innerHTML = "";
  const areaTxt = document.createElement("span");
  areaTxt.textContent = chosenSign ? `${chosenSign.name} · ${st.area}` : st.area;
  areaEl.appendChild(areaTxt);
  if (st.hub) {
    const h = document.createElement("span");
    h.className = "hub-tag";
    h.textContent = "Interchange";
    areaEl.appendChild(h);
  }

  const favBtn = document.getElementById("tr-pop-fav");
  favBtn.setAttribute("aria-pressed", String(state.favorites.has(st.id)));

  const linesWrap = document.getElementById("tr-pop-lines");
  linesWrap.replaceChildren();
  for (const l of linesHere) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "tr-badge clickable";
    b.style.background = l.color;
    b.style.color = badgeInk(l.color);
    b.textContent = l.short;
    b.title = `${lineTitle(l)} — Click to solo`;
    b.addEventListener("click", () => selectLine(l.id));
    linesWrap.appendChild(b);
  }

  renderStationDepartures(st.id);

  const xfers = transfersByArea.get(st.id) || [];
  const xferWrap = document.getElementById("tr-pop-transfers");
  xferWrap.replaceChildren();
  if (xfers.length) {
    for (const tr of xfers) {
      const target = stationById[tr.to];
      if (!target) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pop-transfer-link";
      btn.textContent = `⇄ Change here for ${target.name} (~${tr.min || 3} min walk)`;
      btn.addEventListener("click", () => {
        flyToStation(target);
      });
      xferWrap.appendChild(btn);
    }
    xferWrap.hidden = false;
  } else {
    xferWrap.hidden = true;
  }

  const signs = signsByArea.get(st.id) || [];
  const signsLbl = document.getElementById("tr-pop-signs-lbl");
  const signsWrap = document.getElementById("tr-pop-signs");
  signsWrap.replaceChildren();
  if (signs.length) {
    signsLbl.hidden = false;
    signsLbl.textContent = `In-game street signs (${signs.length}) — click to pick exact sign:`;
    for (const sg of signs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pop-sign-btn${state.selectedSign === sg.id ? " selected" : ""}`;
      btn.textContent = sg.name;
      btn.addEventListener("click", () => {
        if (!state.from) state.from = sg.id;
        else state.to = sg.id;
        state.detail = true;
        savePref("transitDetail", "1");
        closeStationCard();
        recomputeAndRender(true);
      });
      signsWrap.appendChild(btn);
    }
  } else {
    signsLbl.hidden = true;
  }

  popover.hidden = false;
  if (mapStage) mapStage.classList.add("card-open");
}

function closeStationCard() {
  popover.hidden = true;
  state.selectedStation = null;
  state.selectedSign = null;
  if (mapStage && vehicleCard.hidden) mapStage.classList.remove("card-open");
}

// ================= VEHICLE INSPECTOR & FOLLOW MODE =================
function refreshVehicleCard() {
  if (!state.selectedVehicleId) return;
  const veh = SCHEDULE.vehicleById[state.selectedVehicleId];
  if (!veh) return closeVehicleCard();

  const ev = evaluateVehicle(veh, state.simMin);
  const line = veh.line;
  const badge = document.getElementById("veh-badge");
  badge.textContent = line.short;
  badge.style.background = line.color;
  badge.style.color = badgeInk(line.color);

  document.getElementById("veh-name").textContent = veh.label;
  document.getElementById("veh-dir").textContent = `→ ${ev.headsign} · ${line.agency}`;

  const curName = cleanStopName(stationById[ev.currentStopId]?.name || ev.currentStopId);
  const nextName = cleanStopName(stationById[ev.nextStopId]?.name || ev.nextStopId);
  const statusEl = document.getElementById("veh-status");
  statusEl.className = `veh-status-pill${ev.status === "boarding" ? " boarding" : ""}`;
  statusEl.textContent = ev.status === "boarding"
    ? `● Boarding at ${curName} · departs ${formatEta(ev.departInMin)}`
    : `▸ En route: ${curName} → ${nextName} (${formatEta(ev.etaNextMin)})`;

  document.getElementById("veh-clock").textContent = `${formatSimClock(state.simMin)}${state.simRunning ? "" : " · Paused"}`;

  const stopsEl = document.getElementById("veh-stops");
  stopsEl.replaceChildren();
  const upcoming = getVehicleUpcomingStops(SCHEDULE, veh.id, state.simMin, 5);
  for (const item of upcoming) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "veh-stop-row";
    const nm = document.createElement("span");
    nm.className = "veh-stop-name";
    nm.textContent = item.boarding ? `● ${item.name}` : `◦ ${item.name}`;
    const right = document.createElement("span");
    right.className = "dep-eta-col";
    const eta = document.createElement("span");
    eta.className = `dep-eta${item.boarding ? " is-now" : ""}`;
    eta.textContent = formatEta(item.etaMin, item.boarding);
    const tm = document.createElement("span");
    tm.className = "dep-clock";
    tm.textContent = item.timeStr;
    right.append(eta, tm);
    btn.append(nm, right);
    btn.addEventListener("click", () => {
      const target = stationById[item.stopId];
      if (target) flyToStation(target);
    });
    stopsEl.appendChild(btn);
  }

  const followBtn = document.getElementById("veh-follow");
  const isFollowing = state.followVehicleId === veh.id;
  followBtn.setAttribute("aria-pressed", String(isFollowing));
  followBtn.textContent = isFollowing ? "◎ Following" : "◎ Follow";
}

function openVehicleCard(vehicleId) {
  const veh = SCHEDULE.vehicleById[vehicleId];
  if (!veh) return;
  closeStationCard();
  if (state.ridePreviewActive) stopRidePreview(true);
  state.selectedVehicleId = vehicleId;
  if (!state.showSimVehicles) {
    state.showSimVehicles = true;
    savePref("transitSim", "1");
    syncControls();
  }
  vehicleCard.hidden = false;
  if (mapStage) mapStage.classList.add("card-open");
  refreshVehicleCard();
  renderMap();
}

function inspectAndFocusVehicle(vehicleId, autoFollow = false) {
  const veh = SCHEDULE.vehicleById[vehicleId];
  if (!veh) return;
  if (state.highlightLine && state.highlightLine !== veh.line.id) {
    state.highlightLine = null;
  }
  // Make sure the vehicle's network is visible in Schematic mode
  if (state.mapMode === "schematic") {
    const needNet = isCityLine(veh.line) ? "city" : "region";
    if (state.schematicNet !== needNet) {
      state.schematicNet = needNet;
      syncControls();
    }
  }
  state.modes[veh.line.mode] = true;
  state.hiddenLines.delete(veh.line.id);
  openVehicleCard(vehicleId);
  if (autoFollow) state.followVehicleId = vehicleId;
  followRedrawAccum = 0;
  lastFollowPos = null;
  const entry = vehicleByEntryId.get(vehicleId);
  if (entry?.lastPos) {
    const targetZoom = Math.max(state.zoom, isCityLine(veh.line) ? 3.0 : 2.1);
    animateCameraTo(entry.lastPos.x, entry.lastPos.y, targetZoom, 320);
  }
  refreshVehicleCard();
}

function closeVehicleCard() {
  vehicleCard.hidden = true;
  state.selectedVehicleId = null;
  state.followVehicleId = null;
  lastFollowPos = null;
  for (const entry of vehicleEntries) {
    entry.node.classList.remove("selected");
  }
  if (mapStage && popover.hidden) mapStage.classList.remove("card-open");
}

function syncRouteTime(min) {
  const r = state.route;
  const text = `~${Math.round(min)} min`;
  const tile = document.getElementById("tr-route-time");
  if (tile && tile.textContent !== text) tile.textContent = text;
  const trip = `${text} · ${r.transfers} transfer${r.transfers === 1 ? "" : "s"} · $${r.totalFare}`;
  if (mobileTripText.textContent !== trip) mobileTripText.textContent = trip;
}

function renderRouteDepBar() {
  if (!routeDepBar || state.ridePreviewActive) return;
  if (!state.route) {
    routeDepBar.hidden = true;
    return;
  }
  const nextDep = getNextRouteDeparture(SCHEDULE, state.route, state.simMin);
  // Travel time of this very connection, so that it matches the departure and arrival shown below it
  syncRouteTime(nextDep ? nextDep.travelMin : state.route.totalMin);
  if (!nextDep) {
    routeDepBar.hidden = true;
    return;
  }
  routeDepBar.hidden = false;
  routeDepBar.replaceChildren();

  const main = document.createElement("span");
  main.className = "route-dep-main";
  const b = document.createElement("span");
  b.className = "tr-badge";
  b.style.background = nextDep.line.color;
  b.style.color = badgeInk(nextDep.line.color);
  b.textContent = nextDep.line.short;
  const txt = document.createElement("span");
  txt.textContent = nextDep.boarding
    ? "Sim dep: Boarding now"
    : `Next sim: in ${formatEta(nextDep.etaMin)}`;
  main.append(b, txt);

  const meta = document.createElement("span");
  meta.className = "route-dep-meta";
  meta.textContent = `${nextDep.depTimeStr} → ${nextDep.arrTimeStr}`;
  routeDepBar.append(main, meta);
}

// ================= UNIFIED GROUPED SEARCH + PLANNER SEARCH =================
function highlightMatch(text, query) {
  const frag = document.createDocumentFragment();
  if (!query) {
    frag.appendChild(document.createTextNode(text));
    return frag;
  }
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) {
    frag.appendChild(document.createTextNode(text));
    return frag;
  }
  frag.appendChild(document.createTextNode(text.slice(0, idx)));
  const mark = document.createElement("mark");
  mark.textContent = text.slice(idx, idx + query.length);
  frag.appendChild(mark);
  frag.appendChild(document.createTextNode(text.slice(idx + query.length)));
  return frag;
}

function wireQuickSearch() {
  const input = document.getElementById("quick-search-input");
  const list = document.getElementById("quick-search-list");
  let activeIdx = -1;

  const render = (raw) => {
    const q = raw.trim().toLowerCase();
    list.replaceChildren();
    activeIdx = -1;
    if (!q) {
      list.hidden = true;
      return;
    }

    const stLines = stationLinesMap(DATA.trips);
    const lineHits = DATA.lines.filter(
      (l) => l.short.toLowerCase().includes(q) || l.name.toLowerCase().includes(q) || l.agency.toLowerCase().includes(q)
    );
    const stopHits = DATA.stations
      .filter((st) => st.name.toLowerCase().includes(q) || st.area.toLowerCase().includes(q))
      .sort((a, b) => (b.hub - a.hub) || a.name.localeCompare(b.name))
      .slice(0, 12);
    const signHits = DATA.signs
      .filter((sg) => sg.name.toLowerCase().includes(q))
      .slice(0, 8);

    if (!lineHits.length && !stopHits.length && !signHits.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "padding:10px;font-size:12px;color:var(--text-muted);";
      empty.textContent = "No lines, stops or street signs matched.";
      list.appendChild(empty);
      list.hidden = false;
      return;
    }

    if (lineHits.length) {
      const h = document.createElement("div");
      h.className = "sg-group-head";
      h.textContent = `Lines (${lineHits.length})`;
      list.appendChild(h);

      for (const l of lineHits.slice(0, 6)) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "sg-row";

        const badge = document.createElement("span");
        badge.className = "tr-badge";
        badge.style.background = l.color;
        badge.style.color = badgeInk(l.color);
        badge.textContent = l.short;

        const main = document.createElement("span");
        main.className = "sg-main";
        const nm = document.createElement("span");
        nm.className = "sg-name";
        nm.appendChild(highlightMatch(l.name, q));
        const sub = document.createElement("span");
        sub.className = "sg-sub";
        sub.textContent = `${l.agency} · Solo on map`;
        main.append(nm, sub);

        const solo = document.createElement("span");
        solo.className = "tr-btn sm";
        solo.textContent = "Only";
        row.append(badge, main, solo);

        row.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          input.value = "";
          list.hidden = true;
          selectLine(l.id);
          if (mobileMQ.matches) setMobileDrawer(false);
        });
        list.appendChild(row);
      }
    }

    if (stopHits.length) {
      const h = document.createElement("div");
      h.className = "sg-group-head";
      h.textContent = `Stations & Stops (${stopHits.length})`;
      list.appendChild(h);

      for (const st of stopHits) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "sg-row";

        const main = document.createElement("span");
        main.className = "sg-main";
        const nm = document.createElement("span");
        nm.className = "sg-name";
        nm.appendChild(highlightMatch(st.name, q));
        const sub = document.createElement("span");
        sub.className = "sg-sub";
        sub.textContent = st.area;
        main.append(nm, sub);

        const badges = document.createElement("span");
        badges.className = "sg-badges";
        for (const l of (stLines.get(st.id) || []).slice(0, 3)) {
          const b = document.createElement("span");
          b.className = "tr-badge";
          b.style.background = l.color;
          b.style.color = badgeInk(l.color);
          b.textContent = l.short;
          badges.appendChild(b);
        }
        row.append(main, badges);
        row.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          input.value = "";
          list.hidden = true;
          flyToStation(st);
          if (mobileMQ.matches) setMobileDrawer(false);
        });
        list.appendChild(row);
      }
    }

    if (signHits.length) {
      const h = document.createElement("div");
      h.className = "sg-group-head";
      h.textContent = `Street Signs (${signHits.length})`;
      list.appendChild(h);

      for (const sg of signHits) {
        const parent = stationById[sg.parent];
        if (!parent) continue;
        const row = document.createElement("button");
        row.type = "button";
        row.className = "sg-row";
        const main = document.createElement("span");
        main.className = "sg-main";
        const nm = document.createElement("span");
        nm.className = "sg-name";
        nm.appendChild(highlightMatch(sg.name, q));
        const sub = document.createElement("span");
        sub.className = "sg-sub";
        sub.textContent = `Sign · ${parent.name}`;
        main.append(nm, sub);
        row.appendChild(main);
        row.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          input.value = "";
          list.hidden = true;
          flyToStation(parent, sg);
          if (mobileMQ.matches) setMobileDrawer(false);
        });
        list.appendChild(row);
      }
    }
    list.hidden = false;
  };

  input.addEventListener("input", () => render(input.value));
  input.addEventListener("focus", () => { if (input.value.trim()) render(input.value); });
  input.addEventListener("blur", () => setTimeout(() => { list.hidden = true; }, 140));
  input.addEventListener("keydown", (ev) => {
    const rows = [...list.querySelectorAll(".sg-row")];
    if (!rows.length) return;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      activeIdx = (activeIdx + 1) % rows.length;
      rows.forEach((r, i) => r.classList.toggle("active", i === activeIdx));
      rows[activeIdx].scrollIntoView({ block: "nearest" });
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      activeIdx = (activeIdx - 1 + rows.length) % rows.length;
      rows.forEach((r, i) => r.classList.toggle("active", i === activeIdx));
      rows[activeIdx].scrollIntoView({ block: "nearest" });
    } else if (ev.key === "Enter" && !list.hidden) {
      ev.preventDefault();
      rows[Math.max(0, activeIdx)].dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    } else if (ev.key === "Escape") {
      list.hidden = true;
      input.blur();
    }
  });
}

function wireEndpointSearch(which) {
  const input = document.getElementById(`tr-${which}-input`);
  const list = document.getElementById(`tr-${which}-list`);
  const clearBtn = document.getElementById(`tr-${which}-clear`);
  let activeIdx = -1;

  const syncText = () => {
    input.value = labelOfEndpoint(state[which]);
  };

  const renderSuggestions = (query) => {
    const q = query.trim().toLowerCase();
    const stLines = stationLinesMap(DATA.trips);
    const matches = [];

    for (const st of DATA.stations) {
      const ls = stLines.get(st.id) || [];
      const hit = !q
        || st.name.toLowerCase().includes(q)
        || st.area.toLowerCase().includes(q)
        || ls.some((l) => l.short.toLowerCase().includes(q) || l.name.toLowerCase().includes(q));
      if (hit) {
        const score = (st.hub ? 5 : 0) + (state.favorites.has(st.id) ? 3 : 0) + (q && st.name.toLowerCase().startsWith(q) ? 6 : 0);
        matches.push({ id: st.id, title: st.name, sub: st.area, badges: ls, score });
      }
    }

    if (state.detail) {
      for (const sg of DATA.signs) {
        const parent = stationById[sg.parent];
        if (!parent) continue;
        const ls = stLines.get(sg.parent) || [];
        const hit = q && (sg.name.toLowerCase().includes(q) || parent.name.toLowerCase().includes(q));
        if (hit) {
          const score = sg.name.toLowerCase().startsWith(q) ? 7 : 2;
          matches.push({ id: sg.id, title: sg.name, sub: `Sign · ${parent.name}`, badges: ls, score });
        }
      }
    }

    matches.sort((a, b) => (b.score - a.score) || a.title.localeCompare(b.title));
    const items = matches.slice(0, 26);
    list.replaceChildren();
    activeIdx = -1;

    if (!items.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "padding:9px 10px;font-size:12px;color:var(--text-muted);";
      empty.textContent = "No matching stop or street sign found.";
      list.appendChild(empty);
      list.hidden = false;
      return;
    }

    for (const item of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sg-row";
      btn.dataset.id = item.id;

      const main = document.createElement("span");
      main.className = "sg-main";
      const nm = document.createElement("span");
      nm.className = "sg-name";
      nm.appendChild(highlightMatch(item.title, q));
      const sub = document.createElement("span");
      sub.className = "sg-sub";
      sub.textContent = item.sub;
      main.append(nm, sub);

      const badges = document.createElement("span");
      badges.className = "sg-badges";
      for (const l of item.badges.slice(0, 3)) {
        const b = document.createElement("span");
        b.className = "tr-badge";
        b.style.background = l.color;
        b.style.color = badgeInk(l.color);
        b.textContent = l.short;
        badges.appendChild(b);
      }
      btn.append(main, badges);
      btn.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        state[which] = item.id;
        syncText();
        list.hidden = true;
        recomputeAndRender(true);
      });
      list.appendChild(btn);
    }
    list.hidden = false;
  };

  input.addEventListener("focus", () => {
    input.select();
    renderSuggestions("");
  });
  input.addEventListener("input", () => renderSuggestions(input.value));
  input.addEventListener("blur", () => setTimeout(() => { list.hidden = true; syncText(); }, 140));
  input.addEventListener("keydown", (ev) => {
    const btns = [...list.querySelectorAll("button[data-id]")];
    if (!btns.length) return;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      activeIdx = (activeIdx + 1) % btns.length;
      btns.forEach((b, i) => b.classList.toggle("active", i === activeIdx));
      btns[activeIdx].scrollIntoView({ block: "nearest" });
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      activeIdx = (activeIdx - 1 + btns.length) % btns.length;
      btns.forEach((b, i) => b.classList.toggle("active", i === activeIdx));
      btns[activeIdx].scrollIntoView({ block: "nearest" });
    } else if (ev.key === "Enter" && !list.hidden) {
      ev.preventDefault();
      state[which] = btns[Math.max(0, activeIdx)].dataset.id;
      syncText();
      list.hidden = true;
      recomputeAndRender(true);
    } else if (ev.key === "Escape") {
      list.hidden = true;
      syncText();
    }
  });
  clearBtn.addEventListener("click", () => {
    state[which] = "";
    input.value = "";
    list.hidden = true;
    recomputeAndRender(false);
  });

  return syncText;
}

const syncFromInput = wireEndpointSearch("from");
const syncToInput = wireEndpointSearch("to");
wireQuickSearch();

// ================= ROUTE RESULT PANEL =================
function renderRoutePanel() {
  const panel = document.getElementById("route-panel");
  const samples = document.getElementById("samples-box");
  const summary = document.getElementById("tr-summary");
  const steps = document.getElementById("tr-steps");
  const clearBtn = document.getElementById("tr-clear-route");
  const fitBtn = document.getElementById("tr-fit-route");
  const shareBtn = document.getElementById("tr-share");

  const r = state.route;
  const hasAny = Boolean(state.from || state.to);

  panel.hidden = !hasAny;
  samples.hidden = Boolean(r);
  clearBtn.disabled = !hasAny;
  fitBtn.disabled = !r;
  if (btnSimRide) btnSimRide.disabled = !r;
  shareBtn.disabled = !r;
  railRouteDot.hidden = !r;
  handleBadge.hidden = !(r || state.highlightLine);
  mobileTripBar.hidden = !r;

  summary.replaceChildren();
  steps.replaceChildren();

  if (!r) {
    renderRouteDepBar();
    const msg = document.createElement("div");
    msg.style.cssText = "grid-column:1/-1;font-size:12.5px;color:var(--text-muted);padding:4px 2px;";
    if (!state.from || !state.to) {
      msg.textContent = state.from ? "Pick a destination stop to compute a route." : "Pick an origin stop to compute a route.";
    } else if (areaOfEndpoint(state.from) === areaOfEndpoint(state.to)) {
      msg.textContent = "Origin and destination are in the same stop area.";
    } else {
      msg.textContent = "No route found with the active transit mode filters.";
    }
    summary.appendChild(msg);
    return;
  }

  for (const [val, lbl, accent] of [
    [`~${r.totalMin} min`, r.transferWaitMin ? "Incl. waits" : "Est. time", true],
    [`${r.transfers}×`, "Transfers", false],
    [`$${r.totalFare}`, "Est. fare", false],
  ]) {
    const tile = document.createElement("div");
    tile.className = "stat-tile";
    const v = document.createElement("div");
    v.className = `stat-val${accent ? " accent" : ""}`;
    v.textContent = val;
    if (accent) v.id = "tr-route-time";
    const l = document.createElement("div");
    l.className = "stat-lbl";
    l.textContent = lbl;
    tile.append(v, l);
    summary.appendChild(tile);
  }
  renderRouteDepBar();

  for (const leg of r.legs) {
    const card = document.createElement("div");
    card.className = "leg-card";
    card.title = "Click to zoom map to this leg";
    card.addEventListener("click", (ev) => {
      if (ev.target.closest("button")) return;
      state.scope = "";
      syncScopeButtons();
      const pts = legPolyline(leg);
      fitPoints(pts, { animate: true, maxZoom: 5.2 });
      if (mobileMQ.matches) setMobileDrawer(false);
    });

    if (leg.type === "walk") {
      const top = document.createElement("div");
      top.className = "leg-top";
      const t = document.createElement("div");
      t.className = "leg-title";
      t.textContent = "⇄ Walk Transfer";
      const tm = document.createElement("span");
      tm.className = "leg-time";
      tm.textContent = `~${leg.min} min`;
      top.append(t, tm);

      const sub = document.createElement("div");
      sub.className = "leg-dir";
      sub.style.marginBottom = "0";
      sub.textContent = `${stationById[leg.from].name} → ${stationById[leg.to].name}`;
      card.append(top, sub);
    } else {
      const top = document.createElement("div");
      top.className = "leg-top";
      const title = document.createElement("div");
      title.className = "leg-title";
      const badge = document.createElement("span");
      badge.className = "tr-badge";
      badge.style.background = leg.line.color;
      badge.style.color = badgeInk(leg.line.color);
      badge.textContent = leg.line.short;
      const name = document.createElement("span");
      name.className = "leg-name";
      name.textContent = leg.line.name;
      title.append(badge, name);
      const tm = document.createElement("span");
      tm.className = "leg-time";
      tm.textContent = `~${leg.min} min · $${leg.fare}`;
      top.append(title, tm);

      const dir = document.createElement("div");
      dir.className = "leg-dir";
      dir.textContent = `${leg.line.agency} · Next stop: ${cleanStopName(stationById[leg.stops[1]].name)}`;

      const track = document.createElement("div");
      track.className = "leg-track";
      track.style.borderColor = leg.line.color;

      const boardSt = stationById[leg.stops[0]];
      const alightSt = stationById[leg.stops[leg.stops.length - 1]];
      const bSign = signById[leg.boardSign]?.name;
      const aSign = signById[leg.alightSign]?.name;

      const startRow = document.createElement("div");
      startRow.className = "leg-stop-row";
      const sb = document.createElement("strong");
      sb.textContent = boardSt.name;
      startRow.appendChild(sb);
      if (bSign && bSign !== boardSt.name) {
        const tag = document.createElement("span");
        tag.className = "sign-tag";
        tag.textContent = bSign;
        startRow.appendChild(tag);
      }
      track.appendChild(startRow);

      const midIds = leg.stops.slice(1, -1);
      if (!midIds.length) {
        const dRow = document.createElement("div");
        dRow.style.cssText = "font-size:11.5px;color:var(--text-dim);";
        dRow.textContent = "Direct (1 stop)";
        track.appendChild(dRow);
      } else {
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "leg-mid-toggle";
        toggle.textContent = `${midIds.length} intermediate stop${midIds.length === 1 ? "" : "s"} ▾`;

        const midList = document.createElement("div");
        midList.className = "leg-mid-list";
        midList.hidden = midIds.length > 3;
        if (!midList.hidden) {
          toggle.textContent = `${midIds.length} intermediate stop${midIds.length === 1 ? "" : "s"} ▴`;
        }
        for (const midId of midIds) {
          const m = document.createElement("span");
          m.textContent = `• ${cleanStopName(stationById[midId].name)}`;
          midList.appendChild(m);
        }
        toggle.addEventListener("click", () => {
          midList.hidden = !midList.hidden;
          toggle.textContent = `${midIds.length} intermediate stop${midIds.length === 1 ? "" : "s"} ${midList.hidden ? "▾" : "▴"}`;
        });
        track.append(toggle, midList);
      }

      const endRow = document.createElement("div");
      endRow.className = "leg-stop-row";
      const eb = document.createElement("strong");
      eb.textContent = alightSt.name;
      endRow.appendChild(eb);
      if (aSign && aSign !== alightSt.name) {
        const tag = document.createElement("span");
        tag.className = "sign-tag";
        tag.textContent = aSign;
        endRow.appendChild(tag);
      }
      track.appendChild(endRow);
      card.append(top, dir, track);
    }

    steps.appendChild(card);
  }
}

// ================= LINES & LAYERS PANEL =================
const MODE_META = [
  { key: "rail", label: "Rail & Metro" },
  { key: "intercity", label: "Dashound Intercity" },
  { key: "ferry", label: "Ferry" },
  { key: "bus", label: "Metrobus & Shuttles" },
];

function renderLinesPanel() {
  const wrap = document.getElementById("lines-groups");
  const countEl = document.getElementById("lines-visible-count");
  const activeCount = visibleLines().length;
  countEl.textContent = state.mapMode === "schematic"
    ? `${activeCount} in ${state.schematicNet === "city" ? "Vice City" : "Leonida"}`
    : `${activeCount} / ${DATA.lines.length} active`;
  railFilterDot.hidden = !(state.highlightLine || state.hiddenLines.size > 0 || Object.values(state.modes).some((v) => !v));

  if (state.highlightLine && lineById[state.highlightLine]) {
    const l = lineById[state.highlightLine];
    const stopCount = new Set(DATA.trips.filter((t) => t.line === l.id).flatMap((t) => t.stops)).size;
    focusBadge.textContent = l.short;
    focusBadge.style.background = l.color;
    focusBadge.style.color = badgeInk(l.color);
    const agencyPart = l.name.toLowerCase().includes(l.agency.toLowerCase()) ? "" : ` · ${l.agency}`;
    focusText.textContent = `${l.name}${agencyPart} · ${stopCount} stops`;
    focusPill.hidden = false;
  } else {
    focusPill.hidden = true;
  }

  wrap.replaceChildren();
  for (const { key, label } of MODE_META) {
    const modeLines = DATA.lines.filter((l) => l.mode === key);
    if (!modeLines.length) continue;

    const group = document.createElement("div");
    group.className = "layer-group";
    const head = document.createElement("div");
    head.className = "layer-group-head";
    const title = document.createElement("span");
    title.textContent = `${label} (${modeLines.length})`;
    head.appendChild(title);
    group.appendChild(head);

    for (const l of modeLines) {
      const stopCount = new Set(DATA.trips.filter((t) => t.line === l.id).flatMap((t) => t.stops)).size;
      const isSolo = state.highlightLine === l.id;
      const isHidden = !state.modes[l.mode] || state.hiddenLines.has(l.id);

      const row = document.createElement("div");
      row.className = `line-row${isSolo ? " active" : ""}${isHidden ? " dimmed" : ""}`;

      const mainBtn = document.createElement("button");
      mainBtn.type = "button";
      mainBtn.className = "line-row-main";

      const badge = document.createElement("span");
      badge.className = "tr-badge";
      badge.style.background = l.color;
      badge.style.color = badgeInk(l.color);
      badge.style.minWidth = "56px";
      badge.textContent = l.short;

      const info = document.createElement("span");
      info.className = "line-row-info";
      const nm = document.createElement("span");
      nm.className = "line-row-name";
      nm.textContent = l.name;
      const meta = document.createElement("span");
      meta.className = "line-row-meta";
      meta.textContent = `${stopCount} stops · $${l.fare}`;
      info.append(nm, meta);
      mainBtn.append(badge, info);
      mainBtn.addEventListener("click", () => selectLine(l.id));

      const onlyBtn = document.createElement("button");
      onlyBtn.type = "button";
      onlyBtn.className = "only-btn";
      onlyBtn.textContent = isSolo ? "Reset" : "Only";
      onlyBtn.addEventListener("click", () => selectLine(l.id));

      row.append(mainBtn, onlyBtn);
      group.appendChild(row);
    }
    wrap.appendChild(group);
  }
}

// ================= STOPS & FAVORITES DIRECTORY =================
function renderStopsDirectory() {
  const list = document.getElementById("stops-directory");
  const countEl = document.getElementById("stops-dir-count");
  const stLines = stationLinesMap(DATA.trips);

  let stops = DATA.stations;
  if (state.stopFilter === "hubs") stops = stops.filter((s) => s.hub);
  else if (state.stopFilter === "vc") stops = stops.filter((s) => s.zone === "vc");
  else if (state.stopFilter === "reg") stops = stops.filter((s) => s.zone !== "vc");
  else if (state.stopFilter === "fav") stops = stops.filter((s) => state.favorites.has(s.id));

  stops = [...stops].sort((a, b) => (b.hub - a.hub) || a.name.localeCompare(b.name));
  countEl.textContent = `${stops.length} shown`;
  list.replaceChildren();

  if (!stops.length) {
    const empty = document.createElement("div");
    empty.style.cssText = "padding:14px 4px;font-size:12.5px;color:var(--text-muted);";
    empty.textContent = state.stopFilter === "fav"
      ? "No favorite stops yet. Click any station on the map and tap the heart icon."
      : "No stops in this filter.";
    list.appendChild(empty);
    return;
  }

  for (const st of stops) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "station-item";

    const main = document.createElement("div");
    main.className = "station-item-main";
    const nm = document.createElement("span");
    nm.className = "station-item-name";
    nm.textContent = `${state.favorites.has(st.id) ? "★ " : ""}${cleanStopName(st.name)}`;
    const sub = document.createElement("span");
    sub.className = "station-item-sub";
    sub.textContent = st.area;
    main.append(nm, sub);

    const badges = document.createElement("span");
    badges.className = "sg-badges";
    for (const l of (stLines.get(st.id) || []).slice(0, 3)) {
      const b = document.createElement("span");
      b.className = "tr-badge";
      b.style.background = l.color;
      b.style.color = badgeInk(l.color);
      b.textContent = l.short;
      badges.appendChild(b);
    }
    btn.append(main, badges);
    btn.addEventListener("click", () => {
      flyToStation(st);
      if (mobileMQ.matches) setMobileDrawer(false);
    });
    list.appendChild(btn);
  }
}

function flyToStation(st, sign = null) {
  state.followVehicleId = null;
  if (state.mapMode === "schematic") {
    const stLinesAll = stationLinesMap(DATA.trips).get(st.id) || [];
    const onlyCity = stLinesAll.length > 0 && stLinesAll.every(isCityLine);
    const onlyReg = stLinesAll.length > 0 && stLinesAll.every((l) => !isCityLine(l));
    if (onlyCity && state.schematicNet !== "city") {
      state.schematicNet = "city";
      syncControls();
    } else if (onlyReg && state.schematicNet !== "region") {
      state.schematicNet = "region";
      syncControls();
    }
  }
  const [x, y] = coordOf(st);
  animateCameraTo(x, y, Math.max(state.zoom, st.zone === "vc" ? 2.8 : 2.0));
  openStationCard(st, sign);
}

// ================= CORE STATE ACTIONS =================
function selectLine(lineId) {
  state.followVehicleId = null;
  state.highlightLine = state.highlightLine === lineId ? null : lineId;
  if (state.highlightLine) {
    const l = lineById[state.highlightLine];
    if (l) {
      state.modes[l.mode] = true;
      state.hiddenLines.delete(l.id);
      if (state.mapMode === "schematic") {
        state.schematicNet = isCityLine(l) ? "city" : "region";
      }
    }
  }
  closeStationCard();
  if (state.selectedVehicleId && state.highlightLine && SCHEDULE.vehicleById[state.selectedVehicleId]?.line.id !== state.highlightLine) {
    closeVehicleCard();
  }
  syncControls();
  renderLinesPanel();
  if (state.highlightLine) fitLine(state.highlightLine, true);
  else if (state.route) fitRoute(true);
  else renderMap();
}

function recomputeAndRender(autoFit = false) {
  if (state.ridePreviewActive) stopRidePreview(true);
  state.followVehicleId = null;
  state.highlightLine = null;
  state.route = computeTransitRoute(DATA, state.from, state.to, {
    criteria: state.criteria,
    modes: state.modes,
  });

  // In Schematic mode, make sure the active route's network is visible (or seamlessly switch to 4K Topo Day for cross-network trips!)
  if (state.route && state.mapMode === "schematic") {
    const rideLegs = state.route.legs.filter((l) => l.type === "ride");
    const hasCity = rideLegs.some((l) => isCityLine(l.line));
    const hasRegion = rideLegs.some((l) => !isCityLine(l.line));
    if (hasCity && hasRegion) {
      state.mapMode = "topo-day";
      savePref("transitMapMode", "topo-day");
    } else if (hasCity) {
      state.schematicNet = "city";
    } else if (hasRegion) {
      state.schematicNet = "region";
    }
  }

  syncControls();
  renderRoutePanel();
  renderLinesPanel();
  if (state.route && autoFit) {
    if (mobileMQ.matches) setMobileDrawer(false);
    fitRoute(true);
  } else {
    renderMap();
  }
}

function syncScopeButtons() {
  document.querySelectorAll("[data-scope]").forEach((b) => {
    b.classList.toggle("active-scope", b.dataset.scope === state.scope);
  });
}

function syncControls() {
  const isSch = state.mapMode === "schematic";
  hudScopeGroup.hidden = isSch;
  hudSchGroup.hidden = !isSch;

  document.querySelectorAll("[data-map-mode]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.mapMode === state.mapMode));
  });
  document.querySelectorAll("[data-sch-net]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.schNet === state.schematicNet));
  });
  document.querySelectorAll("[data-tr-detail]").forEach((b) => {
    b.setAttribute("aria-pressed", String((b.dataset.trDetail === "1") === state.detail));
  });
  document.querySelectorAll("[data-tr-crit]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.trCrit === state.criteria));
  });
  document.querySelectorAll("[data-tr-mode]").forEach((chk) => {
    chk.checked = Boolean(state.modes[chk.dataset.trMode]);
  });
  document.querySelectorAll("[data-marker-size]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.markerSize === state.markerSize));
  });
  document.querySelectorAll("[data-sch-theme]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.schTheme === state.schematicTheme));
  });
  document.querySelectorAll("[data-stop-filter]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.stopFilter === state.stopFilter));
  });
  document.querySelectorAll("[data-sim-speed]").forEach((b) => {
    b.setAttribute("aria-pressed", String(Number(b.dataset.simSpeed) === state.simSpeed));
  });

  document.getElementById("opt-live").checked = state.showSimVehicles;
  document.getElementById("opt-stop-labels").checked = state.showStopLabels;
  document.getElementById("opt-region-labels").checked = state.showRegionLabels;
  document.getElementById("opt-line-badges").checked = state.showLineBadges;

  btnSimToggle.setAttribute("aria-pressed", String(state.simRunning));
  pillSimIcon.textContent = state.simRunning ? "⏸" : "▶";
  btnSimSpeed.textContent = `${state.simSpeed}×`;
  headSimDot.classList.toggle("paused", !state.simRunning);
  syncClockReadouts(true);

  document.getElementById("btn-labels-quick").setAttribute("aria-pressed", String(state.showStopLabels));

  const totalSignCount = DATA.signCount || DATA.signs.length;
  document.getElementById("tr-stats").textContent = state.detail
    ? `${activeLinesAll().length} lines · ${totalSignCount} signs`
    : `${activeLinesAll().length} lines · ${DATA.stations.length} areas`;

  const keySignItem = document.getElementById("key-sign-item");
  const keyUnassignedItem = document.getElementById("key-unassigned-item");
  const showSignKeys = state.detail && !isSch;
  if (keySignItem) keySignItem.hidden = !showSignKeys;
  if (keyUnassignedItem) keyUnassignedItem.hidden = !showSignKeys;

  syncFromInput();
  syncToInput();
  syncScopeButtons();
}

function switchTab(tabName) {
  state.tab = tabName;
  if (state.drawerCollapsed && !mobileMQ.matches) setDrawerCollapsed(false);
  document.querySelectorAll(".rail-btn[data-tab]").forEach((b) => {
    b.setAttribute("aria-selected", String(b.dataset.tab === tabName));
  });
  document.querySelectorAll(".tab-pane").forEach((pane) => {
    pane.hidden = pane.id !== `pane-${tabName}`;
  });
  if (tabName === "lines") renderLinesPanel();
  if (tabName === "stops") renderStopsDirectory();
}

function setDrawerCollapsed(collapsed) {
  state.drawerCollapsed = collapsed;
  appShell.classList.toggle("drawer-collapsed", collapsed);
  drawerHandle.setAttribute("aria-expanded", String(!collapsed));
  setTimeout(() => {
    syncViewBox();
    renderMap();
  }, 270);
}

function setMobileDrawer(open) {
  state.mobileDrawerOpen = open;
  appShell.classList.toggle("mobile-drawer-open", open);
  mobileScrim.hidden = !open;
  mobileCloseDrawer.hidden = !open;
}

// ================= WIRE UP ALL UI EVENTS =================
let activeTheme = readPref("theme", "") || CFG.defaultTheme || Object.keys(THEMES)[0];
if (!Object.hasOwn(THEMES, activeTheme)) activeTheme = Object.keys(THEMES)[0];
const applyTheme = (name) => {
  if (!Object.hasOwn(THEMES, name)) return;
  document.documentElement.style.setProperty("--accent", THEMES[name][0]);
  document.documentElement.style.setProperty("--accent-ink", THEMES[name][1]);
};
const syncThemes = () => {
  document.querySelectorAll(".mini-swatches .swatch").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.theme === activeTheme));
  });
};
document.querySelectorAll(".mini-swatches .swatch").forEach((btn) => {
  btn.addEventListener("click", () => {
    const name = btn.dataset.theme;
    if (!Object.hasOwn(THEMES, name)) return;
    activeTheme = name;
    applyTheme(name);
    savePref("theme", name);
    syncThemes();
  });
});
applyTheme(activeTheme);
syncThemes();

document.querySelectorAll(".rail-btn[data-tab]").forEach((b) => {
  b.addEventListener("click", () => switchTab(b.dataset.tab));
});
drawerHandle.addEventListener("click", () => setDrawerCollapsed(!state.drawerCollapsed));
mobileMenuBtn.addEventListener("click", () => setMobileDrawer(true));
mobileCloseDrawer.addEventListener("click", () => setMobileDrawer(false));
mobileScrim.addEventListener("click", () => setMobileDrawer(false));
mobileTripBar.addEventListener("click", () => {
  switchTab("planner");
  setMobileDrawer(true);
});

const presetWrap = document.getElementById("tr-presets");
for (const p of DATA.presets) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "preset-btn";
  const lbl = document.createElement("span");
  lbl.textContent = p.label;
  const arr = document.createElement("span");
  arr.className = "preset-arrow";
  arr.textContent = "↗";
  btn.append(lbl, arr);
  btn.addEventListener("click", () => {
    state.from = p.from;
    state.to = p.to;
    recomputeAndRender(true);
  });
  presetWrap.appendChild(btn);
}

// Map mode, scope & schematic network switches
document.querySelectorAll("[data-map-mode]").forEach((b) => {
  b.addEventListener("click", () => {
    const prevIsSch = state.mapMode === "schematic";
    state.mapMode = b.dataset.mapMode;
    savePref("transitMapMode", state.mapMode);
    if (state.mapMode === "schematic" && state.highlightLine) {
      state.schematicNet = isCityLine(lineById[state.highlightLine]) ? "city" : "region";
    }
    syncControls();
    renderLinesPanel();
    if (prevIsSch !== (state.mapMode === "schematic")) {
      if (state.highlightLine) fitLine(state.highlightLine, true);
      else if (state.route && state.mapMode !== "schematic") fitRoute(true);
      else fitFullMap(true);
    } else {
      renderMap();
    }
  });
});

document.querySelectorAll("[data-sch-net]").forEach((b) => {
  b.addEventListener("click", () => {
    state.schematicNet = b.dataset.schNet === "city" ? "city" : "region";
    state.highlightLine = null;
    closeStationCard();
    syncControls();
    renderLinesPanel();
    fitFullMap(true);
  });
});

document.getElementById("scope-full").addEventListener("click", () => { state.followVehicleId = null; fitFullMap(true); });
document.getElementById("scope-vc").addEventListener("click", () => { state.followVehicleId = null; focusViceCity(true); });
document.getElementById("scope-keys").addEventListener("click", () => { state.followVehicleId = null; focusKeys(true); });

btnSimToggle.addEventListener("click", () => {
  state.simRunning = !state.simRunning;
  if (state.simRunning && !state.showSimVehicles) {
    state.showSimVehicles = true;
    savePref("transitSim", "1");
  }
  syncControls();
  if (!popover.hidden && state.selectedStation) renderStationDepartures(state.selectedStation);
  if (!vehicleCard.hidden && state.selectedVehicleId) refreshVehicleCard();
  if (state.simRunning) {
    renderMap();
    startSimLoop();
  } else if (!state.ridePreviewActive) {
    stopSimLoop();
  }
});

const SIM_SPEEDS = [1, 10, 30];
function setSimSpeed(spd) {
  state.simSpeed = SIM_SPEEDS.includes(spd) ? spd : 10;
  savePref("transitSimSpeed", String(state.simSpeed));
  syncControls();
}

btnSimSpeed.addEventListener("click", () => {
  const next = SIM_SPEEDS[(SIM_SPEEDS.indexOf(state.simSpeed) + 1) % SIM_SPEEDS.length];
  setSimSpeed(next);
});
document.querySelectorAll("[data-sim-speed]").forEach((b) => {
  b.addEventListener("click", () => setSimSpeed(Number(b.dataset.simSpeed)));
});

if (btnSimRide) {
  btnSimRide.addEventListener("click", startRidePreview);
}

// Vehicle inspector card actions
document.getElementById("veh-close").addEventListener("click", () => {
  closeVehicleCard();
  renderMap();
});
document.getElementById("veh-follow").addEventListener("click", () => {
  if (!state.selectedVehicleId) return;
  if (state.followVehicleId === state.selectedVehicleId) {
    state.followVehicleId = null;
  } else {
    state.followVehicleId = state.selectedVehicleId;
    followRedrawAccum = 0;
    lastFollowPos = null;
    const entry = vehicleByEntryId.get(state.selectedVehicleId);
    if (entry?.lastPos) {
      const targetZoom = Math.max(state.zoom, isCityLine(entry.vehicle.line) ? 3.0 : 2.1);
      animateCameraTo(entry.lastPos.x, entry.lastPos.y, targetZoom, 280);
    }
  }
  refreshVehicleCard();
});
document.getElementById("veh-solo").addEventListener("click", () => {
  const veh = state.selectedVehicleId ? SCHEDULE.vehicleById[state.selectedVehicleId] : null;
  if (veh) selectLine(veh.line.id);
});

document.getElementById("btn-labels-quick").addEventListener("click", () => {
  state.showStopLabels = !state.showStopLabels;
  savePref("transitStopLabels", state.showStopLabels ? "1" : "0");
  syncControls();
  renderMap();
});

document.getElementById("focus-clear").addEventListener("click", () => selectLine(null));

// Planner controls
document.querySelectorAll("[data-tr-detail]").forEach((b) => {
  b.addEventListener("click", () => {
    const wasDetail = state.detail;
    state.detail = b.dataset.trDetail === "1";
    savePref("transitDetail", state.detail ? "1" : "0");
    if (!state.detail) {
      if (signById[state.from]) state.from = signById[state.from].parent;
      if (signById[state.to]) state.to = signById[state.to].parent;
    }
    recomputeAndRender(false);
    // When switching Signs (350) ON while zoomed out on Full Map, smoothly fly into Vice City so pins appear immediately!
    if (state.detail && !wasDetail && state.mapMode !== "schematic" && state.zoom < 2.2 && !state.route && !state.highlightLine) {
      focusViceCity(true);
    }
  });
});
document.querySelectorAll("[data-tr-crit]").forEach((b) => {
  b.addEventListener("click", () => {
    state.criteria = b.dataset.trCrit;
    recomputeAndRender(false);
  });
});
document.querySelectorAll("[data-tr-mode]").forEach((chk) => {
  chk.addEventListener("change", () => {
    state.modes[chk.dataset.trMode] = chk.checked;
    recomputeAndRender(false);
  });
});
document.getElementById("tr-swap").addEventListener("click", () => {
  [state.from, state.to] = [state.to, state.from];
  recomputeAndRender(true);
});
document.getElementById("tr-clear-route").addEventListener("click", () => {
  state.from = "";
  state.to = "";
  recomputeAndRender(false);
  fitFullMap(true);
});
document.getElementById("tr-fit-route").addEventListener("click", () => {
  if (mobileMQ.matches) setMobileDrawer(false);
  fitRoute(true);
});
document.getElementById("tr-share").addEventListener("click", async () => {
  const url = new URL(location.href);
  url.searchParams.set("from", state.from);
  url.searchParams.set("to", state.to);
  url.searchParams.set("mode", state.mapMode);
  url.searchParams.set("net", state.schematicNet);
  url.searchParams.set("detail", state.detail ? "1" : "0");
  url.searchParams.set("crit", state.criteria);
  history.replaceState(null, "", url.pathname + url.search);
  try {
    await navigator.clipboard.writeText(url.toString());
    toastEl.textContent = "Shareable route link copied";
  } catch {
    toastEl.textContent = "URL updated in address bar";
  }
  setTimeout(() => { toastEl.textContent = ""; }, 2400);
});

document.getElementById("lines-show-all").addEventListener("click", () => {
  state.highlightLine = null;
  state.hiddenLines.clear();
  for (const k of Object.keys(state.modes)) state.modes[k] = true;
  recomputeAndRender(false);
});
document.getElementById("lines-clear-hl").addEventListener("click", () => selectLine(null));

document.querySelectorAll("[data-stop-filter]").forEach((b) => {
  b.addEventListener("click", () => {
    state.stopFilter = b.dataset.stopFilter;
    syncControls();
    renderStopsDirectory();
  });
});

document.querySelectorAll("[data-marker-size]").forEach((b) => {
  b.addEventListener("click", () => {
    state.markerSize = b.dataset.markerSize;
    savePref("transitMarkerSize", state.markerSize);
    syncControls();
    renderMap();
  });
});
document.querySelectorAll("[data-sch-theme]").forEach((b) => {
  b.addEventListener("click", () => {
    state.schematicTheme = b.dataset.schTheme;
    savePref("transitSchTheme", state.schematicTheme);
    if (state.mapMode !== "schematic") {
      state.mapMode = "schematic";
      savePref("transitMapMode", "schematic");
    }
    syncControls();
    renderMap();
  });
});
document.getElementById("opt-live").addEventListener("change", (e) => {
  state.showSimVehicles = e.target.checked;
  state.simRunning = e.target.checked;
  savePref("transitSim", state.showSimVehicles ? "1" : "0");
  if (!state.showSimVehicles) closeVehicleCard();
  syncControls();
  renderMap();
  if (state.simRunning) startSimLoop();
  else if (!state.ridePreviewActive) stopSimLoop();
});
document.getElementById("opt-stop-labels").addEventListener("change", (e) => {
  state.showStopLabels = e.target.checked;
  savePref("transitStopLabels", state.showStopLabels ? "1" : "0");
  syncControls();
  renderMap();
});
document.getElementById("opt-region-labels").addEventListener("change", (e) => {
  state.showRegionLabels = e.target.checked;
  savePref("transitRegionLabels", state.showRegionLabels ? "1" : "0");
  syncControls();
  renderMap();
});
document.getElementById("opt-line-badges").addEventListener("change", (e) => {
  state.showLineBadges = e.target.checked;
  savePref("transitLineBadges", state.showLineBadges ? "1" : "0");
  syncControls();
  renderMap();
});

// Station card actions
document.getElementById("tr-pop-close").addEventListener("click", closeStationCard);
document.getElementById("tr-pop-fav").addEventListener("click", () => {
  if (!state.selectedStation) return;
  if (state.favorites.has(state.selectedStation)) state.favorites.delete(state.selectedStation);
  else state.favorites.add(state.selectedStation);
  saveFavorites(state.favorites);
  document.getElementById("tr-pop-fav").setAttribute("aria-pressed", String(state.favorites.has(state.selectedStation)));
  renderStopsDirectory();
  renderMap();
});
document.getElementById("tr-pop-copy").addEventListener("click", async () => {
  if (!state.selectedStation) return;
  const url = new URL(location.href);
  url.searchParams.set("stop", state.selectedStation);
  url.searchParams.set("mode", state.mapMode);
  try {
    await navigator.clipboard.writeText(url.toString());
  } catch {}
});
document.getElementById("tr-pop-from").addEventListener("click", () => {
  const target = state.selectedSign || state.selectedStation;
  if (!target) return;
  state.from = target;
  closeStationCard();
  switchTab("planner");
  recomputeAndRender(true);
});
document.getElementById("tr-pop-to").addEventListener("click", () => {
  const target = state.selectedSign || state.selectedStation;
  if (!target) return;
  state.to = target;
  closeStationCard();
  switchTab("planner");
  recomputeAndRender(true);
});

// Zoom buttons
document.getElementById("tr-zoom-in").addEventListener("click", () => setZoom(state.zoom * 1.32, WORLD_CX, WORLD_CY, true));
document.getElementById("tr-zoom-out").addEventListener("click", () => setZoom(state.zoom / 1.32, WORLD_CX, WORLD_CY, true));
document.getElementById("tr-zoom-reset").addEventListener("click", () => fitFullMap(true));

// Pan, Wheel Zoom & Pinch Zoom
let dragging = false;
let dragStart = null;
let pinch = null;

const getTouchPair = ([a, b]) => ({
  center: clientToSvg((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2),
  dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
});

vp.addEventListener("touchstart", (e) => {
  if (e.touches.length !== 2) return;
  cancelCameraAnim();
  dragging = false;
  vp.classList.remove("dragging");
  pinch = getTouchPair(e.touches);
  hideTooltip();
}, { passive: true });

vp.addEventListener("touchmove", (e) => {
  if (!pinch || e.touches.length !== 2) return;
  const pair = getTouchPair(e.touches);
  const scale = pair.dist / Math.max(1, pinch.dist);
  state.panX += pair.center.x - pinch.center.x;
  state.panY += pair.center.y - pinch.center.y;
  setZoom(state.zoom * scale, pair.center.x, pair.center.y, false);
  pinch = pair;
}, { passive: true });

for (const evName of ["touchend", "touchcancel"]) {
  vp.addEventListener(evName, () => {
    if (pinch) scheduleRedraw(60);
    pinch = null;
  });
}

vp.addEventListener("pointerdown", (e) => {
  if (e.target.closest(".tr-station") || e.target.closest(".tr-sign-pin") || e.target.closest(".tr-label-hit") || e.target.closest(".tr-vehicle")) return;
  cancelCameraAnim();
  dragging = true;
  vp.classList.add("dragging");
  const pt = clientToSvg(e.clientX, e.clientY);
  dragStart = { x: pt.x, y: pt.y, px: state.panX, py: state.panY, moved: false };
  vp.setPointerCapture(e.pointerId);
});

vp.addEventListener("pointermove", (e) => {
  if (!dragging || !dragStart) return;
  const pt = clientToSvg(e.clientX, e.clientY);
  const dx = pt.x - dragStart.x;
  const dy = pt.y - dragStart.y;
  if (Math.hypot(dx, dy) > 3) {
    dragStart.moved = true;
    if (state.followVehicleId) {
      state.followVehicleId = null;
      if (!vehicleCard.hidden) refreshVehicleCard();
    }
  }
  state.panX = dragStart.px + dx;
  state.panY = dragStart.py + dy;
  applyTransform();
});

vp.addEventListener("pointerup", (e) => {
  if (dragging) {
    if (dragStart?.moved) renderMap();
    dragging = false;
    vp.classList.remove("dragging");
    if (vp.hasPointerCapture(e.pointerId)) vp.releasePointerCapture(e.pointerId);
  }
});
vp.addEventListener("pointercancel", () => {
  dragging = false;
  vp.classList.remove("dragging");
});
vp.addEventListener("click", (e) => {
  if (!e.target.closest(".tr-station") && !e.target.closest(".tr-sign-pin") && !e.target.closest(".tr-label-hit") && !e.target.closest(".tr-line-group") && !e.target.closest(".tr-vehicle")) {
    closeStationCard();
    if (!vehicleCard.hidden) {
      closeVehicleCard();
      renderMap();
    }
  }
});
vp.addEventListener("wheel", (e) => {
  e.preventDefault();
  const pt = clientToSvg(e.clientX, e.clientY);
  setZoom(state.zoom * (e.deltaY < 0 ? 1.16 : 0.86), pt.x, pt.y, false);
}, { passive: false });

// Keyboard shortcuts
document.addEventListener("keydown", (ev) => {
  const inInput = Boolean(ev.target.closest("input, textarea"));
  if (ev.key === "Escape") {
    if (!popover.hidden) {
      const backToMap = popover.contains(document.activeElement) ? state.selectedStation : null;
      closeStationCard();
      if (backToMap) focusStation(backToMap);
    }
    else if (!vehicleCard.hidden) { closeVehicleCard(); renderMap(); }
    else if (state.ridePreviewActive) stopRidePreview();
    else if (state.highlightLine) selectLine(null);
    else if (state.mobileDrawerOpen) setMobileDrawer(false);
    return;
  }
  // Leave browser shortcuts such as Ctrl+0 / Ctrl++ (page zoom) or Ctrl+1 (tab) alone
  if (inInput || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.key === "/") {
    ev.preventDefault();
    if (state.drawerCollapsed && !mobileMQ.matches) setDrawerCollapsed(false);
    if (mobileMQ.matches) setMobileDrawer(true);
    document.getElementById("quick-search-input").focus();
  } else if (ev.key === "+" || ev.key === "=") {
    setZoom(state.zoom * 1.25, WORLD_CX, WORLD_CY, true);
  } else if (ev.key === "-") {
    setZoom(state.zoom / 1.25, WORLD_CX, WORLD_CY, true);
  } else if (ev.key === "0") {
    fitFullMap(true);
  } else if (ev.key === "1") {
    state.mapMode = "topo-day";
    savePref("transitMapMode", state.mapMode);
    syncControls();
    fitFullMap(true);
  } else if (ev.key === "2") {
    state.mapMode = "topo-night";
    savePref("transitMapMode", state.mapMode);
    syncControls();
    renderMap();
  } else if (ev.key === "3") {
    state.mapMode = "schematic";
    savePref("transitMapMode", state.mapMode);
    syncControls();
    fitFullMap(true);
  }
});

// Resize handling
new ResizeObserver(() => {
  syncViewBox();
  renderMap();
}).observe(vp);

// Initial boot
syncViewBox();
state.route = computeTransitRoute(DATA, state.from, state.to, { criteria: state.criteria, modes: state.modes });
syncControls();
renderRoutePanel();
renderLinesPanel();
renderStopsDirectory();

if (state.route) {
  fitRoute(false);
} else if (state.highlightLine) {
  fitLine(state.highlightLine, false);
} else if (state.selectedStation && stationById[state.selectedStation]) {
  const st = stationById[state.selectedStation];
  fitFullMap(false);
  openStationCard(st);
} else {
  fitFullMap(false);
}
}

bootTransitApp();
