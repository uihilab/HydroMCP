// hydromcp:job.demo, a job that only waits: it takes its steps over the time asked and gives
// nothing, so a client's job view can be seen working without a model to train. Listed only
// when HYDRO_DEMO_JOBS=1 (the spike).

import { outcome } from "../gateway/outcome.ts";
import { JOBS, describeJob } from "../jobs/jobs.ts";
import type { OwnFunction } from "./functions.ts";

const wait = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

const positive = (v: unknown, fallback: number, name: string, whole = false): number => {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) throw new Error(`job.demo: params.${name} must be a ${whole ? "whole " : ""}number above 0.`);
  return n;
};

export const JOB_DEMO: OwnFunction = {
  name: "job.demo",
  topic: "Jobs",
  summary: "A test job that only waits, taking its steps over the time asked, so the progress of a job can be followed with check_job.",
  inputs: [
    {
      name: "params",
      role: "config",
      type: "Object",
      required: false,
      fields: [
        { name: "seconds", type: "number", required: false, default: "60", units: "s", description: "How long the job takes." },
        { name: "steps", type: "number", required: false, default: "30", description: "How many steps it takes them in." },
      ],
    },
  ],
  output: { kind: "job", description: "The job's id and where it is. Follow it with check_job." },
  example: { params: { seconds: 60, steps: 30 } },
  run({ params } = {}) {
    const seconds = positive(params?.seconds, 60, "seconds");
    const steps = positive(params?.steps, 30, "steps", true);
    const view = JOBS.start({
      function: "hydromcp:job.demo",
      label: `a test job of ${steps} steps over ${seconds} s`,
      total: steps,
      unit: "steps",
      async run(progress, signal) {
        for (let i = 1; i <= steps && !signal.aborted; i++) {
          await wait((seconds * 1000) / steps, signal);
          if (!signal.aborted) progress(i);
        }
        return { text: `It took its ${steps} steps and gave nothing, as a test job does.` };
      },
    });
    return outcome(
      { job: view.job, state: view.state, total: view.total, unit: view.unit },
      { note: `${describeJob(view)} Call check_job with job '${view.job}' to follow it.`, meta: { kind: "table" } },
    );
  },
};
