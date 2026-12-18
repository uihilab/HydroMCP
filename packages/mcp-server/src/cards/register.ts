// The data card's page and what it reads: the page, ui://hydromcp/data.html, named
// by the tools that store or give back data; describe_handle's `part`, the card's own reads; and
// stored results as resources, for a host's Download.

import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { ServerContext } from "../context.ts";
import { errorReply, textReply, type ToolReply } from "../lib/tool-io.ts";
import { extAppsBundle } from "../tools/jobs.ts";
import { readLayer } from "../tools/map.ts";
import { ARTIFACT_URI, DATA_VIEW, artifactUri, dataCard, dataFile, dataPreview } from "./data-card.ts";

/** A tool's _meta naming the data card, as registerAppTool writes it (both keys). */
export const DATA_CARD_META = { ui: { resourceUri: DATA_VIEW }, [RESOURCE_URI_META_KEY]: DATA_VIEW };

/** The largest file a card is handed inline for Download; a larger one is read by the host as a
 *  resource. */
const FILE_INLINE_MAX = Number(process.env.HYDRO_CARD_FILE_MAX_BYTES) || 16 * 1024 * 1024;

let page: string | undefined;

/** The styles every card shares, written into a page where it says so. */
export function baseCss(): string {
  return readFileSync(new URL("../views/base.css", import.meta.url), "utf8");
}

/** The card's page, with the shared styles and the MCP Apps client written in. */
export function dataPage(): string {
  page ??= readFileSync(new URL("../views/data.html", import.meta.url), "utf8")
    .replace("/*__BASE_CSS__*/", () => baseCss())
    .replace("/*__EXT_APPS_BUNDLE__*/", () => extAppsBundle());
  return page;
}

/** describe_handle's `part`, asked by the card: its keys, its preview, or the file. */
export async function cardPart(ctx: ServerContext, handle: string, part: unknown): Promise<ToolReply> {
  try {
    if (part === "card") return textReply(`The card of ${handle}.`, { card: await dataCard(ctx, handle) });
    if (part === "preview") return textReply(`The preview of ${handle}.`, { preview: await dataPreview(ctx, handle, (h) => readLayer(ctx, h)) });
    if (part === "file") {
      const file = await dataFile(ctx, handle);
      const size = file.bytes?.length ?? Buffer.byteLength(file.text ?? "", "utf8");
      if (size > FILE_INLINE_MAX) {
        return textReply(`${handle} is ${size} bytes: read it as a resource.`, { file: { name: file.name, mimeType: file.mimeType, size, uri: artifactUri(handle, file.name) } });
      }
      const uri = artifactUri(handle, file.name);
      return {
        content: [{ type: "resource", resource: file.bytes ? { uri, mimeType: file.mimeType, blob: file.bytes.toString("base64") } : { uri, mimeType: file.mimeType, text: file.text ?? "" } }],
        structuredContent: { file: { name: file.name, mimeType: file.mimeType, size, uri } },
      } as unknown as ToolReply;
    }
    return errorReply(`part is card, preview or file; got ${JSON.stringify(part)}.`);
  } catch (e) {
    return errorReply((e as Error).message);
  }
}

export function registerDataCards(server: McpServer, ctx: ServerContext): void {
  registerAppResource(server, "Data", DATA_VIEW, { description: "A stored result: what it is, a preview, and its file." }, async () => ({
    contents: [{ uri: DATA_VIEW, mimeType: RESOURCE_MIME_TYPE, text: dataPage() }],
  }));

  // A stored result as a file, for a host reading a card's Download link.
  server.registerResource(
    "Stored result",
    new ResourceTemplate(ARTIFACT_URI, { list: undefined }),
    { description: "A stored result as a file: a series or table as CSV, a raster or vector as stored." },
    async (uri, { id }) => {
      const file = await dataFile(ctx, `ws://${String(id)}`);
      return {
        contents: [file.bytes ? { uri: uri.href, mimeType: file.mimeType, blob: file.bytes.toString("base64") } : { uri: uri.href, mimeType: file.mimeType, text: file.text ?? "" }],
      };
    },
  );
}
