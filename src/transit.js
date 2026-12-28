// Interactive GTA 6 (State of Leonida) transit map & route planner served at /transit.
// Backed by the imported GTA6transit.com GTFS dataset (src/transit-data.json):
// 132 stop areas, 350 individual street signs, 20 lines, 26 directed trips, 24 transfers.
// Runs 100% client-side after SSR HTML delivery: zero D1 reads, <1 ms Worker CPU, strict nonce CSP.

import transitData from "./transit-data.json";

export { transitData };

// Directed multi-criteria Dijkstra router over GTFS trips & transfers.
// Accepts either stop-area IDs (s_*, c_*) or individual sign IDs (p_*).
export function computeTransitRoute(data, fromId, toId, {
  criteria = "fastest",
  modes = { rail: true, ferry: true, intercity: true, bus: true },
} = {}) {
  const signById = Object.fromEntries(data.signs.map((s) => [s.id, s]));
  const stationById = Object.fromEntries(data.stations.map((s) => [s.id, s]));
  const lineById = Object.fromEntries(data.lines.map((l) => [l.id, l]));

  const fromArea = signById[fromId]?.parent ?? (stationById[fromId] ? fromId : null);
  const toArea = signById[toId]?.parent ?? (stationById[toId] ? toId : null);
  if (!fromArea || !toArea || fromArea === toArea) return null;

  const activeTrips = data.trips.filter((t) => {
    const line = lineById[t.line];
    return line && modes[line.mode];
  });

  // Directed graph on (stopArea | tripId) states + (stopArea | HUB) interchange hubs.
  // Because each GTFS loop trip closes back on its starting stop, walking stop[i] -> stop[i+1]
  // naturally handles true one-way loops and directional stops (e.g. AML_cw vs AML_ccw).
  const adj = new Map();
  const addEdge = (u, v, edge) => {
    let list = adj.get(u);
    if (!list) { list = []; adj.set(u, list); }
    list.push({ ...edge, targetKey: v });
  };

  for (const trip of activeTrips) {
    const line = lineById[trip.line];
    const stops = trip.stops;
    const signs = trip.signs;
    for (let i = 0; i < stops.length - 1; i++) {
      const a = stops[i];
      const b = stops[i + 1];
      if (!stationById[a] || !stationById[b]) continue;
      addEdge(`${a}|${trip.id}`, `${b}|${trip.id}`, {
        type: "ride",
        line,
        trip,
        from: a,
        to: b,
        fromSign: signs[i],
        toSign: signs[i + 1],
        min: line.stepMin,
        fare: 0,
      });
    }
    const seen = new Set();
    for (let i = 0; i < stops.length; i++) {
      const s = stops[i];
      if (seen.has(s) || !stationById[s]) continue;
      seen.add(s);
      const transferMin = line.mode === "ferry" ? 3 : 2;
      addEdge(`${s}|HUB`, `${s}|${trip.id}`, {
        type: "board",
        line,
        trip,
        from: s,
        to: s,
        sign: signs[i],
        min: transferMin,
        fare: line.fare,
      });
      addEdge(`${s}|${trip.id}`, `${s}|HUB`, {
        type: "alight",
        line,
        trip,
        from: s,
        to: s,
        sign: signs[i],
        min: 0,
        fare: 0,
      });
    }
  }

  for (const tr of data.transfers ?? []) {
    if (!stationById[tr.from] || !stationById[tr.to]) continue;
    addEdge(`${tr.from}|HUB`, `${tr.to}|HUB`, {
      type: "walk",
      from: tr.from,
      to: tr.to,
      min: tr.min || 3,
      fare: 0,
      label: "Walking transfer",
    });
  }

  const startKey = `${fromArea}|HUB`;
  const goalKey = `${toArea}|HUB`;
  const dist = new Map([[startKey, 0]]);
  const prev = new Map();
  const pq = [{ key: startKey, cost: 0 }];

  const edgeCost = (e) => {
    if (criteria === "fewest") return (e.type === "board" ? 1000 : 0) + (e.type === "walk" ? 120 : 0) + e.min;
    if (criteria === "cheapest") return e.fare * 100 + e.min + (e.type === "board" ? 5 : 0);
    return e.min + (e.type === "board" ? 2 : 0);
  };

  while (pq.length) {
    let bestIdx = 0;
    for (let i = 1; i < pq.length; i++) {
      if (pq[i].cost < pq[bestIdx].cost) bestIdx = i;
    }
    const cur = pq[bestIdx];
    pq[bestIdx] = pq[pq.length - 1];
    pq.pop();
    if (cur.cost > (dist.get(cur.key) ?? Infinity)) continue;
    if (cur.key === goalKey) break;
    const edges = adj.get(cur.key);
    if (!edges) continue;
    for (const e of edges) {
      const nc = cur.cost + edgeCost(e);
      if (nc < (dist.get(e.targetKey) ?? Infinity)) {
        dist.set(e.targetKey, nc);
        prev.set(e.targetKey, { fromKey: cur.key, edge: e });
        pq.push({ key: e.targetKey, cost: nc });
      }
    }
  }

  if (!prev.has(goalKey)) return null;
  const raw = [];
  let k = goalKey;
  while (k !== startKey) {
    const p = prev.get(k);
    raw.push(p.edge);
    k = p.fromKey;
  }
  raw.reverse();

  const legs = [];
  let curLeg = null;
  let totalMin = 0;
  let totalFare = 0;
  for (const e of raw) {
    if (e.type === "board") {
      totalFare += e.fare;
      totalMin += legs.length > 0 ? e.min : 0;
      curLeg = {
        type: "ride",
        line: e.line,
        tripId: e.trip.id,
        headsign: e.trip.headsign,
        stops: [e.from],
        boardSign: e.sign,
        alightSign: e.sign,
        min: 0,
        fare: e.fare,
      };
      legs.push(curLeg);
    } else if (e.type === "ride" && curLeg) {
      if (curLeg.stops.length === 1 && e.fromSign) curLeg.boardSign = e.fromSign;
      curLeg.stops.push(e.to);
      if (e.toSign) curLeg.alightSign = e.toSign;
      curLeg.min += e.min;
      totalMin += e.min;
    } else if (e.type === "alight") {
      curLeg = null;
    } else if (e.type === "walk") {
      curLeg = null;
      totalMin += e.min;
      legs.push({ type: "walk", from: e.from, to: e.to, stops: [e.from, e.to], min: e.min, fare: 0, label: e.label });
    }
  }

  const rideLegs = legs.filter((l) => l.type === "ride");
  return {
    fromArea,
    toArea,
    legs,
    totalMin,
    totalFare,
    transfers: Math.max(0, rideLegs.length - 1),
  };
}

const TRANSIT_STYLE = `
  main.wide { max-width: 1260px; align-items: stretch; }
  .tr-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 12px 18px; width: 100%; margin-top: 8px; }
  .tr-head h1 { margin: 4px 0 4px; text-align: left; }
  .tr-sub { margin: 0; font-size: .92rem; opacity: .76; text-align: left; }
  .tr-toggles { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .tr-seg {
    display: inline-flex; padding: 3px; border-radius: 12px; gap: 3px;
    background: var(--surface); border: 1px solid var(--border);
    -webkit-backdrop-filter: var(--blur); backdrop-filter: var(--blur);
    box-shadow: var(--shadow-card);
  }
  .tr-seg button {
    border: 0; background: transparent; color: var(--text); opacity: .78;
    font: inherit; font-size: .78rem; font-weight: 600; padding: 6px 11px;
    border-radius: 9px; cursor: pointer; transition: background .16s ease, color .16s ease, opacity .16s ease;
    white-space: nowrap;
  }
  .tr-seg button:hover { opacity: 1; background: rgba(255, 255, 255, .07); }
  .tr-seg button[aria-pressed="true"] {
    background: var(--accent); color: var(--accent-ink); opacity: 1;
    box-shadow: 0 2px 10px var(--glow-accent);
  }

  .tr-grid {
    display: grid; grid-template-columns: minmax(320px, 380px) minmax(0, 1fr);
    gap: 16px; width: 100%; margin-top: 16px; align-items: start;
  }
  .tr-side { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
  .tr-card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: var(--radius-lg); padding: 16px;
    -webkit-backdrop-filter: var(--blur); backdrop-filter: var(--blur);
    box-shadow: var(--shadow-card); text-align: left;
  }
  .tr-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  .tr-kicker { font-size: .72rem; font-weight: 800; letter-spacing: .1em; text-transform: uppercase; color: var(--accent); }
  .tr-meta { font-size: .75rem; opacity: .68; font-variant-numeric: tabular-nums; }

  .tr-field { position: relative; margin-bottom: 10px; }
  .tr-field label { display: block; font-size: .75rem; opacity: .74; margin-bottom: 5px; font-weight: 600; }
  .tr-input-wrap { position: relative; display: flex; align-items: center; }
  .tr-input {
    width: 100%; padding: 9px 32px 9px 12px; border-radius: 11px;
    border: 1px solid var(--border); background: rgba(5, 10, 20, .54);
    color: var(--text); font: inherit; font-size: .85rem;
    transition: border-color .15s ease, box-shadow .15s ease;
  }
  .tr-input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 2px var(--glow-accent); }
  .tr-input-clear {
    position: absolute; right: 6px; border: 0; background: transparent; color: var(--text);
    opacity: .55; cursor: pointer; font-size: .85rem; width: 24px; height: 24px; border-radius: 6px;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .tr-input-clear:hover { opacity: 1; background: rgba(255, 255, 255, .1); }
  .tr-suggest {
    position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 30;
    max-height: 260px; overflow-y: auto; border-radius: 12px; padding: 4px;
    background: rgba(9, 15, 27, .96); border: 1px solid var(--border-strong);
    box-shadow: 0 16px 38px rgba(0, 0, 0, .55);
    -webkit-backdrop-filter: blur(20px); backdrop-filter: blur(20px);
  }
  .tr-suggest[hidden] { display: none; }
  .tr-suggest button {
    width: 100%; border: 0; background: transparent; color: var(--text); text-align: left;
    padding: 8px 10px; border-radius: 8px; cursor: pointer; font: inherit;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .tr-suggest button:hover, .tr-suggest button.active { background: rgba(255, 255, 255, .1); }
  .tr-sg-main { display: flex; flex-direction: column; min-width: 0; }
  .tr-sg-name { font-size: .82rem; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tr-sg-area { font-size: .71rem; opacity: .66; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tr-sg-badges { display: flex; gap: 3px; flex-wrap: wrap; justify-content: flex-end; flex-shrink: 0; max-width: 112px; }

  .tr-row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: -2px 0 10px; }
  .tr-hint { font-size: .74rem; opacity: .66; }

  .tr-btn {
    border: 1px solid var(--border); background: rgba(255, 255, 255, .06); color: var(--text);
    font: inherit; font-size: .76rem; font-weight: 600; padding: 6px 10px; border-radius: 9px;
    cursor: pointer; transition: background .15s ease, border-color .15s ease, color .15s ease;
    display: inline-flex; align-items: center; gap: 5px;
  }
  .tr-btn:hover, .tr-btn:focus-visible { background: var(--surface-hover); border-color: var(--border-accent); }
  .tr-btn:disabled { opacity: .4; cursor: default; pointer-events: none; }
  .tr-btn[aria-pressed="true"], .tr-btn.accent {
    background: var(--accent); color: var(--accent-ink); border-color: var(--accent);
  }

  .tr-pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .tr-divider { border: 0; border-top: 1px solid var(--border); margin: 12px 0; }
  .tr-chk {
    display: inline-flex; align-items: center; gap: 5px; font-size: .75rem;
    padding: 5px 9px; border-radius: 9px; cursor: pointer; user-select: none;
    background: rgba(255, 255, 255, .05); border: 1px solid var(--border);
  }
  .tr-chk input { accent-color: var(--accent); margin: 0; }

  .tr-summary { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 12px; }
  .tr-stat {
    background: rgba(255, 255, 255, .05); border: 1px solid var(--border);
    border-radius: 12px; padding: 9px 6px; text-align: center;
  }
  .tr-stat-val { font-size: 1.05rem; font-weight: 800; font-variant-numeric: tabular-nums; }
  .tr-stat-val.accent { color: var(--accent); }
  .tr-stat-lbl { font-size: .71rem; opacity: .68; margin-top: 2px; }

  .tr-steps { display: flex; flex-direction: column; gap: 8px; max-height: 400px; overflow-y: auto; padding-right: 2px; }
  .tr-leg {
    background: rgba(255, 255, 255, .045); border: 1px solid var(--border);
    border-radius: 12px; padding: 10px 11px;
  }
  .tr-leg-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
  .tr-leg-title { display: flex; align-items: center; gap: 7px; min-width: 0; font-size: .8rem; font-weight: 600; }
  .tr-leg-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tr-leg-time { font-size: .74rem; opacity: .72; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .tr-leg-dir { font-size: .71rem; opacity: .65; margin-bottom: 6px; }
  .tr-leg-path { border-left: 2.5px solid var(--accent); padding-left: 10px; font-size: .78rem; display: flex; flex-direction: column; gap: 4px; }
  .tr-leg-mid { font-size: .72rem; opacity: .68; }
  .tr-sign-tag {
    display: inline-block; margin-left: 4px; padding: 1px 6px; border-radius: 5px;
    font-size: .69rem; font-weight: 600; background: rgba(255, 255, 255, .09);
    border: 1px solid rgba(255, 255, 255, .14); opacity: .9;
  }
  .tr-badge {
    display: inline-flex; align-items: center; justify-content: center;
    padding: 2px 7px; border-radius: 6px; font-size: .7rem; font-weight: 800;
    letter-spacing: .02em; line-height: 1.3; flex-shrink: 0;
  }

  .tr-map-card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: var(--radius-lg); overflow: hidden;
    -webkit-backdrop-filter: var(--blur); backdrop-filter: var(--blur);
    box-shadow: var(--shadow-card); min-width: 0;
  }
  .tr-map-bar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--border);
    background: rgba(6, 11, 22, .38);
  }
  .tr-map-badge {
    font-size: .75rem; font-weight: 700; padding: 4px 9px; border-radius: 8px;
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--accent); border: 1px solid var(--border-accent);
  }
  .tr-zoom-row { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
  .tr-zoom-btn { width: 28px; height: 28px; padding: 0; justify-content: center; font-size: .92rem; }
  .tr-zoom-val { font-size: .75rem; opacity: .74; min-width: 40px; text-align: center; font-variant-numeric: tabular-nums; }

  .tr-viewport {
    position: relative; width: 100%; height: 670px;
    background: #0c263b; cursor: grab; touch-action: none; user-select: none; overflow: hidden;
  }
  .tr-viewport.dragging { cursor: grabbing; }
  .tr-viewport svg { width: 100%; height: 100%; display: block; }

  .tr-station { cursor: pointer; }
  .tr-station:hover .tr-dot { transform: scale(1.32); }
  .tr-dot { transform-box: fill-box; transform-origin: center; transition: transform .14s ease; }

  @keyframes trFlow { to { stroke-dashoffset: -36; } }
  .tr-route-flow { stroke-dasharray: 10 8; animation: trFlow 1.1s linear infinite; }
  @keyframes trPulse { 0% { transform: scale(1); opacity: .88; } 100% { transform: scale(2.15); opacity: 0; } }
  .tr-pulse { transform-box: fill-box; transform-origin: center; animation: trPulse 1.7s ease-out infinite; }

  .tr-popover {
    position: absolute; left: 12px; bottom: 12px; z-index: 20; width: 296px; max-width: calc(100% - 24px);
    background: rgba(9, 15, 27, .93); border: 1px solid var(--border-strong);
    border-radius: 14px; padding: 12px; box-shadow: 0 14px 34px rgba(0, 0, 0, .52);
    -webkit-backdrop-filter: blur(20px); backdrop-filter: blur(20px);
    text-align: left;
  }
  .tr-popover[hidden] { display: none; }
  .tr-pop-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
  .tr-pop-name { font-size: .9rem; font-weight: 700; line-height: 1.25; }
  .tr-pop-area { font-size: .73rem; opacity: .7; margin-top: 2px; }
  .tr-pop-lines { display: flex; flex-wrap: wrap; gap: 4px; margin: 8px 0; }
  .tr-pop-signs { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0 10px; max-height: 82px; overflow-y: auto; }
  .tr-pop-signs-lbl { font-size: .7rem; opacity: .66; margin-top: 6px; }
  .tr-pop-actions { display: flex; gap: 6px; }
  .tr-pop-actions .tr-btn { flex: 1; justify-content: center; }

  .tr-legend {
    padding: 10px 14px 12px; border-top: 1px solid var(--border);
    background: rgba(6, 11, 22, .34); text-align: left;
  }
  .tr-legend-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; font-size: .74rem; opacity: .78; }
  .tr-legend-clear { border: 0; background: transparent; color: var(--accent); font: inherit; font-size: .74rem; cursor: pointer; text-decoration: underline; }
  .tr-legend-clear[hidden] { display: none; }
  .tr-legend-list { display: flex; flex-wrap: wrap; gap: 5px; }
  .tr-leg-chip {
    display: inline-flex; align-items: center; gap: 5px; padding: 4px 8px;
    border-radius: 8px; font: inherit; font-size: .74rem; font-weight: 600;
    cursor: pointer; border: 1px solid var(--border); background: rgba(255, 255, 255, .05);
    color: var(--text); transition: background .14s ease, border-color .14s ease;
  }
  .tr-leg-chip:hover { background: rgba(255, 255, 255, .12); }
  .tr-leg-chip-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }

  .tr-toast { font-size: .74rem; color: var(--accent); min-height: 1.1em; text-align: right; margin-top: 4px; }
  .tr-credit {
    width: 100%; text-align: center; font-size: .74rem; opacity: .66; margin-top: 14px;
  }
  .tr-credit a { color: var(--accent); text-decoration: none; }
  .tr-credit a:hover { text-decoration: underline; }

  @media (max-width: 960px) {
    .tr-grid { grid-template-columns: 1fr; }
    .tr-viewport { height: 520px; }
  }
  @media (max-width: 520px) {
    .tr-viewport { height: 430px; }
    .tr-seg button { padding: 6px 8px; font-size: .74rem; }
  }
`;

function buildClientScript(jsonForScript) {
  return `(() => {
    const DATA = ${jsonForScript(transitData)};
    const stationById = Object.fromEntries(DATA.stations.map((s) => [s.id, s]));
    const signById = Object.fromEntries(DATA.signs.map((s) => [s.id, s]));
    const lineById = Object.fromEntries(DATA.lines.map((l) => [l.id, l]));
    const signsByArea = new Map();
    for (const sg of DATA.signs) {
      let arr = signsByArea.get(sg.parent);
      if (!arr) { arr = []; signsByArea.set(sg.parent, arr); }
      arr.push(sg);
    }

    const SVG_NS = "http://www.w3.org/2000/svg";
    const LIGHT_BG = new Set(["#e3b505", "#4aa3df", "#39c919", "#f28c28", "#8fcf9a", "#e0a800", "#e58fb6", "#f08c1a", "#94a3b8", "#6aa82a"]);
    const badgeInk = (color) => (LIGHT_BG.has(color.toLowerCase()) ? "#08101c" : "#ffffff");

    const el = (tag, attrs = {}, text = null) => {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      if (text !== null) node.textContent = text;
      return node;
    };

    const params = new URLSearchParams(location.search);
    const readPref = (k, fallback) => { try { return localStorage.getItem(k) ?? fallback; } catch { return fallback; } };
    const savePref = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

    const validEndpoint = (id) => Boolean(stationById[id] || signById[id]);
    const areaOfEndpoint = (id) => signById[id]?.parent ?? (stationById[id] ? id : null);
    const labelOfEndpoint = (id) => signById[id]
      ? signById[id].name + " (" + (stationById[signById[id].parent]?.name || "") + ")"
      : (stationById[id]?.name || "");

    const initView = params.get("view") === "schematic" || params.get("view") === "geographic"
      ? params.get("view")
      : readPref("transitView", "geographic");
    const initDetail = params.has("detail")
      ? params.get("detail") === "1"
      : readPref("transitDetail", "0") === "1";
    const initCrit = ["fastest", "fewest", "cheapest"].includes(params.get("crit")) ? params.get("crit") : "fastest";

    const state = {
      view: initView === "schematic" ? "schematic" : "geographic",
      detail: initDetail,
      criteria: initCrit,
      modes: { rail: true, ferry: true, intercity: true, bus: true },
      from: validEndpoint(params.get("from")) ? params.get("from") : "",
      to: validEndpoint(params.get("to")) ? params.get("to") : "",
      highlightLine: null,
      selectedStation: null,
      zoom: 1,
      panX: 0,
      panY: 0,
      route: null,
    };

    const activeLines = () => DATA.lines.filter((l) => state.modes[l.mode]);
    const activeTrips = () => DATA.trips.filter((t) => state.modes[lineById[t.line]?.mode]);
    const coordOf = (st) => (state.view === "geographic" ? st.g : st.s);

    function stationLinesMap() {
      const map = new Map();
      for (const trip of activeTrips()) {
        const line = lineById[trip.line];
        for (const sid of new Set(trip.stops)) {
          let arr = map.get(sid);
          if (!arr) { arr = []; map.set(sid, arr); }
          if (!arr.includes(line)) arr.push(line);
        }
      }
      return map;
    }

    // Directed GTFS Dijkstra router (true one-way loops + transfers + exact street signs)
    function computeRoute(fromId, toId) {
      const fromArea = areaOfEndpoint(fromId);
      const toArea = areaOfEndpoint(toId);
      if (!fromArea || !toArea || fromArea === toArea) return null;

      const adj = new Map();
      const addEdge = (u, v, edge) => {
        let arr = adj.get(u);
        if (!arr) { arr = []; adj.set(u, arr); }
        arr.push({ ...edge, targetKey: v });
      };

      for (const trip of activeTrips()) {
        const line = lineById[trip.line];
        const stops = trip.stops;
        const signs = trip.signs;
        for (let i = 0; i < stops.length - 1; i++) {
          const a = stops[i], b = stops[i + 1];
          if (!stationById[a] || !stationById[b]) continue;
          addEdge(a + "|" + trip.id, b + "|" + trip.id, {
            type: "ride", line, trip, from: a, to: b, fromSign: signs[i], toSign: signs[i + 1], min: line.stepMin, fare: 0
          });
        }
        const seen = new Set();
        for (let i = 0; i < stops.length; i++) {
          const s = stops[i];
          if (seen.has(s) || !stationById[s]) continue;
          seen.add(s);
          const tMin = line.mode === "ferry" ? 3 : 2;
          addEdge(s + "|HUB", s + "|" + trip.id, { type: "board", line, trip, from: s, to: s, sign: signs[i], min: tMin, fare: line.fare });
          addEdge(s + "|" + trip.id, s + "|HUB", { type: "alight", line, trip, from: s, to: s, sign: signs[i], min: 0, fare: 0 });
        }
      }

      for (const tr of DATA.transfers) {
        if (!stationById[tr.from] || !stationById[tr.to]) continue;
        addEdge(tr.from + "|HUB", tr.to + "|HUB", { type: "walk", from: tr.from, to: tr.to, min: tr.min || 3, fare: 0, label: "Walking transfer" });
      }

      const startKey = fromArea + "|HUB", goalKey = toArea + "|HUB";
      const dist = new Map([[startKey, 0]]), prev = new Map();
      const pq = [{ key: startKey, cost: 0 }];

      const edgeCost = (e) => {
        if (state.criteria === "fewest") return (e.type === "board" ? 1000 : 0) + (e.type === "walk" ? 120 : 0) + e.min;
        if (state.criteria === "cheapest") return e.fare * 100 + e.min + (e.type === "board" ? 5 : 0);
        return e.min + (e.type === "board" ? 2 : 0);
      };

      while (pq.length) {
        let bi = 0;
        for (let i = 1; i < pq.length; i++) if (pq[i].cost < pq[bi].cost) bi = i;
        const cur = pq[bi];
        pq[bi] = pq[pq.length - 1];
        pq.pop();
        if (cur.cost > (dist.get(cur.key) ?? Infinity)) continue;
        if (cur.key === goalKey) break;
        const edges = adj.get(cur.key);
        if (!edges) continue;
        for (const e of edges) {
          const nc = cur.cost + edgeCost(e);
          if (nc < (dist.get(e.targetKey) ?? Infinity)) {
            dist.set(e.targetKey, nc);
            prev.set(e.targetKey, { fromKey: cur.key, edge: e });
            pq.push({ key: e.targetKey, cost: nc });
          }
        }
      }

      if (!prev.has(goalKey)) return null;
      const raw = [];
      let k = goalKey;
      while (k !== startKey) {
        const p = prev.get(k);
        raw.push(p.edge);
        k = p.fromKey;
      }
      raw.reverse();

      const legs = [];
      let curLeg = null, totalMin = 0, totalFare = 0;
      for (const e of raw) {
        if (e.type === "board") {
          totalFare += e.fare;
          totalMin += legs.length > 0 ? e.min : 0;
          curLeg = { type: "ride", line: e.line, tripId: e.trip.id, headsign: e.trip.headsign, stops: [e.from], boardSign: e.sign, alightSign: e.sign, min: 0, fare: e.fare };
          legs.push(curLeg);
        } else if (e.type === "ride" && curLeg) {
          if (curLeg.stops.length === 1 && e.fromSign) curLeg.boardSign = e.fromSign;
          curLeg.stops.push(e.to);
          if (e.toSign) curLeg.alightSign = e.toSign;
          curLeg.min += e.min;
          totalMin += e.min;
        } else if (e.type === "alight") {
          curLeg = null;
        } else if (e.type === "walk") {
          curLeg = null;
          totalMin += e.min;
          legs.push({ type: "walk", from: e.from, to: e.to, stops: [e.from, e.to], min: e.min, fare: 0, label: e.label });
        }
      }
      const rideLegs = legs.filter((l) => l.type === "ride");
      return { fromArea, toArea, legs, totalMin, totalFare, transfers: Math.max(0, rideLegs.length - 1) };
    }

    // Authentic Leonida coastline vector geometry (840x1060)
    const LEONIDA_SHELF = "M 410,32 C 525,30 620,105 668,215 C 718,328 746,458 742,575 C 736,695 668,785 572,895 C 495,978 408,1022 292,1024 C 192,1022 142,965 148,872 C 155,775 162,670 132,540 C 102,415 112,285 182,175 C 242,82 320,34 410,32 Z";
    const LEONIDA_MAINLAND =
      "M 378,128 C 405,120 432,126 458,144 C 485,160 515,156 544,185 C 570,214 584,254 596,294 " +
      "C 608,334 622,368 622,402 C 620,425 604,444 600,468 C 594,492 578,512 574,544 " +
      "C 572,572 586,596 588,616 C 584,634 574,648 564,668 C 556,686 558,704 544,716 " +
      "C 526,730 508,722 504,742 C 502,764 494,786 476,808 C 460,828 446,842 436,826 " +
      "C 424,808 424,784 404,782 C 384,780 368,798 352,792 C 334,785 332,756 320,736 " +
      "C 305,712 284,698 278,668 C 272,642 292,626 286,608 C 280,590 250,578 242,554 " +
      "C 234,530 248,512 256,496 C 244,478 232,456 238,434 C 246,412 266,400 264,378 " +
      "C 262,356 280,336 282,312 C 284,284 294,256 308,228 C 322,200 342,174 358,150 C 366,138 372,131 378,128 Z";

    const ISLANDS = [
      "M 442,96 C 468,90 492,98 498,116 C 492,130 460,130 440,120 Z",
      "M 504,118 C 524,116 544,132 542,150 C 528,154 508,142 504,118 Z",
      "M 342,126 C 364,104 388,92 406,102 C 392,120 368,136 342,126 Z",
      "M 262,216 C 278,210 288,226 278,248 C 266,256 254,240 262,216 Z",
      "M 244,254 C 258,252 264,266 254,278 C 242,276 238,262 244,254 Z",
      "M 204,296 C 228,284 256,288 264,310 C 260,328 228,332 204,318 Z",
      "M 156,374 C 170,380 174,424 166,464 C 154,468 148,430 156,374 Z",
      "M 178,512 C 194,522 204,562 214,598 C 202,608 184,580 178,512 Z",
      "M 594,234 C 608,242 616,274 612,302 C 600,298 594,264 594,234 Z",
      "M 638,448 C 662,462 686,498 692,554 C 694,594 686,626 678,632 C 668,622 664,584 662,538 C 660,496 644,474 638,448 Z",
      "M 608,434 C 626,428 642,442 638,464 C 624,472 604,460 608,434 Z",
      "M 616,574 C 630,572 644,580 644,594 C 632,600 616,594 616,574 Z",
      "M 648,610 C 664,606 676,618 672,634 C 658,638 646,628 648,610 Z",
      "M 594,650 C 620,642 646,656 644,680 C 626,694 598,684 594,650 Z",
      "M 562,692 C 584,688 602,702 596,722 C 578,726 560,714 562,692 Z",
      "M 526,758 C 546,756 558,778 544,804 C 528,822 508,820 512,796 Z",
      "M 476,844 C 498,836 516,848 504,874 C 488,898 462,906 456,888 Z",
      "M 412,912 C 436,902 456,912 446,932 C 426,948 398,948 396,930 Z",
      "M 342,944 C 368,940 388,950 382,964 C 362,970 338,964 342,944 Z",
      "M 232,922 C 266,904 304,918 308,948 C 304,974 268,988 236,978 C 216,966 214,938 232,922 Z"
    ];

    function renderBackdrop(layer) {
      layer.innerHTML = "";
      layer.appendChild(el("rect", { x: 0, y: 0, width: 840, height: 1060, fill: "url(#trOcean)" }));
      for (let x = 0; x <= 840; x += 60) layer.appendChild(el("line", { x1: x, y1: 0, x2: x, y2: 1060, stroke: "rgba(255,255,255,0.035)", "stroke-width": 1 }));
      for (let y = 0; y <= 1060; y += 60) layer.appendChild(el("line", { x1: 0, y1: y, x2: 840, y2: y, stroke: "rgba(255,255,255,0.035)", "stroke-width": 1 }));

      if (state.view === "geographic") {
        layer.appendChild(el("path", { d: LEONIDA_SHELF, fill: "#143f5c", opacity: 0.74 }));
        layer.appendChild(el("path", { d: LEONIDA_MAINLAND, fill: "#244647", stroke: "rgba(154,224,236,0.48)", "stroke-width": 1.8 }));
        layer.appendChild(el("path", { d: "M 326,238 C 345,186 385,154 446,162 C 504,170 538,204 522,256 C 504,292 438,312 372,302 C 330,294 316,268 326,238 Z", fill: "#2f5950", opacity: 0.78 }));
        layer.appendChild(el("path", { d: "M 358,232 C 374,198 412,182 452,190 C 488,198 496,230 476,258 C 454,276 392,280 364,262 Z", fill: "none", stroke: "rgba(255,255,255,0.12)", "stroke-width": 1.1, "stroke-dasharray": "3 3" }));
        layer.appendChild(el("path", { d: "M 498,494 L 586,466 L 594,548 L 582,632 L 550,708 L 492,704 L 464,648 L 462,566 Z", fill: "#35475c", opacity: 0.65 }));
        layer.appendChild(el("path", { d: "M 304,640 C 350,636 410,656 446,716 C 464,748 456,796 420,806 C 368,816 322,764 294,704 Z", fill: "#1d4447", opacity: 0.8 }));
        layer.appendChild(el("ellipse", { cx: 416, cy: 472, rx: 28, ry: 22, fill: "#165a7d", opacity: 0.55 }));
        layer.appendChild(el("ellipse", { cx: 392, cy: 494, rx: 14, ry: 12, fill: "#165a7d", opacity: 0.45 }));
        layer.appendChild(el("path", { d: "M 494,284 C 524,278 552,298 552,328 C 552,358 526,378 496,374 C 468,370 456,346 460,320 C 464,298 476,288 494,284 Z", fill: "#165a7d", stroke: "rgba(154,224,236,0.48)", "stroke-width": 1.6 }));
        layer.appendChild(el("path", { d: "M 426,574 L 494,574 L 504,644 L 478,668 L 424,624 Z", fill: "rgba(180,195,212,0.24)", stroke: "rgba(255,255,255,0.22)", "stroke-width": 1.1 }));
        layer.appendChild(el("line", { x1: 434, y1: 584, x2: 496, y2: 644, stroke: "rgba(255,255,255,0.44)", "stroke-width": 2.4 }));
        layer.appendChild(el("line", { x1: 432, y1: 598, x2: 486, y2: 650, stroke: "rgba(255,255,255,0.34)", "stroke-width": 1.8 }));
        layer.appendChild(el("line", { x1: 438, y1: 586, x2: 494, y2: 586, stroke: "rgba(255,255,255,0.36)", "stroke-width": 2 }));

        for (const d of ISLANDS) {
          layer.appendChild(el("path", { d, fill: "#244647", stroke: "rgba(154,224,236,0.46)", "stroke-width": 1.35 }));
        }
        layer.appendChild(el("line", { x1: 242, y1: 938, x2: 292, y2: 960, stroke: "rgba(255,255,255,0.36)", "stroke-width": 1.8 }));
        layer.appendChild(el("line", { x1: 256, y1: 968, x2: 282, y2: 928, stroke: "rgba(255,255,255,0.28)", "stroke-width": 1.5 }));
        for (const d of ["M 578,518 L 664,518", "M 580,584 L 668,586", "M 476,808 C 488,844 472,892 435,922 C 392,952 342,962 288,952"]) {
          layer.appendChild(el("path", { d, fill: "none", stroke: "rgba(255,255,255,0.14)", "stroke-width": 2.2 }));
        }
        const geoLabels = [
          ["HYDE ISLAND", 468, 88], ["LUMMOX COUNTY", 424, 214], ["KELLY COUNTY", 358, 386],
          ["LEONARD COUNTY", 548, 326], ["LAKE LEONIDA", 502, 336], ["CRUDE ISLANDS", 162, 488],
          ["GULF OF LEONIDA", 118, 560], ["TOLA BAY", 268, 636], ["GRASSRIVERS", 354, 712],
          ["MARIANA COUNTY", 322, 832], ["VICE BEACH", 726, 558], ["VCIA", 460, 616],
          ["GAMBIT BAY", 462, 858], ["MILE ZERO", 260, 906], ["LEONIDA STRAITS", 435, 1004]
        ];
        for (const [txt, x, y] of geoLabels) {
          layer.appendChild(el("text", { x, y, fill: "rgba(255,255,255,0.28)", "font-size": 12, "font-weight": 800, "letter-spacing": "0.1em", "text-anchor": "middle", "pointer-events": "none" }, txt));
        }
      } else {
        layer.appendChild(el("path", { d: "M 180,68 L 620,68 L 728,220 L 728,790 L 560,910 L 170,910 L 70,760 L 70,210 Z", fill: "#244647", opacity: 0.28, stroke: "rgba(154,224,236,0.36)", "stroke-width": 1.3 }));
        layer.appendChild(el("rect", { x: 350, y: 390, width: 438, height: 396, rx: 18, fill: "rgba(255,255,255,0.025)", stroke: "rgba(255,255,255,0.12)", "stroke-width": 1.2, "stroke-dasharray": "5 6" }));
        layer.appendChild(el("text", { x: 368, y: 412, fill: "rgba(255,255,255,0.34)", "font-size": 12, "font-weight": 700, "letter-spacing": "0.12em" }, "VICE CITY & VICE BEACH"));
        layer.appendChild(el("text", { x: 94, y: 94, fill: "rgba(255,255,255,0.3)", "font-size": 12, "font-weight": 700, "letter-spacing": "0.12em" }, "STATE OF LEONIDA — GTFS SCHEMATIC"));
        layer.appendChild(el("text", { x: 310, y: 948, fill: "rgba(255,255,255,0.3)", "font-size": 12, "font-weight": 700, "letter-spacing": "0.14em" }, "LEONIDA KEYS"));
      }
    }

    function geoMidPoints(a, b) {
      const wp = DATA.geoWaypoints || {};
      if (wp[a + "|" + b]) return wp[a + "|" + b];
      if (wp[b + "|" + a]) return [...wp[b + "|" + a]].reverse();
      return [];
    }

    function buildPathD(stopIds, offset = 0) {
      if (stopIds.length < 2) return "";
      const rawPts = [];
      for (let i = 0; i < stopIds.length; i++) {
        const st = stationById[stopIds[i]];
        if (!st) continue;
        const [x, y] = coordOf(st);
        rawPts.push([x + offset, y + offset * 0.5]);
        if (state.view === "geographic" && i < stopIds.length - 1) {
          for (const [wx, wy] of geoMidPoints(stopIds[i], stopIds[i + 1])) {
            rawPts.push([wx + offset, wy + offset * 0.5]);
          }
        }
      }
      if (rawPts.length < 2) return "";
      let d = "M " + rawPts[0][0] + " " + rawPts[0][1];
      for (let i = 1; i < rawPts.length; i++) {
        d += " L " + rawPts[i][0] + " " + rawPts[i][1];
      }
      return d;
    }

    const layerBackdrop = document.getElementById("tr-backdrop");
    const layerLines = document.getElementById("tr-lines");
    const layerRoute = document.getElementById("tr-route");
    const layerStations = document.getElementById("tr-stations");
    const layerLabels = document.getElementById("tr-labels");
    const mapWorld = document.getElementById("tr-world");
    const zoomReadout = document.getElementById("tr-zoom-val");

    function applyTransform() {
      mapWorld.setAttribute("transform", "translate(" + state.panX + ", " + state.panY + ") scale(" + state.zoom + ")");
      zoomReadout.textContent = Math.round(state.zoom * 100) + "%";
    }

    function renderMap() {
      renderBackdrop(layerBackdrop);
      layerLines.innerHTML = "";
      layerRoute.innerHTML = "";
      layerStations.innerHTML = "";
      layerLabels.innerHTML = "";

      const trips = activeTrips();
      const route = state.route;
      const hasRoute = !!route;
      const hl = state.highlightLine;
      const stLines = stationLinesMap();

      const fromArea = areaOfEndpoint(state.from);
      const toArea = areaOfEndpoint(state.to);
      const routeStations = new Set();
      if (route) route.legs.forEach((leg) => leg.stops.forEach((sid) => routeStations.add(sid)));

      // Draw buses underneath rail/intercity
      const sortedTrips = [...trips].sort((a, b) => (lineById[a.line].mode === "bus" ? 0 : 1) - (lineById[b.line].mode === "bus" ? 0 : 1));
      sortedTrips.forEach((trip, idx) => {
        const line = lineById[trip.line];
        const offset = line.mode === "bus" ? ((idx % 5) - 2) * 0.7 : (trip.dir ? 2.2 : -1.2);
        const d = buildPathD(trip.stops, offset);
        const isHl = hl === line.id;
        let opacity = line.mode === "bus" ? 0.45 : 0.85;
        if (hl) opacity = isHl ? 1 : 0.10;
        else if (hasRoute) opacity = line.mode === "bus" ? 0.12 : 0.25;

        const width = line.mode === "rail" ? 4.4 : line.mode === "intercity" ? 3.5 : line.mode === "ferry" ? 3.8 : 1.75;
        const attrs = {
          d, fill: "none", stroke: line.color,
          "stroke-width": isHl ? width + 2 : width,
          "stroke-linecap": "round", "stroke-linejoin": "round", opacity
        };
        if (line.dashed) attrs["stroke-dasharray"] = "7 5";
        if (isHl) attrs.filter = "url(#trGlow)";
        layerLines.appendChild(el("path", attrs));
      });

      if (route) {
        for (const leg of route.legs) {
          const d = buildPathD(leg.stops, 0);
          if (leg.type === "walk") {
            layerRoute.appendChild(el("path", { d, fill: "none", stroke: "#ffffff", "stroke-width": 4, "stroke-dasharray": "4 6", "stroke-linecap": "round", opacity: 0.92 }));
          } else {
            layerRoute.appendChild(el("path", { d, fill: "none", stroke: leg.line.color, "stroke-width": 9.5, "stroke-linecap": "round", "stroke-linejoin": "round", opacity: 0.36, filter: "url(#trGlow)" }));
            layerRoute.appendChild(el("path", { d, fill: "none", stroke: leg.line.color, "stroke-width": 5.4, "stroke-linecap": "round", "stroke-linejoin": "round" }));
            layerRoute.appendChild(el("path", { d, fill: "none", stroke: "#ffffff", "stroke-width": 2.2, "stroke-linecap": "round", "stroke-linejoin": "round", opacity: 0.9, class: "tr-route-flow" }));
          }
        }
      }

      const hlStops = hl ? new Set(trips.filter((t) => t.line === hl).flatMap((t) => t.stops)) : null;
      const hlShowAll = Boolean(hlStops && hlStops.size <= 9);

      for (const st of DATA.stations) {
        const [x, y] = coordOf(st);
        const linesHere = stLines.get(st.id) || [];
        const isStart = st.id === fromArea;
        const isEnd = st.id === toArea;
        const onRoute = routeStations.has(st.id);
        const isHlStation = hl && linesHere.some((l) => l.id === hl);
        const isDense = st.zone === "vc" || st.id.startsWith("s_h_") || st.id.startsWith("s_c_");

        let opacity = 1;
        if (hl && !isHlStation) opacity = 0.12;
        else if (hasRoute && !onRoute && !isStart && !isEnd) opacity = isDense && !st.hub ? 0.25 : 0.42;

        const g = el("g", { class: "tr-station", opacity });
        g.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openPopover(st, linesHere);
        });

        if (isStart || isEnd) {
          g.appendChild(el("circle", { cx: x, cy: y, r: 10, fill: "none", stroke: isStart ? "#4ade80" : "#fb7185", "stroke-width": 2.5, class: "tr-pulse" }));
        }
        g.appendChild(el("circle", { cx: x, cy: y, r: isDense && !st.hub ? 6 : 10, fill: "transparent" }));

        const r = (isStart || isEnd) ? 7 : (hl && isHlStation) ? (st.hub ? 5.6 : 4.2) : st.hub ? 5.2 : isDense ? 2.6 : 3.8;
        const fill = isStart ? "#4ade80" : isEnd ? "#fb7185" : st.hub || (hl && isHlStation) ? "#ffffff" : "#0b1322";
        const stroke = isStart ? "#052e16" : isEnd ? "#4c0519" : (hl && isHlStation ? lineById[hl].color : (linesHere[0]?.color || "#ffffff"));
        g.appendChild(el("circle", { cx: x, cy: y, r, fill, stroke, "stroke-width": st.hub || isStart || isEnd || (hl && isHlStation) ? 2.4 : 1.6, class: "tr-dot" }));
        layerStations.appendChild(g);

        // When a line is highlighted, hide all stop labels that do not belong to that line!
        const showLabel = hl
          ? (isHlStation && (hlShowAll || !isDense || st.hub || state.zoom >= 1.45))
          : (isStart || isEnd
            || (st.hub && (!isDense || state.zoom >= 1.0))
            || (onRoute && (!isDense || state.zoom >= 2.1))
            || (!isDense && state.zoom >= 1.4)
            || (isDense && state.zoom >= 2.65));

        if (showLabel) {
          const [dx, dy, anchor] = st.lp || [0, -9, "middle"];
          const labelOpacity = (hasRoute && !onRoute && !isStart && !isEnd) ? 0.48 : 0.96;
          const fontSize = Math.max(11, Math.round((isStart || isEnd || st.hub ? 13 : 11.5) / Math.min(state.zoom, 1.55)));
          const shortName = st.name.replace(/\s*\([^)]*\)\s*$/, "");
          layerLabels.appendChild(el("text", {
            x: x + dx, y: y + dy, "text-anchor": anchor, "font-size": fontSize,
            "font-weight": (isStart || isEnd || st.hub) ? 700 : 500,
            fill: "none", stroke: "rgba(6,11,22,0.94)", "stroke-width": 4, "stroke-linejoin": "round",
            opacity: labelOpacity, "pointer-events": "none"
          }, shortName));
          layerLabels.appendChild(el("text", {
            x: x + dx, y: y + dy, "text-anchor": anchor, "font-size": fontSize,
            "font-weight": (isStart || isEnd || st.hub) ? 700 : 500,
            fill: isStart ? "#86efac" : isEnd ? "#fda4af" : "#ffffff",
            opacity: labelOpacity, "pointer-events": "none"
          }, shortName));
        }
      }
      applyTransform();
    }

    // Camera helpers
    function setZoom(newZoom, cx = 420, cy = 530) {
      const clamped = Math.max(0.75, Math.min(5.5, newZoom));
      const factor = clamped / state.zoom;
      state.panX = cx - (cx - state.panX) * factor;
      state.panY = cy - (cy - state.panY) * factor;
      const oldZ = state.zoom;
      state.zoom = clamped;
      if ([1.4, 1.45, 2.1, 2.65].some((t) => (oldZ < t && clamped >= t) || (oldZ >= t && clamped < t))) renderMap();
      else applyTransform();
    }
    function focusArea(cx, cy, zoom) {
      state.zoom = zoom;
      state.panX = 420 - cx * zoom;
      state.panY = 530 - cy * zoom;
      renderMap();
    }
    const focusViceCity = () => focusArea(state.view === "geographic" ? 576 : 580, state.view === "geographic" ? 592 : 590, state.view === "geographic" ? 2.85 : 2.0);
    const focusKeys = () => focusArea(state.view === "geographic" ? 375 : 370, state.view === "geographic" ? 895 : 915, 2.1);
    const resetCamera = () => { state.zoom = 1; state.panX = 0; state.panY = 0; renderMap(); };
    function fitRoute() {
      if (!state.route) return resetCamera();
      const pts = state.route.legs.flatMap((l) => l.stops).map((id) => coordOf(stationById[id]));
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      const minX = Math.min(...xs) - 70, maxX = Math.max(...xs) + 70;
      const minY = Math.min(...ys) - 70, maxY = Math.max(...ys) + 70;
      const z = Math.max(0.95, Math.min(3.4, Math.min(840 / Math.max(150, maxX - minX), 1060 / Math.max(150, maxY - minY)) * 0.88));
      focusArea((minX + maxX) / 2, (minY + maxY) / 2, z);
    }

    // Searchable comboboxes (Complete: 132 stop areas; Max Detail: 132 areas + 350 individual street signs)
    function wireSearchBox(which) {
      const input = document.getElementById("tr-" + which + "-input");
      const list = document.getElementById("tr-" + which + "-list");
      const clearBtn = document.getElementById("tr-" + which + "-clear");
      let activeIdx = -1;

      const syncInputText = () => { input.value = labelOfEndpoint(state[which]); };

      const renderSuggestions = (query) => {
        const q = query.trim().toLowerCase();
        const stLines = stationLinesMap();
        const matches = [];

        const hlStops = hl ? new Set(trips.filter((t) => t.line === hl).flatMap((t) => t.stops)) : null;
      const hlShowAll = Boolean(hlStops && hlStops.size <= 9);

      for (const st of DATA.stations) {
          const ls = stLines.get(st.id) || [];
          const hit = !q || st.name.toLowerCase().includes(q) || st.area.toLowerCase().includes(q)
            || ls.some((l) => l.short.toLowerCase().includes(q) || l.name.toLowerCase().includes(q));
          if (hit) {
            const score = (st.hub ? 4 : 0) + (q && st.name.toLowerCase().startsWith(q) ? 5 : 0);
            matches.push({ id: st.id, title: st.name, sub: st.area, badges: ls, score });
          }
        }

        if (state.detail) {
          for (const sg of DATA.signs) {
            const parent = stationById[sg.parent];
            if (!parent) continue;
            const ls = stLines.get(sg.parent) || [];
            const hit = !q ? false : (sg.name.toLowerCase().includes(q) || parent.name.toLowerCase().includes(q));
            if (hit || (!q && matches.length < 30)) {
              const score = (q && sg.name.toLowerCase().startsWith(q) ? 6 : 1);
              matches.push({ id: sg.id, title: sg.name, sub: "Sign · " + parent.name, badges: ls, score });
            }
          }
        }

        matches.sort((a, b) => (b.score - a.score) || a.title.localeCompare(b.title));
        const items = matches.slice(0, 30);

        list.innerHTML = "";
        activeIdx = -1;
        if (!items.length) {
          const empty = document.createElement("div");
          empty.style.cssText = "padding:8px 10px;font-size:.78rem;opacity:.68;";
          empty.textContent = "No matching stop or sign found";
          list.appendChild(empty);
          list.hidden = false;
          return;
        }
        for (const item of items) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.dataset.id = item.id;
          const main = document.createElement("span");
          main.className = "tr-sg-main";
          const nm = document.createElement("span");
          nm.className = "tr-sg-name";
          nm.textContent = item.title;
          const ar = document.createElement("span");
          ar.className = "tr-sg-area";
          ar.textContent = item.sub;
          main.append(nm, ar);
          const badges = document.createElement("span");
          badges.className = "tr-sg-badges";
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
            syncInputText();
            list.hidden = true;
            recomputeAndRender();
          });
          list.appendChild(btn);
        }
        list.hidden = false;
      };

      input.addEventListener("focus", () => { input.select(); renderSuggestions(""); });
      input.addEventListener("input", () => renderSuggestions(input.value));
      input.addEventListener("blur", () => { setTimeout(() => { list.hidden = true; syncInputText(); }, 120); });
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
        } else if (ev.key === "Enter" && activeIdx >= 0) {
          ev.preventDefault();
          state[which] = btns[activeIdx].dataset.id;
          syncInputText();
          list.hidden = true;
          recomputeAndRender();
        } else if (ev.key === "Escape") {
          list.hidden = true;
          syncInputText();
        }
      });
      clearBtn.addEventListener("click", () => {
        state[which] = "";
        input.value = "";
        list.hidden = true;
        recomputeAndRender();
      });
      return syncInputText;
    }

    const syncFromInput = wireSearchBox("from");
    const syncToInput = wireSearchBox("to");

    // Route panel & legend
    function renderRoutePanel() {
      const summary = document.getElementById("tr-summary");
      const steps = document.getElementById("tr-steps");
      const r = state.route;
      summary.innerHTML = "";
      steps.innerHTML = "";

      const hasEndpoints = Boolean(state.from || state.to);
      document.getElementById("tr-clear-route").disabled = !hasEndpoints;
      document.getElementById("tr-fit-route").disabled = !r;
      document.getElementById("tr-share").disabled = !r;

      if (!r) {
        const msg = document.createElement("div");
        msg.style.cssText = "grid-column:1/-1;font-size:.8rem;opacity:.75;padding:6px 0;";
        if (!state.from && !state.to) {
          msg.textContent = "No route selected. Pick origin & destination, click stops on the map, or try a sample route.";
        } else if (!state.from || !state.to) {
          msg.textContent = state.from ? "Now select a destination to calculate a route." : "Now select an origin to calculate a route.";
        } else if (areaOfEndpoint(state.from) === areaOfEndpoint(state.to)) {
          msg.textContent = "Select two different stop areas to plan a route.";
        } else {
          msg.textContent = "No connection found with the active transit filters.";
        }
        summary.appendChild(msg);
        return;
      }

      for (const [val, lbl, isAccent] of [
        ["~" + r.totalMin + " min", "Est. time", true],
        [r.transfers + "×", "Transfers", false],
        ["$" + r.totalFare, "Est. fare", false]
      ]) {
        const box = document.createElement("div");
        box.className = "tr-stat";
        const v = document.createElement("div");
        v.className = "tr-stat-val" + (isAccent ? " accent" : "");
        v.textContent = val;
        const l = document.createElement("div");
        l.className = "tr-stat-lbl";
        l.textContent = lbl;
        box.append(v, l);
        summary.appendChild(box);
      }

      for (const leg of r.legs) {
        const card = document.createElement("div");
        card.className = "tr-leg";
        if (leg.type === "walk") {
          const top = document.createElement("div");
          top.className = "tr-leg-top";
          const t = document.createElement("div");
          t.className = "tr-leg-title";
          t.textContent = "Walk · Transfer";
          const tm = document.createElement("span");
          tm.className = "tr-leg-time";
          tm.textContent = "~" + leg.min + " min";
          top.append(t, tm);
          const p = document.createElement("div");
          p.className = "tr-leg-mid";
          p.textContent = stationById[leg.from].name + " → " + stationById[leg.to].name;
          card.append(top, p);
        } else {
          const top = document.createElement("div");
          top.className = "tr-leg-top";
          const title = document.createElement("div");
          title.className = "tr-leg-title";
          const badge = document.createElement("span");
          badge.className = "tr-badge";
          badge.style.background = leg.line.color;
          badge.style.color = badgeInk(leg.line.color);
          badge.textContent = leg.line.short;
          const name = document.createElement("span");
          name.className = "tr-leg-name";
          name.textContent = leg.line.name;
          title.append(badge, name);
          const tm = document.createElement("span");
          tm.className = "tr-leg-time";
          tm.textContent = "~" + leg.min + " min · $" + leg.fare;
          top.append(title, tm);

          const dir = document.createElement("div");
          dir.className = "tr-leg-dir";
          dir.textContent = leg.line.agency + " · towards " + leg.headsign;

          const path = document.createElement("div");
          path.className = "tr-leg-path";
          path.style.borderColor = leg.line.color;

          const boardSt = stationById[leg.stops[0]];
          const alightSt = stationById[leg.stops[leg.stops.length - 1]];
          const bSign = signById[leg.boardSign]?.name;
          const aSign = signById[leg.alightSign]?.name;

          const startRow = document.createElement("div");
          const sBold = document.createElement("strong");
          sBold.textContent = boardSt.name;
          startRow.append(sBold);
          if (bSign && bSign !== boardSt.name) {
            const tag = document.createElement("span");
            tag.className = "tr-sign-tag";
            tag.textContent = "Sign: " + bSign;
            startRow.append(tag);
          }

          const midIds = leg.stops.slice(1, -1);
          const midNames = midIds.map((id) => stationById[id].name.replace(/\s*\([^)]*\)\s*$/, ""));
          const midRow = document.createElement("div");
          midRow.className = "tr-leg-mid";
          if (!midNames.length) {
            midRow.textContent = "Direct (1 stop)";
          } else if (midNames.length <= 5) {
            midRow.textContent = midNames.length + (midNames.length === 1 ? " stop: " : " stops: ") + midNames.join(" · ");
          } else {
            midRow.textContent = midNames.length + " stops: " + midNames.slice(0, 3).join(" · ") + " · … · " + midNames[midNames.length - 1];
            midRow.title = midNames.join(" → ");
          }

          const endRow = document.createElement("div");
          const eBold = document.createElement("strong");
          eBold.textContent = alightSt.name;
          endRow.append(eBold);
          if (aSign && aSign !== alightSt.name) {
            const tag = document.createElement("span");
            tag.className = "tr-sign-tag";
            tag.textContent = "Sign: " + aSign;
            endRow.append(tag);
          }

          path.append(startRow, midRow, endRow);
          card.append(top, dir, path);
        }
        steps.appendChild(card);
      }
    }

    function renderLegend() {
      const list = document.getElementById("tr-legend-list");
      const clearBtn = document.getElementById("tr-clear-hl");
      const titleEl = document.getElementById("tr-legend-title");
      clearBtn.hidden = !state.highlightLine;
      if (state.highlightLine && lineById[state.highlightLine]) {
        const hlLine = lineById[state.highlightLine];
        const stopsOnLine = new Set(activeTrips().filter((t) => t.line === hlLine.id).flatMap((t) => t.stops));
        titleEl.textContent = hlLine.short + " · " + hlLine.name + " (" + hlLine.agency + " · " + stopsOnLine.size + " stops)";
      } else {
        titleEl.textContent = "Lines (click to highlight)";
      }
      list.innerHTML = "";
      for (const l of activeLines()) {
        const active = state.highlightLine === l.id;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tr-leg-chip";
        btn.title = l.name + " (" + l.agency + ")";
        if (active) {
          btn.style.background = l.color;
          btn.style.color = badgeInk(l.color);
          btn.style.borderColor = l.color;
        }
        const dot = document.createElement("span");
        dot.className = "tr-leg-chip-dot";
        dot.style.background = active ? badgeInk(l.color) : l.color;
        const lbl = document.createElement("span");
        lbl.textContent = l.short;
        btn.append(dot, lbl);
        btn.addEventListener("click", () => {
          state.highlightLine = state.highlightLine === l.id ? null : l.id;
          renderLegend();
          renderMap();
        });
        list.appendChild(btn);
      }
    }

    const popover = document.getElementById("tr-popover");
    function openPopover(st, linesHere) {
      state.selectedStation = st.id;
      document.getElementById("tr-pop-name").textContent = st.name;
      document.getElementById("tr-pop-area").textContent = st.area;
      const linesWrap = document.getElementById("tr-pop-lines");
      linesWrap.innerHTML = "";
      for (const l of linesHere) {
        const b = document.createElement("span");
        b.className = "tr-badge";
        b.style.background = l.color;
        b.style.color = badgeInk(l.color);
        b.textContent = l.short;
        linesWrap.appendChild(b);
      }
      const signs = signsByArea.get(st.id) || [];
      const signsLbl = document.getElementById("tr-pop-signs-lbl");
      const signsWrap = document.getElementById("tr-pop-signs");
      signsWrap.innerHTML = "";
      if (signs.length) {
        signsLbl.hidden = false;
        signsLbl.textContent = "In-game signs (" + signs.length + "):";
        for (const sg of signs) {
          const tag = document.createElement("span");
          tag.className = "tr-sign-tag";
          tag.style.marginLeft = "0";
          tag.textContent = sg.name;
          signsWrap.appendChild(tag);
        }
      } else {
        signsLbl.hidden = true;
      }
      popover.hidden = false;
    }
    const closePopover = () => { popover.hidden = true; state.selectedStation = null; };

    function syncControls() {
      document.querySelectorAll("[data-tr-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.trView === state.view)));
      document.querySelectorAll("[data-tr-detail]").forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.trDetail === "1") === state.detail)));
      document.querySelectorAll("[data-tr-crit]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.trCrit === state.criteria)));
      document.getElementById("tr-map-badge").textContent = state.view === "geographic" ? "Geographic · State of Leonida" : "Schematic · GTFS Diagram";
      document.getElementById("tr-stats").textContent = state.detail
        ? (activeLines().length + " lines · " + DATA.signs.length + " signs")
        : (activeLines().length + " lines · " + DATA.stations.length + " areas");
      const ph = state.detail ? "Search stop area or exact sign (e.g. Atlantic Ave - A)…" : "Search stop area, district or line…";
      document.getElementById("tr-from-input").placeholder = ph;
      document.getElementById("tr-to-input").placeholder = ph;
      syncFromInput();
      syncToInput();
    }

    function recomputeAndRender() {
      state.route = computeRoute(state.from, state.to);
      syncControls();
      renderRoutePanel();
      renderLegend();
      renderMap();
    }

    const presetWrap = document.getElementById("tr-presets");
    for (const p of DATA.presets) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tr-btn";
      btn.textContent = p.label;
      btn.addEventListener("click", () => {
        state.from = p.from;
        state.to = p.to;
        recomputeAndRender();
        fitRoute();
      });
      presetWrap.appendChild(btn);
    }

    document.querySelectorAll("[data-tr-view]").forEach((b) => b.addEventListener("click", () => {
      state.view = b.dataset.trView;
      savePref("transitView", state.view);
      resetCamera();
      recomputeAndRender();
    }));
    document.querySelectorAll("[data-tr-detail]").forEach((b) => b.addEventListener("click", () => {
      state.detail = b.dataset.trDetail === "1";
      savePref("transitDetail", state.detail ? "1" : "0");
      if (!state.detail) {
        if (signById[state.from]) state.from = signById[state.from].parent;
        if (signById[state.to]) state.to = signById[state.to].parent;
      }
      recomputeAndRender();
      if (state.detail && state.zoom < 2.2) focusViceCity();
    }));
    document.querySelectorAll("[data-tr-crit]").forEach((b) => b.addEventListener("click", () => {
      state.criteria = b.dataset.trCrit;
      recomputeAndRender();
    }));
    document.querySelectorAll("[data-tr-mode]").forEach((chk) => chk.addEventListener("change", () => {
      state.modes[chk.dataset.trMode] = chk.checked;
      recomputeAndRender();
    }));
    document.getElementById("tr-swap").addEventListener("click", () => {
      [state.from, state.to] = [state.to, state.from];
      recomputeAndRender();
    });
    document.getElementById("tr-clear-route").addEventListener("click", () => {
      state.from = "";
      state.to = "";
      const url = new URL(location.href);
      url.searchParams.delete("from");
      url.searchParams.delete("to");
      history.replaceState(null, "", url.pathname + url.search);
      recomputeAndRender();
    });
    document.getElementById("tr-clear-hl").addEventListener("click", () => {
      state.highlightLine = null;
      renderLegend();
      renderMap();
    });
    document.getElementById("tr-pop-close").addEventListener("click", closePopover);
    document.getElementById("tr-pop-from").addEventListener("click", () => {
      if (!state.selectedStation) return;
      state.from = state.selectedStation;
      closePopover();
      recomputeAndRender();
    });
    document.getElementById("tr-pop-to").addEventListener("click", () => {
      if (!state.selectedStation) return;
      state.to = state.selectedStation;
      closePopover();
      recomputeAndRender();
    });

    document.getElementById("tr-zoom-in").addEventListener("click", () => setZoom(state.zoom * 1.28));
    document.getElementById("tr-zoom-out").addEventListener("click", () => setZoom(state.zoom / 1.28));
    document.getElementById("tr-zoom-vc").addEventListener("click", focusViceCity);
    document.getElementById("tr-zoom-keys").addEventListener("click", focusKeys);
    document.getElementById("tr-zoom-reset").addEventListener("click", resetCamera);
    document.getElementById("tr-fit-route").addEventListener("click", fitRoute);

    const toast = document.getElementById("tr-toast");
    document.getElementById("tr-share").addEventListener("click", async () => {
      const url = new URL(location.href);
      url.searchParams.set("from", state.from);
      url.searchParams.set("to", state.to);
      url.searchParams.set("view", state.view);
      url.searchParams.set("detail", state.detail ? "1" : "0");
      url.searchParams.set("crit", state.criteria);
      history.replaceState(null, "", url.pathname + url.search);
      try {
        await navigator.clipboard.writeText(url.toString());
        toast.textContent = "Route link copied";
      } catch {
        toast.textContent = "URL updated";
      }
      setTimeout(() => { toast.textContent = ""; }, 2200);
    });

    const vp = document.getElementById("tr-viewport");
    const svg = document.getElementById("tr-svg");
    let dragging = false, dragStart = null;
    vp.addEventListener("pointerdown", (e) => {
      if (e.target.closest("#tr-popover") || e.target.closest(".tr-station")) return;
      dragging = true;
      vp.classList.add("dragging");
      dragStart = { x: e.clientX, y: e.clientY, px: state.panX, py: state.panY };
      vp.setPointerCapture(e.pointerId);
    });
    vp.addEventListener("pointermove", (e) => {
      if (!dragging || !dragStart) return;
      const rect = svg.getBoundingClientRect();
      state.panX = dragStart.px + (e.clientX - dragStart.x) * (840 / rect.width);
      state.panY = dragStart.py + (e.clientY - dragStart.y) * (1060 / rect.height);
      applyTransform();
    });
    vp.addEventListener("pointerup", (e) => {
      dragging = false;
      vp.classList.remove("dragging");
      if (vp.hasPointerCapture(e.pointerId)) vp.releasePointerCapture(e.pointerId);
    });
    vp.addEventListener("click", (e) => {
      if (!e.target.closest(".tr-station") && !e.target.closest("#tr-popover")) closePopover();
    });
    vp.addEventListener("wheel", (e) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const sx = ((e.clientX - rect.left) / rect.width) * 840;
      const sy = ((e.clientY - rect.top) / rect.height) * 1060;
      setZoom(state.zoom * (e.deltaY < 0 ? 1.15 : 0.87), sx, sy);
    }, { passive: false });

    recomputeAndRender();
  })();`;
}

export function transitPage(c, { esc, renderIcon, renderFooter, jsonForScript }) {
  const name = c.meta?.title || c.name;
  const areaCount = transitData.stations.length;
  const signCount = transitData.signs.length;
  const src = transitData.source || { name: "GTA6transit.com", url: "https://gta6transit.com", version: "1.5" };
  return {
    path: "/transit",
    title: `GTA 6 Transit Map · ${name}`,
    description: `Interactive GTA VI State of Leonida public transit map & route planner — ${transitData.lines.length} lines, ${areaCount} stop areas and ${signCount} in-game signs.`,
    ogType: "website",
    wide: true,
    style: TRANSIT_STYLE,
    script: buildClientScript(jsonForScript),
    content: (anim) => `
    <a class="back" href="/"${anim()}>${renderIcon("arrow-left")}${esc(name)}</a>
    <div class="tr-head"${anim()}>
      <div>
        <h1>Leonida Transit Map</h1>
        <p class="tr-sub">GTA VI public transit across Leonida — ${transitData.lines.length} lines, ${areaCount} stop areas &amp; ${signCount} in-game street signs.</p>
      </div>
      <div class="tr-toggles">
        <div class="tr-seg" role="group" aria-label="Map style">
          <button type="button" data-tr-view="geographic" aria-pressed="true">Geographic</button>
          <button type="button" data-tr-view="schematic" aria-pressed="false">Schematic</button>
        </div>
        <div class="tr-seg" role="group" aria-label="Stop detail level">
          <button type="button" data-tr-detail="0" aria-pressed="true">Complete (${areaCount})</button>
          <button type="button" data-tr-detail="1" aria-pressed="false">Max Detail (${signCount} signs)</button>
        </div>
      </div>
    </div>

    <div class="tr-grid"${anim()}>
      <aside class="tr-side">
        <section class="tr-card" aria-label="Route planner">
          <div class="tr-card-head">
            <span class="tr-kicker">Route Planner</span>
            <span class="tr-meta" id="tr-stats">${transitData.lines.length} lines · ${areaCount} areas</span>
          </div>

          <div class="tr-field">
            <label for="tr-from-input">From</label>
            <div class="tr-input-wrap">
              <input id="tr-from-input" class="tr-input" type="text" autocomplete="off" placeholder="Search stop area, district or line…" />
              <button id="tr-from-clear" class="tr-input-clear" type="button" aria-label="Clear origin">✕</button>
            </div>
            <div id="tr-from-list" class="tr-suggest" role="listbox" hidden></div>
          </div>

          <div class="tr-row-between">
            <span class="tr-hint">Or click any stop on the map</span>
            <button id="tr-swap" type="button" class="tr-btn">⇅ Swap</button>
          </div>

          <div class="tr-field">
            <label for="tr-to-input">To</label>
            <div class="tr-input-wrap">
              <input id="tr-to-input" class="tr-input" type="text" autocomplete="off" placeholder="Search destination…" />
              <button id="tr-to-clear" class="tr-input-clear" type="button" aria-label="Clear destination">✕</button>
            </div>
            <div id="tr-to-list" class="tr-suggest" role="listbox" hidden></div>
          </div>

          <hr class="tr-divider" />

          <div class="tr-pills" role="group" aria-label="Routing priority">
            <button type="button" class="tr-btn" data-tr-crit="fastest" aria-pressed="true">Fastest</button>
            <button type="button" class="tr-btn" data-tr-crit="fewest" aria-pressed="false">Fewest transfers</button>
            <button type="button" class="tr-btn" data-tr-crit="cheapest" aria-pressed="false">Cheapest</button>
          </div>

          <div class="tr-pills" style="margin-top:8px;" role="group" aria-label="Transit modes">
            <label class="tr-chk"><input type="checkbox" data-tr-mode="rail" checked />Rail / Metro</label>
            <label class="tr-chk"><input type="checkbox" data-tr-mode="ferry" checked />Ferry</label>
            <label class="tr-chk"><input type="checkbox" data-tr-mode="intercity" checked />Dashound</label>
            <label class="tr-chk"><input type="checkbox" data-tr-mode="bus" checked />Metrobus</label>
          </div>

          <hr class="tr-divider" />

          <div class="tr-hint" style="margin-bottom:6px;">Sample routes:</div>
          <div id="tr-presets" class="tr-pills"></div>
        </section>

        <section class="tr-card" aria-label="Route result">
          <div class="tr-card-head">
            <span class="tr-kicker">Connection</span>
            <div class="tr-pills">
              <button id="tr-clear-route" type="button" class="tr-btn">Clear</button>
              <button id="tr-fit-route" type="button" class="tr-btn">Fit route</button>
              <button id="tr-share" type="button" class="tr-btn">Copy link</button>
            </div>
          </div>
          <div id="tr-summary" class="tr-summary"></div>
          <div id="tr-steps" class="tr-steps"></div>
          <div id="tr-toast" class="tr-toast" aria-live="polite"></div>
        </section>
      </aside>

      <section class="tr-map-card" aria-label="Interactive Leonida transit map">
        <div class="tr-map-bar">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span id="tr-map-badge" class="tr-map-badge">Geographic · State of Leonida</span>
            <span class="tr-hint">Drag · Scroll to zoom · Click a stop</span>
          </div>
          <div class="tr-zoom-row">
            <button id="tr-zoom-out" type="button" class="tr-btn tr-zoom-btn" aria-label="Zoom out">−</button>
            <span id="tr-zoom-val" class="tr-zoom-val">100%</span>
            <button id="tr-zoom-in" type="button" class="tr-btn tr-zoom-btn" aria-label="Zoom in">+</button>
            <button id="tr-zoom-vc" type="button" class="tr-btn">Vice City</button>
            <button id="tr-zoom-keys" type="button" class="tr-btn">Keys</button>
            <button id="tr-zoom-reset" type="button" class="tr-btn">Full Map</button>
          </div>
        </div>

        <div id="tr-viewport" class="tr-viewport">
          <svg id="tr-svg" viewBox="0 0 840 1060" preserveAspectRatio="xMidYMid meet" role="img" aria-label="GTA 6 Leonida Transit Network Map">
            <defs>
              <filter id="trGlow" x="-30%" y="-30%" width="160%" height="160%">
                <feGaussianBlur stdDeviation="3.5" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              <radialGradient id="trOcean" cx="50%" cy="48%" r="60%">
                <stop offset="0%" stop-color="rgba(34, 145, 184, 0.24)" />
                <stop offset="100%" stop-color="rgba(5, 14, 24, 0.28)" />
              </radialGradient>
            </defs>
            <g id="tr-world">
              <g id="tr-backdrop"></g>
              <g id="tr-lines"></g>
              <g id="tr-route"></g>
              <g id="tr-stations"></g>
              <g id="tr-labels"></g>
            </g>
          </svg>

          <div id="tr-popover" class="tr-popover" hidden>
            <div class="tr-pop-head">
              <div>
                <div id="tr-pop-name" class="tr-pop-name"></div>
                <div id="tr-pop-area" class="tr-pop-area"></div>
              </div>
              <button id="tr-pop-close" type="button" class="tr-btn" style="padding:3px 7px;" aria-label="Close stop info">✕</button>
            </div>
            <div id="tr-pop-lines" class="tr-pop-lines"></div>
            <div id="tr-pop-signs-lbl" class="tr-pop-signs-lbl" hidden></div>
            <div id="tr-pop-signs" class="tr-pop-signs"></div>
            <div class="tr-pop-actions">
              <button id="tr-pop-from" type="button" class="tr-btn accent">Set as origin</button>
              <button id="tr-pop-to" type="button" class="tr-btn">Set as destination</button>
            </div>
          </div>
        </div>

        <div class="tr-legend">
          <div class="tr-legend-head">
            <span id="tr-legend-title">Lines (click to highlight)</span>
            <button id="tr-clear-hl" type="button" class="tr-legend-clear" hidden>Clear highlight</button>
          </div>
          <div id="tr-legend-list" class="tr-legend-list"></div>
        </div>
      </section>
    </div>

    <p class="tr-credit"${anim()}>
      Network data: GTFS feed (${esc(src.version)}) by <a href="${esc(src.url)}" target="_blank" rel="noopener noreferrer">${esc(src.name)}</a> · Unofficial GTA VI fan map; travel times &amp; fares are estimates.
    </p>
    ${renderFooter(c, anim)}`,
  };
}
