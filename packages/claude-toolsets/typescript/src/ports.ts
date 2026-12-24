import type { Sandbox } from "@daytona/sdk/v2";

import { debug, errorName } from "./logging.js";

/**
 * Whether any of the sandbox's preview ports is public. v2 has no sandbox-wide public flag: each
 * port is exposed privately or publicly, and a public one needs no credential at all. Best effort:
 * a failed read counts as no public port, and is logged at debug level.
 */
export const hasPublicPort = async (sandbox: Pick<Sandbox, "ports">): Promise<boolean> => {
  try {
    for await (const endpoint of sandbox.ports.iterEndpoints()) {
      if (endpoint.public) return true;
    }
  } catch (error: unknown) {
    debug(`could not read the preview ports: ${errorName(error)}`);
  }
  return false;
};
