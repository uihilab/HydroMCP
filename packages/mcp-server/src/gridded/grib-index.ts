// GRIB2 inventories, for reading one field out of a large GRIB2 file with a byte-range
// request instead of downloading the whole file. Two index formats:
//  - NOAA wgrib2 `.idx` text (HRRR, GFS, RAP, …): "71:36553032:d=2026092412:TMP:2 m above ground:anl:"
//    — message number, byte offset, run time, variable, level, forecast. A message ends where
//    the next begins (the last one runs to the end of the file).
//  - ECMWF open-data `.index` JSON lines: {"_offset":…, "_length":…, "param":"2t", "levtype":"sfc", …}.

export interface GribMessage {
  offset: number;
  /** Inclusive last byte; undefined for the file's last message. */
  end?: number;
  /** Everything the index says about the message (variable, level, forecast, …). */
  fields: Record<string, string>;
}

/** Parse a NOAA `.idx`. `fields` holds variable, level, forecast, date. */
export function parseNoaaIdx(text: string): GribMessage[] {
  const rows = text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => l.split(":"));
  return rows.map((r, i) => ({
    offset: Number(r[1]),
    end: i + 1 < rows.length ? Number(rows[i + 1][1]) - 1 : undefined,
    fields: { variable: r[3] ?? "", level: r[4] ?? "", forecast: r[5] ?? "", date: (r[2] ?? "").replace(/^d=/, "") },
  }));
}

/** Parse an ECMWF `.index` (JSON lines). `fields` holds every key except the offsets. */
export function parseEcmwfIndex(text: string): GribMessage[] {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .map((o) => {
      const offset = Number(o._offset);
      const length = Number(o._length);
      const fields = Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_")).map(([k, v]) => [k, String(v)]));
      return { offset, end: offset + length - 1, fields };
    });
}

/** The messages whose fields match every given criterion (exact, case-insensitive). */
export function findMessages(messages: GribMessage[], criteria: Record<string, string>): GribMessage[] {
  const want = Object.entries(criteria).map(([k, v]) => [k, v.toLowerCase()] as const);
  return messages.filter((m) => want.every(([k, v]) => (m.fields[k] ?? "").toLowerCase() === v));
}
