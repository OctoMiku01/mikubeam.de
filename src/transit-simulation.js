// Deterministic GTFS timetable simulation engine for the Leonida Transit prototype.
// Computes physical vehicle cycles (pairing out-and-back shuttles so vehicles never teleport),
// per-stop dwell + smooth acceleration/braking profiles, live vehicle positions, and
// synchronized Station Departure Boards.

function cleanStopName(name) {
  return String(name || "").split(" (")[0].trim();
}

export function formatSimClock(simMin) {
  const totalMin = ((Math.floor(simMin) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(totalMin / 60)).padStart(2, "0");
  const mm = String(totalMin % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatEta(etaMin, boarding = false) {
  if (boarding || etaMin <= 0.12) return "Now";
  if (etaMin < 1) return "<1 min";
  return `${Math.round(etaMin)} min`;
}

// Smooth S-curve easing for realistic station departure acceleration & arrival braking
function easeInOutQuad(t) {
  const x = Math.max(0, Math.min(1, t));
  return x < 0.5 ? 2 * x * x : 1 - ((-2 * x + 2) ** 2) / 2;
}

// Determine realistic destination headsign for each hop along a trip.
// Detects out-and-back loops (e.g. N02, 1029, MD, KEYS, 1024) so outbound vehicles
// display the turnaround destination instead of the starting stop.
function computeHopHeadsigns(trip, line, stationById) {
  const stops = trip.stops;
  const hopCount = stops.length - 1;
  const isClosed = stops.length >= 2 && stops[0] === stops[stops.length - 1];

  if (!isClosed) {
    const dest = cleanStopName(stationById[stops[stops.length - 1]]?.name || trip.headsign);
    return Array(hopCount).fill(dest);
  }

  // Known special directional descriptions for true circular loops (concise for departure boards)
  if (trip.id === "AML_cw") return Array(hopCount).fill("CW · via Port Gellhorn");
  if (trip.id === "AML_ccw") return Array(hopCount).fill("CCW · via Waning Sands");
  if (trip.id === "STATE_clockwise") return Array(hopCount).fill("CW · via Vice City");
  if (trip.id === "STATE_counterclockwise") return Array(hopCount).fill("CCW · via Ambrosia");
  if (trip.id === "CEN_loop") return Array(hopCount).fill("Loop · via Civic Center");
  if (trip.id === "CEN_back") return Array(hopCount).fill("Loop · via Vice City Central");
  if (trip.id === "1618_loop_a") return Array(hopCount).fill("Ocean Beach & Decor Dist.");
  if (trip.id === "1618_loop_b") return Array(hopCount).fill("Downtown & Ocean Beach");
  if (trip.id === "HAM_loop") return Array(hopCount).fill("Hamlet Shuttle Loop");
  if (trip.id === "CAP_loop") return Array(hopCount).fill("Capri Trolley Loop");
  if (trip.id === "69_loop") return Array(hopCount).fill("Port Vice City Loop");

  // Special case: Mule City Line (MD) — Southbound to Peacock Bay, Northbound via Shoreline Park to Crosstown
  if (trip.id === "MD_loop") {
    const turnIdx = stops.indexOf("s_pbay");
    return Array.from({ length: hopCount }, (_, i) => {
      if (turnIdx > 0 && i < turnIdx) return "Peacock Bay";
      return "Crosstown (via Shoreline Park)";
    });
  }

  // Detect mirrored/out-and-back loop by checking whether stops repeat in reverse around a turnaround stop
  const firstSeen = new Map();
  let repeatCount = 0;
  for (let i = 1; i < stops.length - 1; i++) {
    if (firstSeen.has(stops[i])) repeatCount++;
    else firstSeen.set(stops[i], i);
  }

  if (repeatCount >= 2) {
    // Pick the turnaround stop farthest in index before repeats dominate (near half-cycle)
    const mid = Math.floor(hopCount / 2);
    let turnIdx = mid;
    // Refine to exact local turning apex if stops[mid - 1] === stops[mid + 1] or nearby
    for (let d = 0; d <= 3; d++) {
      for (const cand of [mid + d, mid - d]) {
        if (cand > 0 && cand < stops.length - 1 && stops[cand - 1] === stops[cand + 1]) {
          turnIdx = cand;
          d = 99;
          break;
        }
      }
    }
    const outDest = cleanStopName(stationById[stops[turnIdx]]?.name || trip.headsign);
    const inDest = cleanStopName(stationById[stops[0]]?.name || trip.headsign);
    return Array.from({ length: hopCount }, (_, i) => (i < turnIdx ? outDest : inDest));
  }

  const fallback = cleanStopName(stationById[stops[0]]?.name || trip.headsign);
  return Array(hopCount).fill(`${fallback} Loop`);
}

function defaultFleetSize(line, cycleMin) {
  if (line.id === "MD") return 3;
  if (line.id === "AML") return 2;
  if (line.id === "STATE") return 2;
  if (line.id === "KEYS") return 2;
  if (line.mode === "ferry") return 1;
  if (line.mode === "rail") return 1;
  if (cycleMin >= 40) return 3;
  if (cycleMin >= 22) return 2;
  return 1;
}

// Build deterministic physical vehicle cycles & vehicle roster from prepared GTFS data
export function buildSimulationSchedule(data) {
  const lineById = Object.assign(Object.create(null), Object.fromEntries(data.lines.map((l) => [l.id, l])));
  const stationById = Object.assign(Object.create(null), Object.fromEntries(data.stations.map((s) => [s.id, s])));

  // Group open trips (stops[0] !== stops[last]) by line so dir:0 + dir:1 pair into seamless back-and-forth shuttles
  const openByLine = new Map();
  const closedTrips = [];

  for (const trip of data.trips) {
    if (!trip.stops || trip.stops.length < 2) continue;
    const isClosed = trip.stops[0] === trip.stops[trip.stops.length - 1];
    if (isClosed) {
      closedTrips.push(trip);
    } else {
      let arr = openByLine.get(trip.line);
      if (!arr) {
        arr = [];
        openByLine.set(trip.line, arr);
      }
      arr.push(trip);
    }
  }

  const cycles = [];

  const appendTripSegments = (segs, trip, line) => {
    const headsigns = computeHopHeadsigns(trip, line, stationById);
    const stepMin = Math.max(1, Number(line.stepMin) || 2);
    const baseDwell = line.mode === "ferry"
      ? 0.9
      : line.mode === "rail"
        ? Math.min(0.75, stepMin * 0.22)
        : line.mode === "intercity"
          ? 0.85
          : Math.min(0.42, stepMin * 0.22);

    for (let i = 0; i < trip.stops.length - 1; i++) {
      const from = trip.stops[i];
      const to = trip.stops[i + 1];
      const sameStop = from === to;
      const durMin = sameStop ? 0.35 : stepMin;
      const dwellMin = sameStop ? durMin : Math.min(baseDwell, durMin * 0.35);
      const travelMin = Math.max(0, durMin - dwellMin);
      segs.push({
        tripId: trip.id,
        edgeIdx: i,
        from,
        to,
        boardSign: trip.signs?.[i] || null,
        alightSign: trip.signs?.[i + 1] || null,
        headsign: headsigns[i],
        dwellMin,
        travelMin,
        durMin,
        sameStop,
      });
    }
  };

  // 1. Closed loop trips -> one cycle each
  for (const trip of closedTrips) {
    const line = lineById[trip.line];
    if (!line) continue;
    const segments = [];
    appendTripSegments(segments, trip, line);
    cycles.push({ id: trip.id, line, tripIds: [trip.id], segments });
  }

  // 2. Paired open shuttle trips -> single seamless back-and-forth cycle (zero teleportation)
  for (const [lineId, pair] of openByLine.entries()) {
    const line = lineById[lineId];
    if (!line) continue;
    const ordered = [...pair].sort((a, b) => (a.dir ?? 0) - (b.dir ?? 0));
    const segments = [];
    for (const trip of ordered) {
      appendTripSegments(segments, trip, line);
    }
    cycles.push({
      id: `${lineId}_shuttle`,
      line,
      tripIds: ordered.map((t) => t.id),
      segments,
    });
  }

  // Compute cumulative start times, fleet vehicles, and per-station stop index for fast departure lookups
  const vehicles = [];
  const stationEvents = new Map();

  cycles.forEach((cycle, ci) => {
    let t = 0;
    for (let si = 0; si < cycle.segments.length; si++) {
      const seg = cycle.segments[si];
      seg.index = si;
      seg.startMin = t;
      seg.departMin = t + seg.dwellMin;
      seg.endMin = t + seg.durMin;
      t = seg.endMin;
    }
    cycle.cycleMin = Math.max(1, t);
    cycle.fleetCount = defaultFleetSize(cycle.line, cycle.cycleMin);
    cycle.headwayMin = cycle.cycleMin / cycle.fleetCount;
    // Deterministic staggered phase per cycle so vehicles aren't all clumped at minute 0
    const basePhase = ((ci * 3.17) % cycle.headwayMin);

    cycle.vehicles = [];
    for (let k = 0; k < cycle.fleetCount; k++) {
      const offsetMin = (basePhase + k * cycle.headwayMin) % cycle.cycleMin;
      const suffix = cycle.tripIds.length === 1 && cycle.id.endsWith("_ccw")
        ? `CCW-${k + 1}`
        : cycle.tripIds.length === 1 && cycle.id.endsWith("_cw")
          ? `CW-${k + 1}`
          : cycle.tripIds.length === 1 && cycle.id.endsWith("_back")
            ? `B-${k + 1}`
            : cycle.tripIds.length === 1 && cycle.id.endsWith("_b")
              ? `B-${k + 1}`
              : `${k + 1}`;
      const veh = {
        id: `${cycle.line.id}#${suffix}`,
        label: `${cycle.line.short} #${suffix}`,
        cycleId: cycle.id,
        cycle,
        line: cycle.line,
        offsetMin,
      };
      cycle.vehicles.push(veh);
      vehicles.push(veh);
    }

    // Index departure events per station
    for (const seg of cycle.segments) {
      if (seg.sameStop) continue;
      let list = stationEvents.get(seg.from);
      if (!list) {
        list = [];
        stationEvents.set(seg.from, list);
      }
      list.push({ cycle, seg });
    }
  });

  return {
    cycles,
    vehicles,
    vehicleById: Object.assign(Object.create(null), Object.fromEntries(vehicles.map((v) => [v.id, v]))),
    stationEvents,
    stationById,
    lineById,
  };
}

// Compute exact state of a single vehicle at simulation time `simMin` (in continuous minutes)
export function evaluateVehicle(vehicle, simMin) {
  const { cycle, offsetMin } = vehicle;
  const cycleMin = cycle.cycleMin;
  const localT = (((simMin + offsetMin) % cycleMin) + cycleMin) % cycleMin;

  // Binary search segment containing localT
  const segs = cycle.segments;
  let lo = 0;
  let hi = segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].endMin <= localT) lo = mid + 1;
    else hi = mid;
  }
  const seg = segs[lo];
  const inSegT = localT - seg.startMin;

  let status = "moving";
  let frac = 0;
  let remainingMin = 0;
  let departInMin = 0;

  if (seg.sameStop || inSegT < seg.dwellMin || seg.travelMin <= 0) {
    status = "boarding";
    frac = 0;
    departInMin = Math.max(0, seg.dwellMin - inSegT);
    remainingMin = Math.max(0, seg.durMin - inSegT);
  } else {
    status = "moving";
    const rawFrac = (inSegT - seg.dwellMin) / seg.travelMin;
    frac = easeInOutQuad(rawFrac);
    remainingMin = Math.max(0, seg.durMin - inSegT);
  }

  return {
    vehicle,
    cycle,
    line: vehicle.line,
    seg,
    segIndex: lo,
    status, // "boarding" | "moving"
    frac,   // 0..1 along seg's polyline
    departInMin,
    etaNextMin: remainingMin,
    currentStopId: seg.from,
    nextStopId: seg.to,
    headsign: seg.headsign,
  };
}

// Return upcoming stops for a specific vehicle starting from its current segment
export function getVehicleUpcomingStops(schedule, vehicleId, simMin, limit = 5) {
  const veh = schedule.vehicleById[vehicleId];
  if (!veh) return [];
  const st = evaluateVehicle(veh, simMin);
  const segs = veh.cycle.segments;
  const out = [];
  let accMin = 0;

  if (st.status === "boarding") {
    out.push({
      stopId: st.seg.from,
      name: cleanStopName(schedule.stationById[st.seg.from]?.name || st.seg.from),
      signId: st.seg.boardSign,
      etaMin: 0,
      timeStr: formatSimClock(simMin),
      boarding: true,
    });
    accMin = st.etaNextMin;
  } else {
    accMin = st.etaNextMin;
  }

  let idx = st.segIndex;
  let guard = 0;
  while (out.length < limit && guard < segs.length) {
    guard++;
    const seg = segs[idx];
    if (!seg.sameStop) {
      out.push({
        stopId: seg.to,
        name: cleanStopName(schedule.stationById[seg.to]?.name || seg.to),
        signId: seg.alightSign,
        etaMin: accMin,
        timeStr: formatSimClock(simMin + accMin),
        boarding: false,
      });
    }
    idx = (idx + 1) % segs.length;
    accMin += segs[idx].durMin;
  }
  return out;
}

// Compute live Station Departure Board for a given station at `simMin`
export function getStationDepartures(schedule, stationId, simMin, {
  allowedLineIds = null,
  limit = 6,
} = {}) {
  const events = schedule.stationEvents.get(stationId);
  if (!events || !events.length) return [];

  const rows = [];
  for (const { cycle, seg } of events) {
    if (allowedLineIds && !allowedLineIds.has(cycle.line.id)) continue;
    const cycleMin = cycle.cycleMin;

    for (const veh of cycle.vehicles) {
      const localT = (((simMin + veh.offsetMin) % cycleMin) + cycleMin) % cycleMin;

      // Is this vehicle currently dwelling/boarding right at this segment?
      const isBoarding = localT >= seg.startMin && localT < seg.departMin;
      let etaMin;
      if (isBoarding) {
        etaMin = 0;
      } else {
        // Time until next arrival/departure at seg.departMin
        let delta = seg.departMin - localT;
        if (delta < 0) delta += cycleMin;
        etaMin = delta;
      }

      rows.push({
        vehicleId: veh.id,
        vehicleLabel: veh.label,
        line: cycle.line,
        headsign: seg.headsign,
        nextStopId: seg.to,
        nextStopName: cleanStopName(schedule.stationById[seg.to]?.name || seg.to),
        signId: seg.boardSign,
        boarding: isBoarding,
        etaMin,
        depTimeStr: formatSimClock(simMin + etaMin),
      });
    }
  }

  rows.sort((a, b) => (a.etaMin - b.etaMin) || a.line.short.localeCompare(b.line.short));

  // Avoid duplicate identical line+headsign+eta collisions and cap to `limit`
  const unique = [];
  const seen = new Set();
  for (const r of rows) {
    const key = `${r.vehicleId}|${Math.round(r.etaMin * 2)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(r);
    if (unique.length >= limit) break;
  }
  return unique;
}

// Find next departure matching the first ride leg of a planned route
export function getNextRouteDeparture(schedule, route, simMin) {
  if (!route || !route.legs?.length) return null;
  const firstRide = route.legs.find((l) => l.type === "ride");
  if (!firstRide || firstRide.stops.length < 2) return null;

  const boardStop = firstRide.stops[0];
  const nextStop = firstRide.stops[1];
  const events = schedule.stationEvents.get(boardStop) || [];

  let best = null;
  for (const { cycle, seg } of events) {
    if (cycle.line.id !== firstRide.line.id) continue;
    if (seg.to !== nextStop) continue;
    const cycleMin = cycle.cycleMin;

    for (const veh of cycle.vehicles) {
      const localT = (((simMin + veh.offsetMin) % cycleMin) + cycleMin) % cycleMin;
      const isBoarding = localT >= seg.startMin && localT < seg.departMin;
      let etaMin = isBoarding ? 0 : seg.departMin - localT;
      if (etaMin < 0) etaMin += cycleMin;

      if (!best || etaMin < best.etaMin) {
        best = {
          vehicleId: veh.id,
          line: cycle.line,
          headsign: seg.headsign,
          boarding: isBoarding,
          etaMin,
          depTimeStr: formatSimClock(simMin + etaMin),
          arrTimeStr: formatSimClock(simMin + etaMin + route.totalMin),
        };
      }
    }
  }
  return best;
}
