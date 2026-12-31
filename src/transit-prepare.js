// Prepares the Leonida GTFS dataset with verified feed-1.5 route corrections,
// calibrated geographic coordinates (aligned with the 850x1100 gtadb.org CC BY 4.0 day map),
// road/rail-traced geographic paths, and dual color tokens (high-contrast dark vs official light paper).

import { averageBoardingWaits } from "./transit-simulation.js";

const PAPER_COLORS = {
  "1029": "#1b2a6b",
  "1024": "#1f1f1f",
  "AML": "#c0262d",
};

const DARK_COLORS = {
  "1029": "#6366f1",
  "1024": "#94a3b8",
  "AML": "#ef4444",
};

export function prepareTransitData(feed, geometry = {}) {
  const extraStations = [
    { id: "c_sw5_peacock", name: "SW 5th Ave (Peacock Bay)", s: [487, 711] },
    { id: "c_sw3_peacock", name: "SW 3rd Ave (Peacock Bay)", s: [493, 726] },
  ].map((st) => ({ ...st, area: "Peacock Bay", zone: "vc", hub: false }));

  const stations = [...feed.stations, ...extraStations].map((st) => ({
    ...st,
    g: geometry.positions?.[st.id] ?? st.g,
  }));

  const lines = feed.lines.map((l) => ({
    ...l,
    color: DARK_COLORS[l.id] || l.color,
    paperColor: PAPER_COLORS[l.id] || l.color,
  }));

  const signsById = new Map(feed.signs.map((s) => [s.id, { ...s }]));
  if (signsById.has("p_sw_3rd_ave_d")) signsById.get("p_sw_3rd_ave_d").parent = "c_sw3_peacock";
  if (signsById.has("p_sw_5th_ave_a")) signsById.get("p_sw_5th_ave_a").parent = "c_sw3_peacock";

  const trips = feed.trips.map((t) => {
    const stops = [...t.stops];
    const signs = [...t.signs];
    // Close the Central line loop in both directions (Manatees Stadium <-> Vice Civic Center <-> Vice City Central <-> Manatees Stadium)
    if (t.line === "CEN" && stops[0] !== stops[stops.length - 1]) {
      stops.push(stops[0]);
      signs.push(signs[0]);
    }
    for (let i = 0; i < signs.length; i++) {
      const id = signs[i];
      if (t.line === "N02" && id === "p_north_vice_ave_a") stops[i] = "c_wroy";
      if (t.line === "A55" && id === "p_catalan_blvd_g") stops[i] = "c_ne1st";
      if (t.line === "420" && id === "p_sw_5th_ave_b") stops[i] = "c_sw5_peacock";
      if (t.line === "420" && id === "p_sw_3rd_ave_d") stops[i] = "c_sw3_peacock";
      if (t.line === "420" && id === "p_south_vice_ave_i") stops[i] = "c_sw3st";

      const sign = signsById.get(id);
      if (sign && sign.parent !== stops[i]) {
        const scopedId = `${id}@${stops[i]}`;
        signs[i] = scopedId;
        signsById.set(scopedId, { ...sign, id: scopedId, parent: stops[i] });
      }
    }
    return { ...t, stops, signs };
  });

  const transfers = [
    ...(feed.transfers || []),
    { from: "c_sw3_peacock", to: "s_pbay", min: 3 },
    { from: "s_pbay", to: "c_sw3_peacock", min: 3 },
  ];

  // Average wait per trip from the simulated timetable, so the router knows how often a line runs
  const waits = averageBoardingWaits({ lines, stations, trips });

  return {
    ...feed,
    lines,
    stations,
    trips: trips.map((t) => ({ ...t, waitMin: waits[t.id] })),
    transfers,
    signs: [...signsById.values()],
    signCount: feed.signs.length,
    paths: geometry.paths || {},
    pins: geometry.pins || {},
  };
}

export { prepareTransitData as prepareTransit };
