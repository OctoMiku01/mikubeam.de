// Directed multi-criteria Dijkstra router over GTFS trips & transfers.
// Accepts either stop-area IDs (s_*, c_*) or individual street sign IDs (p_*).
// Uses per-position trip states so repeated visits inside one loop trip
// (e.g. MD_loop passing Civic Center & Downtown North twice) cannot shortcut.

const toDict = (entries) => Object.assign(Object.create(null), Object.fromEntries(entries));
const DEFAULT_GRAPH_CACHE = new WeakMap();

function buildGraph(data, modes, onlyLine) {
  const signById = toDict(data.signs.map((s) => [s.id, s]));
  const stationById = toDict(data.stations.map((s) => [s.id, s]));
  const lineById = toDict(data.lines.map((l) => [l.id, l]));

  const activeTrips = data.trips.filter((t) => {
    const line = lineById[t.line];
    if (!line || !modes[line.mode]) return false;
    if (onlyLine && line.id !== onlyLine) return false;
    return true;
  });

  const adj = new Map();
  const addEdge = (u, v, edge) => {
    let list = adj.get(u);
    if (!list) {
      list = [];
      adj.set(u, list);
    }
    list.push({ ...edge, targetKey: v });
  };

  for (const trip of activeTrips) {
    const line = lineById[trip.line];
    const stops = trip.stops;
    const signs = trip.signs;
    const isClosedLoop = stops.length > 2 && stops[0] === stops[stops.length - 1];
    const posKey = (i) => `${trip.id}|${isClosedLoop && i === stops.length - 1 ? 0 : i}`;

    for (let i = 0; i < stops.length - 1; i++) {
      const a = stops[i];
      const b = stops[i + 1];
      if (!stationById[a] || !stationById[b]) continue;
      addEdge(posKey(i), posKey(i + 1), {
        type: "ride",
        line,
        trip,
        from: a,
        to: b,
        edgeIndex: i,
        fromSign: signs[i],
        toSign: signs[i + 1],
        min: line.stepMin,
        fare: 0,
      });
    }

    for (let i = 0; i < stops.length; i++) {
      if (isClosedLoop && i === stops.length - 1) continue;
      const s = stops[i];
      if (!stationById[s]) continue;
      addEdge(`${s}|HUB`, posKey(i), {
        type: "board",
        line,
        trip,
        from: s,
        to: s,
        sign: signs[i],
        min: trip.waitMin,
        fare: line.fare,
      });
      addEdge(posKey(i), `${s}|HUB`, {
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

  return { signById, stationById, lineById, adj };
}

function heapPush(heap, item) {
  let i = heap.length;
  heap.push(item);
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heap[p].cost <= item.cost) break;
    heap[i] = heap[p];
    i = p;
  }
  heap[i] = item;
}

function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length) {
    let i = 0;
    const n = heap.length;
    while (true) {
      const l = (i << 1) + 1;
      const r = l + 1;
      let s = -1;
      let bestCost = last.cost;
      if (l < n && heap[l].cost < bestCost) {
        s = l;
        bestCost = heap[l].cost;
      }
      if (r < n && heap[r].cost < bestCost) s = r;
      if (s === -1) break;
      heap[i] = heap[s];
      i = s;
    }
    heap[i] = last;
  }
  return top;
}

export function computeTransitRoute(data, fromId, toId, {
  criteria = "fastest",
  modes = { rail: true, ferry: true, intercity: true, bus: true },
  onlyLine = null,
} = {}) {
  const isDefault = !onlyLine && modes.rail && modes.ferry && modes.intercity && modes.bus;
  let graph;
  if (isDefault) {
    graph = DEFAULT_GRAPH_CACHE.get(data);
    if (!graph) {
      graph = buildGraph(data, modes, null);
      DEFAULT_GRAPH_CACHE.set(data, graph);
    }
  } else {
    graph = buildGraph(data, modes, onlyLine);
  }
  const { signById, stationById, adj } = graph;

  const fromArea = signById[fromId]?.parent ?? (stationById[fromId] ? fromId : null);
  const toArea = signById[toId]?.parent ?? (stationById[toId] ? toId : null);
  if (!fromArea || !toArea || fromArea === toArea) return null;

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
    const cur = heapPop(pq);
    if (cur.cost > (dist.get(cur.key) ?? Infinity)) continue;
    if (cur.key === goalKey) break;
    const edges = adj.get(cur.key);
    if (!edges) continue;
    for (const e of edges) {
      const nc = cur.cost + edgeCost(e);
      if (nc < (dist.get(e.targetKey) ?? Infinity)) {
        dist.set(e.targetKey, nc);
        prev.set(e.targetKey, { fromKey: cur.key, edge: e });
        heapPush(pq, { key: e.targetKey, cost: nc });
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
  let transferWaitMin = 0;
  let totalFare = 0;
  for (const e of raw) {
    if (e.type === "board") {
      totalFare += e.fare;
      // The wait for the first vehicle counts when choosing the route, but not as travel time
      if (legs.some((l) => l.type === "ride")) {
        totalMin += e.min;
        transferWaitMin += e.min;
      }
      curLeg = {
        type: "ride",
        line: e.line,
        tripId: e.trip.id,
        headsign: e.trip.headsign,
        stops: [e.from],
        edgeIndexes: [],
        boardSign: e.sign,
        alightSign: e.sign,
        min: 0,
        fare: e.fare,
      };
      legs.push(curLeg);
    } else if (e.type === "ride" && curLeg) {
      if (curLeg.stops.length === 1 && e.fromSign) curLeg.boardSign = e.fromSign;
      curLeg.stops.push(e.to);
      curLeg.edgeIndexes.push(e.edgeIndex);
      if (e.toSign) curLeg.alightSign = e.toSign;
      curLeg.min += e.min;
      totalMin += e.min;
    } else if (e.type === "alight") {
      curLeg = null;
    } else if (e.type === "walk") {
      curLeg = null;
      totalMin += e.min;
      legs.push({
        type: "walk",
        from: e.from,
        to: e.to,
        stops: [e.from, e.to],
        min: e.min,
        fare: 0,
        label: e.label,
      });
    }
  }

  const rideLegs = legs.filter((l) => l.type === "ride");
  return {
    fromArea,
    toArea,
    legs,
    totalMin,
    transferWaitMin,
    totalFare,
    transfers: Math.max(0, rideLegs.length - 1),
  };
}
