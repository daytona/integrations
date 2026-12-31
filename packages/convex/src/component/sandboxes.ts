/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sandbox state and lifecycle: reactive queries over the `sandboxes` table,
 * the internal bookkeeping mutations, and the lifecycle actions that call the
 * Daytona API and record the observed state for the host app to subscribe to.
 */

import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import {
  action,
  internalMutation,
  mutation,
  query,
  type ActionCtx,
  type QueryCtx,
} from "./_generated/server.js";
import { DaytonaApiError, DaytonaClient } from "./daytona.js";
import { sandboxFields } from "./schema.js";
import {
  clampLimit,
  configValidator,
  decodeStatus,
  volumeMountValidator,
  type ApiSandbox,
  type LifecyclePolicyRequest,
} from "./types.js";

export const sandboxDoc = v.object({
  ...sandboxFields,
  _id: v.id("sandboxes"),
  _creationTime: v.number(),
});

const sandboxSummary = v.object({
  sandboxId: v.string(),
  state: v.string(),
});

/** Lifetime of a persistent sandbox: the plan maximum on most organizations. */
export const DEFAULT_PERSISTENT_LIFETIME_SECONDS = 86_400;
/** Lifetime of a non-persistent sandbox. */
export const DEFAULT_EPHEMERAL_LIFETIME_SECONDS = 3_600;
/** Idle minutes before a sandbox is stopped (persistent) or deleted. */
export const DEFAULT_AUTO_STOP_MINUTES = 15;

export const get = query({
  args: { sandboxId: v.string() },
  returns: v.union(v.null(), sandboxDoc),
  handler: async (ctx, args) => {
    return await ctx.db
      .query("sandboxes")
      .withIndex("sandboxId", (q) => q.eq("sandboxId", args.sandboxId))
      .unique();
  },
});

/** Pick the narrowest index for the given filters — never a filtered full scan. */
function sandboxesQuery(
  ctx: QueryCtx,
  userKey: string | undefined,
  state: string | undefined,
) {
  if (userKey !== undefined && state !== undefined) {
    return ctx.db
      .query("sandboxes")
      .withIndex("userKey_state", (q) =>
        q.eq("userKey", userKey).eq("state", state),
      );
  }
  if (userKey !== undefined) {
    return ctx.db
      .query("sandboxes")
      .withIndex("userKey", (q) => q.eq("userKey", userKey));
  }
  if (state !== undefined) {
    return ctx.db
      .query("sandboxes")
      .withIndex("state", (q) => q.eq("state", state));
  }
  return ctx.db.query("sandboxes");
}

export const list = query({
  args: {
    userKey: v.optional(v.string()),
    /** Filter by last-observed state, e.g. "started" for a live count. */
    state: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: v.array(sandboxDoc),
  handler: async (ctx, args) => {
    const limit = clampLimit(args.limit, 100);
    return await sandboxesQuery(ctx, args.userKey, args.state)
      .order("desc")
      .take(limit);
  },
});

export const listPaginated = query({
  args: {
    userKey: v.optional(v.string()),
    state: v.optional(v.string()),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    return await sandboxesQuery(ctx, args.userKey, args.state)
      .order("desc")
      .paginate(args.paginationOpts);
  },
});

/**
 * Delete sandbox rows in terminal states ("destroyed", "error") older than a
 * cutoff, in bounded batches — call again until `hasMore` is false. Remote
 * sandboxes are not touched; this only clears component bookkeeping.
 */
export const purge = mutation({
  args: { olderThanMs: v.number() },
  returns: v.object({ deleted: v.number(), hasMore: v.boolean() }),
  handler: async (ctx, args) => {
    if (!Number.isFinite(args.olderThanMs) || args.olderThanMs < 0) {
      throw new Error("olderThanMs must be a non-negative finite number");
    }
    const cutoff = Date.now() - args.olderThanMs;
    // Filter BEFORE taking the batch so repeated calls always make progress.
    // "build_failed" is a 2.x (Daytona v0) state still found in old rows.
    const victims = await ctx.db
      .query("sandboxes")
      .filter((q) =>
        q.and(
          q.or(
            q.eq(q.field("state"), "destroyed"),
            q.eq(q.field("state"), "error"),
            q.eq(q.field("state"), "build_failed"),
          ),
          q.lte(q.field("updatedAt"), cutoff),
        ),
      )
      .take(200);
    for (const victim of victims) {
      await ctx.db.delete(victim._id);
    }
    return { deleted: victims.length, hasMore: victims.length === 200 };
  },
});

/**
 * Optional sandbox fields copied off a Daytona payload. `v.optional` rejects
 * JSON `null`, and the API sends `null` for unset nullable fields, so accept
 * null here and write a missing field instead. A null leaves a stored value
 * in place, except `labels`, where null means "no labels" and clears the map.
 */
const nullableString = v.optional(v.union(v.string(), v.null()));
const nullableBoolean = v.optional(v.union(v.boolean(), v.null()));
const nullableLabels = v.optional(
  v.union(v.record(v.string(), v.string()), v.null()),
);

export const upsertSandbox = internalMutation({
  args: {
    sandboxId: v.string(),
    state: v.string(),
    status: v.optional(v.string()),
    name: nullableString,
    image: nullableString,
    region: nullableString,
    persistent: nullableBoolean,
    labels: nullableLabels,
    userKey: v.optional(v.string()),
    lastError: v.optional(v.string()),
  },
  returns: v.id("sandboxes"),
  handler: async (ctx, args) => {
    const now = Date.now();
    const existing = await ctx.db
      .query("sandboxes")
      .withIndex("sandboxId", (q) => q.eq("sandboxId", args.sandboxId))
      .unique();
    // Omit undefined (partial update — the key stays off the patch) and null
    // (unset API field). Null is not written into the table.
    const defined = Object.fromEntries(
      Object.entries(args).filter(
        ([, value]) => value !== undefined && value !== null,
      ),
    ) as {
      [K in keyof typeof args]?: Exclude<(typeof args)[K], null>;
    };
    if (existing) {
      const observed = {
        ...defined,
        // A state observed via the API counts as the newest known state, so a
        // late webhook event older than this observation can't overwrite it.
        ...(defined.state !== undefined ? { remoteUpdatedAt: now } : {}),
        updatedAt: now,
      };
      if (args.labels === null) {
        // `labels: null` means the sandbox has no labels. Replace the row
        // without the field so a map stored earlier is removed. A patch that
        // simply omits `labels` would leave that map in place.
        const { _id, _creationTime, labels: _labels, ...rest } = existing;
        await ctx.db.replace(existing._id, { ...rest, ...observed });
      } else {
        await ctx.db.patch(existing._id, observed);
      }
      return existing._id;
    }
    return await ctx.db.insert("sandboxes", {
      ...defined,
      sandboxId: args.sandboxId,
      state: args.state,
      createdAt: now,
      remoteUpdatedAt: now,
      updatedAt: now,
    });
  },
});

export const setSandboxError = internalMutation({
  args: {
    sandboxId: v.string(),
    error: v.string(),
    /** Last observed remote state, when known (e.g. "error"). */
    state: v.optional(v.string()),
    status: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("sandboxes")
      .withIndex("sandboxId", (q) => q.eq("sandboxId", args.sandboxId))
      .unique();
    if (existing) {
      await ctx.db.patch(existing._id, {
        lastError: args.error,
        ...(args.state !== undefined
          ? { state: args.state, remoteUpdatedAt: Date.now() }
          : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        updatedAt: Date.now(),
      });
    }
    return null;
  },
});

/** The record fields observed on a `GET /sandboxes/{id}` body. */
export function observedFields(sandbox: ApiSandbox) {
  return {
    state: decodeStatus(sandbox.status),
    status: sandbox.status,
    name: sandbox.name,
    image: sandbox.image ? (sandbox.image.name ?? sandbox.image.id) : undefined,
    region: sandbox.region_id,
    persistent: sandbox.persistent,
    labels: sandbox.labels,
  };
}

/** Record the observed state after a lifecycle action. */
export async function recordObserved(
  ctx: ActionCtx,
  sandboxId: string,
  sandbox: ApiSandbox,
) {
  await ctx.runMutation(internal.sandboxes.upsertSandbox, {
    sandboxId,
    ...observedFields(sandbox),
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  return error instanceof DaytonaApiError && error.status === 404;
}

/** Longest time Daytona keeps a create or start waiting for capacity. */
const MAX_QUEUE_TIMEOUT_SECONDS = 86_400;

function queueTimeout(value: number | undefined): number | undefined {
  if (
    value !== undefined &&
    !(Number.isInteger(value) && value >= 1 && value <= MAX_QUEUE_TIMEOUT_SECONDS)
  ) {
    throw new Error(
      `\`queueTimeoutSeconds\` must be a whole number from 1 to ${MAX_QUEUE_TIMEOUT_SECONDS}, got ${value}`,
    );
  }
  return value;
}

function newIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `convex-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Arguments 2.x accepted that Daytona v2 has no equivalent for. */
const REMOVED_CREATE_ARGS: Record<string, string> = {
  snapshot:
    "`snapshot` is not supported on Daytona v2: pass `image` (a registered image name or `img_…` ID; Daytona v0 snapshots were imported as images) or `imageRef` (a registry reference such as `python:3.12-slim`, pulled first).",
  target: "`target` is now `region` (e.g. \"us\", \"eu\", \"us-east-iad-2\").",
  public:
    "`public` is now set per port: call `exposePort({ sandboxId, port, public: true })` after creating the sandbox.",
  autoArchiveInterval:
    "`autoArchiveInterval` is not supported on Daytona v2 (sandboxes are never archived).",
  autoDeleteInterval:
    "`autoDeleteInterval` is replaced by `persistent: false` (deleted when its lifetime ends) and `lifetimeSeconds`.",
};

function positive(name: string, value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`\`${name}\` must be a positive number, got ${value}`);
  }
  return value;
}

/** The lifecycle policy for a create: lifetime and idle expiry. */
export function lifecyclePolicy(args: {
  persistent: boolean;
  lifetimeSeconds?: number;
  autoStopInterval?: number;
}): LifecyclePolicyRequest {
  const lifetime =
    positive("lifetimeSeconds", args.lifetimeSeconds) ??
    (args.persistent
      ? DEFAULT_PERSISTENT_LIFETIME_SECONDS
      : DEFAULT_EPHEMERAL_LIFETIME_SECONDS);
  const idleMinutes = args.autoStopInterval ?? DEFAULT_AUTO_STOP_MINUTES;
  if (!Number.isFinite(idleMinutes) || idleMinutes < 0) {
    throw new Error(
      `\`autoStopInterval\` must be 0 (disabled) or a positive number of minutes, got ${idleMinutes}`,
    );
  }
  const action = args.persistent ? "stop" : "delete";
  return {
    timeout_seconds: Math.ceil(lifetime),
    on_timeout: action,
    ...(idleMinutes > 0
      ? {
          idle_expiry_seconds: Math.ceil(idleMinutes * 60),
          on_idle_timeout: action,
        }
      : {}),
  };
}

export const create = action({
  args: {
    config: configValidator,
    name: v.optional(v.string()),
    /** Registered image name or `img_…` ID. Omit for the platform default image. */
    image: v.optional(v.string()),
    /** Registry image reference (e.g. "python:3.12-slim"), pulled into the project first. */
    imageRef: v.optional(v.string()),
    /** Region to create the sandbox in (e.g. "us", "eu"). */
    region: v.optional(v.string()),
    user: v.optional(v.string()),
    envVars: v.optional(v.record(v.string(), v.string())),
    labels: v.optional(v.record(v.string(), v.string())),
    /** CPU cores (1 core = 2 vCPUs). */
    cpu: v.optional(v.number()),
    /** Memory in GiB. */
    memory: v.optional(v.number()),
    /** Disk in GiB. */
    disk: v.optional(v.number()),
    /**
     * Keep the sandbox's disk across stop/start and its memory across
     * pause/resume (default true). A non-persistent sandbox can't be stopped
     * or paused, and is deleted when its lifetime ends or it goes idle.
     */
    persistent: v.optional(v.boolean()),
    /**
     * Seconds until the sandbox is stopped (persistent) or deleted. Defaults
     * to 86400 (persistent; restarts on every start) or 3600. Organizations
     * cap it at their plan maximum (86400 on most plans).
     */
    lifetimeSeconds: v.optional(v.number()),
    /** Idle minutes before the sandbox is stopped (persistent) or deleted. 0 disables. Default 15. */
    autoStopInterval: v.optional(v.number()),
    /** Volumes to mount. Daytona only attaches volumes at creation, never afterwards. */
    volumes: v.optional(v.array(volumeMountValidator)),
    /** Opaque owner/tenant key from the host app (see schema). */
    userKey: v.optional(v.string()),
    /** Wait until the sandbox is started (default true). */
    wait: v.optional(v.boolean()),
    waitTimeoutMs: v.optional(v.number()),
    /**
     * Seconds Daytona may take to find capacity for the sandbox and boot it
     * before the create fails (default: up to 24 hours).
     */
    queueTimeoutSeconds: v.optional(v.number()),
    /** How long to wait for an `imageRef` pull (default 10 minutes). */
    imageTimeoutMs: v.optional(v.number()),
    /**
     * Makes the create safe to retry: a create repeated with the same key
     * returns the same sandbox instead of a new one. Generated per call when
     * omitted (the component's own retries always reuse it).
     */
    idempotencyKey: v.optional(v.string()),
    // Accepted only to explain that they were removed in 3.0 (Daytona v2).
    snapshot: v.optional(v.string()),
    target: v.optional(v.string()),
    public: v.optional(v.boolean()),
    autoArchiveInterval: v.optional(v.number()),
    autoDeleteInterval: v.optional(v.number()),
  },
  returns: sandboxSummary,
  handler: async (ctx, args) => {
    for (const [arg, message] of Object.entries(REMOVED_CREATE_ARGS)) {
      if (args[arg as keyof typeof args] !== undefined) throw new Error(message);
    }
    if (args.image && args.imageRef) {
      throw new Error(
        "Pass either `image` (a registered image) or `imageRef` (a registry reference), not both.",
      );
    }
    const persistent = args.persistent ?? true;
    const policy = lifecyclePolicy({
      persistent,
      lifetimeSeconds: args.lifetimeSeconds,
      autoStopInterval: args.autoStopInterval,
    });
    const cpu = positive("cpu", args.cpu);
    const memory = positive("memory", args.memory);
    const disk = positive("disk", args.disk);
    const createTimeoutSeconds = queueTimeout(args.queueTimeoutSeconds);

    const client = new DaytonaClient(args.config);
    const image = args.imageRef
      ? await client.pullImage(args.imageRef, {
          region: args.region,
          timeoutMs: args.imageTimeoutMs,
        })
      : args.image;
    const created = await client.createSandbox({
      name: args.name,
      image,
      region_id: args.region,
      user: args.user,
      env: args.envVars,
      labels: args.labels,
      cpu,
      memory_mib: memory !== undefined ? Math.round(memory * 1024) : undefined,
      disk_mib: disk !== undefined ? Math.round(disk * 1024) : undefined,
      persistent,
      lifecycle_policy: policy,
      volumes: args.volumes?.map((mount) => ({
        volume: mount.volume,
        mount_path: mount.mountPath,
        ...(mount.subpath !== undefined ? { subpath: mount.subpath } : {}),
        ...(mount.readOnly !== undefined ? { read_only: mount.readOnly } : {}),
      })),
      idempotency_key: args.idempotencyKey ?? newIdempotencyKey(),
      wait_seconds: 0,
      create_timeout_seconds: createTimeoutSeconds,
    });
    await ctx.runMutation(internal.sandboxes.upsertSandbox, {
      sandboxId: created.id,
      state: decodeStatus(created.status),
      status: created.status,
      name: created.name,
      image: created.image ? (created.image.name ?? created.image.id) : image,
      persistent,
      region: args.region,
      labels: args.labels,
      userKey: args.userKey,
    });
    let state: string = decodeStatus(created.status);
    if (args.wait !== false) {
      try {
        const started = await client.waitForState(created.id, ["started"], {
          timeoutMs: args.waitTimeoutMs,
        });
        state = decodeStatus(started.status);
        await recordObserved(ctx, created.id, started);
      } catch (error) {
        // Best-effort: capture the observed failure state so the reactive
        // record doesn't stay "creating" forever.
        const observed = await client
          .getSandbox(created.id)
          .catch(() => undefined);
        await ctx.runMutation(internal.sandboxes.setSandboxError, {
          sandboxId: created.id,
          error: errorMessage(error),
          state: observed ? decodeStatus(observed.status) : undefined,
          status: observed?.status,
        });
        throw error;
      }
    }
    return { sandboxId: created.id, state };
  },
});

/** Start a stopped sandbox, or resume a paused one, and wait until it's running. */
export const start = action({
  args: {
    config: configValidator,
    sandboxId: v.string(),
    waitTimeoutMs: v.optional(v.number()),
    /**
     * Seconds Daytona keeps the start waiting for capacity before it gives up
     * and the sandbox is stopped (or paused) again (default: up to 24 hours).
     */
    queueTimeoutSeconds: v.optional(v.number()),
  },
  returns: sandboxSummary,
  handler: async (ctx, args) => {
    const queueTimeoutSeconds = queueTimeout(args.queueTimeoutSeconds);
    const client = new DaytonaClient(args.config);
    try {
      const sandbox = await client.ensureStarted(args.sandboxId, {
        timeoutMs: args.waitTimeoutMs,
        queueTimeoutSeconds,
      });
      await recordObserved(ctx, args.sandboxId, sandbox);
      return { sandboxId: args.sandboxId, state: decodeStatus(sandbox.status) };
    } catch (error) {
      await ctx.runMutation(internal.sandboxes.setSandboxError, {
        sandboxId: args.sandboxId,
        error: errorMessage(error),
      });
      throw error;
    }
  },
});

/**
 * Run a stop or pause and wait for its resting state. A sandbox that's
 * already gone (404, or deleted meanwhile) is recorded as destroyed.
 */
async function transition(
  ctx: ActionCtx,
  args: { config: { apiKey: string; apiUrl?: string }; sandboxId: string; waitTimeoutMs?: number },
  kind: "stop" | "pause",
) {
  const client = new DaytonaClient(args.config);
  try {
    if (kind === "stop") await client.stopSandbox(args.sandboxId);
    else await client.pauseSandbox(args.sandboxId);
    const sandbox = await client.waitForState(
      args.sandboxId,
      [kind === "stop" ? "stopped" : "paused", "destroyed"],
      { timeoutMs: args.waitTimeoutMs },
    );
    await recordObserved(ctx, args.sandboxId, sandbox);
    return { sandboxId: args.sandboxId, state: decodeStatus(sandbox.status) };
  } catch (error) {
    if (isNotFound(error)) {
      await ctx.runMutation(internal.sandboxes.upsertSandbox, {
        sandboxId: args.sandboxId,
        state: "destroyed",
      });
      return { sandboxId: args.sandboxId, state: "destroyed" };
    }
    const message =
      error instanceof DaytonaApiError &&
      error.status === 409 &&
      /not persistent/i.test(error.message)
        ? `${errorMessage(error)} (only persistent sandboxes can be stopped or paused — delete a non-persistent sandbox instead)`
        : errorMessage(error);
    await ctx.runMutation(internal.sandboxes.setSandboxError, {
      sandboxId: args.sandboxId,
      error: message,
    });
    throw error instanceof DaytonaApiError
      ? new DaytonaApiError(message, error.status, error.code)
      : error;
  }
}

/** Stop a persistent sandbox (its disk is kept) and wait until it's stopped. */
export const stop = action({
  args: {
    config: configValidator,
    sandboxId: v.string(),
    waitTimeoutMs: v.optional(v.number()),
  },
  returns: sandboxSummary,
  handler: async (ctx, args) => await transition(ctx, args, "stop"),
});

/** Pause a persistent sandbox (memory and processes are kept) and wait until it's paused. */
export const pause = action({
  args: {
    config: configValidator,
    sandboxId: v.string(),
    waitTimeoutMs: v.optional(v.number()),
  },
  returns: sandboxSummary,
  handler: async (ctx, args) => await transition(ctx, args, "pause"),
});

export const remove = action({
  args: { config: configValidator, sandboxId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const client = new DaytonaClient(args.config);
    try {
      await client.deleteSandbox(args.sandboxId);
    } catch (error) {
      // Already gone (e.g. deleted when its lifetime ended) is a success for delete.
      if (!isNotFound(error)) throw error;
    }
    // Keep the row (with its execution history) as an audit record.
    await ctx.runMutation(internal.sandboxes.upsertSandbox, {
      sandboxId: args.sandboxId,
      state: "destroyed",
    });
    return null;
  },
});

/** Re-read remote state into the component table. Returns null if the sandbox is gone. */
export const refresh = action({
  args: { config: configValidator, sandboxId: v.string() },
  returns: v.union(v.null(), sandboxSummary),
  handler: async (ctx, args) => {
    const client = new DaytonaClient(args.config);
    try {
      const sandbox = await client.getSandbox(args.sandboxId);
      await recordObserved(ctx, args.sandboxId, sandbox);
      const state = decodeStatus(sandbox.status);
      // A deleted sandbox stays readable for a while before it 404s.
      return state === "destroyed" ? null : { sandboxId: args.sandboxId, state };
    } catch (error) {
      if (isNotFound(error)) {
        await ctx.runMutation(internal.sandboxes.upsertSandbox, {
          sandboxId: args.sandboxId,
          state: "destroyed",
        });
        return null;
      }
      throw error;
    }
  },
});

function validPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`port must be an integer from 1 to 65535, got ${port}`);
  }
  return port;
}

export const previewUrl = action({
  args: {
    config: configValidator,
    sandboxId: v.string(),
    port: v.number(),
    /**
     * Signed URLs (default) embed a short-lived token in the URL itself.
     * Unsigned URLs are private: send `token` in the `x-daytona-preview-token`
     * header (or make the port public with `exposePort`).
     */
    signed: v.optional(v.boolean()),
    /** Signed URL lifetime, 1..604800 seconds. Daytona's default is 60. */
    expiresInSeconds: v.optional(v.number()),
  },
  returns: v.object({
    url: v.string(),
    token: v.optional(v.string()),
    port: v.number(),
    expiresAt: v.optional(v.string()),
  }),
  handler: async (_ctx, args) => {
    const port = validPort(args.port);
    const client = new DaytonaClient(args.config);
    const response =
      args.signed === false
        ? await client.previewUrl(args.sandboxId, port)
        : await client.signedPreviewUrl(
            args.sandboxId,
            port,
            args.expiresInSeconds,
          );
    return {
      url: response.url,
      token: response.token,
      port,
      ...(response.expires_at ? { expiresAt: response.expires_at } : {}),
    };
  },
});

/** Expose a port publicly (anyone with the URL) or privately (token required). */
export const exposePort = action({
  args: {
    config: configValidator,
    sandboxId: v.string(),
    port: v.number(),
    public: v.boolean(),
  },
  returns: v.object({ port: v.number(), public: v.boolean(), url: v.string() }),
  handler: async (_ctx, args) => {
    const client = new DaytonaClient(args.config);
    const port = await client.setPort(args.sandboxId, validPort(args.port), args.public);
    return { port: port.port, public: port.public, url: port.url };
  },
});
