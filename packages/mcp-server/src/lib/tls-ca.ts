// Some data servers send their certificate without the intermediate that links it to a
// root (api.crc-sas.org). Browsers and the
// OS fill the gap; Node's bundled root list alone fails with UNABLE_TO_VERIFY_LEAF_SIGNATURE.
// Adding the OS certificate store to Node's defaults fixes it where the OS has the
// intermediate (Windows caches them). Equivalent to `node --use-system-ca`, but it applies
// however the server is launched.

import tls from "node:tls";

/** Trust the OS certificate store in addition to Node's bundled roots. Idempotent. */
export function trustSystemCAs(): void {
  try {
    const all = new Set([...tls.getCACertificates("default"), ...tls.getCACertificates("system")]);
    tls.setDefaultCACertificates([...all]);
  } catch {
    // No system store available (e.g. a minimal container): keep Node's defaults.
  }
}
