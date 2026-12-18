// API-key handling for key-gated datasources. Keys are NEVER passed as tool params
// (they'd land in the provenance log) and never enter the model's context. Instead the
// server reads them from environment variables at call time, by convention:
//
//     HYDRO_KEY_<SOURCE>   e.g. HYDRO_KEY_NOAA, HYDRO_KEY_METEOSTAT
//
// The catalog tells the agent *that* a key is needed and *which* env var to set
// (envVarForSource); the value itself stays server-side.

/** The environment variable that holds a source's API key. */
export function envVarForSource(source: string): string {
  return "HYDRO_KEY_" + source.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

export interface KeyResolution {
  ok: boolean;
  /** The key value, when present. Only ever handed to the retriever — never logged. */
  key?: string;
  /** HydroLang's header/param name to inject the key under (from the catalog). */
  keyName?: string;
  /** Actionable message when a required key is missing/misconfigured. */
  error?: string;
}

/**
 * Resolve a source's API key from the environment. Fail-closed and actionable:
 * a required-but-unset key returns an error naming the exact env var to set.
 */
export function resolveKey(
  source: string,
  requiresKey: boolean,
  keyName: string | null,
  envVar = envVarForSource(source)
): KeyResolution {
  if (!requiresKey) return { ok: true };
  const key = process.env[envVar];
  if (!key) {
    return {
      ok: false,
      error:
        `Source '${source}' requires an API key, which is not configured. Set the environment ` +
        `variable ${envVar} on the server to your ${source} key, then retry. Keys are read ` +
        `server-side and never passed as tool params or recorded in provenance.`,
    };
  }
  if (!keyName) {
    return {
      ok: false,
      error:
        `Source '${source}' requires an API key but its header/param name is unknown in the ` +
        `catalog (key_name is null), so it cannot be injected safely. Not executable yet.`,
    };
  }
  return { ok: true, key, keyName };
}

/** Hosts a source's key is issued for, where the source also calls hosts that must not
 *  receive it. KNMI's key is for its Data Platform; the same source's seismology
 *  datatypes call rdsa.knmi.nl, which needs no key (and HydroLang calls it over http). */
const KEY_HOSTS: Partial<Record<string, string[]>> = {
  knmi: ["api.dataplatform.knmi.nl"],
};

/**
 * Whether a source's key may be sent with a request to `url`: never over plain http,
 * and only to the hosts the key is issued for when those are known. HydroLang attaches
 * the key to every request a source makes, so without this check a key goes wherever
 * the datatype's endpoint points.
 */
export function keyAllowedFor(source: string, url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  const hosts = KEY_HOSTS[source];
  return !hosts || hosts.includes(u.hostname);
}
