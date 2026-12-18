// One op run: its inputs read from the blob volume, the op called, its output checked and
// written back, and the reply the host gets. Shared by the service's own process,
// which runs the retrieval ops, and its op workers (op-worker.mjs), which run the rest.

import { getOp } from "./ops/index.mjs";
import { readInputs, writeOutput } from "./blobs.mjs";
import { classifyError, checkOutput } from "./checks.mjs";

// Ops for the service's own tests (test/pool.test.mjs), there only when asked for: an op that
// keeps its thread busy as a long fill or buffer does, one whose process ends under it, and one
// that leaves its process holding memory.
const held = [];
const TEST_OPS =
  process.env.HYDRO_GEO_TEST_OPS === "1"
    ? {
        "test.spin": async ({ params }) => {
          const until = Date.now() + Number(params.ms ?? 0);
          while (Date.now() < until);
          return { descriptor: null, summary: { spun: Number(params.ms ?? 0), pid: process.pid } };
        },
        "test.exit": async () => process.kill(process.pid, "SIGKILL"),
        // A job's op (jobs.mjs): `n` steps of `ms` each, each reported as it is done.
        "test.steps": async ({ params, hooks }) => {
          const n = Number(params.n ?? 1);
          for (let i = 0; i < n; i++) {
            hooks?.progress?.({ done: i, total: n, unit: "steps" });
            await new Promise((resolve) => setTimeout(resolve, Number(params.ms ?? 0)));
          }
          return { descriptor: null, summary: { steps: n, pid: process.pid } };
        },
        "test.grow": async ({ params }) => {
          held.push(Buffer.alloc(Number(params.mb ?? 0) * 2 ** 20, 1));
          return { descriptor: null, summary: { grown: Number(params.mb ?? 0), pid: process.pid } };
        },
      }
    : {};

/** The op an id names, or null. */
export const opFor = (id) => TEST_OPS[id] ?? getOp(id);

/** Run one op and give the reply as the HTTP status and body. Never throws. `gone`, a promise
 *  that resolves if the caller stops waiting, is handed to the op (the model ops end their run);
 *  so are `hooks`, for an op run as a job (jobs.mjs). */
export async function runOp({ op, params = {}, inputRefs = {} }, gone, hooks) {
  const fn = opFor(op);
  if (!fn) return { status: 400, body: { error: { message: `unknown op '${op}'`, op } } };
  try {
    const inputs = await readInputs(inputRefs);
    const result = await fn({ params, inputs, gone, ...(hooks ? { hooks } : {}) });
    checkOutput(result);
    const reply = { descriptor: result.descriptor ?? null, summary: result.summary ?? null };
    if (result.bytes) {
      reply.outputRef = await writeOutput(result.bytes);
      reply.encoding = result.encoding ?? "binary";
    }
    // A picture for the caller to see (raster.render), base64; not stored with the result.
    if (result.shown) reply.shown = result.shown;
    return { status: 200, body: reply };
  } catch (e) {
    return { status: 400, body: { error: { message: e instanceof Error ? e.message : String(e), op, kind: classifyError(e) } } };
  }
}
