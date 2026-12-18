// check_job: where a job is, and stopping it. Its definition names a view,
// ui://hydromcp/job.html, which a client that draws views (MCP Apps: Claude Desktop, VS Code,
// ChatGPT and others) shows beside the call: a bar with the time left, kept current by the page
// calling check_job itself. A client without views reads the same reply as text.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getUiCapability, registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { ServerContext } from "../context.ts";
import { JOBS, clock, describeJob, type JobView, type Jobs } from "../jobs/jobs.ts";
import { FOLLOW_WAIT_S, waitWords } from "../jobs/start.ts";
import { errorReply, textReply, type ToolReply } from "../lib/tool-io.ts";

export const JOB_VIEW = "ui://hydromcp/job.html";

/** Other names a caller may give the job by. */
const JOB_NAMES = ["id", "jobId", "job_id", "handle"];

/** The jobs a list without a job shows, from what a caller may write for it; null if not understood. */
export function statusOf(given: unknown): "running" | "ended" | "all" | null {
  if (given === undefined || given === null || given === "") return "running";
  const s = String(given).trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (/^(running|in progress|active|live|waiting|pending|queued|current|ongoing)$/.test(s)) return "running";
  if (/^(ended|done|finished|completed?|failed|stopped|cancell?ed|lost|past|history|old)$/.test(s)) return "ended";
  if (/^(all|any|every|everything|both)$/.test(s)) return "all";
  return null;
}

/** The most ended jobs a list gives: the newest. One past it is seen by its id. */
const LIST_MAX = 20;

const isLive = (v: JobView) => v.state === "running" || v.state === "waiting";

/** A list in a line: how many, and the ETA: the longest time left among those running. */
export function listHead(jobs: JobView[], status: "running" | "ended" | "all", more: number): string {
  const live = jobs.filter(isLive);
  const known = live.filter((j) => j.secondsLeft !== null).map((j) => j.secondsLeft as number);
  const unknown = live.length - known.length;
  const parts: string[] = [];
  if (live.length) {
    parts.push(`${live.length} running`);
    if (known.length) parts.push(`ETA ${clock(Math.max(...known))}`);
    if (unknown) parts.push(`no ETA for ${unknown}`);
  }
  const ended = jobs.length - live.length;
  if (status !== "running" && ended) parts.push(`${ended} ended`);
  if (more) parts.push(`${more} older not listed: see one by its id`);
  return parts.join(" · ");
}

let page: string | undefined;
let client: string | undefined;

/** The MCP Apps client for a view's page: a page may load nothing from outside, so the client
 *  cannot come from a CDN. Its module's closing `export {...}` becomes `globalThis.ExtApps =
 *  {...}`, which the page reads. */
export function extAppsBundle(): string {
  if (client) return client;
  const require = createRequire(import.meta.url);
  client = readFileSync(require.resolve("@modelcontextprotocol/ext-apps/app-with-deps"), "utf8").replace(
    /export\{([^}]+)\};?\s*$/,
    (_, body: string) =>
      "globalThis.ExtApps={" +
      body
        .split(",")
        .map((p) => {
          const [local, exported] = p.split(" as ").map((s) => s.trim());
          return `${exported ?? local}:${local}`;
        })
        .join(",") +
      "};",
  );
  return client;
}

/** The view's page, with the MCP Apps client written into it. */
export function jobPage(): string {
  if (page) return page;
  const html = readFileSync(new URL("../views/job.html", import.meta.url), "utf8");
  page = html.replace("/*__EXT_APPS_BUNDLE__*/", () => extAppsBundle());
  return page;
}

/** Whether the client draws views (MCP Apps), as it said when it connected. */
export function drawsViews(server: McpServer): boolean {
  return getUiCapability(server.server.getClientCapabilities() as never)?.mimeTypes?.includes(RESOURCE_MIME_TYPE) ?? false;
}

export function registerJobTools(server: McpServer, ctx: ServerContext, jobs: Jobs = JOBS): void {
  // The cards drawn of each job: a call of the model's is a card more; a card's own asking
  // (`poll`, sent by the page and not described) is not. Held in this process: a card numbered
  // by one before a restart folds no other.
  const cards = new Map<string, number>();
  const numbered = (v: JobView, poll: boolean): JobView => {
    if (!poll) cards.set(v.job, (cards.get(v.job) ?? 0) + 1);
    return { ...v, views: cards.get(v.job) ?? 0 };
  };
  const live = (v: JobView) => v.state === "running" || v.state === "waiting";
  // What to do to carry on when a run ends: wait on it, in the same turn.
  const CARD = " Its card keeps itself current. To follow several jobs, call check_job once without job: one card lists them all.";
  const LIST_CARD = " Its card shows these runs as one list and keeps itself current.";
  const ONE_WAIT = ` ${waitWords("check_job with this job")}`;
  const LIST_WAIT = ` To carry on when they have all ended, in this turn, call check_job without job and with wait: ${FOLLOW_WAIT_S} until none is running.`;
  /** Until `ended()` or `seconds` have passed, or the call is cancelled: checked each second. */
  const waitFor = async (seconds: number, ended: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> => {
    const until = Date.now() + seconds * 1000;
    for (;;) {
      if (await ended()) return true;
      if (Date.now() >= until || signal?.aborted) return false;
      await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, until - Date.now()))));
    }
  };
  // A job of this process (the test job) is in `jobs`; one of the geo service in ctx.jobs.
  const find = async (id: string, cancel: boolean): Promise<JobView | undefined> =>
    (cancel ? jobs.cancel(id) : jobs.view(id)) ?? (cancel ? ctx.jobs.cancel(ctx, id) : ctx.jobs.view(ctx, id));
  // Without a job, the jobs still running, and none that ended before: the server cannot tell one
  // chat from another (Claude Desktop runs one process for all of them), and a new chat was shown
  // every finished run of the day (2026-10-23). An ended job is seen by its id.
  // The list, its wait and the ids a refusal names hold the jobs of the sessions this process has
  // used (ctx.sessions(), 2026-11-23): the job table holds the jobs of every process on the
  // database, and two evaluation runs in one container listed and waited on each other's jobs.
  // A job named by its id is shown to any process (Claude Desktop runs two on the same jobs, and
  // a card's own asking may reach either), and stopped by a process that has used its session.
  const running = async (): Promise<JobView[]> =>
    [...jobs.list().filter((j) => j.state === "running" || j.state === "waiting"), ...(await ctx.jobs.running(ctx, ctx.sessions()))].sort(
      (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)
    );

  registerAppTool(
    server,
    "check_job",
    {
      title: "Follow or stop a long-running job",
      description:
        "Follow long-running work such as large data retrievals, model training and slower geo ops. These return a job id instead of a result. " +
        "Use it when a call hands back a job, when the user asks how work is going or wants it stopped, or to list jobs (in progress by default). " +
        "Call it with wait to wait for the job to complete before continuing.",
      inputSchema: z
        .object({
          job: z.string().optional().describe("The job's id; without it, a list of jobs."),
          status: z.string().optional().describe("Without job: running (the default), ended or all."),
          wait: z.coerce.number().optional().describe("Seconds to wait for the job to complete before sending its progress to the client (without a job: until every running job completes). 50 stays under most clients' time limit."),
          cancel: z.boolean().optional().describe("Stop the job."),
        })
        .passthrough() as never, // a Zod object, so names it lacks are kept; the helper's types take only a shape
      _meta: { ui: { resourceUri: JOB_VIEW } },
    },
    (async (args: Record<string, unknown>, extra?: { signal?: AbortSignal }): Promise<ToolReply> => {
      const given = args.job ?? JOB_NAMES.map((n) => args[n]).find((v) => typeof v === "string");
      const id = typeof given === "string" ? given.trim() : undefined;
      const cancel = args.cancel === true || args.cancel === "true";
      const poll = args.poll === true;
      const views = drawsViews(server);
      // wait: true is the suggested wait; a number, that many seconds; none, an answer at once.
      const waitS = args.wait === undefined || args.wait === false ? 0 : args.wait === true ? FOLLOW_WAIT_S : Number(args.wait);
      if (!Number.isFinite(waitS) || waitS < 0) return errorReply(`wait is the seconds to wait for the run to end, 0 or more; got ${JSON.stringify(args.wait)}.`);
      try {
        if (!id) {
          if (cancel) return errorReply("cancel needs the job to stop: check_job with job and cancel: true.");
          const status = statusOf(args.status);
          if (!status) return errorReply(`status is running (the default), ended or all; got ${JSON.stringify(args.status)}.`);
          // With wait: until every job running now has ended. Those that end are listed, ended.
          let waited: { ids: string[]; all: boolean } | undefined;
          if (waitS > 0 && !poll) {
            const ids = (await running()).map((j) => j.job);
            const all = await waitFor(waitS, async () => (await Promise.all(ids.map((j) => find(j, false)))).every((v) => !v || !isLive(v)), extra?.signal);
            waited = { ids, all };
          }
          // Running jobs are always listed, whatever their age; ended ones, the newest LIST_MAX.
          const live = status === "ended" ? [] : await running();
          let ended: JobView[] = [];
          let more = 0;
          if (status !== "running") {
            const local = jobs.list().filter((j) => !isLive(j));
            const stored = await ctx.jobs.ended(LIST_MAX, ctx.sessions());
            ended = [...local, ...stored.views].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0, LIST_MAX);
            more = local.length + stored.total - ended.length;
          }
          // The view's own asking names the jobs it shows, so that one that has ended since is
          // given ended, not left out (`include`, not described).
          const seen = new Set([...live, ...ended].map((j) => j.job));
          const asked = [...(Array.isArray(args.include) ? args.include : []), ...(waited?.ids ?? [])].filter((x, i, a): x is string => typeof x === "string" && !seen.has(x) && a.indexOf(x) === i);
          const followed = (await Promise.all(asked.map((j) => find(j, false)))).filter((v): v is JobView => !!v);
          const listed = [...live, ...ended, ...followed].map((v) => numbered(v, poll));
          if (!listed.length) {
            const none = status === "running" ? "No job is running." : status === "ended" ? "No job has ended." : "No job has been started.";
            return textReply(`${none} A job is seen by its id: check_job with job.${status === "running" ? " Those that have ended: check_job with status ended." : ""}`, { jobs: [], status });
          }
          const head = listHead(listed, status, more);
          const after = waited ? (waited.all ? ` Waited until all ${waited.ids.length} had ended.` : ` Some still running after waiting ${waitS} s.`) : "";
          const text = `${head}.${after}\n` + listed.map(describeJob).join("\n") + (listed.some(isLive) ? (views ? LIST_CARD : "") + LIST_WAIT : "");
          return textReply(text, { jobs: listed, status, head, ...(more ? { more } : {}) });
        }
        // A stop is for a job of this process's sessions (2026-11-23). In Claude Desktop a Stop
        // that reaches the process that has not used the job's session is refused in these words.
        if (cancel && !jobs.view(id)) {
          const startedIn = await ctx.jobs.sessionOf(id);
          if (startedIn !== undefined && !ctx.sessions().includes(startedIn)) {
            return errorReply(`Job ${id} was started in another session, and this server stops the jobs of its own sessions. check_job with job shows where it is.`);
          }
        }
        let view = await find(id, cancel);
        // With wait: until the run ends, or the seconds have passed.
        let stillAfter = 0;
        if (view && waitS > 0 && !cancel && !poll && live(view)) {
          let last: JobView | undefined = view;
          const ended = await waitFor(waitS, async () => {
            last = (await find(id, false)) ?? last;
            return !last || !live(last);
          }, extra?.signal);
          view = last;
          if (!ended) stillAfter = waitS;
        }
        if (!view) {
          const known = (await running()).map((j) => j.job);
          return errorReply(`No job '${id}'. ${known.length ? `The jobs running are ${known.join(", ")}.` : "No job is running."} A job's id is in the reply of the call that started it.`);
        }
        const shown = numbered(view, poll);
        const still = stillAfter ? ` Still running after waiting ${stillAfter} s.` : "";
        return textReply(describeJob(shown) + still + (live(shown) ? (views ? CARD : "") + ONE_WAIT : ""), { jobs: [shown] });
      } catch (e) {
        return errorReply(`check_job failed: ${(e as Error).message}`);
      }
    }) as never,
  );

  registerAppResource(server, "Job progress", JOB_VIEW, { description: "A job's progress, kept current." }, async () => ({
    contents: [{ uri: JOB_VIEW, mimeType: RESOURCE_MIME_TYPE, text: jobPage() }],
  }));
}
