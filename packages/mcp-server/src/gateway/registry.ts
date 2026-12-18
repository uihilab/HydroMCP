// Provider registry — the library-agnostic core the meta-tools fan out over
//. Routing key is the id prefix before ':'.

import type { CapabilityProvider, FnDescriptor, InvokeContext, NormalizedArgs, GatewayResult } from "./types.ts";

/** Providers by the server's earlier name, read as today's: the server was hydroagent until
 *  2026-10-28, and ids written then (in chats, scripts, stored records) still work. */
const RENAMED: Record<string, string> = { hydroagent: "hydromcp" };

/** A provider as named now. */
export const canonicalProvider = (provider: string): string => RENAMED[provider] ?? provider;

/** A function id as named now: hydroagent:nn.train is hydromcp:nn.train. */
export function canonicalId(id: string): string {
  const i = id.indexOf(":");
  return i > 0 && RENAMED[id.slice(0, i)] ? `${RENAMED[id.slice(0, i)]}${id.slice(i)}` : id;
}

export class ProviderRegistry {
  private providers = new Map<string, CapabilityProvider>();

  register(p: CapabilityProvider): void {
    this.providers.set(p.id, p);
  }

  private route(id: string): CapabilityProvider {
    if (!id.includes(":")) {
      throw new Error(`'${id}' is not a function id. Ids start with a provider: ${[...this.providers.keys()].map((k) => `'${k}:'`).join(" or ")}, as list_analysis_functions shows them (hydrolang:analyze.stats.MK).`);
    }
    const prefix = id.slice(0, id.indexOf(":"));
    const p = this.providers.get(prefix);
    if (!p) throw new Error(`No provider for id '${id}': its prefix '${prefix}' is not one of ${[...this.providers.keys()].join(", ")}.`);
    return p;
  }

  /** The providers' ids, as ids start with them. */
  ids(): string[] {
    return [...this.providers.keys()];
  }

  /** Search across all providers (or one), optionally filtering by text/topic. */
  async list(opts: { provider?: string; filter?: string; topic?: string } = {}): Promise<FnDescriptor[]> {
    const providers = opts.provider
      ? [this.providers.get(canonicalProvider(opts.provider))].filter(Boolean as unknown as (x: CapabilityProvider | undefined) => x is CapabilityProvider)
      : [...this.providers.values()];
    let all: FnDescriptor[] = [];
    for (const p of providers) all = all.concat(await p.index());
    const f = opts.filter?.toLowerCase();
    if (f) all = all.filter((d) => d.id.toLowerCase().includes(f) || d.summary.toLowerCase().includes(f));
    if (opts.topic) all = all.filter((d) => d.topic === opts.topic);
    return all;
  }

  describe(id: string): Promise<FnDescriptor> {
    const named = canonicalId(id);
    return this.route(named).describe(named);
  }

  invoke(id: string, args: NormalizedArgs, context?: InvokeContext): Promise<GatewayResult> {
    const named = canonicalId(id);
    return this.route(named).invoke(named, args, context);
  }
}
