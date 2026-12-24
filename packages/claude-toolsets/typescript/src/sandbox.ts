import { Daytona } from "@daytona/sdk";
import {
  SandboxTerminalStateError,
  type CreateSandboxOptions,
  type LifecyclePolicyOptions,
  type Sandbox,
} from "@daytona/sdk/v2";

import { debug, errorName, warn } from "./logging.js";

/**
 * Options for `Daytona().v2.create()`, plus `image`: a v2 image name or `img_…` id. Without an image
 * the computer boots Daytona's default image and the browser the package's Chromium image.
 *
 * `waitSeconds` is not one of them: the drivers' `createTimeout` sets it.
 */
export type CreateParams = Omit<CreateSandboxOptions, "waitSeconds"> & {
  readonly image?: string;
};
export type OnClose = "delete" | "stop";

export const LABELS = {
  "created-by": "daytona-claude-toolsets",
} as const;

/**
 * The wall-clock lifetime of a sandbox the driver creates. v2 cannot turn it off, and without one a
 * sandbox is deleted (or paused) 300 seconds after it starts.
 */
export const LIFETIME_SECONDS = 86_400;
/** How long a sandbox the driver creates may go without activity before it is deleted (or stopped). */
export const IDLE_SECONDS = 900;

/** Picks the image an owned sandbox boots when `createParams` names none, given the region asked for. */
export type DefaultImage = (daytona: Daytona, region: string | undefined) => Promise<string | undefined>;

export type AcquireOptions = {
  readonly daytona?: Daytona;
  readonly createParams?: CreateParams;
  readonly onClose?: OnClose;
  readonly createTimeout?: number;
  readonly defaultImage?: DefaultImage;
};

export class SandboxLeaseConfigError extends Error {
  readonly name = "SandboxLeaseConfigError";
}

/**
 * The image and the `create()` options for an owned sandbox: the caller's `createParams` with this
 * package's label and a lifecycle policy added. The caller's object is not modified.
 *
 * `LABELS` is applied last, so a sandbox this package created always answers to the label the README
 * says to clean up by. Every other label the caller sets is kept.
 *
 * v2 cannot turn a sandbox's lifetime off, so the lifecycle policy is always explicit: a day's
 * lifetime and fifteen idle minutes, each ending in `onClose`'s action. A `lifecyclePolicy` the caller
 * passes is laid over those defaults key by key. `onClose: "stop"` needs a persistent sandbox, so it
 * asks for one.
 */
export const createOptions = (
  params: CreateParams | undefined,
  onClose: OnClose,
): { readonly image: string | undefined; readonly options: CreateSandboxOptions } => {
  const { image, ...rest } = params ?? {};
  if ("waitSeconds" in rest) {
    throw new SandboxLeaseConfigError("createParams cannot set waitSeconds; use createTimeout instead");
  }
  if (image !== undefined && typeof image !== "string") {
    throw new SandboxLeaseConfigError("createParams.image is an image name or img_ id");
  }
  if (onClose === "stop" && rest.persistent === false) {
    throw new SandboxLeaseConfigError("onClose 'stop' needs a persistent sandbox; drop persistent: false");
  }
  const action = onClose === "stop" ? "stop" : "delete";
  const lifecyclePolicy: LifecyclePolicyOptions = {
    timeoutSeconds: LIFETIME_SECONDS,
    onTimeout: action,
    idleExpirySeconds: IDLE_SECONDS,
    onIdleTimeout: action,
    ...(rest.lifecyclePolicy ?? {}),
  };
  return {
    image,
    options: {
      ...rest,
      ...(onClose === "stop" ? { persistent: true } : {}),
      labels: { ...(rest.labels ?? {}), ...LABELS },
      lifecyclePolicy,
    },
  };
};

/**
 * Bring a sandbox to `started`: a stopped one is started, a paused one resumed, and one on its way
 * there waited for. A sandbox the caller passes in may be in any of those states.
 */
export const ensureRunning = async (sandbox: Sandbox): Promise<void> => {
  if (sandbox.state === "started") return;
  if (sandbox.state === "paused") await sandbox.resume();
  else if (sandbox.state === "stopped") await sandbox.start();
  else await sandbox.wait({ until: "started" });
};

const deleteQuietly = async (daytona: Daytona, sandboxId: string): Promise<void> => {
  try {
    await daytona.v2.delete(sandboxId);
  } catch (error: unknown) {
    warn(
      `could not delete the failed sandbox ${sandboxId} (${errorName(error)}); remove it by its label created-by=daytona-claude-toolsets`,
    );
  }
};

export class SandboxLease {
  readonly sandbox: Sandbox;
  readonly owned: boolean;
  readonly onClose: OnClose;
  /** The client the lease made itself, closed with it; a caller's client is the caller's to close. */
  private readonly client: Daytona | undefined;
  private released = false;

  private constructor(sandbox: Sandbox, owned: boolean, onClose: OnClose, client?: Daytona) {
    this.sandbox = sandbox;
    this.owned = owned;
    this.onClose = onClose;
    this.client = client;
  }

  static async acquire(sandbox: Sandbox | undefined, options: AcquireOptions = {}): Promise<SandboxLease> {
    const onClose = options.onClose ?? "delete";
    if (onClose !== "delete" && onClose !== "stop") {
      throw new SandboxLeaseConfigError("onClose must be 'delete' or 'stop'");
    }
    if (sandbox !== undefined) {
      if (options.createParams !== undefined) {
        throw new SandboxLeaseConfigError("pass either sandbox or createParams, not both");
      }
      return new SandboxLease(sandbox, false, onClose);
    }

    const { image, options: create } = createOptions(options.createParams, onClose);
    const timeout = options.createTimeout ?? 120;
    const client = options.daytona ?? new Daytona();
    const own = options.daytona === undefined ? client : undefined;
    let created: Sandbox;
    try {
      const chosen = image ?? (await options.defaultImage?.(client, create.region));
      created = await client.v2.create(chosen, { ...create, waitSeconds: Math.max(0, Math.trunc(timeout)) });
    } catch (error: unknown) {
      // The create was accepted and the sandbox failed: it exists, and nothing else deletes it
      // before its lifetime runs out.
      if (error instanceof SandboxTerminalStateError && error.sandboxId) await deleteQuietly(client, error.sandboxId);
      await own?.close();
      throw error;
    }
    const lease = new SandboxLease(created, true, onClose, own);
    try {
      if (created.state !== "started") await created.wait({ until: "started", timeoutSeconds: Math.max(1, timeout) });
    } catch (error: unknown) {
      await lease.release();
      throw error;
    }
    return lease;
  }

  async release(): Promise<void> {
    if (this.released) {
      return;
    }
    this.released = true;
    if (!this.owned) {
      return;
    }

    try {
      if (this.onClose === "delete") {
        await this.sandbox.delete();
      } else {
        await this.sandbox.stop();
      }
    } catch (error: unknown) {
      warn(
        `could not ${this.onClose} sandbox ${this.sandbox.id} (${errorName(error)}); remove it by its label created-by=daytona-claude-toolsets`,
      );
    }
    try {
      await this.client?.close();
    } catch (error: unknown) {
      // no-excuse-ok: catch — closing the lease's own client only releases its connections.
      debug(`could not close the Daytona client: ${errorName(error)}`);
    }
  }
}
