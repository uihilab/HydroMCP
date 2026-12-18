// An op worker: a process of its own that runs one op at a time for the service (pool.mjs).
// HydroLang's, turf's and arquero's ops compute on the thread they are called on;
// here that thread is not the service's, so a long one holds up nobody, and the service can end
// it: when it runs past its time, or when its caller has gone.

import { runOp } from "./run-op.mjs";

process.on("message", async (job) => {
  // A job (pool.mjs) is told of the op's progress as the op reports it.
  const hooks = job.background ? { progress: (progress) => process.send({ id: job.id, progress }) } : undefined;
  const reply = await runOp(job.payload, undefined, hooks);
  // With the memory it holds now, by which the service decides whether to keep it.
  process.send({ id: job.id, reply, rss: process.memoryUsage().rss });
});
// The service has gone: nothing is left to answer to.
process.on("disconnect", () => process.exit(0));
process.send({ ready: true });
