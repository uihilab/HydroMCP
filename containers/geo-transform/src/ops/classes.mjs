// Classes of a raster: land use, soil texture, a mask, a file's own categories. A
// classed raster is drawn a colour to a class with its name in the legend, not on a ramp, which
// reads class 11 as more than class 3. Whether a raster is classed is decided, in this order, by
// the call (params.classes), by the file (a colour table or category names on the band), by a
// scheme known by the variable's name, and by its values: whole numbers, fewer than 10 of them.

/** Names of the schemes, by the variable that holds them. */
const USGS_LAND_USE = [
  [1, "Urban and built-up", [217, 48, 37]], [2, "Dryland cropland and pasture", [240, 228, 130]],
  [3, "Irrigated cropland and pasture", [214, 196, 72]], [4, "Mixed dryland/irrigated cropland", [227, 212, 101]],
  [5, "Cropland/grassland mosaic", [196, 212, 110]], [6, "Cropland/woodland mosaic", [158, 190, 92]],
  [7, "Grassland", [205, 222, 150]], [8, "Shrubland", [204, 186, 125]], [9, "Mixed shrubland/grassland", [190, 190, 132]],
  [10, "Savanna", [190, 170, 92]], [11, "Deciduous broadleaf forest", [104, 171, 95]],
  [12, "Deciduous needleleaf forest", [126, 160, 80]], [13, "Evergreen broadleaf forest", [28, 99, 48]],
  [14, "Evergreen needleleaf forest", [40, 120, 62]], [15, "Mixed forest", [80, 140, 72]], [16, "Water", [70, 107, 159]],
  [17, "Herbaceous wetland", [108, 159, 184]], [18, "Wooded wetland", [150, 196, 222]], [19, "Barren or sparsely vegetated", [179, 172, 159]],
  [20, "Herbaceous tundra", [200, 200, 188]], [21, "Wooded tundra", [168, 180, 158]], [22, "Mixed tundra", [188, 190, 178]],
  [23, "Bare ground tundra", [210, 205, 195]], [24, "Snow or ice", [235, 242, 250]],
];
const STATSGO_SOIL = [
  [1, "Sand", [238, 214, 160]], [2, "Loamy sand", [226, 196, 140]], [3, "Sandy loam", [214, 176, 120]],
  [4, "Silt loam", [196, 170, 130]], [5, "Silt", [180, 160, 132]], [6, "Loam", [168, 136, 96]],
  [7, "Sandy clay loam", [190, 130, 90]], [8, "Silty clay loam", [160, 120, 100]], [9, "Clay loam", [150, 100, 80]],
  [10, "Sandy clay", [176, 104, 70]], [11, "Silty clay", [130, 90, 80]], [12, "Clay", [110, 70, 60]],
  [13, "Organic material", [70, 60, 50]], [14, "Water", [70, 107, 159]], [15, "Bedrock", [140, 140, 140]], [16, "Other (land ice)", [235, 242, 250]],
];
const LAND_MASK = [[0, "Water", [70, 107, 159]], [1, "Land", [196, 186, 150]]];
export const SCHEMES = {
  LU_INDEX: { name: "USGS land use (24 classes)", classes: USGS_LAND_USE },
  SCT_DOM: { name: "STATSGO soil texture (16 classes)", classes: STATSGO_SOIL },
  SCB_DOM: { name: "STATSGO soil texture (16 classes)", classes: STATSGO_SOIL },
  ISLTYP: { name: "STATSGO soil texture (16 classes)", classes: STATSGO_SOIL },
  LANDMASK: { name: "land and water", classes: LAND_MASK },
};

/** Colours for classes with none of their own: ColorBrewer's Set1 and Dark2, told apart at a glance. */
const QUALITATIVE = [
  [228, 26, 28], [55, 126, 184], [77, 175, 74], [152, 78, 163], [255, 127, 0], [166, 86, 40], [247, 129, 191], [153, 153, 153], [255, 217, 47],
  [27, 158, 119], [217, 95, 2], [117, 112, 179], [231, 41, 138], [102, 166, 30], [230, 171, 2], [166, 118, 29],
];

/** The values a grid holds, with how many cells each, if they are whole numbers; null otherwise. */
function wholeValues(data) {
  const counts = new Map();
  for (const v of data) {
    if (!Number.isFinite(v)) continue;
    if (!Number.isInteger(v)) return null;
    counts.set(v, (counts.get(v) ?? 0) + 1);
    if (counts.size > 4096) return null;
  }
  return counts;
}

/**
 * The classes of a raster, or null to draw it on a ramp. `data` is the grid drawn (nearest cells,
 * so its values are the source's); `band` the source band, for its colour table and category
 * names; `variable` the variable's name, from the band's metadata or the gridded file.
 * Returns { classes: [{ value, label, color, cells }], from } with the classes present, by value.
 */
export function classesOf(data, { given, band, variable }) {
  if (given === false) return null;
  const counts = wholeValues(data);
  const present = (table, from) => {
    if (!counts) return null;
    const byValue = new Map(table.map(([value, label, color]) => [value, { label, color }]));
    let k = 0;
    const classes = [...counts.keys()].sort((a, b) => a - b).map((value) => {
      const known = byValue.get(value);
      return { value, label: known?.label ?? String(value), color: known?.color ?? QUALITATIVE[k++ % QUALITATIVE.length], cells: counts.get(value) };
    });
    return { classes, from };
  };
  // The call's own names for its classes: { "1": "urban", ... } or [[1, "urban"], ...].
  if (given && typeof given === "object") {
    const pairs = Array.isArray(given) ? given : Object.entries(given);
    const table = pairs.map(([v, label], i) => [Number(v), String(label), QUALITATIVE[i % QUALITATIVE.length]]);
    if (!counts) throw new Error("classes were given, and this raster's values are not whole numbers: give classes for a raster of class codes, or leave it out for a ramp.");
    return present(table, "the call's names");
  }
  if (!counts) {
    if (given === true) throw new Error("classes: true, and this raster's values are not whole numbers: a raster of amounts is drawn on a ramp.");
    return null;
  }
  // The file's own: a colour table, and names for its categories.
  const names = band?.categoryNames ?? [];
  const table = band?.colorTable ?? null;
  if (table || names.some(Boolean)) {
    const rows = [...counts.keys()].map((v) => {
      return [v, names[v] || String(v), table?.[v]];
    });
    return present(rows.map(([v, l, c], i) => [v, l, c ?? QUALITATIVE[i % QUALITATIVE.length]]), "the file's own color table and names");
  }
  const scheme = variable ? SCHEMES[String(variable).toUpperCase()] : undefined;
  if (scheme) return present(scheme.classes, `${variable}: ${scheme.name}`);
  if (given === true) return present([], "the call");
  if (counts.size < 10) return present([], `fewer than 10 distinct whole numbers (${counts.size}); give classes: false for a ramp`);
  return null;
}
