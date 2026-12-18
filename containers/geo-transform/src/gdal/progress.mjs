// GDAL's progress marks ("0...10...20...30" to "100 - done."), read from its output as it writes
// them, for a job's progress: each new per cent is reported once.

/** A handler for a `gdal` process's standard output that calls `progress` with each new per cent. */
export function progressMarks(progress) {
  let seen = "";
  let last = -1;
  return (chunk) => {
    seen = (seen + chunk.toString("latin1")).slice(-200);
    const marks = [...seen.matchAll(/(\d{1,3})(?=\.\.\.|\s*-\s*done)/g)].map((m) => Number(m[1])).filter((n) => n <= 100);
    const at = marks.length ? marks[marks.length - 1] : -1;
    if (at > last) {
      last = at;
      progress({ done: at, total: 100, unit: "%" });
    }
  };
}
