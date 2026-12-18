// A curvilinear grid: one whose rows and columns have no coordinate of their own, each cell's
// place being given in two-dimensional latitude and longitude arrays (a model's native grid:
// WRF's XLAT and XLONG, an ocean model's nav_lat and nav_lon).
//
// Such a grid is read by its cell centres. A point is answered by the cell whose centre is
// nearest, when the point lies within that cell's reach; a lon/lat box is filled cell by cell
// from the nearest centres, as a regular grid's is from the cell under each centre. Nothing is
// interpolated. Pure functions over the two arrays, so they are tested with no file.
//
// Nearest is measured in a straight line through the globe, between the points as vectors from
// its centre. That orders centres exactly as distance over the surface does, and it has no
// special places: a grid over a pole, across the date line or stored 0 to 360 is found as any
// other is. A cell whose latitude or longitude is missing (a model that masks its land) has no
// place and is left out; the rest of the grid is read.

const RAD = Math.PI / 180;
const EARTH_KM = 6371.0088;
/** Kilometres in a degree of latitude. */
const KM_PER_DEGREE = EARTH_KM * RAD;

/** Great-circle distance in km. */
export function distanceKm(lat1, lon1, lat2, lon2) {
  const a = Math.sin(((lat2 - lat1) * RAD) / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(((lon2 - lon1) * RAD) / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}
/** A straight-line distance on the unit globe as km over the surface. */
const chordKm = (chord) => 2 * EARTH_KM * Math.asin(Math.min(1, chord / 2));

const median = (values) => {
  if (!values.length) return null;
  const s = Float64Array.from(values).sort();
  return s[s.length >> 1];
};
const wrap180 = (v) => ((((v + 180) % 360) + 360) % 360) - 180;

/** How many rings of buckets round a point's own are looked in, at most. */
const MAX_RINGS = 12;

/**
 * The grid of `ny` rows by `nx` columns whose cell (j, i) has its centre at lat[j * nx + i],
 * lon[j * nx + i], rows and columns in the order they are stored. A cell with no latitude or
 * longitude (not a number, or not a latitude) is left out. Null when no cell is placed.
 */
export function curvGrid(lat, lon, ny, nx) {
  const n = ny * nx;
  if (lat.length < n || lon.length < n || n < 1) return null;
  // Each centre as a vector from the globe's centre; NaN for a cell with no place.
  const X = new Float64Array(n), Y = new Float64Array(n), Z = new Float64Array(n);
  let placed = 0, minLat = Infinity, maxLat = -Infinity;
  for (let c = 0; c < n; c++) {
    const la = lat[c], lo = lon[c];
    if (!Number.isFinite(la) || !Number.isFinite(lo) || la < -90 || la > 90 || lo < -720 || lo > 720) { X[c] = NaN; continue; }
    const cos = Math.cos(la * RAD);
    X[c] = cos * Math.cos(lo * RAD); Y[c] = cos * Math.sin(lo * RAD); Z[c] = Math.sin(la * RAD);
    placed++;
    if (la < minLat) minLat = la;
    if (la > maxLat) maxLat = la;
  }
  if (!placed) return null;
  const has = (c) => X[c] === X[c];
  const chord = (a, b) => Math.hypot(X[a] - X[b], Y[a] - Y[b], Z[a] - Z[b]);

  // How far from its centre a cell reaches: half its diagonal, by its neighbours' centres. The
  // spacing along the columns and the rows is the median of those distances.
  const reach = new Float32Array(n);
  const alongX = [], alongY = [];
  const every = Math.max(1, Math.floor(n / 4000));
  let maxReach = 0;
  for (let c = 0; c < n; c++) {
    if (!has(c)) continue;
    const j = Math.floor(c / nx), i = c % nx;
    const to = (d, ok) => (ok && has(d) ? chord(c, d) : 0);
    const right = to(c + 1, i + 1 < nx), up = to(c + nx, j + 1 < ny);
    const x = Math.max(to(c - 1, i > 0), right), y = Math.max(to(c - nx, j > 0), up);
    reach[c] = 0.5 * Math.hypot(x || y, y || x) * 1.05;
    if (reach[c] > maxReach) maxReach = reach[c];
    if (c % every === 0) { if (right) alongX.push(right); if (up) alongY.push(up); }
  }
  const dxc = median(alongX) ?? median(alongY) ?? 0, dyc = median(alongY) ?? dxc;
  // A cell with no placed neighbour reaches as far as an ordinary one.
  const usual = 0.5 * Math.hypot(dxc, dyc) * 1.05;
  if (usual > 0) for (let c = 0; c < n; c++) if (has(c) && !reach[c]) { reach[c] = usual; if (usual > maxReach) maxReach = usual; }

  // The centres sorted into cubes of about a cell's width, to find the ones near a point.
  const h = Math.min(0.5, Math.max(Math.max(dxc, dyc), 1e-7));
  const M = Math.ceil(2 / h) + 2;
  const keyOf = (x, y, z) => Math.floor((x + 1) / h) + M * (Math.floor((y + 1) / h) + M * Math.floor((z + 1) / h));
  let index = null;
  const buckets = () => {
    if (index) return index;
    const order = new Int32Array(placed), keys = new Float64Array(n);
    let k = 0;
    for (let c = 0; c < n; c++) if (has(c)) { keys[c] = keyOf(X[c], Y[c], Z[c]); order[k++] = c; }
    order.sort((a, b) => keys[a] - keys[b]);
    // The distinct cubes in order, and where each one's centres start.
    const cube = [], start = [];
    for (let p = 0; p < placed; p++) if (p === 0 || keys[order[p]] !== keys[order[p - 1]]) { cube.push(keys[order[p]]); start.push(p); }
    start.push(placed);
    return (index = { order, cube: Float64Array.from(cube), start: Int32Array.from(start) });
  };
  /** Where a cube's centres are in `order`: [from, to), or from === to when it holds none. */
  const find = (key) => {
    const { cube, start } = index;
    let lo = 0, hi = cube.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cube[mid] === key) return mid;
      if (cube[mid] < key) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  };

  /** The placed cell whose centre is nearest the vector (qx, qy, qz), or -1 when the point is
   *  not within that cell's reach: off the grid, or over cells that have no place. */
  let found = 0;
  function nearestCell(qx, qy, qz) {
    const { order, start } = buckets();
    const ix = Math.floor((qx + 1) / h), iy = Math.floor((qy + 1) / h), iz = Math.floor((qz + 1) / h);
    let best = -1, bestD2 = Infinity;
    for (let r = 0; r <= MAX_RINGS; r++) {
      for (let dz = -r; dz <= r; dz++) {
        for (let dy = -r; dy <= r; dy++) {
          // On the shell's faces every cube; inside them only the two ends of the row.
          const face = dz === -r || dz === r || dy === -r || dy === r;
          for (let dx = -r; dx <= r; dx += face ? 1 : 2 * r || 1) {
            const at = find(ix + dx + M * (iy + dy + M * (iz + dz)));
            if (at < 0) continue;
            for (let p = start[at]; p < start[at + 1]; p++) {
              const c = order[p], ax = X[c] - qx, ay = Y[c] - qy, az = Z[c] - qz, d2 = ax * ax + ay * ay + az * az;
              if (d2 < bestD2) { bestD2 = d2; best = c; }
            }
          }
        }
      }
      // A centre in a shell not yet looked at is at least r cubes away: none nearer than the
      // best, or none near enough for the point to be in its reach.
      const beyond = r * h;
      if (best >= 0 ? bestD2 <= beyond * beyond : beyond > maxReach) break;
    }
    found = Math.sqrt(bestD2);
    return best >= 0 && found <= reach[best] ? best : -1;
  }
  const cellAt = (qlat, qlon) => {
    const cos = Math.cos(qlat * RAD);
    return nearestCell(cos * Math.cos(qlon * RAD), cos * Math.sin(qlon * RAD), Math.sin(qlat * RAD));
  };

  // The extent of the cells: their centres, and half a cell beyond the outermost. In longitude,
  // the shortest stretch of the circle that holds every centre, which for a grid round a pole
  // is all of it.
  const dx = chordKm(dxc), dy = chordKm(dyc);
  const pad = Math.max(dx, dy) / 2 / KM_PER_DEGREE;
  const lons = [];
  const step = Math.max(1, Math.floor(n / 200_000));
  for (let c = 0; c < n; c += step) if (has(c)) lons.push(wrap180(lon[c]));
  lons.sort((a, b) => a - b);
  let gap = lons[0] + 360 - lons[lons.length - 1], west = lons[0];
  for (let k = 1; k < lons.length; k++) if (lons[k] - lons[k - 1] > gap) { gap = lons[k] - lons[k - 1]; west = lons[k]; }
  const padLon = pad / Math.max(0.05, Math.cos(((minLat + maxLat) / 2) * RAD));
  const span = 360 - gap;
  // A gap no wider than a few cells is the grid's own spacing, not an edge: it goes all the way round.
  const round = gap <= 4 * padLon || span + 2 * padLon >= 360;
  const north = cellAt(90, 0) >= 0, south = cellAt(-90, 0) >= 0;
  const bbox = [
    round || north || south ? -180 : west - padLon, south ? -90 : Math.max(-90, minLat - pad),
    round || north || south ? 180 : west + span + padLon, north ? 90 : Math.min(90, maxLat + pad),
  ];

  return {
    width: nx, height: ny, curvilinear: true, geographic: true,
    bbox: bbox.map((v) => Number(v.toFixed(6))),
    cell: [dx, dy].map((v) => Number(v.toPrecision(4))),
    cellUnits: "km between cell centers (median)",
    /** Cells with no latitude or longitude, which have no place. */
    missing: n - placed,

    /** The cell holding a point: its row and column as stored, its centre, and how far the
     *  point is from it; null off the grid. */
    locate(qlat, qlon) {
      const c = cellAt(qlat, qlon);
      if (c < 0) return null;
      return { j: Math.floor(c / nx), i: c % nx, location: { lat: Number(lat[c].toFixed(6)), lon: Number(wrap180(lon[c]).toFixed(6)) }, km: chordKm(found) };
    },

    /**
     * How to fill a width × height lon/lat grid over `bbox`: for each of its cells, row by row
     * from the north, the stored cell whose centre is nearest its centre (-1 where none is in
     * reach), and the window of rows and columns those cells are in. Null when no cell is on
     * the grid.
     */
    plan([w, s, e, nn], width, height) {
      const map = new Int32Array(width * height);
      const dxo = (e - w) / width, dyo = (nn - s) / height;
      const cosLon = new Float64Array(width), sinLon = new Float64Array(width);
      for (let col = 0; col < width; col++) { const a = (w + (col + 0.5) * dxo) * RAD; cosLon[col] = Math.cos(a); sinLon[col] = Math.sin(a); }
      let j0 = Infinity, j1 = -1, i0 = Infinity, i1 = -1;
      for (let r = 0; r < height; r++) {
        const a = (nn - (r + 0.5) * dyo) * RAD, cos = Math.cos(a), qz = Math.sin(a);
        for (let col = 0; col < width; col++) {
          const c = nearestCell(cos * cosLon[col], cos * sinLon[col], qz);
          map[r * width + col] = c;
          if (c < 0) continue;
          const j = Math.floor(c / nx), i = c % nx;
          if (j < j0) j0 = j;
          if (j > j1) j1 = j;
          if (i < i0) i0 = i;
          if (i > i1) i1 = i;
        }
      }
      if (j1 < 0) return null;
      // The cells as places in the window that is read, not in the whole grid.
      const hh = j1 - j0 + 1, ww = i1 - i0 + 1;
      for (let k = 0; k < map.length; k++) {
        const c = map[k];
        if (c >= 0) map[k] = (Math.floor(c / nx) - j0) * ww + ((c % nx) - i0);
      }
      return { map, j: j0, i: i0, h: hh, w: ww };
    },
  };
}
