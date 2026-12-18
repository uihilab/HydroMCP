// The transformation container's op service.
// Minimal Node http server — the host is the only client, so no framework.
//
//   GET  /health            -> { status, gdal, ops, limits, pool }   (limits: ops/memory.mjs)
//   GET  /ops                -> { ops: OpDescriptor[] }  (list_geo_ops/
//        describe_geo_op read this instead of hand-duplicating op docs on the host;
//        internal ops only with ?all=1)
//   POST /op { op, params, inputRefs }
//        -> { descriptor, summary, outputRef?, shown? } (outputRef when the op emits a blob;
//           shown: a PNG, base64, for the reply to show)
//        -> { error: { message, op, kind } }           (400 on failure; kind: checks.mjs)
//   POST /op { op, params, inputRefs, background: true }  -> 202 { job }   (jobs.mjs)
//   GET  /job/<id>            -> { job, op, state, seconds, ahead?, progress?, cancelling?, error? }
//   GET  /job/<id>/result     -> the op's reply, as POST /op gives it, once the job has ended
//   POST /job/<id>/cancel     -> as GET /job/<id>
//
// inputRefs / outputRef are paths under the shared blob volume; payloads never
// cross the HTTP wire.
//
// An op runs in one of a few worker processes (pool.mjs), not here: one that computes for a
// minute holds up its worker and no other call, and it is ended when it runs past its time or
// its caller goes. The retrieval ops (internal, called by the host's gridded retrievers) run
// here as before: they wait on the network more than they compute, several at once, and keep
// what they have read of a store between calls.

import { createServer } from "node:http";
import gdal from "gdal-async";
import { opIds, canonicalId } from "./ops/index.mjs";
import { OP_META } from "./ops/meta.mjs";
import { GDAL_META, withReplacements } from "./gdal/describe.mjs";
import { relayed } from "./ops/gdal-relay.mjs";
import { limits } from "./ops/memory.mjs";
import { runOp, opFor } from "./run-op.mjs";
import { createPool, poolSize } from "./pool.mjs";
import { cancelJob, jobResult, jobView, runsInBackground, startJob } from "./jobs.mjs";

const PORT = Number(process.env.PORT ?? 8808);
const pool = poolSize() > 0 ? createPool() : null;

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(json);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function handleOp(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return send(res, 400, { error: { message: "invalid JSON body" } });
  }
  const { op, params = {}, inputRefs = {} } = body;
  if (typeof op !== "string" || !opFor(op)) return send(res, 400, { error: { message: `unknown op '${op}'`, op } });
  const job = { op, params, inputRefs };
  if (body.background === true) {
    if (!runsInBackground(op)) return send(res, 400, { error: { message: `${op} does not run as a job: call it without background`, op } });
    return send(res, 202, { job: startJob(job, pool) });
  }
  const here = !pool || OP_META[canonicalId(op)]?.internal;
  // The caller gone before its reply (the host gave up waiting, or its process ended).
  const gone = new Promise((resolve) => res.once("close", () => { if (!res.writableEnded) resolve(); }));
  const reply = here ? await runOp(job, gone) : await pool.run(job, gone);
  if (res.destroyed) return;
  return send(res, reply.status, reply.body);
}

async function handleJob(req, res, id, what) {
  if (req.method === "GET" && !what) {
    const view = await jobView(id);
    return view ? send(res, 200, view) : send(res, 404, { error: { message: `no job ${id}` } });
  }
  if (req.method === "GET" && what === "/result") {
    const reply = jobResult(id);
    if (reply) return send(res, reply.status, reply.body);
    return (await jobView(id)) ? send(res, 409, { error: { message: `job ${id} has not ended` } }) : send(res, 404, { error: { message: `no job ${id}` } });
  }
  if (req.method === "POST" && what === "/cancel") {
    const view = await cancelJob(id);
    return view ? send(res, 200, view) : send(res, 404, { error: { message: `no job ${id}` } });
  }
  return send(res, 404, { error: { message: "not found" } });
}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return send(res, 200, { status: "ok", gdal: gdal.version, ops: opIds(), limits: limits(), pool: pool?.stats() ?? { size: 0 } });
  }
  if (req.method === "GET" && (req.url === "/ops" || req.url === "/ops?all=1")) {
    // Internal ops (retrieval plumbing with no input handle, called by the host's
    // gridded retrievers) stay out of list_geo_ops; /ops?all=1 lists them too.
    const all = req.url.endsWith("all=1");
    const ops = opIds()
      .map((id) => ({ id, ...(OP_META[id] ?? GDAL_META[id] ?? { summary: "(undocumented)", returns: "unknown", params: [] }) }))
      .filter((o) => all || !o.internal);
    // GDAL's algorithms go out under our summaries (ops/gdal-relay.mjs); GDAL's own stay beside them.
    return send(res, 200, { ops: relayed(withReplacements(ops)) });
  }
  if (req.method === "POST" && req.url === "/op") return void handleOp(req, res);
  const at = /^\/job\/([0-9a-f-]{36})(\/result|\/cancel)?$/.exec(req.url ?? "");
  if (at) return void handleJob(req, res, at[1], at[2]);
  return send(res, 404, { error: { message: "not found" } });
});

server.listen(PORT, () => {
  // One worker is loaded ahead of the first op; the rest start as ops need them.
  pool?.warm(1);
  const { memoryGB, maxCells } = limits();
  process.stdout.write(`geo-transform container listening on :${PORT} (gdal ${gdal.version}; ${memoryGB} GB, fillSinks up to ${Math.round(maxCells.fill / 1e6)} M cells; ${pool ? `${pool.stats().size} op workers` : "ops in this process"})\n`);
});

// Ending the service ends its workers with it.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    pool?.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
