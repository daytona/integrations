import { randomUUID } from "node:crypto";

import { Daytona, DaytonaConnectionError, DaytonaError, DaytonaTimeoutError } from "@daytona/sdk";
import {
  ConflictError,
  QueueTimeoutError,
  RequestTimeoutError,
  SandboxCreateConnectionError,
  SandboxCreateRequestTimeoutError,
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

/** How many times a create whose answer was lost is sent, with the same idempotency key. */
export const CREATE_ATTEMPTS = 3;
/** Seconds between those attempts. */
export const REPLAY_PAUSES = [1, 2] as const;

/** Seconds left before `deadline` (a `performance.now()` time in milliseconds), rounded up, never below 0. */
const secondsLeft = (deadline: number): number => Math.max(0, Math.ceil((deadline - performance.now()) / 1000));

const sleep = (seconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, seconds * 1000);
  });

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
  // The SDK or the API refuses these policies too, but only at create, after the browser may have
  // built its image.
  const policy = rest.networkPolicy;
  if (
    policy &&
    policy.blockAll === false &&
    // Any allowDomains, an empty list included, is refused by the SDK; an empty allowCidrs is accepted.
    ((policy.allowCidrs?.length ?? 0) > 0 || (policy.allowDomains !== undefined && policy.allowDomains !== null))
  ) {
    throw new SandboxLeaseConfigError(
      "networkPolicy blockAll: false cannot go with allowCidrs or allowDomains; an allow list needs blockAll true or omitted",
    );
  }
  if (
    policy &&
    (policy.allowCidrs?.length ?? 0) > 0 &&
    policy.blockAll !== true &&
    (policy.allowDomains === undefined || policy.allowDomains === null)
  ) {
    throw new SandboxLeaseConfigError(
      "networkPolicy allowCidrs restricts egress only with blockAll set to true or with allowDomains; without them the policy is open",
    );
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

/** Seconds `ensureRunning` waits for a start, a resume, or a transition already under way. */
const START_TIMEOUT_SECONDS = 60;
/** Seconds between reads of a sandbox that rests while its accepted start waits for capacity. */
const PENDING_START_POLL_SECONDS = 2;
/** The longest pause a throttled read's Retry-After is honored for. */
const MAX_RETRY_AFTER_SECONDS = 10;

/** States of a sandbox that is coming up. */
const COMING_UP: ReadonlySet<string> = new Set(["queued", "creating", "starting", "started"]);

const isStarted = (sandbox: Sandbox): boolean => sandbox.state === "started";
const isResting = (sandbox: Sandbox): boolean => sandbox.state === "stopped" || sandbox.state === "paused";

/**
 * A failed read worth repeating, by the rule the SDK's own waits follow: no answer, a 429
 * other than an exhausted quota, or a 5xx other than 501.
 */
const isPassing = (error: unknown): boolean => {
  if (error instanceof DaytonaConnectionError || error instanceof DaytonaTimeoutError) return true;
  const status = error instanceof DaytonaError ? (error.statusCode ?? 0) : 0;
  if (status === 429) return (error as DaytonaError).code !== "LIMIT_EXCEEDED";
  return status >= 500 && status !== 501;
};

const timedOut = (message: string): RequestTimeoutError =>
  new RequestTimeoutError(message, { statusCode: 408, code: "REQUEST_TIMEOUT", source: "SDK" });

const queueTimeout = (sandbox: Sandbox): QueueTimeoutError =>
  new QueueTimeoutError(sandbox.id, sandbox.state, { operation: sandbox.state === "paused" ? "resume" : "start" });

/** What is left until `deadline`, in seconds. Never 0, which means no deadline to the SDK. */
const budget = (sandbox: Sandbox, deadline: number): number => {
  const left = (deadline - performance.now()) / 1000;
  if (left <= 0) throw timedOut(`sandbox ${sandbox.id} is ${sandbox.state} and did not start in time`);
  return left;
};

/** The seconds Daytona asked to wait before the next request, or 0. */
const retryAfter = (error: unknown): number => {
  const { retryAfterMs, retryAfterSeconds } = error as { retryAfterMs?: number; retryAfterSeconds?: number };
  return retryAfterMs === undefined ? (retryAfterSeconds ?? 0) : retryAfterMs / 1000;
};

/**
 * Read the sandbox again, at least once, repeating a passing failure until `deadline` (past it, the
 * handle keeps what it had). A throttled read waits as long as Daytona asks, up to a cap.
 */
const reread = async (sandbox: Sandbox, deadline: number): Promise<void> => {
  for (;;) {
    let pause = PENDING_START_POLL_SECONDS;
    try {
      await sandbox.refreshData();
      return;
    } catch (error: unknown) {
      // no-excuse-ok: catch — a passing read failure: the next read decides.
      if (!isPassing(error)) throw error;
      debug(`could not read the sandbox state: ${errorName(error)}`);
      pause = Math.max(pause, retryAfter(error));
    }
    const left = (deadline - performance.now()) / 1000;
    if (left <= 0) return;
    await sleep(Math.min(pause, MAX_RETRY_AFTER_SECONDS, left));
  }
};

/**
 * Follow a start or resume Daytona has already accepted until it ends. While no runner has room it
 * waits on the server, and `startPending` says so whatever `state` reads (`stopped` included). A
 * second start would be refused, and `wait({ until: "started" })` alone would not notice the queue
 * giving up, which puts the sandbox back to rest.
 */
const followPendingStart = async (sandbox: Sandbox, deadline: number): Promise<void> => {
  // With none pending, `lastError` is an earlier start's: it says nothing against a new one.
  if (!sandbox.startPending) return;
  while (sandbox.startPending) {
    const left = (deadline - performance.now()) / 1000;
    if (left <= 0) {
      throw timedOut(`sandbox ${sandbox.id} is still waiting to start; it will start when capacity frees up, or call stop() to cancel`);
    }
    if (isResting(sandbox)) {
      await sleep(Math.min(PENDING_START_POLL_SECONDS, left));
      await reread(sandbox, deadline);
      continue;
    }
    try {
      await sandbox.wait({ until: ["started", "stopped", "paused"], timeoutSeconds: left });
    } catch (error: unknown) {
      // no-excuse-ok: catch — out of time with the start still pending: the check above says so.
      if (!(error instanceof RequestTimeoutError && performance.now() >= deadline)) throw error;
    }
  }
  if (isResting(sandbox) && sandbox.lastError === "QUEUE_TIMEOUT") {
    throw queueTimeout(sandbox);
  }
};

/**
 * Bring a sandbox to `started`: a stopped one is started, a paused one resumed, and one on its way
 * there waited for. A sandbox the caller passes in may be in any of those states, and may already
 * have a start waiting for capacity, which is waited for rather than requested again. When Daytona
 * finds no capacity in time, this throws the SDK's `QueueTimeoutError`.
 */
export const ensureRunning = async (sandbox: Sandbox): Promise<void> => {
  if (isStarted(sandbox)) return;
  const deadline = performance.now() + START_TIMEOUT_SECONDS * 1000;
  try {
    await sandbox.refreshData();
  } catch (error: unknown) {
    // no-excuse-ok: catch — the handle's own state is the fallback; the call below reports a real failure.
    debug(`could not read the sandbox state: ${errorName(error)}`);
  }
  await followPendingStart(sandbox, deadline);
  if (!isResting(sandbox)) {
    if (!isStarted(sandbox)) await sandbox.wait({ until: "started", timeoutSeconds: budget(sandbox, deadline) });
    return;
  }
  const earlierError = sandbox.lastError;
  try {
    if (sandbox.state === "paused") await sandbox.resume({ timeoutSeconds: budget(sandbox, deadline) });
    else await sandbox.start({ timeoutSeconds: budget(sandbox, deadline) });
  } catch (error: unknown) {
    // A 409 is also how Daytona answers when another caller's start got there first: join that one.
    if (!(error instanceof ConflictError) || error instanceof SandboxTerminalStateError) throw error;
    if (performance.now() >= deadline) throw error;
    await reread(sandbox, deadline);
    if (!sandbox.startPending && !COMING_UP.has(sandbox.state)) {
      // That start may already have run out of time in the queue.
      if (sandbox.lastError === "QUEUE_TIMEOUT" && earlierError !== "QUEUE_TIMEOUT") throw queueTimeout(sandbox);
      throw error;
    }
    await followPendingStart(sandbox, deadline);
    if (!isStarted(sandbox)) await sandbox.wait({ until: "started", timeoutSeconds: budget(sandbox, deadline) });
  }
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

const closeQuietly = async (daytona: Daytona | undefined): Promise<void> => {
  try {
    await daytona?.close();
  } catch (error: unknown) {
    // no-excuse-ok: catch — closing the lease's own client only releases its connections.
    debug(`could not close the Daytona client: ${errorName(error)}`);
  }
};

/**
 * Create the sandbox so that a lost answer cannot leave one behind or make a second one.
 *
 * Every create carries an idempotency key (the caller's `createParams.idempotencyKey`, or a fresh
 * one). A create whose answer was lost (a request timeout or a broken connection before the server
 * answered) is sent again with the same key, so the server hands back the sandbox it may already
 * have made instead of making another. A create that the server reports as having ended in a
 * terminal state is deleted, and the create is tried once more with a new key, unless it ended because
 * no capacity was found within the caller's `createTimeoutSeconds` (`QueueTimeoutError`).
 *
 * All of it shares one deadline: each attempt gets only the time left as its `waitSeconds`, and no
 * further attempt is made once a pause would reach the deadline. `waitSeconds` does not bound the
 * accepted request itself, and the SDK cannot cancel it, so each attempt is also raced against the
 * deadline: past it, the create is given up with {@link SandboxCreateTimeoutError}, and the
 * sandbox it may still make is deleted once it answers (see {@link abandon}).
 */
const createSandbox = async (
  client: Daytona,
  image: string | undefined,
  options: CreateSandboxOptions,
  deadline: number,
  timeout: number,
  cleanups: Promise<void>[],
): Promise<Sandbox> => {
  let key = options.idempotencyKey ?? randomUUID();
  let sent = 0;
  let retriedTerminal = false;
  for (;;) {
    try {
      sent += 1;
      const attempt = client.v2.create(image, { ...options, idempotencyKey: key, waitSeconds: secondsLeft(deadline) });
      const answer = await beforeDeadline(attempt, deadline);
      if (answer === undefined) {
        cleanups.push(abandon(client, attempt));
        throw new SandboxCreateTimeoutError(`the sandbox was not created within ${timeout} seconds`);
      }
      return answer;
    } catch (error: unknown) {
      if (
        (error instanceof SandboxCreateRequestTimeoutError || error instanceof SandboxCreateConnectionError) &&
        sent < CREATE_ATTEMPTS
      ) {
        const pause = REPLAY_PAUSES[sent - 1] ?? 2;
        if (secondsLeft(deadline) > pause) {
          key = error.idempotencyKey || key;
          await sleep(pause);
          // The pause ran past the deadline: send nothing more.
          if (performance.now() >= deadline) throw error;
          continue;
        }
      }
      if (error instanceof SandboxTerminalStateError) {
        // The create was accepted and the sandbox failed: it exists, and nothing else deletes it
        // before its lifetime runs out.
        if (typeof error.sandboxId === "string" && error.sandboxId !== "") await deleteQuietly(client, error.sandboxId);
        // One that found no capacity in time would only queue again.
        if (!(error instanceof QueueTimeoutError) && !retriedTerminal && secondsLeft(deadline) > 0) {
          retriedTerminal = true;
          key = randomUUID();
          sent = 0;
          continue;
        }
      }
      throw error;
    }
  }
};

/** A create that did not answer within `createTimeout`. */
export class SandboxCreateTimeoutError extends Error {
  readonly name = "SandboxCreateTimeoutError";
}

/** `promise`'s value, or `undefined` once `deadline` (a `performance.now()` time) comes first. */
const beforeDeadline = async <T>(promise: Promise<T>, deadline: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - performance.now()));
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Clean up after a create the driver gave up on. The server goes on with it (only deleting the
 * sandbox stops it), so the sandbox it answers with, or the one its terminal-state error names, is
 * deleted. A create whose answer is lost leaves no id to delete; that sandbox carries the
 * `created-by` label and the idle timeout.
 */
const abandon = async (client: Daytona, attempt: Promise<Sandbox>): Promise<void> => {
  try {
    const late = await attempt;
    await deleteQuietly(client, late.id);
  } catch (error: unknown) {
    if (error instanceof SandboxTerminalStateError && typeof error.sandboxId === "string" && error.sandboxId !== "") {
      await deleteQuietly(client, error.sandboxId);
    } else {
      debug(`a create given up on at its deadline failed: ${errorName(error)}`);
    }
  }
};

export class SandboxLease {
  readonly sandbox: Sandbox;
  readonly owned: boolean;
  readonly onClose: OnClose;
  /** The client the lease made itself, closed with it; a caller's client is the caller's to close. */
  private readonly client: Daytona | undefined;
  private released = false;
  private discarded = false;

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

    const timeout = options.createTimeout ?? 120;
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
      throw new SandboxLeaseConfigError("createTimeout must be a finite number of seconds greater than 0");
    }
    const { image, options: create } = createOptions(options.createParams, onClose);
    const client = options.daytona ?? new Daytona();
    const own = options.daytona === undefined ? client : undefined;
    let created: Sandbox;
    let deadline = 0;
    const cleanups: Promise<void>[] = [];
    try {
      const chosen = image ?? (await options.defaultImage?.(client, create.region));
      // The image is resolved first and on its own clock; the create, every replay and the wait
      // for `started` below share `createTimeout`.
      deadline = performance.now() + timeout * 1000;
      created = await createSandbox(client, chosen, create, deadline, timeout, cleanups);
    } catch (error: unknown) {
      // A create given up on still needs the client to delete what it makes, so the lease's own
      // client is closed only after that; the caller gets the error now.
      if (cleanups.length === 0) await closeQuietly(own);
      else void Promise.all(cleanups).then(() => closeQuietly(own));
      throw error;
    }
    const lease = new SandboxLease(created, true, onClose, own);
    try {
      if (created.state !== "started") await created.wait({ until: "started", timeoutSeconds: Math.max(1, secondsLeft(deadline)) });
    } catch (error: unknown) {
      lease.discard();
      await lease.release();
      throw error;
    }
    return lease;
  }

  /**
   * Delete, rather than stop, an owned sandbox when the lease is released: for a driver whose
   * construction failed. A stopped sandbox is never deleted by v2, so a failed one kept with
   * `onClose: "stop"` would stay behind for good.
   */
  discard(): void {
    this.discarded = true;
  }

  async release(): Promise<void> {
    if (this.released) {
      return;
    }
    this.released = true;
    if (!this.owned) {
      return;
    }

    const action = this.discarded ? "delete" : this.onClose;
    try {
      if (action === "delete") {
        await this.sandbox.delete();
      } else {
        await this.sandbox.stop();
      }
    } catch (error: unknown) {
      warn(
        `could not ${action} sandbox ${this.sandbox.id} (${errorName(error)}); remove it by its label created-by=daytona-claude-toolsets`,
      );
    }
    await closeQuietly(this.client);
  }
}
