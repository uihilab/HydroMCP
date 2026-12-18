// Session & provenance tools — the earliest surfaceable surface. These let a
// client create/inspect sessions, describe a handle without fetching its payload,
// and read the provenance log.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerContext } from "../context.ts";
import { describeHandle, textReply } from "../lib/tool-io.ts";
import { cardPart, DATA_CARD_META } from "../cards/register.ts";

const short = (text: string, most = 120): string => (text.length > most ? `${text.slice(0, most)}…` : text);

export function registerSessionTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "ping",
    {
      title: "Ping",
      description: "Liveness check. Returns 'pong' and the active session id.",
      inputSchema: {},
    },
    async () => {
      const session = await ctx.session();
      return textReply(`pong (session ${session})`, { ok: true, session });
    }
  );

  server.registerTool(
    "create_session",
    {
      title: "Create session",
      description:
        "Start a fresh workspace session and make it the active one. Artifacts and provenance " +
        "are scoped to a session. Returns the new session id.",
      inputSchema: {},
    },
    async () => {
      const session = await ctx.store.createSession();
      ctx.setCurrent(session);
      return textReply(`Created and activated session ${session}`, { session });
    }
  );

  server.registerTool(
    "describe_handle",
    {
      title: "Describe handle",
      description:
        "Return the descriptor (kind, units, shape, summary, preview) for a workspace handle " +
        "WITHOUT loading its full payload. Use this to reason about a large artifact cheaply.",
      inputSchema: z.object({ handle: z.string().describe("A ws:// workspace handle") }).passthrough() as never, // `part`, the data card's own reads, is not described
      _meta: DATA_CARD_META,
    },
    (async (args: { handle: string; part?: unknown }) => {
      if (args.part !== undefined) return cardPart(ctx, args.handle, args.part);
      const d = await ctx.store.getDescriptor(args.handle);
      return textReply(describeHandle(d), { descriptor: d as unknown as Record<string, unknown> });
    }) as never
  );

  server.registerTool(
    "get_scope",
    {
      title: "Get analysis scope",
      description:
        "Return what this session's analysis is about: the question, site, basin, period, target " +
        "quantity, units, vertical datum and chosen method. Read it at the start of a turn so a " +
        "long analysis keeps working on the same site, period and quantity.",
      inputSchema: {
        session: z.string().optional().describe("Session id; defaults to the active session"),
      },
    },
    async ({ session }) => {
      const sid = await ctx.session(session);
      const scope = await ctx.store.getScope(sid);
      if (!scope) return textReply("No scope set for this session yet.", { session: sid, scope: null });
      const lines = Object.entries(scope)
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => `  ${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
      return textReply(`Scope for ${sid}:\n${lines.join("\n")}`, {
        session: sid,
        scope: scope as unknown as Record<string, unknown>,
      });
    }
  );

  server.registerTool(
    "set_scope",
    {
      title: "Set analysis scope",
      description:
        "Record what this analysis is about. Fields merge — pass only what you are setting or " +
        "changing, and the rest is left alone. Set the site, period and target quantity as soon as " +
        "they are known, and the method once chosen, so later steps and the final report agree on them.",
      inputSchema: {
        question: z.string().optional().describe("The problem in the user's own words."),
        site: z.string().optional().describe("Station identifier, e.g. 'usgs:05454500'."),
        basin: z.record(z.any()).optional().describe("GeoJSON geometry of the study area."),
        start_date: z.string().optional().describe("ISO date, e.g. '1990-10-01'."),
        end_date: z.string().optional().describe("ISO date."),
        standard_name: z.string().optional().describe("Target quantity, e.g. 'discharge'."),
        units: z.string().optional().describe("Units the answer should be reported in, e.g. 'ft3/s'."),
        vertical_datum: z.string().optional().describe("e.g. 'NAVD88', for stage or elevation work."),
        method: z.string().optional().describe("Chosen procedure, e.g. 'usgs-b17c@1'."),
        notes: z.string().optional().describe("Constraints or assumptions worth carrying."),
        session: z.string().optional(),
      },
    },
    async ({ session, ...patch }) => {
      const sid = await ctx.session(session);
      const scope = await ctx.store.setScope(sid, patch);
      const set = Object.keys(patch).filter((k) => (patch as Record<string, unknown>)[k] !== undefined);
      return textReply(`Scope updated (${set.join(", ") || "no fields"}).`, {
        session: sid,
        scope: scope as unknown as Record<string, unknown>,
      });
    }
  );

  server.registerTool(
    "get_lineage",
    {
      title: "Get session lineage",
      description:
        "Return the provenance log for a session: every tool invocation with its params, input/" +
        "output handles, duration, status, and a result given inline — oldest first. This is the reproducibility record.",
      inputSchema: {
        session: z.string().optional().describe("Session id; defaults to the active session"),
      },
    },
    async ({ session }) => {
      const sid = await ctx.session(session);
      const rows = await ctx.store.lineage(sid);
      const lines = rows.map(
        (r, i) =>
          `${i + 1}. ${r.tool} [${r.status}]` +
          (r.output_handles?.length ? ` → ${r.output_handles.join(", ")}` : "") +
          // A result given inline, which is stored nowhere else, in short.
          (r.result != null ? ` = ${short(JSON.stringify(r.result))}` : "") +
          (r.duration_ms != null ? ` (${r.duration_ms}ms)` : "")
      );
      const text = rows.length ? lines.join("\n") : "(no invocations yet)";
      return textReply(text, { session: sid, count: rows.length, invocations: rows as unknown[] });
    }
  );
}
