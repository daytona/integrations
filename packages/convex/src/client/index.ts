/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-facing client for the Daytona Convex component.
 *
 * Instantiate it once with `components.daytona` and call its methods from your
 * app's queries, mutations, and actions. Credentials resolve from the options
 * you pass, falling back to the host deployment's environment variables
 * (`DAYTONA_API_KEY`, `DAYTONA_API_URL`) — components can't read your env vars
 * themselves, so the client forwards them on each call.
 *
 * 3.x talks to the Daytona v2 API. For Daytona v0, stay on `@daytona/convex@2`.
 */

import { createFunctionHandle } from "convex/server";
import type { FunctionReference, FunctionReturnType } from "convex/server";
import type { ComponentApi } from "../component/_generated/component.js";

export interface DaytonaOptions {
  /** Daytona API key. Defaults to `process.env.DAYTONA_API_KEY`. */
  apiKey?: string;
  /**
   * API base URL. Defaults to `process.env.DAYTONA_API_URL`, else the Daytona
   * v2 API (`https://api.daytona.com`). The v0 URL 2.x used
   * (`https://app.daytona.io/api`) counts as unset.
   */
  apiUrl?: string;
}

/** A Daytona volume to mount into a sandbox when it is created. */
export interface VolumeMount {
  /** Volume name or `vol_…` ID. Create volumes with the Daytona SDK, CLI, or dashboard. */
  volume: string;
  /** Absolute path inside the sandbox where the volume is mounted. */
  mountPath: string;
  /** Mount only this subdirectory (disk) or key prefix (bucket). Omit to mount the whole volume. */
  subpath?: string;
  /** Mount without write access (bucket volumes only). */
  readOnly?: boolean;
}

export interface CreateSandboxArgs {
  name?: string;
  /** Registered image name or `img_…` ID. Omit for the platform default image (Debian, Python 3.12). */
  image?: string;
  /** Registry image reference (e.g. `"python:3.12-slim"`), pulled into the project first. */
  imageRef?: string;
  /** Region to create the sandbox in, e.g. `"us"` or `"eu"`. */
  region?: string;
  /** Default OS user. Defaults to root (home `/root`). */
  user?: string;
  envVars?: Record<string, string>;
  labels?: Record<string, string>;
  /** CPU cores (1 core = 2 vCPUs). */
  cpu?: number;
  /** Memory in GiB. */
  memory?: number;
  /** Disk in GiB. */
  disk?: number;
  /**
   * Keep the disk across stop/start and memory across pause/resume (default
   * true). Non-persistent sandboxes can't be stopped or paused and are
   * deleted when their lifetime ends or they go idle.
   */
  persistent?: boolean;
  /**
   * Seconds until the sandbox is stopped (persistent; restarts on every
   * start) or deleted. Default 86400 (persistent) or 3600. Capped at your
   * plan's maximum (86400 on most plans).
   */
  lifetimeSeconds?: number;
  /** Idle minutes before the sandbox is stopped (persistent) or deleted. 0 disables. Default 15. */
  autoStopInterval?: number;
  /** Volumes to mount. Daytona attaches volumes only at creation, not afterwards. */
  volumes?: VolumeMount[];
  userKey?: string;
  /** Wait until the sandbox is started (default true). */
  wait?: boolean;
  /** How long this call waits (default 60 s). The create goes on after it. */
  waitTimeoutMs?: number;
  /**
   * Seconds Daytona may take to find capacity for the sandbox and boot it
   * before the create fails, 1 to 86400 (default: up to 24 hours).
   */
  queueTimeoutSeconds?: number;
  /** How long to wait for an `imageRef` pull (default 10 minutes). */
  imageTimeoutMs?: number;
  /**
   * Makes the create safe to retry: repeating it with the same key returns
   * the same sandbox. Generated per call when omitted.
   */
  idempotencyKey?: string;
  /** @deprecated Removed in 3.0: use `image` or `imageRef`. Passing it throws. */
  snapshot?: never;
  /** @deprecated Removed in 3.0: use `region`. Passing it throws. */
  target?: never;
  /** @deprecated Removed in 3.0: use `exposePort`. Passing it throws. */
  public?: never;
  /** @deprecated Removed in 3.0 (no archiving on Daytona v2). Passing it throws. */
  autoArchiveInterval?: never;
  /** @deprecated Removed in 3.0: use `persistent: false` and `lifetimeSeconds`. Passing it throws. */
  autoDeleteInterval?: never;
}

export interface RunCommandArgs {
  sandboxId: string;
  command: string;
  cwd?: string;
  envs?: Record<string, string>;
  timeoutSeconds?: number;
  autoStart?: boolean;
}

export interface RunCodeArgs {
  sandboxId: string;
  code: string;
  /** `"python"`, `"javascript"` or `"typescript"`. */
  language: string;
  /** Environment for this run; runs in a fresh interpreter context. */
  envs?: Record<string, string>;
  /**
   * Run in a fresh interpreter context instead of the sandbox's shared one,
   * where variables and imports persist between runs.
   */
  isolated?: boolean;
  timeoutSeconds?: number;
  autoStart?: boolean;
  /** @deprecated Not supported on Daytona v2. Passing it throws. */
  argv?: never;
}

// Minimal ctx types so methods accept any host function ctx (query, mutation,
// or action) that can run the required kind of component function.
export type RunQueryCtx = {
  runQuery: <Query extends FunctionReference<"query", "public" | "internal">>(
    query: Query,
    args: Query["_args"],
  ) => Promise<FunctionReturnType<Query>>;
};
export type RunMutationCtx = RunQueryCtx & {
  runMutation: <
    Mutation extends FunctionReference<"mutation", "public" | "internal">,
  >(
    mutation: Mutation,
    args: Mutation["_args"],
  ) => Promise<FunctionReturnType<Mutation>>;
};
export type RunActionCtx = RunMutationCtx & {
  runAction: <
    Action extends FunctionReference<"action", "public" | "internal">,
  >(
    action: Action,
    args: Action["_args"],
  ) => Promise<FunctionReturnType<Action>>;
};

export class Daytona {
  constructor(
    private readonly component: ComponentApi,
    private readonly options?: DaytonaOptions,
  ) {}

  private get config() {
    const apiKey = this.options?.apiKey ?? process.env.DAYTONA_API_KEY;
    if (!apiKey) {
      throw new Error(
        "Daytona API key missing. Pass `apiKey` to the Daytona client or set the " +
          "DAYTONA_API_KEY environment variable on your Convex deployment " +
          "(npx convex env set DAYTONA_API_KEY ...).",
      );
    }
    return { apiKey, apiUrl: this.apiUrl };
  }

  private get apiUrl() {
    return this.options?.apiUrl ?? process.env.DAYTONA_API_URL;
  }

  // ---- Lifecycle ----

  /**
   * Create a sandbox and (by default) wait until it's running. Sandboxes are
   * persistent by default: stopped after 15 idle minutes or a 24-hour
   * lifetime (which restarts on every start), never deleted automatically.
   */
  async createSandbox(ctx: RunActionCtx, args: CreateSandboxArgs = {}) {
    return await ctx.runAction(this.component.sandboxes.create, {
      config: this.config,
      ...args,
    });
  }

  /**
   * Start a stopped sandbox (or resume a paused one) and wait until it's
   * running. Without free capacity the start waits for some, for up to
   * `queueTimeoutSeconds` (1 to 86400; default: up to 24 hours) and also after
   * `waitTimeoutMs`, which only bounds this call. `stopSandbox` cancels it.
   */
  async startSandbox(
    ctx: RunActionCtx,
    args: {
      sandboxId: string;
      waitTimeoutMs?: number;
      queueTimeoutSeconds?: number;
    },
  ) {
    return await ctx.runAction(this.component.sandboxes.start, {
      config: this.config,
      ...args,
    });
  }

  /** Stop a persistent sandbox (its disk is kept). */
  async stopSandbox(
    ctx: RunActionCtx,
    args: { sandboxId: string; waitTimeoutMs?: number },
  ) {
    return await ctx.runAction(this.component.sandboxes.stop, {
      config: this.config,
      ...args,
    });
  }

  /** Pause a persistent sandbox (its memory and processes are kept). Resume with `startSandbox`. */
  async pauseSandbox(
    ctx: RunActionCtx,
    args: { sandboxId: string; waitTimeoutMs?: number },
  ) {
    return await ctx.runAction(this.component.sandboxes.pause, {
      config: this.config,
      ...args,
    });
  }

  /** Delete a sandbox permanently. Its component record is kept, marked "destroyed". */
  async deleteSandbox(ctx: RunActionCtx, args: { sandboxId: string }) {
    return await ctx.runAction(this.component.sandboxes.remove, {
      config: this.config,
      ...args,
    });
  }

  /** Re-sync remote sandbox state into the component table. Null if the sandbox is gone. */
  async refreshSandbox(ctx: RunActionCtx, args: { sandboxId: string }) {
    return await ctx.runAction(this.component.sandboxes.refresh, {
      config: this.config,
      ...args,
    });
  }

  // ---- Reactive state (component tables — no Daytona API call) ----

  /** Last-observed sandbox record, or null. Reactive. */
  async getSandbox(ctx: RunQueryCtx, args: { sandboxId: string }) {
    return await ctx.runQuery(this.component.sandboxes.get, args);
  }

  /** Sandbox records, optionally scoped by `userKey` and/or `state`. Reactive. */
  async listSandboxes(
    ctx: RunQueryCtx,
    args: { userKey?: string; state?: string; limit?: number } = {},
  ) {
    return await ctx.runQuery(this.component.sandboxes.list, args);
  }

  /** Cursor-paginated sandbox records, with the same filters as `listSandboxes`. */
  async listSandboxesPaginated(
    ctx: RunQueryCtx,
    args: {
      userKey?: string;
      state?: string;
      paginationOpts: { numItems: number; cursor: string | null };
    },
  ) {
    return await ctx.runQuery(this.component.sandboxes.listPaginated, args);
  }

  /** Execution history for a sandbox, newest first. Reactive. */
  async listExecutions(
    ctx: RunQueryCtx,
    args: { sandboxId: string; limit?: number },
  ) {
    return await ctx.runQuery(this.component.executions.list, args);
  }

  /** A single execution record by ID, or null. Reactive. */
  async getExecution(ctx: RunQueryCtx, args: { executionId: string }) {
    return await ctx.runQuery(this.component.executions.get, {
      executionId: args.executionId as never,
    });
  }

  // ---- Execution ----

  /** Run a shell command in the sandbox. Records an execution row. */
  async run(ctx: RunActionCtx, args: RunCommandArgs) {
    return await ctx.runAction(this.component.process.run, {
      config: this.config,
      ...args,
    });
  }

  /** Run a code snippet (python/javascript/typescript). Records an execution row. */
  async runCode(ctx: RunActionCtx, args: RunCodeArgs) {
    return await ctx.runAction(this.component.process.runCode, {
      config: this.config,
      ...args,
    });
  }

  /**
   * Start a command in the background and return immediately with the
   * execution ID. No action is held open and the command isn't bound to
   * Convex's 10-minute ceiling: a scheduler-chained poller updates the
   * execution row (live logs while running, exit code + status when done) —
   * watch it reactively with `getExecution`/`listExecutions`.
   *
   * The poller long-polls the command (it notices the exit at once), so
   * the sandbox counts as active while it runs. If the sandbox stops or
   * pauses meanwhile, the command can no longer be followed and the
   * execution fails.
   *
   * The poller runs from the scheduler, so this doesn't use the client's API
   * key: it needs `DAYTONA_API_KEY` passed down to the component in your
   * `convex.config.ts` (see the README). The API URL is forwarded as usual.
   */
  async runBackground(
    ctx: RunActionCtx,
    args: {
      sandboxId: string;
      command: string;
      cwd?: string;
      envs?: Record<string, string>;
      autoStart?: boolean;
      /**
       * Mutation invoked when the execution reaches a terminal state
       * (completed, failed, or cancelled), with
       * `{ executionId, status, exitCode, result, error, context }`.
       */
      onComplete?: FunctionReference<"mutation", "public" | "internal">;
      /** Passed through to the onComplete handler as `context`. */
      onCompleteContext?: unknown;
      /** First long-poll window in ms, doubled each poll (default 1000, min 250). */
      minPollMs?: number;
      /** Longest long-poll window in ms (default 60000, max 300000). */
      maxPollMs?: number;
    },
  ) {
    const { onComplete, ...rest } = args;
    return await ctx.runAction(this.component.process.runBackground, {
      ...rest,
      onComplete: onComplete
        ? await createFunctionHandle(onComplete)
        : undefined,
      apiUrl: this.apiUrl,
    });
  }

  /**
   * Cancel a running background execution: kills the command (and every
   * process it started), marks the row "cancelled", and fires its onComplete
   * handler.
   * Throws if the execution already reached a terminal state.
   */
  async cancelExecution(ctx: RunActionCtx, args: { executionId: string }) {
    return await ctx.runAction(this.component.process.cancelExecution, {
      executionId: args.executionId as never,
      apiUrl: this.apiUrl,
    });
  }

  /**
   * Delete terminal execution rows older than `olderThanMs`, in bounded
   * batches — call again while `hasMore` is true.
   */
  async purgeExecutions(
    ctx: RunMutationCtx,
    args: { olderThanMs: number; sandboxId?: string },
  ) {
    return await ctx.runMutation(this.component.executions.purge, args);
  }

  /**
   * Delete destroyed/errored sandbox rows older than `olderThanMs`, in
   * bounded batches — call again while `hasMore` is true. Remote sandboxes
   * are not touched.
   */
  async purgeSandboxes(ctx: RunMutationCtx, args: { olderThanMs: number }) {
    return await ctx.runMutation(this.component.sandboxes.purge, args);
  }

  // ---- Files ----

  /** Read a file from the sandbox as a UTF-8 string. */
  async readFile(ctx: RunActionCtx, args: { sandboxId: string; path: string }) {
    return await ctx.runAction(this.component.files.readFile, {
      config: this.config,
      ...args,
    });
  }

  /** Write a UTF-8 string to a file in the sandbox. */
  async writeFile(
    ctx: RunActionCtx,
    args: { sandboxId: string; path: string; content: string },
  ) {
    return await ctx.runAction(this.component.files.writeFile, {
      config: this.config,
      ...args,
    });
  }

  /**
   * Read a file's raw bytes — binary-safe for images, archives, PDFs, etc.
   * Use `readFile` for text. Bounded by Convex's function argument/return
   * size limits.
   */
  async readFileBytes(
    ctx: RunActionCtx,
    args: { sandboxId: string; path: string },
  ): Promise<ArrayBuffer> {
    return await ctx.runAction(this.component.files.readFileBytes, {
      config: this.config,
      ...args,
    });
  }

  /**
   * Write raw bytes to a file in the sandbox (binary-safe). Accepts an
   * `ArrayBuffer` or any `Uint8Array` — including Node `Buffer`s.
   */
  async writeFileBytes(
    ctx: RunActionCtx,
    args: {
      sandboxId: string;
      path: string;
      content: ArrayBuffer | Uint8Array;
    },
  ) {
    // Copy views into an exact-length ArrayBuffer. A view's `.buffer` can be
    // larger than the view itself (subarrays, Node's pooled Buffers), so
    // passing it through would upload unrelated bytes.
    const content =
      args.content instanceof Uint8Array
        ? new Uint8Array(args.content).buffer
        : args.content;
    return await ctx.runAction(this.component.files.writeFileBytes, {
      config: this.config,
      sandboxId: args.sandboxId,
      path: args.path,
      content,
    });
  }

  /** List a directory in the sandbox. */
  async listFiles(
    ctx: RunActionCtx,
    args: { sandboxId: string; path: string },
  ) {
    return await ctx.runAction(this.component.files.listFiles, {
      config: this.config,
      ...args,
    });
  }

  /** Delete a file (or directory, with `recursive`) in the sandbox. */
  async deleteFile(
    ctx: RunActionCtx,
    args: { sandboxId: string; path: string; recursive?: boolean },
  ) {
    return await ctx.runAction(this.component.files.deleteFile, {
      config: this.config,
      ...args,
    });
  }

  // ---- Preview ----

  /**
   * Get a preview URL for a port. Signed URLs (default) embed a short-lived
   * token (Daytona's default lifetime is 60 s; set `expiresInSeconds`).
   * Unsigned URLs are private: send the returned `token` in the
   * `x-daytona-preview-token` header, or make the port public with `exposePort`.
   */
  async getPreviewUrl(
    ctx: RunActionCtx,
    args: {
      sandboxId: string;
      port: number;
      signed?: boolean;
      expiresInSeconds?: number;
    },
  ) {
    return await ctx.runAction(this.component.sandboxes.previewUrl, {
      config: this.config,
      ...args,
    });
  }

  /** Expose a port publicly (anyone with the URL) or privately (token required). */
  async exposePort(
    ctx: RunActionCtx,
    args: { sandboxId: string; port: number; public: boolean },
  ) {
    return await ctx.runAction(this.component.sandboxes.exposePort, {
      config: this.config,
      ...args,
    });
  }
}

export type { ComponentApi };
