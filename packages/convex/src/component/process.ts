/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Command/code execution actions. Every execution is recorded in the
 * `executions` table (running → completed/failed) so the host app can render
 * live status and history via reactive queries.
 *
 * `run` and `runCode` are synchronous within the action: the toolbox process
 * call waits for the command to finish. Convex actions have a 10-minute
 * ceiling — for longer-running work, use `runBackground`.
 */

import type { FunctionHandle } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import {
  action,
  env,
  internalAction,
  type ActionCtx,
} from "./_generated/server.js";
import { DaytonaApiError, DaytonaClient, outputOf } from "./daytona.js";
import {
  MAX_RETURNED_OUTPUT,
  MAX_STORED_INPUT,
  MAX_STORED_OUTPUT,
  configValidator,
  truncate,
  type DaytonaConfig,
  type LogFrame,
  type ProcessRecord,
} from "./types.js";

/**
 * Convex actions hard-timeout at 10 minutes — a command outliving the action
 * would leave its execution row stuck "running" (the catch below never runs).
 * So the remote command is always bounded BELOW the action ceiling: default
 * 9 minutes, capped at 9.5.
 */
const DEFAULT_EXEC_TIMEOUT_SECONDS = 540;
const MAX_EXEC_TIMEOUT_SECONDS = 570;
/** Extra time the process call waits beyond the command's own timeout. */
const WAIT_SLACK_MS = 5_000;
const CODE_LANGUAGES = new Set(["python", "javascript", "typescript"]);
/** Cap on each field of a returned code exception. */
const MAX_ERROR_FIELD = 64_000;

function boundedTimeout(requested: number | undefined): number {
  if (requested === undefined) return DEFAULT_EXEC_TIMEOUT_SECONDS;
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new Error(
      `timeoutSeconds must be a positive number, got ${requested}`,
    );
  }
  return Math.min(requested, MAX_EXEC_TIMEOUT_SECONDS);
}

const executionResult = v.object({
  executionId: v.id("executions"),
  exitCode: v.number(),
  /** stdout and stderr, in the order they were written. */
  result: v.string(),
  stdout: v.string(),
  stderr: v.string(),
});

const codeExecutionResult = v.object({
  executionId: v.id("executions"),
  exitCode: v.number(),
  /** stdout and stderr in order, then the error (if any) as text. */
  result: v.string(),
  stdout: v.string(),
  stderr: v.string(),
  /**
   * Rich outputs (displayed values and the last expression's value), each a
   * MIME bundle such as `{ "text/plain": "42" }` or `{ "image/png": "<base64>" }`.
   */
  outputs: v.array(v.record(v.string(), v.any())),
  /** The uncaught exception, if the code raised one. */
  error: v.optional(
    v.object({ name: v.string(), value: v.string(), traceback: v.string() }),
  ),
});

interface RunOutcome {
  exitCode: number;
  result: string;
  stdout: string;
  stderr: string;
}

function channel(frames: LogFrame[], name: string): string {
  return frames
    .filter((f) => f.channel === name)
    .map((f) => f.data)
    .join("");
}

/** Collect a finished process's logs: the inline first page plus any further pages. */
async function collectFrames(
  client: DaytonaClient,
  sandboxId: string,
  record: ProcessRecord,
): Promise<LogFrame[]> {
  const frames = [...(record.logs?.frames ?? [])];
  if (record.logs && !record.logs.eof) {
    const rest = await client.drainLogs(
      sandboxId,
      record.id,
      record.logs.nextCursor,
      MAX_RETURNED_OUTPUT,
    );
    frames.push(...rest.frames);
  }
  return frames;
}

/** Wait for a process the create call returned while still running. */
async function settle(
  client: DaytonaClient,
  sandboxId: string,
  record: ProcessRecord,
  waitMs: number,
): Promise<ProcessRecord> {
  if (record.state !== "running") return record;
  const exit = await client.waitProcess(sandboxId, record.id, waitMs, {
    retryUntil: Date.now() + waitMs + WAIT_SLACK_MS,
  });
  return { ...record, ...exit, state: exit.reason === "timed_out" ? "running" : "terminal" };
}

async function recordAndRun<T extends RunOutcome>(
  ctx: ActionCtx,
  args: {
    sandboxId: string;
    kind: "command" | "code";
    input: string;
    cwd?: string;
    autoStart?: boolean;
  },
  client: DaytonaClient,
  execute: () => Promise<T>,
): Promise<T & { executionId: Id<"executions"> }> {
  const executionId: Id<"executions"> = await ctx.runMutation(
    internal.executions.startExecution,
    {
      sandboxId: args.sandboxId,
      kind: args.kind,
      input: truncate(args.input, MAX_STORED_INPUT),
      cwd: args.cwd,
    },
  );
  try {
    if (args.autoStart !== false) {
      const sandbox = await client.ensureStarted(args.sandboxId);
      await ctx.runMutation(internal.sandboxes.upsertSandbox, {
        sandboxId: args.sandboxId,
        state: "started",
        status: sandbox.status,
      });
    }
    const outcome = await execute();
    await ctx.runMutation(internal.executions.finishExecution, {
      executionId,
      status: "completed",
      exitCode: outcome.exitCode,
      result: truncate(outcome.result, MAX_STORED_OUTPUT),
    });
    // Bounded so huge outputs can't blow Convex's function return limits
    // after the execution was already marked completed.
    return {
      ...outcome,
      executionId,
      // `result` repeats stdout + stderr, so the two share one budget.
      result: truncate(outcome.result, MAX_RETURNED_OUTPUT),
      stdout: truncate(outcome.stdout, MAX_RETURNED_OUTPUT / 2),
      stderr: truncate(outcome.stderr, MAX_RETURNED_OUTPUT / 2),
    };
  } catch (error) {
    await ctx.runMutation(internal.executions.finishExecution, {
      executionId,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export const run = action({
  args: {
    config: configValidator,
    sandboxId: v.string(),
    command: v.string(),
    cwd: v.optional(v.string()),
    envs: v.optional(v.record(v.string(), v.string())),
    /** Max seconds for the command (default 540, capped at 570 — below Convex's 10-min action ceiling). */
    timeoutSeconds: v.optional(v.number()),
    /** Transparently start a stopped (or resume a paused) sandbox first (default true). */
    autoStart: v.optional(v.boolean()),
  },
  returns: executionResult,
  handler: async (ctx, args) => {
    // Validate before any remote call or execution row is created.
    const timeoutSeconds = boundedTimeout(args.timeoutSeconds);
    const client = new DaytonaClient(args.config);
    return await recordAndRun(
      ctx,
      {
        sandboxId: args.sandboxId,
        kind: "command",
        input: args.command,
        cwd: args.cwd,
        autoStart: args.autoStart,
      },
      client,
      async () => {
        const timeoutMs = timeoutSeconds * 1000;
        let record = await client.createProcess(
          args.sandboxId,
          {
            kind: "exec",
            shellCommand: args.command,
            ...(args.cwd ? { cwd: args.cwd } : {}),
            ...(args.envs ? { env: args.envs } : {}),
            timeoutMs,
          },
          timeoutMs + WAIT_SLACK_MS,
        );
        try {
          record = await settle(client, args.sandboxId, record, WAIT_SLACK_MS);
        } catch (error) {
          // Don't leave the command running behind a failed execution row.
          await client.deleteProcess(args.sandboxId, record.id).catch(() => undefined);
          throw error;
        }
        if (record.reason === "timed_out" || record.state === "running") {
          throw new DaytonaApiError(
            `Command timed out after ${timeoutSeconds}s and was stopped.`,
          );
        }
        const frames = await collectFrames(client, args.sandboxId, record);
        if (typeof record.exitCode !== "number") {
          throw new DaytonaApiError(
            `Command ended without an exit code (reason: ${record.reason ?? "unknown"}${record.signal ? `, signal ${record.signal}` : ""}).`,
          );
        }
        return {
          exitCode: record.exitCode,
          result: outputOf(frames),
          stdout: channel(frames, "stdout"),
          stderr: channel(frames, "stderr"),
        };
      },
    );
  },
});

/** Remove ANSI color codes (interpreter tracebacks are colored). */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

/** Parse rich-output frames (`execute_result`, `display`) and the `error` frame. */
function codeOutputs(frames: LogFrame[]) {
  const outputs: Array<Record<string, unknown>> = [];
  let error: { name: string; value: string; traceback: string } | undefined;
  let size = 0;
  for (const frame of frames) {
    if (frame.channel === "error") {
      try {
        const parsed = JSON.parse(frame.data) as {
          ename?: unknown;
          evalue?: unknown;
          traceback?: unknown;
        };
        error = {
          name: truncate(String(parsed.ename ?? "Error"), MAX_ERROR_FIELD),
          value: truncate(String(parsed.evalue ?? ""), MAX_ERROR_FIELD),
          traceback: truncate(
            stripAnsi(
              Array.isArray(parsed.traceback)
                ? parsed.traceback.join("\n")
                : String(parsed.traceback ?? ""),
            ),
            MAX_ERROR_FIELD,
          ),
        };
      } catch {
        error = {
          name: "Error",
          value: truncate(frame.data, MAX_ERROR_FIELD),
          traceback: "",
        };
      }
    } else if (frame.channel === "execute_result" || frame.channel === "display") {
      size += frame.data.length;
      // Keep the returned payload bounded; later outputs are dropped.
      if (size > MAX_RETURNED_OUTPUT) continue;
      try {
        const parsed = JSON.parse(frame.data) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          outputs.push(parsed);
        }
      } catch {
        outputs.push({ "text/plain": frame.data });
      }
    }
  }
  return { outputs, error };
}

export const runCode = action({
  args: {
    config: configValidator,
    sandboxId: v.string(),
    code: v.string(),
    /** "python", "javascript" or "typescript" (JS/TS run on Deno). */
    language: v.string(),
    /** Not supported on Daytona v2 — accepted only to explain that. */
    argv: v.optional(v.array(v.string())),
    /** Environment for this run. Runs in a fresh interpreter context (like `isolated`). */
    envs: v.optional(v.record(v.string(), v.string())),
    /**
     * Run in a fresh interpreter context instead of the sandbox's shared one
     * (where variables and imports persist between runs). Slower: a new
     * kernel starts for the run.
     */
    isolated: v.optional(v.boolean()),
    timeoutSeconds: v.optional(v.number()),
    autoStart: v.optional(v.boolean()),
  },
  returns: codeExecutionResult,
  handler: async (ctx, args) => {
    if (args.argv && args.argv.length > 0) {
      throw new Error(
        "`argv` is not supported by Daytona v2 code runs. Pass inputs through `envs` or embed them in `code`.",
      );
    }
    if (!CODE_LANGUAGES.has(args.language)) {
      throw new Error(
        `Unsupported language "${args.language}": use "python", "javascript" or "typescript".`,
      );
    }
    const timeoutSeconds = boundedTimeout(args.timeoutSeconds);
    const client = new DaytonaClient(args.config);
    return await recordAndRun(
      ctx,
      {
        sandboxId: args.sandboxId,
        kind: "code",
        input: args.code,
        autoStart: args.autoStart,
      },
      client,
      async () => {
        const fresh = args.isolated === true || args.envs !== undefined;
        const sessionId = fresh
          ? await client.createCodeSession(args.sandboxId, args.language, args.envs)
          : undefined;
        try {
          const timeoutMs = timeoutSeconds * 1000;
          const record = await client.createProcess(
            args.sandboxId,
            {
              kind: "code",
              language: args.language,
              code: args.code,
              ...(sessionId ? { sessionId } : {}),
            },
            timeoutMs,
          );
          if (record.state === "running") {
            // Code runs have no server-side timeout: interrupt the kernel.
            await client
              .signalProcess(args.sandboxId, record.id, "SIGINT")
              .catch(() => undefined);
            const settled = await settle(
              client,
              args.sandboxId,
              record,
              WAIT_SLACK_MS,
            ).catch(() => undefined);
            if (!settled || settled.state === "running") {
              // The code ignored the interrupt: kill it.
              await client
                .deleteProcess(args.sandboxId, record.id)
                .catch(() => undefined);
            }
            throw new DaytonaApiError(
              `Code run timed out after ${timeoutSeconds}s and was interrupted.`,
            );
          }
          const frames = await collectFrames(client, args.sandboxId, record);
          if (record.reason === "failed") {
            throw new DaytonaApiError(
              `Code run failed before running: ${channel(frames, "setup").trim() || "no detail"}`,
            );
          }
          const { outputs, error } = codeOutputs(frames);
          const output = outputOf(frames);
          const errorText = error
            ? `${error.traceback || `${error.name}: ${error.value}`}\n`
            : "";
          return {
            exitCode: typeof record.exitCode === "number" ? record.exitCode : error ? 1 : 0,
            result: `${output}${output && errorText && !output.endsWith("\n") ? "\n" : ""}${errorText}`,
            stdout: channel(frames, "stdout"),
            stderr: channel(frames, "stderr"),
            outputs,
            ...(error ? { error } : {}),
          };
        } finally {
          if (sessionId) {
            await client
              .deleteCodeSession(args.sandboxId, sessionId)
              .catch(() => undefined);
          }
        }
      },
    );
  },
});

// ---- Background execution (toolbox processes + scheduler-driven long-polls) ----
//
// `run` holds the action open until the command finishes, which couples
// command duration to Convex's action billing and 10-minute ceiling. For long
// jobs, `runBackground` starts the command as a toolbox process and returns
// immediately; a scheduler-chained internal action then long-polls the
// process (`GET /processes/{id}/wait`, which returns the moment it exits),
// appends any new log output to the execution row, and finishes the row when
// the command exits. Each poll is its own short action.
//
// The poller runs from the scheduler, outside any call from the app, so it
// can't be handed the API key like the other actions are. Passing it in the
// scheduled args would store it in `_scheduled_functions` (kept for 7 days
// after each poll runs), so background executions read it from the env var
// the app passes down to the component instead. That also means a rotated key
// is picked up on the next poll. The API URL isn't a secret, so it's still
// forwarded by the client and carried in the scheduled args.

/** First long-poll window, and the floor callers can set. */
const POLL_MIN_MS = 1_000;
/** Longest long-poll window by default. */
const POLL_MAX_MS = 60_000;
/** Clamps for caller-configured windows (see runBackground's poll options). */
const POLL_FLOOR_MS = 250;
const POLL_CEILING_MS = 300_000;
const MAX_POLL_FAILURES = 3;
/** How long a poll with no key to use waits before checking again. */
const MISSING_KEY_RETRY_MS = 60_000;
/** Delay before retrying after a failed poll. */
const RETRY_DELAY_MS = 5_000;
/** How long a poll leaves a row to a cancel in progress. */
const CANCEL_GRACE_MS = 60_000;

function clampPoll(
  requested: number | undefined,
  fallback: number,
  floor: number,
): number {
  if (requested === undefined) return fallback;
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new Error(`Poll intervals must be positive numbers, got ${requested}`);
  }
  return Math.min(Math.max(requested, floor), POLL_CEILING_MS);
}

/**
 * Invoke the execution's onComplete handle (if any) after a terminal
 * transition. Callback failures are logged, never propagated — the execution
 * row is already terminal and must stay truthful.
 */
async function notifyComplete(
  ctx: ActionCtx,
  executionId: Id<"executions">,
  onComplete: string | undefined,
  onCompleteContext: unknown,
): Promise<void> {
  if (!onComplete) return;
  const execution = await ctx.runQuery(internal.executions.getInternal, {
    executionId,
  });
  if (!execution) return;
  try {
    await ctx.runMutation(onComplete as FunctionHandle<"mutation">, {
      executionId,
      status: execution.status,
      exitCode: execution.exitCode,
      result: execution.result,
      error: execution.error,
      context: onCompleteContext,
    });
  } catch (error) {
    console.error(
      `onComplete handler failed for execution ${executionId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

const MISSING_API_KEY =
  "runBackground needs your Daytona API key passed down to the component. " +
  "In convex/convex.config.ts, declare it with defineApp({ env: { DAYTONA_API_KEY: v.string() } }) " +
  "and pass it with app.use(daytona, { env: { DAYTONA_API_KEY: app.env.DAYTONA_API_KEY } }). " +
  "See https://github.com/daytona/integrations/tree/main/packages/convex#installation";

/** The key the app passed down to the component, or null if it didn't. */
function backgroundConfig(apiUrl: string | undefined): DaytonaConfig | null {
  const apiKey = env.DAYTONA_API_KEY;
  return apiKey ? { apiKey, apiUrl } : null;
}

/** The process name for an execution: addressable, and unique per execution. */
const processName = (executionId: string) => `convex-exec-${executionId}`;

export const runBackground = action({
  args: {
    sandboxId: v.string(),
    command: v.string(),
    cwd: v.optional(v.string()),
    envs: v.optional(v.record(v.string(), v.string())),
    /** Transparently start a stopped (or resume a paused) sandbox first (default true). */
    autoStart: v.optional(v.boolean()),
    /** API base URL, forwarded by the client. The key comes from the component's env. */
    apiUrl: v.optional(v.string()),
    /** Mutation function handle invoked when the execution reaches a terminal state. */
    onComplete: v.optional(v.string()),
    /** Caller-supplied value passed through to the onComplete handler. */
    onCompleteContext: v.optional(v.any()),
    /** First long-poll window, which then doubles each poll (default 1000ms, min 250ms). */
    minPollMs: v.optional(v.number()),
    /** Longest long-poll window (default 60000ms, max 300000ms). */
    maxPollMs: v.optional(v.number()),
  },
  returns: v.object({ executionId: v.id("executions") }),
  handler: async (ctx, args) => {
    const minPollMs = clampPoll(args.minPollMs, POLL_MIN_MS, POLL_FLOOR_MS);
    const maxPollMs = Math.max(
      clampPoll(args.maxPollMs, POLL_MAX_MS, POLL_FLOOR_MS),
      minPollMs,
    );
    // Launch with the same key the poller will use.
    const config = backgroundConfig(args.apiUrl);
    if (!config) throw new Error(MISSING_API_KEY);
    const client = new DaytonaClient(config);
    // Record the row first so every call leaves a history entry, even when
    // sandbox startup fails.
    const executionId: Id<"executions"> = await ctx.runMutation(
      internal.executions.startExecution,
      {
        sandboxId: args.sandboxId,
        kind: "command",
        input: truncate(args.command, MAX_STORED_INPUT),
        cwd: args.cwd,
        onComplete: args.onComplete,
        onCompleteContext: args.onCompleteContext,
      },
    );
    let processId: string | undefined;
    // The name is unique per execution, so it identifies the process even
    // when the create's response is lost.
    const name = processName(executionId);
    let createAttempted = false;
    try {
      if (args.autoStart !== false) {
        const sandbox = await client.ensureStarted(args.sandboxId);
        await ctx.runMutation(internal.sandboxes.upsertSandbox, {
          sandboxId: args.sandboxId,
          state: "started",
          status: sandbox.status,
        });
      }
      createAttempted = true;
      const process = await client.createProcess(args.sandboxId, {
        kind: "exec",
        shellCommand: args.command,
        ...(args.cwd ? { cwd: args.cwd } : {}),
        ...(args.envs ? { env: args.envs } : {}),
        name,
        tag: name,
        // Keep the record and logs until the poller has read them.
        keepLogs: "until_cleanup",
      });
      processId = process.id;
      await ctx.runMutation(internal.executions.updateExecution, {
        executionId,
        processId,
      });
      await ctx.scheduler.runAfter(0, internal.process.pollExecution, {
        executionId,
        apiUrl: args.apiUrl,
        delayMs: minPollMs,
        maxDelayMs: maxPollMs,
        failures: 0,
      });
      return { executionId };
    } catch (error) {
      // Don't leave a started command running with no poller attached —
      // also when the create's response was lost (then by its name).
      if (createAttempted) {
        await client
          .deleteProcess(args.sandboxId, processId ?? name)
          .catch(() => undefined);
      }
      const transitioned = await ctx.runMutation(
        internal.executions.finishExecution,
        {
          executionId,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        },
      );
      if (transitioned) {
        await notifyComplete(ctx, executionId, args.onComplete, args.onCompleteContext);
      }
      throw error;
    }
  },
});

/** Errors that mean the process can't be supervised any more. */
function processLost(error: unknown): string | undefined {
  if (!(error instanceof DaytonaApiError)) return undefined;
  if (error.status === 404) {
    return "The background process is gone: the sandbox was deleted, or stopped or paused (which ends its processes).";
  }
  if (error.status === 409 && error.code === "SANDBOX_NOT_RUNNING") {
    return "The sandbox stopped or paused while the background command ran, which ended the command.";
  }
  return undefined;
}

export const pollExecution = internalAction({
  args: {
    executionId: v.id("executions"),
    apiUrl: v.optional(v.string()),
    /** This poll's long-poll window. */
    delayMs: v.number(),
    /** Longest window; absent on polls scheduled before it existed. */
    maxDelayMs: v.optional(v.number()),
    failures: v.number(),
    /**
     * Only set on polls scheduled by 1.1.0, which passed the key here. Still
     * accepted so they validate, but never used: those executions ran on
     * Daytona v0 and are failed below.
     */
    config: v.optional(configValidator),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const execution = await ctx.runQuery(internal.executions.getInternal, {
      executionId: args.executionId,
    });
    if (!execution || execution.status !== "running") return null;
    const finish = async (
      outcome: {
        status: "completed" | "failed";
        exitCode?: number;
        result?: string;
        error?: string;
      },
    ) => {
      const transitioned = await ctx.runMutation(
        internal.executions.finishExecution,
        { executionId: args.executionId, ...outcome },
      );
      // Lost a race (e.g. cancelled meanwhile): the winner already notified.
      if (transitioned) {
        await notifyComplete(
          ctx,
          args.executionId,
          execution.onComplete,
          execution.onCompleteContext,
        );
      }
    };
    if (!execution.processId) {
      // Started by @daytona/convex 2.x as a Daytona v0 toolbox session.
      await finish({
        status: "failed",
        error:
          "This background execution was started by @daytona/convex 2.x on Daytona v0 and can't be supervised by 3.x.",
      });
      return null;
    }
    const apiUrl = args.apiUrl ?? args.config?.apiUrl;
    const config = backgroundConfig(apiUrl);
    if (!config) {
      // The command may well still be running, so failing the row would be
      // dishonest and we can't stop the command without a key. Keep it
      // running and check again once the key may be back (e.g. mid-redeploy).
      console.error(MISSING_API_KEY);
      await ctx.scheduler.runAfter(
        MISSING_KEY_RETRY_MS,
        internal.process.pollExecution,
        {
          executionId: args.executionId,
          apiUrl,
          delayMs: args.delayMs,
          maxDelayMs: args.maxDelayMs,
          failures: args.failures,
        },
      );
      return null;
    }
    const client = new DaytonaClient(config);
    const { sandboxId, processId } = execution;
    /**
     * A cancel in progress kills the process, which this poll may observe
     * (exit by signal, or 404) before the cancel records "cancelled". Leave
     * the row to the cancel, checking back once in case it never finishes.
     */
    const deferToCancel = async (): Promise<boolean> => {
      const fresh = await ctx.runQuery(internal.executions.getInternal, {
        executionId: args.executionId,
      });
      if (!fresh || fresh.status !== "running") return true;
      if (
        fresh.cancelRequestedAt === undefined ||
        Date.now() - fresh.cancelRequestedAt > CANCEL_GRACE_MS
      ) {
        return false;
      }
      await ctx.scheduler.runAfter(CANCEL_GRACE_MS, internal.process.pollExecution, {
        executionId: args.executionId,
        apiUrl,
        delayMs: args.delayMs,
        maxDelayMs: args.maxDelayMs,
        failures: args.failures,
      });
      return true;
    };
    try {
      const exit = await client.waitProcess(sandboxId, processId, args.delayMs);
      const logs = await client.drainLogs(
        sandboxId,
        processId,
        execution.logCursor,
        MAX_STORED_OUTPUT,
      );
      const result = truncate(
        `${execution.result ?? ""}${outputOf(logs.frames)}`,
        MAX_STORED_OUTPUT,
      );
      if (exit.reason !== "timed_out") {
        if (await deferToCancel()) return null;
        const exited = typeof exit.exitCode === "number";
        await finish({
          status: exited && exit.exitCode === 0 ? "completed" : "failed",
          ...(exited ? { exitCode: exit.exitCode as number } : {}),
          result,
          ...(exited
            ? {}
            : {
                error: `The command ended without an exit code (reason: ${exit.reason ?? "unknown"}${exit.signal ? `, signal ${exit.signal}` : ""}).`,
              }),
        });
        await client.deleteProcess(sandboxId, processId).catch(() => undefined);
        return null;
      }
      // Still running: surface the new output (reactive), then long-poll
      // again right away with a longer window.
      await ctx.runMutation(internal.executions.updateExecution, {
        executionId: args.executionId,
        result,
        logCursor: logs.cursor,
      });
      const maxDelay = args.maxDelayMs ?? POLL_MAX_MS;
      await ctx.scheduler.runAfter(0, internal.process.pollExecution, {
        executionId: args.executionId,
        apiUrl,
        delayMs: Math.min(args.delayMs * 2, maxDelay),
        maxDelayMs: args.maxDelayMs,
        failures: 0,
      });
    } catch (error) {
      const lost = processLost(error);
      if (lost && (await deferToCancel())) return null;
      // Tolerate transient failures (network, proxy) before declaring the
      // execution dead.
      if (lost || args.failures + 1 >= MAX_POLL_FAILURES) {
        if (!lost) {
          // Make the terminal state honest: kill the command so it can't
          // keep running after its row says "failed".
          await client.deleteProcess(sandboxId, processId).catch(() => undefined);
        }
        await finish({
          status: "failed",
          error: lost ?? (error instanceof Error ? error.message : String(error)),
        });
        return null;
      }
      await ctx.scheduler.runAfter(RETRY_DELAY_MS, internal.process.pollExecution, {
        executionId: args.executionId,
        apiUrl,
        delayMs: args.delayMs,
        maxDelayMs: args.maxDelayMs,
        failures: args.failures + 1,
      });
    }
    return null;
  },
});

/**
 * Cancel a running background execution. Order matters: the command is
 * killed FIRST, and only then does the row transition to "cancelled" — if
 * Daytona can't kill it (transient error), this throws and the row stays
 * "running" (truthful; the poller keeps supervising). The transition only
 * succeeds from "running", so a concurrent finish/cancel wins cleanly and
 * onComplete fires exactly once.
 */
export const cancelExecution = action({
  args: {
    executionId: v.id("executions"),
    /** API base URL, forwarded by the client. The key comes from the component's env. */
    apiUrl: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const config = backgroundConfig(args.apiUrl);
    if (!config) throw new Error(MISSING_API_KEY);
    const execution = await ctx.runQuery(internal.executions.getInternal, {
      executionId: args.executionId,
    });
    if (!execution) throw new Error("Execution not found");
    if (execution.status !== "running") {
      throw new Error(`Execution is not running (status: ${execution.status})`);
    }
    if (!execution.processId) {
      throw new Error(
        execution.sessionId
          ? "This background execution was started by @daytona/convex 2.x on Daytona v0 and can't be cancelled by 3.x."
          : "Only background executions can be cancelled",
      );
    }
    const client = new DaytonaClient(config);
    // Tell the poller a cancel is in progress, so it doesn't record the kill
    // it may observe as a failure.
    await ctx.runMutation(internal.executions.requestCancel, {
      executionId: args.executionId,
    });
    try {
      // Kills the command (and everything it started) and removes its record.
      await client.deleteProcess(execution.sandboxId, execution.processId);
    } catch (error) {
      // Already gone (sandbox/process deleted) means it's not running: fine.
      if (!(error instanceof DaytonaApiError && error.status === 404)) {
        await ctx.runMutation(internal.executions.requestCancel, {
          executionId: args.executionId,
          clear: true,
        });
        throw error;
      }
    }
    const transitioned = await ctx.runMutation(
      internal.executions.finishExecution,
      { executionId: args.executionId, status: "cancelled" },
    );
    if (!transitioned) {
      throw new Error("Execution finished before it could be cancelled");
    }
    await notifyComplete(
      ctx,
      args.executionId,
      execution.onComplete,
      execution.onCompleteContext,
    );
    return null;
  },
});
