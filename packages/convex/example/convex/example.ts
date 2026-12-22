import { Daytona } from "@daytona/convex";
import { v } from "convex/values";
import { components, internal } from "./_generated/api.js";
import {
  action,
  internalMutation,
  mutation,
  query,
} from "./_generated/server.js";

// Reads DAYTONA_API_KEY (and optional DAYTONA_API_URL) from this deployment's
// environment variables: `npx convex env set DAYTONA_API_KEY ...`
const daytona = new Daytona(components.daytona);

// NOTE: in a real app, authenticate the caller (ctx.auth) in each of these
// functions and scope sandboxes with `userKey` — the component can't see your
// app's auth, so authorization belongs here in the host app.

/** Create a sandbox and wait until it's running. */
export const createSandbox = action({
  args: {
    /** A registered image name or `img_…` ID (default: Daytona's base image). */
    image: v.optional(v.string()),
    /** A registry reference such as "python:3.12-slim", pulled first. */
    imageRef: v.optional(v.string()),
    /** Persistent sandboxes (the default) can be stopped, paused and restarted. */
    persistent: v.optional(v.boolean()),
    autoStopInterval: v.optional(v.number()),
    volumes: v.optional(
      v.array(
        v.object({
          volume: v.string(),
          mountPath: v.string(),
          subpath: v.optional(v.string()),
          readOnly: v.optional(v.boolean()),
        }),
      ),
    ),
    labels: v.optional(v.record(v.string(), v.string())),
  },
  handler: async (ctx, args) => {
    return await daytona.createSandbox(ctx, {
      image: args.image,
      imageRef: args.imageRef,
      persistent: args.persistent,
      autoStopInterval: args.autoStopInterval,
      labels: { "created-by": "convex-example", ...args.labels },
      volumes: args.volumes,
    });
  },
});

/** Run a shell command inside a sandbox. */
export const runCommand = action({
  args: {
    sandboxId: v.string(),
    command: v.string(),
    cwd: v.optional(v.string()),
    envs: v.optional(v.record(v.string(), v.string())),
  },
  handler: async (ctx, args) => {
    return await daytona.run(ctx, args);
  },
});

/** Start a long-running command in the background — watch it via `executions`. */
export const runBackgroundCommand = action({
  args: {
    sandboxId: v.string(),
    command: v.string(),
    cwd: v.optional(v.string()),
    envs: v.optional(v.record(v.string(), v.string())),
    withCallback: v.optional(v.boolean()),
  },
  // Explicit return type: referencing internal.example.* from this module
  // would otherwise make the export's inferred type self-referential.
  handler: async (ctx, args): Promise<{ executionId: string }> => {
    return await daytona.runBackground(ctx, {
      sandboxId: args.sandboxId,
      command: args.command,
      cwd: args.cwd,
      envs: args.envs,
      // The component calls this mutation when the command finishes — no
      // polling loop needed on the app side.
      onComplete: args.withCallback ? internal.example.backgroundFinished : undefined,
      onCompleteContext: args.withCallback ? { source: "example" } : undefined,
    });
  },
});

/** Called by the component when a background execution reaches a terminal state. */
export const backgroundFinished = internalMutation({
  args: {
    executionId: v.string(),
    status: v.union(
      v.literal("completed"),
      v.literal("failed"),
      v.literal("cancelled"),
    ),
    exitCode: v.optional(v.number()),
    result: v.optional(v.string()),
    error: v.optional(v.string()),
    context: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("notifications", {
      executionId: args.executionId,
      status: args.status,
      exitCode: args.exitCode,
      context: args.context,
    });
  },
});

/** Reactive: callback notifications written by `backgroundFinished`. */
export const notifications = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("notifications").order("desc").take(20);
  },
});

/** Cancel a running background execution. */
export const cancelBackgroundCommand = action({
  args: { executionId: v.string() },
  handler: async (ctx, args) => {
    return await daytona.cancelExecution(ctx, args);
  },
});

/** Run a Python snippet inside a sandbox. */
export const runPython = action({
  args: {
    sandboxId: v.string(),
    code: v.string(),
    envs: v.optional(v.record(v.string(), v.string())),
    isolated: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    return await daytona.runCode(ctx, { ...args, language: "python" });
  },
});

/** Write then read back a file in the sandbox. */
export const writeAndReadFile = action({
  args: { sandboxId: v.string(), path: v.string(), content: v.string() },
  handler: async (ctx, args) => {
    await daytona.writeFile(ctx, args);
    return await daytona.readFile(ctx, {
      sandboxId: args.sandboxId,
      path: args.path,
    });
  },
});

/**
 * Binary round-trip: write every byte value 0..255 and read it back, then
 * read a binary file produced inside the sandbox (a PNG signature).
 */
export const binaryRoundTrip = action({
  args: { sandboxId: v.string() },
  handler: async (ctx, args) => {
    const original = Uint8Array.from({ length: 256 }, (_, i) => i);
    await daytona.writeFileBytes(ctx, {
      sandboxId: args.sandboxId,
      path: "/root/all-bytes.bin",
      content: original,
    });
    const readBack = new Uint8Array(
      await daytona.readFileBytes(ctx, {
        sandboxId: args.sandboxId,
        path: "/root/all-bytes.bin",
      }),
    );

    await daytona.run(ctx, {
      sandboxId: args.sandboxId,
      command: "printf '\\211PNG\\r\\n\\032\\n' > /root/sig.bin",
    });
    const signature = new Uint8Array(
      await daytona.readFileBytes(ctx, {
        sandboxId: args.sandboxId,
        path: "/root/sig.bin",
      }),
    );
    const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

    return {
      roundTripOk:
        readBack.length === 256 && readBack.every((byte, i) => byte === i),
      pngSignatureOk:
        signature.length === 8 &&
        signature.every((byte, i) => byte === pngSignature[i]),
    };
  },
});

/** List a directory in the sandbox. */
export const listFiles = action({
  args: { sandboxId: v.string(), path: v.string() },
  handler: async (ctx, args) => daytona.listFiles(ctx, args),
});

/** Delete a file or directory in the sandbox. */
export const deleteFile = action({
  args: { sandboxId: v.string(), path: v.string(), recursive: v.optional(v.boolean()) },
  handler: async (ctx, args) => daytona.deleteFile(ctx, args),
});

/**
 * Get a preview URL for a port (e.g. after starting a dev server). Signed by
 * default; `signed: false` returns a private URL plus the token to send in
 * the `x-daytona-preview-token` header.
 */
export const previewUrl = action({
  args: {
    sandboxId: v.string(),
    port: v.number(),
    signed: v.optional(v.boolean()),
    expiresInSeconds: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return await daytona.getPreviewUrl(ctx, args);
  },
});

/** Make a port public (anyone with the URL) or private again. */
export const exposePort = action({
  args: { sandboxId: v.string(), port: v.number(), public: v.boolean() },
  handler: async (ctx, args) => daytona.exposePort(ctx, args),
});

/** Lifecycle: start (or resume), stop, pause, refresh, delete. */
export const startSandbox = action({
  args: { sandboxId: v.string() },
  handler: async (ctx, args) => daytona.startSandbox(ctx, args),
});

export const stopSandbox = action({
  args: { sandboxId: v.string() },
  handler: async (ctx, args) => daytona.stopSandbox(ctx, args),
});

export const pauseSandbox = action({
  args: { sandboxId: v.string() },
  handler: async (ctx, args) => daytona.pauseSandbox(ctx, args),
});

export const refreshSandbox = action({
  args: { sandboxId: v.string() },
  handler: async (ctx, args) => daytona.refreshSandbox(ctx, args),
});

export const deleteSandbox = action({
  args: { sandboxId: v.string() },
  handler: async (ctx, args) => daytona.deleteSandbox(ctx, args),
});

// ---- Reactive state — drive your UI from these ----

/** All sandbox records (reactive — updates as actions record state). */
export const sandboxes = query({
  args: { state: v.optional(v.string()) },
  handler: async (ctx, args) => daytona.listSandboxes(ctx, args),
});

/** One page of sandbox records. */
export const sandboxesPage = query({
  args: { numItems: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) =>
    daytona.listSandboxesPaginated(ctx, { paginationOpts: args }),
});

/** One sandbox record (reactive). */
export const sandbox = query({
  args: { sandboxId: v.string() },
  handler: async (ctx, args) => daytona.getSandbox(ctx, args),
});

/** Execution history for one sandbox (reactive). */
export const executions = query({
  args: { sandboxId: v.string() },
  handler: async (ctx, args) => daytona.listExecutions(ctx, args),
});

/** One execution (reactive). */
export const execution = query({
  args: { executionId: v.string() },
  handler: async (ctx, args) => daytona.getExecution(ctx, args),
});

/** Clear old bookkeeping: finished executions and destroyed sandbox rows. */
export const purge = mutation({
  args: { olderThanMs: v.number() },
  handler: async (ctx, args) => ({
    executions: await daytona.purgeExecutions(ctx, args),
    sandboxes: await daytona.purgeSandboxes(ctx, args),
  }),
});
