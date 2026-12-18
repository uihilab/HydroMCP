// Some datasource APIs (api.met.no, and politeness for gov APIs generally) ask for a
// User-Agent. Node's fetch (undici) sends none by default, and HydroLang's data.retrieve
// builds request headers internally without one and ignores source-declared headers. So
// we install a global default User-Agent: it's added only when a request doesn't already
// set one, and only affects outbound fetch (Postgres uses pg/TCP, not fetch).

// Names this project, as met.no's terms ask. Not "…Agent…": the UK Environment Agency's
// Azure gateway 403s most requests whose User-Agent contains "Agent" (checked 2026-09-25).
const DEFAULT_UA = "HydroMCP/0.1 (+https://github.com/uihilab/HydroMCP)";

/** Wrap globalThis.fetch to add a default User-Agent when absent. Idempotent. */
export function installDefaultUserAgent(ua: string = DEFAULT_UA): void {
  const orig = globalThis.fetch;
  if (!orig || (orig as { __uaWrapped?: boolean }).__uaWrapped) return;
  const wrapped = ((input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1] = {}) => {
    const base = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    const headers = new Headers(base as HeadersInit | undefined);
    if (!headers.has("user-agent")) headers.set("user-agent", ua);
    return orig(input, { ...init, headers });
  }) as typeof fetch & { __uaWrapped?: boolean };
  wrapped.__uaWrapped = true;
  globalThis.fetch = wrapped;
}
