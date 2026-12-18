// A vendor response read with a size cap. Reading a whole body into memory unchecked let one
// request (every nitrate result in the US since 1990) exhaust the server's memory and take
// every session down with it; this stops the download once it passes the cap and says how to
// narrow the request instead.

/** The most one response may hold, in bytes (HYDRO_MAX_RESPONSE_MB, default 256). */
export const maxResponseBytes = (): number => {
  const mb = Number(process.env.HYDRO_MAX_RESPONSE_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : 256) * 1024 * 1024;
};

/** The body's bytes, or an error once it passes the cap (checked against Content-Length
 *  first, then while streaming, since many vendors don't send one). */
export async function readCapped(res: Response, what: string, cap = maxResponseBytes()): Promise<Buffer> {
  const tooBig = (n: number) =>
    new Error(
      `${what} is over ${Math.round(cap / 1024 / 1024)} MB${n ? ` (at least ${Math.round(n / 1024 / 1024)} MB)` : ""}, more than one ` +
        `request may bring back. Narrow it (a shorter time range, a smaller area, fewer sites or variables, or a page limit) and ask again.`
    );
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => {});
    throw tooBig(declared);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      throw tooBig(total);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}
