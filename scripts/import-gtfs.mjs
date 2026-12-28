// Converts the GTA6transit.com GTFS feed into the compact runtime dataset src/transit-data.json.
// Usage:
//   node scripts/import-gtfs.mjs                    # fetches latest feed from https://gta6transit.com/gtfs/
//   node scripts/import-gtfs.mjs --dir <gtfs-dir>   # reads already downloaded GTFS *.txt files from disk

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT_FILE = join(ROOT, "src", "transit-data.json");
const BASE_URL = "https://gta6transit.com/gtfs/";
const GTFS_FILES = ["agency.txt", "feed_info.txt", "routes.txt", "stops.txt", "trips.txt", "stop_times.txt", "transfers.txt"];

function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  const headers = splitCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cols = splitCsvLine(lines[i]);
    const row = {};
    for (let j = 0; j < headers.length; j++) row[headers[j]] = cols[j] ?? "";
    rows.push(row);
  }
  return rows;
}

function splitCsvLine(line) {
  const out = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuote = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuote = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

async function loadFiles(localDir) {
  const map = {};
  for (const name of GTFS_FILES) {
    if (localDir) {
      map[name] = readFileSync(join(localDir, name), "utf8");
    } else {
      const res = await fetch(BASE_URL + name);
      if (!res.ok) throw new Error(`Failed to fetch ${BASE_URL}${name}: HTTP ${res.status}`);
      map[name] = await res.text();
    }
  }
  return map;
}

// Anchored geographic coordinates [x, y] on our 840x1060 State of Leonida map
// for all regional stations, local shuttles and Vice City rail hubs.
const GEO_ANCHORS = {
  // Northern & Regional Leonida
  s_wellspring: [404, 152],
  s_grayson: [308, 224],
  s_millport: [552, 232],
  s_millport_b: [528, 212],
  s_draper: [238, 304],
  s_pgell: [272, 392],
  s_ambrosia: [472, 364],
  s_cedar: [466, 336],
  s_waning: [586, 356],
  s_valentine: [598, 374],
  s_belville: [564, 418],
  s_capri: [276, 542],
  s_sweetbay: [290, 552],
  s_breakwater: [378, 678],
  s_bogwood: [320, 728],
  s_watson: [374, 808],
  // Hamlet & Leonida Keys
  s_hamlet: [464, 795],
  s_cicada: [474, 764],
  s_keylento1: [458, 892],
  s_keylento2: [420, 932],
  s_southwind: [262, 954],
  // Hamlet Shuttle stops (clustered around Hamlet)
  s_h_hcf: [426, 764],
  s_h_zeke: [452, 762],
  s_h_righto: [466, 774],
  s_h_cicgal: [468, 785],
  s_h_pawn: [454, 804],
  s_h_bigshots: [438, 802],
  s_h_grace: [426, 782],
  // Capri Trolley stops (clustered around Capri)
  s_c_chang: [270, 506],
  s_c_scun: [294, 506],
  s_c_police: [302, 520],
  s_c_velfort: [300, 534],
  s_c_mezza: [284, 538],
  s_c_topfun: [262, 536],
  s_c_sweetwb: [256, 520],
  // Vice City Rail & Metromover hubs aligned with Vice City bus areas
  s_vcc: [512, 608],
  s_avil: [484, 576],
  s_aterm: [490, 636],
  s_stad: [518, 534],
  s_xtown: [556, 536],
  s_arts: [566, 552],
  s_court: [570, 568],
  s_dtn: [578, 582],
  s_shore: [586, 594],
  s_civic: [572, 604],
  s_dtown: [566, 616],
  s_teqn: [560, 646],
  s_teq: [554, 672],
  s_pbay: [534, 696],
};

// Map Vice City GTFS lat/lon (c_* stops) cleanly onto the Vice City / Vice Beach footprint of our Leonida map.
const VC_LON_MIN = -80.718, VC_LON_MAX = -80.284;
const VC_LAT_MIN = 24.728, VC_LAT_MAX = 25.176;
function projectViceCityGeo(lat, lon) {
  const tx = (lon - VC_LON_MIN) / (VC_LON_MAX - VC_LON_MIN);
  const ty = 1 - (lat - VC_LAT_MIN) / (VC_LAT_MAX - VC_LAT_MIN);
  const x = Math.round(466 + tx * 218);
  const y = Math.round(474 + ty * 232);
  return [x, y];
}

// Major hubs always visible at 100% zoom so the overview stays crisp and readable.
const MAJOR_HUBS = new Set([
  "s_grayson", "s_millport", "s_draper", "s_pgell", "s_ambrosia", "s_waning",
  "s_capri", "s_breakwater", "s_hamlet", "s_keylento1", "s_southwind",
  "s_vcc", "s_aterm", "s_stad", "s_dtown", "s_pbay", "c_dalton", "c_northside", "c_gator"
]);

// Custom label offsets [dx, dy, anchor] for major hubs to avoid overlap at 100% zoom.
const LABEL_OFFSETS = {
  s_wellspring: [0, -13, "middle"],
  s_grayson: [-12, 4, "end"],
  s_millport: [12, 4, "start"],
  s_draper: [-12, 4, "end"],
  s_pgell: [-12, 4, "end"],
  s_ambrosia: [-12, 4, "end"],
  s_waning: [12, 4, "start"],
  s_belville: [12, 4, "start"],
  s_capri: [-12, 4, "end"],
  s_breakwater: [-12, 4, "end"],
  s_bogwood: [-12, 4, "end"],
  s_watson: [-12, 4, "end"],
  s_hamlet: [12, 4, "start"],
  s_keylento1: [12, 4, "start"],
  s_southwind: [0, 18, "middle"],
  s_vcc: [-12, -8, "end"],
  s_aterm: [-12, 12, "end"],
  s_stad: [-12, -6, "end"],
  s_dtown: [12, 4, "start"],
  s_pbay: [12, 10, "start"],
  c_dalton: [12, 6, "start"],
  c_northside: [14, 4, "start"],
  c_gator: [-12, 10, "end"],
};

// Geographic intermediate waypoints so regional lines skirt Lake Leonida & follow causeways/Keys.
const GEO_WAYPOINTS = {
  "s_ambrosia|s_millport": [[455, 310], [492, 266], [538, 258]],
  "s_cedar|s_millport_b": [[488, 272], [516, 236]],
  "s_ambrosia|s_grayson": [[426, 306], [358, 264]],
  "s_grayson|s_millport": [[395, 198], [486, 196]],
  "s_grayson|s_draper": [[272, 268]],
  "s_draper|s_pgell": [[268, 344]],
  "s_pgell|s_capri": [[260, 456], [268, 504]],
  "s_capri|s_breakwater": [[312, 608]],
  "s_hamlet|s_keylento1": [[482, 858]],
  "s_keylento2|s_southwind": [[358, 954], [312, 958]],
  "s_waning|s_vcc": [[584, 434], [552, 496], [528, 556]],
  "s_valentine|s_arts": [[590, 438], [578, 496]],
};

function modeFor(route) {
  const id = route.route_id;
  if (id === "FERRY") return "ferry";
  if (id === "STATE" || id === "KEYS") return "intercity";
  if (route.route_type === "1" || route.route_type === "2") return "rail";
  return "bus";
}

function fareFor(route) {
  const id = route.route_id;
  if (id === "FERRY") return 50;
  if (id === "AML") return 18;
  if (id === "STATE") return 15;
  if (id === "KEYS") return 12;
  if (id === "HAM" || id === "CAP") return 2;
  return 3;
}

function stepMinFor(route) {
  const id = route.route_id;
  if (id === "AML") return 6;
  if (id === "STATE" || id === "KEYS") return 5;
  if (id === "FERRY") return 4;
  if (id === "MA" || id === "CEN" || id === "MD") return 2;
  return 2;
}

// Keep dark route colors readable on our dark glass map.
const COLOR_TWEAKS = {
  "1024": "#94a3b8",
  "1029": "#6366f1",
  "AML": "#ef4444",
};

function mainAreaOf(stopName) {
  const m = /\(([^)]+)\)\s*$/.exec(stopName);
  return m ? m[1] : "";
}

async function run() {
  const dirIdx = process.argv.indexOf("--dir");
  const localDir = dirIdx >= 0 ? process.argv[dirIdx + 1] : null;
  const raw = await loadFiles(localDir);

  const feedInfo = parseCsv(raw["feed_info.txt"])[0] || {};
  const agencies = Object.fromEntries(parseCsv(raw["agency.txt"]).map((a) => [a.agency_id, a.agency_name]));
  const rawRoutes = parseCsv(raw["routes.txt"]);
  const rawStops = parseCsv(raw["stops.txt"]);
  const rawTrips = parseCsv(raw["trips.txt"]);
  const rawStopTimes = parseCsv(raw["stop_times.txt"]);
  const rawTransfers = parseCsv(raw["transfers.txt"]);

  const stopById = Object.fromEntries(rawStops.map((s) => [s.stop_id, s]));

  // Group stop_times by trip_id in stop_sequence order
  const timesByTrip = new Map();
  for (const row of rawStopTimes) {
    let list = timesByTrip.get(row.trip_id);
    if (!list) { list = []; timesByTrip.set(row.trip_id, list); }
    list.push({ seq: Number(row.stop_sequence), signId: row.stop_id });
  }
  for (const list of timesByTrip.values()) list.sort((a, b) => a.seq - b.seq);

  // Determine active stop areas (served by at least one trip, and reachable from s_vcc)
  const servedAreas = new Set();
  const adj = new Map();
  const addLink = (u, v) => {
    if (!u || !v || u === v) return;
    let s = adj.get(u);
    if (!s) { s = new Set(); adj.set(u, s); }
    s.add(v);
  };
  for (const list of timesByTrip.values()) {
    for (let i = 0; i < list.length; i++) {
      const areaA = stopById[list[i].signId]?.parent_station;
      if (areaA) servedAreas.add(areaA);
      if (i < list.length - 1) {
        const areaB = stopById[list[i + 1].signId]?.parent_station;
        addLink(areaA, areaB);
      }
    }
  }
  for (const t of rawTransfers) addLink(t.from_stop_id, t.to_stop_id);

  // Keep only areas in the main strongly connected component containing Vice City Central (s_vcc)
  const reach = (start, reverse) => {
    const g = new Map();
    for (const [u, vs] of adj) {
      for (const v of vs) {
        const a = reverse ? v : u, b = reverse ? u : v;
        let arr = g.get(a);
        if (!arr) { arr = []; g.set(a, arr); }
        arr.push(b);
      }
    }
    const seen = new Set([start]);
    const q = [start];
    while (q.length) {
      const cur = q.shift();
      for (const nxt of (g.get(cur) || [])) {
        if (!seen.has(nxt)) { seen.add(nxt); q.push(nxt); }
      }
    }
    return seen;
  };
  const fwd = reach("s_vcc", false);
  const bwd = reach("s_vcc", true);
  const validAreas = new Set([...servedAreas].filter((id) => fwd.has(id) && bwd.has(id)));

  // Normalize schematic GTFS lat/lon across valid areas into 840x1060
  const areaRows = rawStops.filter((s) => s.location_type === "1" && validAreas.has(s.stop_id));
  const lats = areaRows.map((s) => Number(s.stop_lat));
  const lons = areaRows.map((s) => Number(s.stop_lon));
  const minLat = Math.min(...lats), maxLat = Math.max(...lats);
  const minLon = Math.min(...lons), maxLon = Math.max(...lons);
  const projectSchematic = (lat, lon) => {
    const x = Math.round(78 + ((lon - minLon) / (maxLon - minLon)) * 684);
    const y = Math.round(74 + (1 - (lat - minLat) / (maxLat - minLat)) * 912);
    return [x, y];
  };

  // Build compact stations (Stop Areas) + signs (individual street signs)
  const signsByArea = new Map();
  const signs = [];
  for (const s of rawStops) {
    if (s.location_type !== "0" || !validAreas.has(s.parent_station)) continue;
    const item = { id: s.stop_id, name: s.stop_name, parent: s.parent_station };
    signs.push(item);
    let arr = signsByArea.get(s.parent_station);
    if (!arr) { arr = []; signsByArea.set(s.parent_station, arr); }
    arr.push(s.stop_id);
  }

  const stations = areaRows.map((s) => {
    const lat = Number(s.stop_lat);
    const lon = Number(s.stop_lon);
    const g = GEO_ANCHORS[s.stop_id] || projectViceCityGeo(lat, lon);
    const sc = projectSchematic(lat, lon);
    const areaHint = mainAreaOf(s.stop_name) || (s.stop_id.startsWith("c_") ? "Vice City · Vice-Dale" : "State of Leonida");
    const out = {
      id: s.stop_id,
      name: s.stop_name,
      area: areaHint,
      hub: MAJOR_HUBS.has(s.stop_id),
      zone: s.stop_id.startsWith("c_") || (g[0] >= 462 && g[0] <= 692 && g[1] >= 468 && g[1] <= 716) ? "vc" : "reg",
      g,
      s: sc,
    };
    if (LABEL_OFFSETS[s.stop_id]) out.lp = LABEL_OFFSETS[s.stop_id];
    return out;
  });

  const routeById = Object.fromEntries(rawRoutes.map((r) => [r.route_id, r]));
  const lines = rawRoutes.map((r) => ({
    id: r.route_id,
    short: r.route_short_name,
    name: r.route_long_name || r.route_short_name,
    agency: agencies[r.agency_id] || r.agency_id,
    mode: modeFor(r),
    color: COLOR_TWEAKS[r.route_id] || ("#" + r.route_color),
    fare: fareFor(r),
    stepMin: stepMinFor(r),
    dashed: r.route_id === "FERRY",
  }));

  const trips = [];
  for (const t of rawTrips) {
    const seq = (timesByTrip.get(t.trip_id) || [])
      .map((item) => {
        const sign = stopById[item.signId];
        if (!sign || !validAreas.has(sign.parent_station)) return null;
        return { area: sign.parent_station, sign: sign.stop_id };
      })
      .filter(Boolean);
    if (seq.length < 2) continue;
    trips.push({
      id: t.trip_id,
      line: t.route_id,
      headsign: t.trip_headsign || routeById[t.route_id]?.route_long_name || t.route_id,
      dir: Number(t.direction_id) || 0,
      stops: seq.map((x) => x.area),
      signs: seq.map((x) => x.sign),
    });
  }

  // Deduplicate transfers as directed pairs (GTFS already lists both directions)
  const transfers = [];
  const seenTr = new Set();
  for (const tr of rawTransfers) {
    if (!validAreas.has(tr.from_stop_id) || !validAreas.has(tr.to_stop_id)) continue;
    const key = `${tr.from_stop_id}|${tr.to_stop_id}`;
    if (seenTr.has(key)) continue;
    seenTr.add(key);
    transfers.push({
      from: tr.from_stop_id,
      to: tr.to_stop_id,
      min: Number(tr.min_transfer_time) ? Math.max(1, Math.round(Number(tr.min_transfer_time) / 60)) : 3,
    });
  }

  const out = {
    source: {
      name: feedInfo.feed_publisher_name || "GTA6transit.com",
      url: feedInfo.feed_publisher_url || "https://gta6transit.com",
      version: feedInfo.feed_version || "1.5",
    },
    stations,
    signs,
    lines,
    trips,
    transfers,
    geoWaypoints: GEO_WAYPOINTS,
    presets: [
      { label: "Port Gellhorn → Dalton Island", from: "s_pgell", to: "c_dalton" },
      { label: "Tequesta → Southwind (Keys)", from: "s_teq", to: "s_southwind" },
      { label: "VCIA → Washington Beach", from: "c_vcia", to: "c_northside" },
      { label: "Draper Island → Capri", from: "s_draper", to: "s_capri" },
      { label: "Grayson → Ambrosia", from: "s_grayson", to: "s_ambrosia" },
    ],
  };

  writeFileSync(OUT_FILE, JSON.stringify(out));
  console.log(`Wrote ${OUT_FILE}: ${stations.length} stop areas, ${signs.length} street signs, ${lines.length} lines, ${trips.length} directed trips, ${transfers.length} transfers.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
