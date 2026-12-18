// Jobs and check_job's view: the registry's progress and time left, check_job and its
// page over MCP, the test job through the gateway, and the page itself in jsdom against a
// stand-in for the host's half of MCP Apps.

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { JSDOM } from "jsdom";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerContext } from "../src/context.ts";
import { createServer } from "../src/server.ts";
import { Jobs, describeJob, type JobView } from "../src/jobs/jobs.ts";
import { JOB_VIEW, jobPage, listHead, statusOf } from "../src/tools/jobs.ts";
import { waitOf } from "../src/jobs/start.ts";

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A job whose steps the test takes, on a clock the test moves. */
function controlled() {
  let t = Date.parse("2026-10-22T12:00:00Z");
  const jobs = new Jobs(() => t);
  let step: (n: number) => void = () => {};
  let finish: (v: { text: string }) => void = () => {};
  let fail: (e: Error) => void = () => {};
  let signal: AbortSignal | undefined;
  const view = jobs.start({
    function: "hydromcp:test",
    label: "a test",
    total: 10,
    unit: "epochs",
    run: (progress, s) =>
      new Promise((resolve, reject) => {
        step = progress;
        signal = s;
        finish = resolve;
        fail = reject;
      }),
  });
  return { jobs, view, id: view.job, step: (n: number) => step(n), finish: (text: string) => finish({ text }), fail: (m: string) => fail(new Error(m)), move: (s: number) => (t += s * 1000), signal: () => signal };
}

test("a job's time left is read from the rate of its steps so far", async () => {
  const j = controlled();
  assert.match(j.id, /^job-[0-9a-hjkmnp-tv-z]{8}$/);
  assert.equal(j.view.state, "running");
  await tick();
  assert.equal(j.jobs.view(j.id)!.secondsLeft, null, "unknown before a step is done");
  j.move(20);
  j.step(4);
  const v = j.jobs.view(j.id)!;
  assert.deepEqual([v.done, v.seconds, v.secondsLeft], [4, 20, 30]);
  assert.match(describeJob(v), /4 of 10 epochs \(40%\) in 20 s, about 30 s left/);
  j.move(10);
  j.finish("A model.");
  await tick();
  const done = j.jobs.view(j.id)!;
  assert.deepEqual([done.state, done.done, done.seconds, done.secondsLeft], ["done", 10, 30, 0]);
  assert.match(describeJob(done), /Done in 30 s\. A model\./);
});

test("a cancelled job stops its work and keeps its state when the work ends after", async () => {
  const j = controlled();
  await tick();
  j.move(5);
  j.step(2);
  const v = j.jobs.cancel(j.id)!;
  assert.equal(v.state, "cancelled");
  assert.equal(j.signal()!.aborted, true);
  j.step(5);
  j.finish("too late");
  await tick();
  assert.deepEqual([j.jobs.view(j.id)!.state, j.jobs.view(j.id)!.done], ["cancelled", 2]);
  assert.match(describeJob(j.jobs.view(j.id)!), /Stopped after 2 of 10 epochs, 5 s in, before it finished: nothing was kept\./);
});

test("a job that throws is failed, with its message", async () => {
  const j = controlled();
  await tick();
  j.fail("out of memory");
  await tick();
  const v = j.jobs.view(j.id)!;
  assert.deepEqual([v.state, v.error], ["failed", "out of memory"]);
  assert.equal(j.jobs.cancel(j.id)!.state, "failed", "an ended job is not cancelled");
});

// Over MCP --------------------------------------------------------------------------------

let ctx: ServerContext;
let client: Client;
let blobRoot: string;

before(async () => {
  process.env.HYDRO_DEMO_JOBS = "1";
  blobRoot = await mkdtemp(join(tmpdir(), "mcp-blob-"));
  ctx = new ServerContext({ blobRoot });
  await ctx.init();
  const server = await createServer(ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "jobs-test", version: "0.0.0" });
  await Promise.all([client.connect(c), server.connect(s)]);
});

after(async () => {
  delete process.env.HYDRO_DEMO_JOBS;
  await client.close();
  await ctx.close();
  await rm(blobRoot, { recursive: true, force: true });
});

const call = (name: string, args: Record<string, unknown>): Promise<any> => client.callTool({ name, arguments: args }) as Promise<any>;

test("check_job names its view, and the view is served as an MCP App page with its client inside", async () => {
  const { tools } = await client.listTools();
  const tool = tools.find((t) => t.name === "check_job")!;
  assert.ok(tool, "check_job is listed");
  assert.equal((tool._meta as any)?.ui?.resourceUri, JOB_VIEW);
  assert.equal((tool._meta as any)?.["ui/resourceUri"], JOB_VIEW, "the older key some hosts read");

  const { resources } = await client.listResources();
  assert.ok(resources.some((r) => r.uri === JOB_VIEW));
  const { contents } = await client.readResource({ uri: JOB_VIEW });
  assert.equal(contents[0].mimeType, RESOURCE_MIME_TYPE);
  const html = String((contents[0] as any).text);
  assert.ok(!html.includes("/*__EXT_APPS_BUNDLE__*/"), "the client is written in");
  assert.match(html, /globalThis\.ExtApps=\{[^}]*App:/);
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=|@import/i, "the page loads nothing from outside");
});

test("the test job runs through the gateway, and check_job follows it to its end", async () => {
  const started = await call("invoke_analysis_function", { id: "hydromcp:job.demo", inputs: { params: { seconds: 0.3, steps: 3 } } });
  assert.ok(!started.isError, started.content?.[0]?.text);
  const id = started.structuredContent.value.job as string;
  assert.match(started.content[0].text, new RegExp(`check_job with job '${id}'`));

  const running = await call("check_job", { job: id });
  assert.equal(running.structuredContent.jobs[0].state, "running");
  assert.match(running.content[0].text, /Running: \d of 3 steps/);

  await tick(500);
  const done = await call("check_job", { id }); // the job under another name
  const v = done.structuredContent.jobs[0] as JobView;
  assert.deepEqual([v.state, v.done, v.secondsLeft], ["done", 3, 0]);

  // Without a job, the jobs still running: an ended one is seen by its id, and a new chat is
  // not shown every run of the day.
  const later = (await call("invoke_analysis_function", { id: "hydromcp:job.demo", inputs: { params: { seconds: 30, steps: 10 } } })).structuredContent.value.job;
  const listed = (await call("check_job", {})).structuredContent.jobs.map((j: JobView) => j.job);
  assert.ok(listed.includes(later), "a running job is listed");
  assert.ok(!listed.includes(id), "an ended one is not");
  await call("check_job", { job: later, cancel: true });
  const none = await call("check_job", {});
  assert.ok(!none.structuredContent.jobs.some((j: JobView) => j.job === later));

  // status: those that have ended (written as a caller may write it), or all.
  const ended = await call("check_job", { status: "completed" });
  assert.equal(ended.structuredContent.status, "ended");
  const endedIds = ended.structuredContent.jobs.map((j: JobView) => j.job);
  assert.ok(endedIds.includes(id) && endedIds.includes(later), "the one done and the one stopped");
  assert.match(ended.content[0].text, /^\d+ ended/);
  assert.match(ended.content[0].text, new RegExp(`Job ${later} .*Stopped after`));
  assert.equal((await call("check_job", { status: "all" })).structuredContent.status, "all");
  assert.match((await call("check_job", { status: "sideways" })).content[0].text, /status is running \(the default\), ended or all; got "sideways"/);
});

test("a list's head: how many run, and the longest time left, which is when all are done", () => {
  const run = (o: Partial<JobView>): JobView => ({ job: "job-x", function: "f", label: "l", state: "running", done: 1, total: 4, unit: "steps", startedAt: "2026-10-26T12:00:00Z", seconds: 10, secondsLeft: 30, ...o }) as JobView;
  assert.equal(listHead([run({}), run({ secondsLeft: 95 })], "running", 0), "2 running · ETA 1 min 35 s");
  assert.equal(listHead([run({}), run({ secondsLeft: null })], "running", 0), "2 running · ETA 30 s · no ETA for 1");
  assert.equal(listHead([run({}), run({ state: "done", secondsLeft: 0 })], "all", 3), "1 running · ETA 30 s · 1 ended · 3 older not listed: see one by its id");
  assert.deepEqual(["in progress", "Running", undefined, "finished", "cancelled", "everything", "nope"].map(statusOf), ["running", "running", "running", "ended", "ended", "all", null]);
});

test("check_job with wait answers when the run ends, or when the wait is over, and says which", async () => {
  // Ends within the wait: the answer comes when it ends, not at the wait's end.
  const quick = (await call("invoke_analysis_function", { id: "hydromcp:job.demo", inputs: { params: { seconds: 1, steps: 2 } } })).structuredContent.value.job;
  const t0 = Date.now();
  const done = await call("check_job", { job: quick, wait: 20 });
  assert.equal(done.structuredContent.jobs[0].state, "done");
  assert.ok(Date.now() - t0 < 5000, `answered when the run ended, in ${Date.now() - t0} ms`);
  assert.doesNotMatch(done.content[0].text, /wait: 50/, "an ended run needs no more waiting");
  // Outlasts the wait: still running, said so, and how to go on waiting.
  const slow = (await call("invoke_analysis_function", { id: "hydromcp:job.demo", inputs: { params: { seconds: 30, steps: 10 } } })).structuredContent.value.job;
  const t1 = Date.now();
  const still = await call("check_job", { job: slow, wait: 1 });
  assert.ok(Date.now() - t1 >= 900);
  assert.equal(still.structuredContent.jobs[0].state, "running");
  assert.match(still.content[0].text, /Still running after waiting 1 s\. To carry on when it ends, in this turn, call check_job with this job and wait: 50/);
  // Without a job: until every running job has ended.
  const listed = await call("check_job", { wait: 1 });
  assert.match(listed.content[0].text, /Some still running after waiting 1 s\./);
  assert.match(listed.content[0].text, /call check_job without job and with wait: 50 until none is running/);
  await call("check_job", { job: slow, cancel: true });
  assert.equal((await call("check_job", { job: slow, wait: "1" })).structuredContent.jobs[0].state, "cancelled", "a wait written as text is read");
  assert.match((await call("check_job", { job: slow, wait: -1 })).content[0].text, /wait is the seconds to wait for the run to end/);
});

test("check_job refuses a job it does not know, and a cancel with no job", async () => {
  const unknown = await call("check_job", { job: "job-zzzzzzzz" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /^Error: No job 'job-zzzzzzzz'\. (The jobs running are job-.*|No job is running\.) A job's id is in the reply of the call that started it\.$/);
  const bare = await call("check_job", { cancel: true });
  assert.equal(bare.isError, true);
});

test("a running test job is stopped by check_job's cancel", async () => {
  const started = await call("invoke_analysis_function", { id: "hydromcp:job.demo", inputs: { params: { seconds: 30, steps: 10 } } });
  const id = started.structuredContent.value.job;
  const stopped = await call("check_job", { job: id, cancel: true });
  assert.equal(stopped.structuredContent.jobs[0].state, "cancelled");
});

// The page ---------------------------------------------------------------------------------

const job = (o: Partial<JobView>): JobView => ({
  job: "job-abcdefgh", function: "hydromcp:nn.train", label: "flow learned from rain", state: "running",
  done: 4, total: 10, unit: "epochs", startedAt: "2026-10-22T12:00:00Z", seconds: 20, secondsLeft: 30, ...o,
});
const reply = (...jobs: JobView[]) => ({ content: [{ type: "text", text: "" }], structuredContent: { jobs } });

/** The page in jsdom, its MCP Apps client replaced by a stand-in that records the page's calls
 *  and answers check_job with what the test sets. jsdom runs no module scripts, so the page's
 *  script runs as a classic one, which it is written to allow. */
const pages: { close(): void }[] = [];
afterEach(() => pages.splice(0).forEach((p) => p.close()));

function openPage(answer: (args: any) => unknown) {
  const host: any = { calls: [] as any[], told: [] as any[], app: null };
  pages.push(host);
  class App {
    constructor() { host.app = this; }
    connect() { return Promise.resolve(); }
    getHostContext() { return { theme: "dark", styles: { variables: { "--color-text-primary": "#eee" } } }; }
    callServerTool(p: any) { host.calls.push(p.arguments); return Promise.resolve(answer(p.arguments)); }
    updateModelContext(p: any) { host.told.push(p); return Promise.resolve({}); }
  }
  const html = readFileSync(new URL("../src/views/job.html", import.meta.url), "utf8")
    .replaceAll('<script type="module">', "<script>")
    .replace("/*__EXT_APPS_BUNDLE__*/", "globalThis.ExtApps = window.__ext;");
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(w: any) {
      w.__ext = { App, applyDocumentTheme: (t: string) => (host.theme = t), applyHostStyleVariables: (v: any) => (host.vars = v), applyHostFonts: () => {} };
    },
  });
  host.doc = dom.window.document;
  // The cards' text: the body's would include the scripts'.
  host.text = () => dom.window.document.getElementById("jobs")!.textContent!.replace(/\s+/g, " ");
  host.poll = () => dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  host.close = () => dom.window.close();
  return host;
}

test("the page draws a running job as a bar with the time left, in the host's theme", async () => {
  const page = openPage(() => reply(job({})));
  await tick();
  assert.equal(page.theme, "dark");
  page.app.ontoolinput({ arguments: { job: "job-abcdefgh" } });
  page.app.ontoolresult(reply(job({})));
  const text = page.text();
  assert.match(text, /Flow learned from rain/);
  assert.match(text, /hydromcp:nn\.train/);
  assert.match(text, /Running/);
  // The per cent at the bar's end, and under the bar the time left alone: not the steps, not the time so far.
  assert.equal(page.doc.querySelector(".barrow .pct").textContent, "40%");
  assert.doesNotMatch(text, /4 of 10 epochs|so far/);
  assert.match(text, /about 30 s left/);
  assert.equal(page.doc.querySelector(".fill").style.width, "40%");
  assert.equal(page.doc.querySelector(".foot button").textContent, "Stop");
});

test("the page follows its job, and tells the model once when it ends", async () => {
  let state: JobView = job({});
  const page = openPage(() => reply(state));
  await tick();
  page.app.ontoolinput({ arguments: { job: "job-abcdefgh" } });
  page.app.ontoolresult(reply(state));
  state = job({ state: "done", done: 10, seconds: 50, secondsLeft: 0, result: { text: "Stored as ws://k3f9x2q." } });
  page.poll();
  await tick();
  assert.deepEqual({ ...page.calls.at(-1) }, { job: "job-abcdefgh", poll: true });
  assert.match(page.text(), /Done/);
  assert.match(page.text(), /Stored as ws:\/\/k3f9x2q\./);
  assert.equal(page.doc.querySelector(".foot button"), null, "no Stop once ended");
  assert.equal(page.told.length, 1);
  assert.match(page.told[0].content[0].text, /job-abcdefgh .* is done, in 50 s\. Stored as ws:\/\/k3f9x2q\./);
  page.poll();
  await tick();
  assert.equal(page.told.length, 1, "told once");
});

test("Stop asks first, then cancels the job and tells the model the user stopped it", async () => {
  const page = openPage((args) => reply(args.cancel ? job({ state: "cancelled", secondsLeft: 0 }) : job({})));
  await tick();
  page.app.ontoolinput({ arguments: { job: "job-abcdefgh" } });
  page.app.ontoolresult(reply(job({})));
  page.doc.querySelector(".foot button").click();
  assert.equal(page.calls.length, 0, "the first click only asks");
  assert.equal(page.doc.querySelector(".foot button").textContent, "Stop this job?");
  page.doc.querySelector(".foot button").click();
  // At once, before the server answers: Stopping.
  assert.equal(page.doc.querySelector(".chip").textContent, "Stopping");
  assert.match(page.text(), /Stopping after this epoch…/);
  await tick();
  assert.deepEqual({ ...page.calls.at(-1) }, { job: "job-abcdefgh", cancel: true, poll: true });
  // Once it has ended: Stopped.
  assert.equal(page.doc.querySelector(".chip").textContent, "Stopped");
  assert.doesNotMatch(page.text(), /Cancelled/);
  assert.match(page.told[0].content[0].text, /stopped by the user after 4 of 10 epochs/);
});

test("the page shows a job waiting its turn, where a run is inside its epoch, and that a stop is under way", async () => {
  const page = openPage(() => reply(job({})));
  await tick();
  page.app.ontoolresult(reply(job({ state: "waiting", done: 0, seconds: 3, secondsLeft: null, ahead: 2 })));
  assert.match(page.text(), /Waiting/);
  assert.match(page.text(), /waiting: 2 run\(s\) ahead of it/);
  assert.equal(page.doc.querySelector(".foot button").textContent, "Stop", "a waiting job can be stopped");
  page.app.ontoolresult(reply(job({ secondsLeft: null, done: 0, detail: "epoch 1: batch 40 of 120" })));
  assert.match(page.text(), /time left known after the first epoch/);
  assert.match(page.text(), /epoch 1: batch 40 of 120/);
  page.app.ontoolresult(reply(job({ cancelling: true, detail: "epoch 5: batch 3 of 120 · held-out loss 0.21" })));
  assert.match(page.text(), /Stopping after this epoch…/);
  assert.equal(page.doc.querySelector(".chip").textContent, "Stopping");
  assert.equal(page.doc.querySelector(".foot button"), null, "no second Stop");
});

test("a run stopped by the user that kept its model shows as stopped, with the model's handle", async () => {
  let state: JobView = job({});
  const page = openPage(() => reply(state));
  await tick();
  page.app.ontoolinput({ arguments: { job: "job-abcdefgh" } });
  page.app.ontoolresult(reply(state));
  state = job({ state: "cancelled", done: 4, secondsLeft: 0, result: { text: "Model stored as ws://k3f9x2q: kept epoch 4 of 4.", handle: "ws://k3f9x2q" } });
  page.poll();
  await tick();
  assert.match(page.text(), /Stopped/);
  assert.doesNotMatch(page.text(), /Cancelled/);
  assert.match(page.text(), /kept epoch 4 of 4/);
  assert.equal(page.doc.querySelector(".handle").textContent, "ws://k3f9x2q");
  assert.match(page.told[0].content[0].text, /stopped by the user after 4 of 10 epochs\. Model stored as ws:\/\/k3f9x2q/);
});

test("the page shows a run that does not count its steps by its time alone, a per cent as one figure, and no Stop where a job cannot be stopped", async () => {
  const page = openPage(() => reply(job({})));
  await tick();
  page.app.ontoolresult(reply(job({ function: "raster.fillSinks", label: "raster.fillSinks on ws://k3f9x2q", total: 0, done: 0, unit: "steps", secondsLeft: null })));
  // No per cent and no time left: its time so far at the bar's end, and nothing under it.
  assert.equal(page.doc.querySelector(".barrow .pct").textContent, "20 s");
  assert.doesNotMatch(page.text(), /of 0|%|left/);
  assert.ok(page.doc.querySelector(".bar").classList.contains("uncounted"));
  assert.equal(page.doc.querySelector(".bar").getAttribute("aria-valuenow"), null, "no value: an indeterminate bar");
  page.app.ontoolresult(reply(job({ function: "gdal.vector.grid.invdist", total: 100, done: 40, unit: "%", secondsLeft: 12 })));
  assert.match(page.text(), /40%/);
  assert.doesNotMatch(page.text(), /40 of 100/);
  assert.match(page.text(), /about 12 s left/);
  page.app.ontoolresult(reply(job({ function: "retrieve_data", label: "aorc point-data", total: 0, done: 0, secondsLeft: null, stoppable: false })));
  assert.equal(page.doc.querySelector(".foot button"), null, "a read in the server's process cannot be stopped");
});

test("check_job without a job: one card, a bar for each job and no figures, and one time left, the longest", async () => {
  const listReply = (...jobs: JobView[]) => ({ content: [{ type: "text", text: "" }], structuredContent: { jobs, status: "running" } });
  const a = job({ job: "job-aaaaaaaa", label: "AORC precipitation at 41.66, -91.53", secondsLeft: 30 });
  const b = job({ job: "job-bbbbbbbb", label: "AORC temperature at 41.66, -91.53", done: 2, secondsLeft: 90 });
  const c = job({ job: "job-cccccccc", function: "raster.fillSinks", label: "raster.fillSinks on ws://k3f9x2q", total: 0, done: 0, unit: "steps", secondsLeft: null });
  let state = [a, b, c];
  const page = openPage(() => listReply(...state));
  await tick();
  page.app.ontoolinput({ arguments: {} });
  page.app.ontoolresult(listReply(...state));
  assert.equal(page.doc.querySelectorAll(".jobrow").length, 3, "one card, a row for each job");
  assert.equal(page.doc.querySelectorAll(".job.list").length, 1);
  assert.match(page.text(), /^3 running · ETA 1 min 30 s · no ETA for 1/);
  assert.doesNotMatch(page.text(), /%|epochs/, "no figures in the rows");
  // A row opens to the job's own card, with its Stop.
  page.doc.querySelectorAll(".jobrow")[0].click();
  assert.match(page.text(), /40%/);
  assert.equal(page.doc.querySelector(".inner .foot button").textContent, "Stop");
  // Its asking names the jobs it shows, so one that has ended comes back ended.
  state = [b, c];
  page.poll();
  await tick();
  assert.deepEqual([...page.calls.at(-1).include], ["job-aaaaaaaa", "job-bbbbbbbb", "job-cccccccc"]);
  assert.equal(page.calls.at(-1).poll, true);
  state = [b, c, job({ job: "job-aaaaaaaa", label: "AORC precipitation at 41.66, -91.53", state: "done", done: 10, secondsLeft: 0, result: { text: "Stored as ws://k3f9x2q." } })];
  page.poll();
  await tick();
  assert.match(page.text(), /^2 running · .* · 1 ended/);
  assert.equal(page.doc.querySelectorAll(".jobrow .chip.done").length, 1);
  assert.match(page.told[0].content[0].text, /job-aaaaaaaa .* is done/);
});

test("the page shows a refusal from check_job, and a job that failed", async () => {
  const page = openPage(() => ({ isError: true, content: [{ type: "text", text: "Error: No job 'job-x'." }] }));
  await tick();
  page.app.ontoolresult({ isError: true, content: [{ type: "text", text: "Error: No job 'job-x'." }] });
  assert.match(page.text(), /No job 'job-x'/);
  page.app.ontoolresult(reply(job({ state: "failed", error: "out of memory", secondsLeft: 0 })));
  assert.match(page.text(), /Failed/);
  assert.match(page.text(), /out of memory/);
});

test("the served page's scripts parse as the modules a browser runs them as", async () => {
  // As modules, not function bodies: a top-level name declared twice in one module is an error
  // a function body allows, and the client's `el` beside the page's own stopped the page in
  // Claude Desktop (2026-10-23) while new Function() passed it.
  const scripts = [...jobPage().matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2, "the client and the page, each a module of its own");
  const dir = await mkdtemp(join(tmpdir(), "job-page-"));
  try {
    scripts.forEach((code, i) => {
      const file = join(dir, `script-${i}.mjs`);
      writeFileSync(file, code);
      const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
      assert.equal(r.status, 0, `script ${i}: ${r.stderr}`);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a call's wait, when it gives none, is the server's HYDRO_JOB_WAIT_S, 30 unless set", () => {
  const fail = (m: string) => new Error(m);
  const before = process.env.HYDRO_JOB_WAIT_S;
  try {
    delete process.env.HYDRO_JOB_WAIT_S;
    assert.equal(waitOf(fail, undefined), 30);
    process.env.HYDRO_JOB_WAIT_S = "12";
    assert.equal(waitOf(fail, undefined), 12, "read at each call");
    assert.equal(waitOf(fail, 0), 0, "a call's own wait comes first");
    process.env.HYDRO_JOB_WAIT_S = "soon";
    assert.equal(waitOf(fail, undefined), 30, "a setting that is no number is not read");
    assert.throws(() => waitOf(fail, -1), /args\.wait is -1/);
  } finally {
    if (before === undefined) delete process.env.HYDRO_JOB_WAIT_S;
    else process.env.HYDRO_JOB_WAIT_S = before;
  }
});

test("× folds a card to one line that stays current, and Show unfolds it; the run is not stopped", async () => {
  let state: JobView = job({ views: 1 });
  const page = openPage(() => reply(state));
  await tick();
  page.app.ontoolinput({ arguments: { job: "job-abcdefgh" } });
  page.app.ontoolresult(reply(state));
  page.doc.querySelector("button.fold").click();
  assert.match(page.text(), /^Flow learned from rain · 40% · about 30 s left/);
  assert.equal(page.doc.querySelector(".bar"), null);
  state = job({ views: 1, done: 6, secondsLeft: 20 });
  page.poll();
  await tick();
  assert.match(page.text(), /60% · about 20 s left/, "kept current while folded");
  assert.ok(!page.calls.some((c: any) => c.cancel), "folding stops nothing");
  page.doc.querySelector(".line button").click();
  assert.ok(page.doc.querySelector(".bar"), "unfolded");
});

test("a card folds away when a newer one follows the same job, and only the newer tells the model how it ended", async () => {
  let state: JobView = job({ views: 1 });
  const page = openPage(() => reply(state));
  await tick();
  page.app.ontoolinput({ arguments: { job: "job-abcdefgh" } });
  page.app.ontoolresult(reply(state));
  // The model called check_job again: a second card was drawn.
  state = job({ views: 2, done: 5 });
  page.poll();
  await tick();
  assert.match(page.text(), /Flow learned from rain · followed in a newer card below/);
  state = job({ views: 2, state: "done", done: 10, secondsLeft: 0, result: { text: "Stored." } });
  page.poll();
  await tick();
  assert.equal(page.told.length, 0, "the older card says nothing");
});

test("check_job numbers the cards it draws of a job (a card's own asking is no card), and tells a client that draws views not to ask again", async () => {
  const started = await call("invoke_analysis_function", { id: "hydromcp:job.demo", inputs: { params: { seconds: 30, steps: 10 } } });
  const id = started.structuredContent.value.job;
  const first = (await call("check_job", { job: id })).structuredContent.jobs[0].views;
  const polled = (await call("check_job", { job: id, poll: true })).structuredContent.jobs[0].views;
  const second = await call("check_job", { job: id });
  assert.deepEqual([polled, second.structuredContent.jobs[0].views], [first, first + 1]);
  assert.doesNotMatch(second.content[0].text, /no need to call check_job again/, "a client that draws no views is told nothing of a card");

  // A client that draws views (MCP Apps), as Claude Desktop says it does when it connects.
  const server = await createServer(ctx);
  const [c, sv] = InMemoryTransport.createLinkedPair();
  const viewer = new Client({ name: "views", version: "0" }, { capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] } } } } as never);
  await Promise.all([viewer.connect(c), server.connect(sv)]);
  try {
    const seen: any = await viewer.callTool({ name: "check_job", arguments: { job: id } });
    assert.match(seen.content[0].text, /Its card keeps itself current\./);
    assert.match(seen.content[0].text, /To carry on when it ends, in this turn, call check_job with this job and wait: 50/);
  } finally {
    await viewer.close();
    await call("check_job", { job: id, cancel: true });
  }
});

test("a run with no count but an estimate from earlier runs fills by its time, and says so; a counted one before its first step says where its time left is from", async () => {
  const page = openPage(() => reply(job({})));
  await tick();
  page.app.ontoolresult(reply(job({ function: "raster.fillSinks", total: 0, done: 0, unit: "steps", secondsLeft: 60, estimate: { seconds: 80, runs: 3 }, estimated: true })));
  assert.match(page.text(), /about 1 min 0 s left, estimated from 3 earlier run\(s\)/);
  assert.ok(page.doc.querySelector(".bar").classList.contains("estimated"));
  assert.ok(Math.abs(parseFloat(page.doc.querySelector(".fill").style.width) - 25) < 0.5, "a quarter of the estimate");
  page.app.ontoolresult(reply(job({ done: 0, secondsLeft: 50, estimate: { seconds: 50, runs: 2 }, estimated: true })));
  assert.match(page.text(), /about 50 s left, from earlier runs/);
});
