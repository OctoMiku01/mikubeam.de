// High-detail Leonida Full Map (gtadb.org CC BY 4.0 + gta6map.io cartographic typography)
// & 100% authentic gta6transit.com octilinear schematic diagrams (Leonida Regional + Vice City).

const SVG_NS = "http://www.w3.org/2000/svg";

export function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = text;
  return node;
}

export function isSchematicMode(mapStyle) {
  return mapStyle === "schematic-light" || mapStyle === "schematic-dark";
}

export function isLightCanvas(mapStyle) {
  return mapStyle === "schematic-light";
}

export function isCityLine(line) {
  return line.mode === "ferry" || (line.mode === "bus" && line.id !== "CAP" && line.id !== "HAM");
}

// ============================================================================
// SCHEMATIC · LEONIDA REGIONAL (Exact gta6transit.com/map/ 1416x1834 × 0.6 -> 850x1100)
// ============================================================================
export const REGIONAL_COORDS = {
  // Mule City Line (MD) — vertical east trunk + 45° NE Shoreline spur + 45° NW Courthouse bypass
  s_xtown: [645.6, 380.4],
  s_arts: [645.6, 447.6],
  s_court: [645.6, 523.2],
  s_civic: [645.6, 632.4],
  s_dtown: [645.6, 691.2],
  s_teqn: [645.6, 741.6],
  s_teq: [645.6, 792.0],
  s_pbay: [595.2, 842.4],
  s_dtn: [696.0, 582.0],
  s_shore: [696.0, 640.8],

  // Central Line (CEN) & Mule Airport Line (MA)
  s_stad: [460.8, 388.8],
  s_vcc: [460.8, 632.4],
  s_avil: [376.8, 548.4],
  s_aterm: [402.0, 691.2],

  // Amloco Railway (AML)
  s_breakwater: [242.4, 750.0],
  s_capri: [108.0, 523.2],
  s_pgell: [141.6, 288.0],
  s_draper: [124.8, 220.8],
  s_grayson: [259.2, 86.4],
  s_ambrosia: [477.6, 204.0],
  s_waning: [679.2, 204.0],
  s_millport: [595.2, 86.4],

  // State Loop (STATE) & Keys Loop (KEYS)
  s_wellspring: [360.0, 36.0],
  s_millport_b: [544.8, 36.0],
  s_cedar: [410.4, 170.4],
  s_belville: [511.2, 271.2],
  s_valentine: [729.6, 220.8],
  s_sweetbay: [158.4, 531.6],
  s_bogwood: [175.2, 850.8],
  s_watson: [225.6, 901.2],
  s_hamlet: [412.8, 901.2],
  s_cicada: [412.8, 802.8],
  s_keylento1: [486.0, 1010.4],
  s_keylento2: [418.8, 1052.4],
  s_southwind: [200.4, 1002.0],

  // Capri Trolley Bus (CAP) — clockwise rounded rectangle
  s_c_chang: [225.6, 405.6],
  s_c_scun: [301.2, 405.6],
  s_c_police: [301.2, 435.0],
  s_c_velfort: [301.2, 464.4],
  s_c_mezza: [259.2, 506.4],
  s_c_topfun: [183.6, 506.4],
  s_c_sweetwb: [183.6, 456.0],

  // Hamlet Shuttle (HAM) — clockwise stepped loop
  s_h_hcf: [267.6, 800.4],
  s_h_zeke: [343.2, 800.4],
  s_h_righto: [376.8, 834.0],
  s_h_cicgal: [376.8, 865.2],
  s_h_pawn: [360.0, 918.0],
  s_h_bigshots: [309.6, 918.0],
  s_h_grace: [267.6, 876.0],
};

// Explicit octilinear bends matching gta6transit.com/map/ shape-for-shape
const REGIONAL_BENDS = {
  // City Mule (MD): Shoreline Park -> Downtown North -> straight north -> 45° NW bypass into Arts Center!
  "s_dtn|s_arts": [[696.0, 498.0]],

  // Central Line (CEN): closed pink rectangular loop with 45° SE chamfer
  "s_stad|s_civic": [[595.2, 388.8], [595.2, 582.0]],

  // Amloco Railway (AML): west trunk + parallel inner CW (Ambrosia) & outer CCW (Waning/Millport)
  "s_vcc|s_breakwater": [[360.0, 632.4]],
  "s_breakwater|s_capri": [[108.0, 615.6]],
  "s_capri|s_pgell": [[108.0, 321.6]],
  "s_pgell|s_draper": [[141.6, 237.6]],
  "s_grayson|s_ambrosia": [[309.6, 136.8], [528.0, 136.8], [528.0, 153.6]],
  "s_ambrosia|s_vcc": [[528.0, 254.4], [528.0, 447.6], [563.7, 483.3], [460.8, 586.2]],
  "s_vcc|s_waning": [[460.8, 571.8], [561.6, 471.0], [561.6, 321.6]],
  "s_waning|s_millport": [[679.2, 170.4]],

  // State Loop (STATE) & Keys Loop (KEYS)
  "s_wellspring|s_grayson": [[309.6, 36.0]],
  "s_grayson|s_pgell": [[259.2, 170.4]],
  "s_pgell|s_sweetbay": [[141.6, 514.8]],
  "s_sweetbay|s_bogwood": [[158.4, 834.0]],
  "s_cicada|s_vcc": [[412.8, 680.4]],
  "s_hamlet|s_vcc": [[412.8, 680.4]],
  "s_arts|s_valentine": [[729.6, 363.6]],
  "s_valentine|s_belville": [[679.2, 271.2]],
  "s_hamlet|s_keylento1": [[412.8, 937.2]],
  "s_keylento1|s_keylento2": [[444.0, 1052.4]],
  "s_keylento2|s_southwind": [[250.8, 1052.4]],
  "s_keylento1|s_southwind": [[444.0, 1052.4], [250.8, 1052.4]],

  // Capri Trolley (CAP) & Hamlet Shuttle (HAM)
  "s_c_sweetwb|s_c_chang": [[183.6, 405.6]],
  "s_hamlet|s_h_pawn": [[396.0, 918.0]],
};

// ============================================================================
// SCHEMATIC · VICE CITY (Spacious city street-grid diagram matching gta6transit.com/map/vice-city/)
// ============================================================================
const CITY_OVERRIDES = {
  s_stad: [434, 498],
  s_vcc: [438, 605],
  s_arts: [549, 503],
  s_shore: [583, 579],
  c_sw5_peacock: [487, 711],
  c_sw3_peacock: [493, 726],
  s_pbay: [483, 738],
  s_xtown: [534, 488],
  s_dtown: [547, 594],
  s_teq: [550, 705],
  s_aterm: [404, 651],
};

function toCitySchematic([x, y]) {
  return [425 + (x - 565) * 2.15, 550 + (y - 580) * 2.15];
}

// Explicit clean bends on the Vice City schematic (in raw pre-scaled city coordinates, strictly 0/45/90 deg)
const CITY_BENDS_RAW = {
  "c_sr25s|c_port": [[449, 628]],
  "c_ne6|c_washisl": [[712, 409]],
  "c_stockyard|c_shorebeach": [[757, 451]],
  "c_vbh|c_washisl": [[712, 409]],
};

export function schematicCoordOf(st, schematicNet = "region") {
  if (schematicNet === "city") {
    const raw = CITY_OVERRIDES[st.id] || st.s;
    return toCitySchematic(raw);
  }
  if (REGIONAL_COORDS[st.id]) return REGIONAL_COORDS[st.id];
  const raw = CITY_OVERRIDES[st.id] || st.s;
  return [460.8 + (raw[0] - 438) * 0.9, 632.4 + (raw[1] - 605) * 0.9];
}

export function stationCoord(st, mapMode, schematicNet = "region") {
  if (mapMode === "schematic") return schematicCoordOf(st, schematicNet);
  return st.g;
}

function lookupBends(table, aId, bId) {
  if (table[`${aId}|${bId}`]) return table[`${aId}|${bId}`];
  if (table[`${bId}|${aId}`]) return table[`${bId}|${aId}`].slice().reverse();
  return null;
}

// Canonical octilinear (0° / 45° / 90°) schematic segment between two stations
export function schematicSegment(stationById, aId, bId, schematicNet = "region") {
  const a = stationById[aId];
  const b = stationById[bId];
  if (!a || !b) return [];
  const p = schematicCoordOf(a, schematicNet);
  const q = schematicCoordOf(b, schematicNet);

  if (schematicNet === "region") {
    const via = lookupBends(REGIONAL_BENDS, aId, bId);
    if (via) return [p, ...via, q];
  } else {
    const viaRaw = lookupBends(CITY_BENDS_RAW, aId, bId);
    if (viaRaw) return [p, ...viaRaw.map(toCitySchematic), q];
  }

  // Canonical pair ordering ensures opposing directions share identical alignment
  if (aId > bId) return schematicSegment(stationById, bId, aId, schematicNet).reverse();
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  const step = Math.min(adx, ady);
  if (step < 1e-4 || Math.abs(adx - ady) < 1e-4) return [p, q];
  return [p, [p[0] + Math.sign(dx) * step, p[1] + Math.sign(dy) * step], q];
}

// Get exact polyline points for one directed edge (i -> i+1) of a trip or route leg
export function tripEdgePoints(data, stationById, tripId, aId, bId, edgeIdx, mapMode, schematicNet = "region") {
  if (mapMode === "schematic") {
    return schematicSegment(stationById, aId, bId, schematicNet);
  }
  const traced = data.paths?.[tripId]?.[edgeIdx];
  if (traced && traced.length >= 2) return traced;
  const a = stationById[aId];
  const b = stationById[bId];
  return a && b ? [a.g, b.g] : [];
}

// Offset a polyline perpendicularly by `offset` units for crisp side-by-side parallel tracks
export function offsetPolyline(pts, offset) {
  if (!offset || pts.length < 2) return pts;
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.hypot(dx, dy) || 1;
    out.push([pts[i][0] + (-dy / len) * offset, pts[i][1] + (dx / len) * offset]);
  }
  return out;
}

// Smooth rounded-corner SVG path string (used in Schematic) or direct polyline (used on traced roads)
export function roundedPathD(points, radius = 10, smooth = true) {
  if (!points || points.length < 2) return "";
  if (!smooth) {
    return `M ${points.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join(" L ")}`;
  }
  let d = `M ${points[0][0].toFixed(2)} ${points[0][1].toFixed(2)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [ax, ay] = points[i - 1];
    const [bx, by] = points[i + 1];
    const d1 = Math.hypot(ax - x, ay - y) || 1;
    const d2 = Math.hypot(bx - x, by - y) || 1;
    const t1 = Math.min(0.45, radius / d1);
    const t2 = Math.min(0.45, radius / d2);
    d += ` L ${(x + (ax - x) * t1).toFixed(2)} ${(y + (ay - y) * t1).toFixed(2)} Q ${x.toFixed(2)} ${y.toFixed(2)} ${(x + (bx - x) * t2).toFixed(2)} ${(y + (by - y) * t2).toFixed(2)}`;
  }
  const last = points[points.length - 1];
  return `${d} L ${last[0].toFixed(2)} ${last[1].toFixed(2)}`;
}

// ============================================================================
// BACKDROP RENDERER (gta6map.io Full Map + gta6transit.com Schematic Canvases)
// ============================================================================
const SCHEMATIC_PALETTES = {
  "schematic-light": {
    water: "#d6e7ef",
    grid: "rgba(38, 84, 116, 0.045)",
    land: "#f6f1e7",
    landStroke: "#c3d6e0",
    label: "#53798c",
  },
  "schematic-dark": {
    water: "#08131f",
    grid: "rgba(140, 204, 238, 0.055)",
    land: "#15283c",
    landStroke: "rgba(104, 204, 236, 0.36)",
    label: "rgba(188, 228, 248, 0.52)",
  },
};

// The 4K image takes about 98 MB once decoded, more than phones keep ready while zooming; the smaller one 49 MB
const mapImageUrl = () => (matchMedia("(max-width: 820px), (pointer: coarse)").matches
  ? "/leonida-day-mobile.webp"
  : "/leonida-day.webp");

export function renderBackdrop(layer, mapStyle, schematicNet, showRegionLabels, zoom) {
  const schematic = isSchematicMode(mapStyle);
  // Only the labels depend on the zoom level: keep the map image, re-adding it makes it flash
  const keptMap = schematic ? null : layer.querySelector(`[data-map="${mapStyle}"]`);
  layer.replaceChildren(...(keptMap ? [keptMap] : []));

  if (!schematic && !keptMap) {
    const base = svgEl("g", { "data-map": mapStyle });
    // Seamless 4K gtadb.org CC BY 4.0 Leonida Full Map (#2f90af exact corner match -> 0% seam!)
    // In Topo Night, the SVG filter wraps BOTH the infinite ocean and the WebP together so there is zero edge!
    const mapGroup = svgEl("g", {
      filter: mapStyle === "topo-night" ? "url(#topoNight)" : undefined,
    });
    mapGroup.appendChild(svgEl("rect", {
      x: -2400,
      y: -1800,
      width: 5650,
      height: 4700,
      fill: "#2f90af",
    }));
    mapGroup.appendChild(svgEl("image", {
      href: mapImageUrl(),
      x: 0,
      y: 0,
      width: 850,
      height: 1100,
      preserveAspectRatio: "none",
    }));
    base.appendChild(mapGroup);

    // Subtle nocturnal tint in Topo Night for extra transit-line pop while keeping terrain crisp
    if (mapStyle === "topo-night") {
      base.appendChild(svgEl("rect", {
        x: -2400,
        y: -1800,
        width: 5650,
        height: 4700,
        fill: "rgba(5, 16, 28, 0.14)",
        "pointer-events": "none",
      }));
    }
    layer.appendChild(base);
  }

  if (!schematic) {
    // gta6map.io/de style crisp ALL-CAPS condensed county/region labels + italic water labels
    if (showRegionLabels) {
      const isNight = mapStyle === "topo-night";
      const primaryOpacity = zoom > 3.2 ? 0.28 : zoom > 2.2 ? 0.65 : 0.94;
      const landFill = isNight ? "rgba(234, 247, 255, 0.88)" : "#ffffff";
      const landStroke = isNight ? "rgba(4, 14, 24, 0.96)" : "rgba(12, 34, 48, 0.84)";
      const waterFill = isNight ? "rgba(156, 224, 248, 0.72)" : "rgba(236, 250, 255, 0.92)";
      const waterStroke = isNight ? "rgba(4, 14, 24, 0.9)" : "rgba(18, 66, 88, 0.72)";

      // Primary county/island names (always legible in Full Map view, calibrated to 850x1100 leonida-day.webp)
      const primaryLand = [
        ["HYDE ISLAND", 482, 138, 12.5],
        ["LUMMOX COUNTY", 434, 214, 14],
        ["KELLY COUNTY", 346, 386, 13.5],
        ["LEONARD COUNTY", 542, 342, 13],
        ["LEONIDA", 442, 464, 13],
        ["VICE-DALE COUNTY", 574, 558, 14],
        ["CATALAN KEY", 588, 696, 11.5],
        ["MARIANA COUNTY", 342, 776, 13],
        ["MILE ZERO AIR STATION", 268, 888, 12],
      ];

      // Detail sub-regions (fade in smoothly when zoomed >= 1.45 just like gta6map.io/de!)
      const detailLand = [
        ["PORT GELLHORN", 276, 398, 10],
        ["DRAPER ISLAND", 224, 344, 9.5],
        ["CRUDE ISLANDS", 174, 488, 9.5],
        ["BELVILLE", 574, 456, 9.5],
        ["CAPRI", 272, 566, 10],
        ["GRASSRIVERS", 382, 692, 10.5],
        ["TEQUESTA", 548, 648, 10],
        ["VICE BEACH", 712, 532, 11],
        ["LEONIDA KEYS", 486, 944, 10.5],
      ];

      const waterLabels = [
        ["Gulf of Leonida", 122, 554, 11.5],
        ["Lake Leonida", 504, 368, 9],
        ["Tola Bay", 312, 634, 10],
        ["Gambit Bay", 476, 836, 10],
        ["Leonida Straits", 458, 1002, 11.5],
      ];

      // Fade fill and stroke instead of the group: a group with opacity becomes its own graphics layer while
      // zooming and pushes the lines above it into yet another one, which phones then draw late or not at all
      const faded = (strength) => ({ "fill-opacity": strength, "stroke-opacity": strength * strength });
      const rg = svgEl("g", { "pointer-events": "none" });
      for (const [txt, x, y, sz] of primaryLand) {
        rg.appendChild(svgEl("text", {
          x,
          y,
          ...faded(primaryOpacity),
          fill: landFill,
          stroke: landStroke,
          "stroke-width": 3.2,
          "paint-order": "stroke",
          "stroke-linejoin": "round",
          "font-family": "'Barlow Condensed', 'Inter', system-ui, sans-serif",
          "font-size": sz,
          "font-weight": 800,
          "letter-spacing": "0.08em",
          "text-anchor": "middle",
        }, txt));
      }

      if (zoom >= 1.45) {
        for (const [txt, x, y, sz] of detailLand) {
          rg.appendChild(svgEl("text", {
            x,
            y,
            ...faded(primaryOpacity * 0.86),
            fill: landFill,
            stroke: landStroke,
            "stroke-width": 2.4,
            "paint-order": "stroke",
            "stroke-linejoin": "round",
            "font-family": "'Barlow Condensed', 'Inter', system-ui, sans-serif",
            "font-size": sz,
            "font-weight": 800,
            "letter-spacing": "0.08em",
            "text-anchor": "middle",
          }, txt));
        }
      }

      for (const [txt, x, y, sz] of waterLabels) {
        rg.appendChild(svgEl("text", {
          x,
          y,
          ...faded(primaryOpacity),
          fill: waterFill,
          stroke: waterStroke,
          "stroke-width": 2.2,
          "paint-order": "stroke",
          "stroke-linejoin": "round",
          "font-family": "'Inter', system-ui, sans-serif",
          "font-size": sz,
          "font-weight": 600,
          "font-style": "italic",
          "letter-spacing": "0.03em",
          "text-anchor": "middle",
        }, txt));
      }
      layer.appendChild(rg);
    }
    return;
  }

  // SCHEMATIC CANVAS (Light Paper or Dark Slate — faithful to gta6transit.com)
  const p = SCHEMATIC_PALETTES[mapStyle] || SCHEMATIC_PALETTES["schematic-light"];
  layer.appendChild(svgEl("rect", {
    x: -2400,
    y: -1800,
    width: 5650,
    height: 4700,
    fill: p.water,
  }));

  const gridG = svgEl("g", { stroke: p.grid, "stroke-width": 1 });
  for (let x = -1200; x <= 2040; x += 64) {
    gridG.appendChild(svgEl("line", { x1: x, y1: -1200, x2: x, y2: 2260 }));
  }
  for (let y = -1200; y <= 2260; y += 64) {
    gridG.appendChild(svgEl("line", { x1: -1200, y1: y, x2: 2040, y2: y }));
  }
  layer.appendChild(gridG);

  const isRegion = schematicNet === "region";
  const landPolys = isRegion
    ? [
        // Stylized Leonida mainland matching gta6transit.com/map/
        "M 110,160 Q 130,90 235,76 L 340,22 Q 465,12 565,30 L 668,42 Q 748,66 764,218 L 758,342 Q 716,374 714,442 L 732,576 L 698,744 L 632,892 L 552,898 L 484,924 L 388,948 L 214,942 L 154,872 L 106,756 L 78,610 L 82,420 L 94,250 Z",
        // Vice Beach barrier island
        "M 744,414 L 796,456 L 796,690 L 744,724 Z",
        // Leonida Keys chain
        "M 442,970 L 554,966 L 566,1012 L 456,1044 L 404,1040 Z",
        "M 380,1018 L 434,1048 L 386,1084 L 246,1076 L 204,1034 Z",
        "M 122,978 L 216,970 L 246,1030 L 182,1054 L 112,1022 Z",
      ]
    : [
        // Vice City mainland + barrier islands matching gta6transit.com/map/vice-city/
        "M -800,-240 H 545 L 545,115 L 496,192 L 500,275 L 432,368 L 430,486 L 456,544 L 442,698 L 394,864 L 312,928 L 150,1025 L 40,1110 H -800 Z",
        // Vice Beach barrier island
        "M 664,12 L 802,12 L 866,246 L 916,422 L 914,616 L 856,650 L 754,600 L 742,482 L 772,400 L 762,272 Z",
        // Rialto / Catalan / Vespucci / Casanova islands
        "M 490,418 L 682,406 L 700,448 L 502,462 Z",
        // Waxman Island
        "M 484,508 L 690,512 L 716,584 L 642,604 L 488,556 Z",
        // Dalton Island
        "M 706,660 L 826,646 L 872,732 L 748,780 L 666,728 Z",
        // Port Vice City / Starfish
        "M 476,612 L 584,608 L 624,712 L 510,746 Z",
        // Catalan Key / Gloriana Key
        "M 476,770 L 620,790 L 570,936 L 430,874 Z",
      ];

  for (const d of landPolys) {
    layer.appendChild(svgEl("path", {
      d,
      fill: p.land,
      stroke: p.landStroke,
      "stroke-width": 1.8,
      "stroke-linejoin": "round",
    }));
  }

  if (isRegion) {
    // Stylized Lake Leonida
    layer.appendChild(svgEl("path", {
      d: "M 360,264 Q 410,236 442,262 L 434,316 L 392,326 L 352,310 Z",
      fill: p.water,
      stroke: p.landStroke,
      "stroke-width": 1.4,
    }));
  }

  if (showRegionLabels) {
    const names = isRegion
      ? [
          ["LEONIDA", 248, 304],
          ["VICE CITY", 564, 718],
          ["GULF OF LEONIDA", 40, 744],
          ["LEONIDA KEYS", 336, 1086],
        ]
      : [
          ["VICE CITY", 110, 224],
          ["VICE BEACH", 832, 232],
          ["SOUTHSIDE", 116, 916],
          ["PORT VICE CITY", 562, 712],
        ];
    for (const [txt, x, y] of names) {
      layer.appendChild(svgEl("text", {
        x,
        y,
        fill: p.label,
        "font-family": "'Barlow Condensed', 'Inter', system-ui, sans-serif",
        "font-size": 13,
        "font-weight": 800,
        "letter-spacing": "0.18em",
        "text-anchor": "middle",
        "fill-opacity": 0.62,
        "pointer-events": "none",
      }, txt));
    }
  }
}
