/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal fetch-based client for the Daytona v2 REST API.
 *
 * Convex components run in Convex's default JavaScript runtime, which supports
 * `fetch` but not the Node.js APIs the full `@daytona/sdk` depends on — and
 * bundling that SDK would blow up component bundle size and cold starts. So,
 * like the official Convex components for other external services, this wraps
 * the Daytona REST + toolbox APIs directly: the control plane at
 * `https://api.daytona.com`, and each sandbox's toolbox at
 * `{toolbox_proxy_url}/{sandboxId}`. Both take the project API key as a Bearer
 * token.
 */

import {
  TERMINAL_STATES,
  decodeStatus,
  resolveApiUrl,
  type ApiSandbox,
  type ApiSandboxCreateOperation,
  type ApiWakeOperation,
  type CreateSandboxRequest,
  type DaytonaConfig,
  type ExitResult,
  type FileInfo,
  type LogFrame,
  type LogPage,
  type PreviewUrlResponse,
  type ProcessRecord,
  type SandboxPortResponse,
  type SandboxState,
} from "./types.js";

export class DaytonaApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    /** Daytona's machine-readable error code (`ErrorBody.code`), when sent. */
    public readonly code?: string,
  ) {
    super(message);
    this.name = "DaytonaApiError";
  }
}

type Query = Record<string, string | number | boolean | undefined>;

interface RequestOptions {
  body?: unknown;
  query?: Query;
  /**
   * Retry 5xx answers and dropped connections. Only for requests that are
   * safe to repeat: reads, deletes, and creates that carry an idempotency key.
   */
  retry?: boolean;
}

/** Retries for safe-to-repeat requests (exported so tests can shorten the backoff). */
export const retryPolicy = { attempts: 5, baseMs: 500 };
/** The longest a 429's Retry-After is honored before retrying. */
const MAX_RETRY_AFTER_MS = 10_000;
/** The longest a single `?wait=` long-poll may block on the server. */
const MAX_SERVER_WAIT_MS = 60_000;
const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
/**
 * Reads that follow a start or resume (exported so tests can shorten them). The
 * holds are short because the server doesn't end a `?wait=running` hold when a
 * resume gives up and the sandbox is `paused` again; `pauseMs` spaces the reads
 * of a sandbox that still rests while it waits for capacity.
 */
export const wakePolicy = { holdMs: 5_000, pauseMs: 2_000 };

/** `error` codes of a sandbox whose create timed out (status `failed`). */
const CREATE_TIMEOUT_REASONS: Record<string, string> = {
  queue_timed_out: "Daytona found no free capacity for it in time",
  boot_timed_out: "it was placed but did not finish booting in time",
  image_build_timed_out: "the image build it waited for timed out",
};

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Concatenate output frames in order: stdout and stderr, as a terminal shows them. */
export function outputOf(frames: LogFrame[]): string {
  return frames
    .filter((f) => f.channel === "stdout" || f.channel === "stderr")
    .map((f) => f.data)
    .join("");
}

export class DaytonaClient {
  private readonly baseUrl: string;
  /** toolbox_proxy_url per sandbox, cached for the lifetime of one action call. */
  private readonly toolboxBaseCache = new Map<string, string>();

  constructor(private readonly config: DaytonaConfig) {
    this.baseUrl = resolveApiUrl(config.apiUrl);
  }

  private async request(
    url: string,
    method: string,
    options: RequestOptions = {},
  ): Promise<Response> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) params.set(key, String(value));
    }
    // `URLSearchParams.size` is not implemented in Convex's runtime — use toString().
    const encoded = params.toString();
    const target = `${url}${encoded ? `?${encoded}` : ""}`;
    const { body } = options;
    const isForm = body instanceof FormData;
    const attempts = options.retry ? retryPolicy.attempts : 1;
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await fetch(target, {
          method,
          headers: {
            Authorization: `Bearer ${this.config.apiKey}`,
            ...(body !== undefined && !isForm
              ? { "Content-Type": "application/json" }
              : {}),
          },
          body:
            body === undefined
              ? undefined
              : isForm
                ? body
                : JSON.stringify(body),
        });
      } catch (error) {
        // A dropped connection: the request may or may not have landed.
        if (attempt < attempts) {
          await sleep(retryPolicy.baseMs * 2 ** (attempt - 1));
          continue;
        }
        throw new DaytonaApiError(
          `Daytona API ${method} ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (response.ok) return response;
      if (response.status >= 500 && attempt < attempts) {
        await response.text().catch(() => undefined);
        await sleep(retryPolicy.baseMs * 2 ** (attempt - 1));
        continue;
      }
      const detail = await response.text().catch(() => "");
      let code: string | undefined;
      let message = detail.slice(0, 500);
      try {
        const parsed = JSON.parse(detail) as { code?: unknown; message?: unknown };
        if (typeof parsed.code === "string") code = parsed.code;
        if (typeof parsed.message === "string") message = parsed.message;
      } catch {
        // Not the JSON error envelope — keep the raw text.
      }
      // Throttled: wait as told (bounded) and retry. A quota that's used up
      // (LIMIT_EXCEEDED) won't clear by waiting.
      if (
        response.status === 429 &&
        code !== "LIMIT_EXCEEDED" &&
        attempt < attempts
      ) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const backoff = retryPolicy.baseMs * 2 ** (attempt - 1);
        await sleep(
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS)
            : backoff,
        );
        continue;
      }
      throw new DaytonaApiError(
        `Daytona API ${method} ${url} failed with ${response.status}${code ? ` ${code}` : ""}: ${message}`,
        response.status,
        code,
      );
    }
  }

  private async api<T>(
    method: string,
    path: string,
    options?: RequestOptions,
  ): Promise<T> {
    const response = await this.request(`${this.baseUrl}${path}`, method, options);
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /**
   * Toolbox endpoints hang off a per-sandbox proxy base:
   * `{toolbox_proxy_url}/{sandboxId}{path}`. The URL stays the same across
   * stop/start, so it is cached for the action call.
   */
  private async toolboxBase(sandboxId: string): Promise<string> {
    const cached = this.toolboxBaseCache.get(sandboxId);
    if (cached) return cached;
    const sandbox = await this.getSandbox(sandboxId);
    if (!sandbox.toolbox_proxy_url) {
      throw new DaytonaApiError(
        `Sandbox "${sandboxId}" has no toolbox URL (status: ${sandbox.status}). It may not be started yet.`,
      );
    }
    return this.rememberToolbox(sandboxId, sandbox.toolbox_proxy_url);
  }

  private rememberToolbox(sandboxId: string, url: string): string {
    const base = url.replace(/\/+$/, "");
    this.toolboxBaseCache.set(sandboxId, base);
    return base;
  }

  private async toolbox(
    sandboxId: string,
    method: string,
    path: string,
    options?: RequestOptions,
  ): Promise<Response> {
    const base = await this.toolboxBase(sandboxId);
    return await this.request(
      `${base}/${encodeURIComponent(sandboxId)}${path}`,
      method,
      options,
    );
  }

  private async toolboxJson<T>(
    sandboxId: string,
    method: string,
    path: string,
    options?: RequestOptions,
  ): Promise<T> {
    const response = await this.toolbox(sandboxId, method, path, options);
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /**
   * Run a long-poll, repeating it after a transient failure (5xx, dropped
   * connection, throttling) while the caller's deadline allows.
   */
  private async untilDeadline<T>(
    deadline: number,
    attempt: () => Promise<T>,
  ): Promise<T> {
    for (let failures = 0; ; failures++) {
      try {
        return await attempt();
      } catch (error) {
        const transient =
          error instanceof DaytonaApiError &&
          (error.status === undefined ||
            error.status >= 500 ||
            (error.status === 429 && error.code !== "LIMIT_EXCEEDED"));
        if (!transient || Date.now() >= deadline) throw error;
        await sleep(retryPolicy.baseMs * 2 ** Math.min(failures, 4));
      }
    }
  }

  // ---- Images ----

  /**
   * Register a registry image reference as an (anonymous) project image and
   * wait until it is ready. Pulling the same reference again returns the same
   * image, so this is safe to repeat. Returns the `img_…` ID.
   */
  async pullImage(
    ref: string,
    options: { region?: string; timeoutMs?: number } = {},
  ): Promise<string> {
    const operation = await this.api<{ id: string; status: string }>(
      "POST",
      "/images",
      {
        body: {
          source: { type: "registry", ref },
          ...(options.region ? { region_id: options.region } : {}),
        },
        retry: true,
      },
    );
    const deadline = Date.now() + (options.timeoutMs ?? 600_000);
    for (;;) {
      const remaining = deadline - Date.now();
      const image = await this.untilDeadline(deadline, () =>
        this.api<{ id: string; status: string; error?: string | null }>(
          "GET",
          `/images/${encodeURIComponent(operation.id)}`,
          {
            query: {
              wait: "ready",
              timeout_ms: Math.max(1, Math.min(remaining, MAX_SERVER_WAIT_MS)),
            },
          },
        ),
      );
      if (image.status === "ready") return image.id;
      if (image.status === "failed") {
        throw new DaytonaApiError(
          `Pulling image "${ref}" failed${image.error ? `: ${image.error}` : ""}`,
        );
      }
      if (Date.now() >= deadline) {
        throw new DaytonaApiError(
          `Timed out waiting for image "${ref}" to be ready (status: ${image.status}).`,
        );
      }
    }
  }

  // ---- Sandbox lifecycle ----

  async createSandbox(
    request: CreateSandboxRequest,
  ): Promise<ApiSandboxCreateOperation> {
    // The idempotency key makes a retried create return the same sandbox.
    const created = await this.api<ApiSandboxCreateOperation>(
      "POST",
      "/sandboxes",
      { body: request, retry: true },
    );
    if (created.toolbox_proxy_url) {
      this.rememberToolbox(created.id, created.toolbox_proxy_url);
    }
    return created;
  }

  /**
   * Read a sandbox. With `wait`, a server-side long-poll; those aren't
   * retried here (a retry would restart the whole wait) — `waitForState`
   * retries within its own deadline.
   */
  async getSandbox(
    sandboxId: string,
    wait?: { waitExact?: string; wait?: string; timeoutMs: number },
  ): Promise<ApiSandbox> {
    const sandbox = await this.api<ApiSandbox>(
      "GET",
      `/sandboxes/${encodeURIComponent(sandboxId)}`,
      {
        query: wait
          ? {
              wait_exact: wait.waitExact,
              wait: wait.wait,
              timeout_ms: wait.timeoutMs,
            }
          : undefined,
        retry: !wait,
      },
    );
    if (sandbox.toolbox_proxy_url) {
      this.rememberToolbox(sandboxId, sandbox.toolbox_proxy_url);
    }
    return sandbox;
  }

  /** Request a start or resume. Without free capacity it's accepted and waits for some. */
  async wakeSandbox(
    sandboxId: string,
    verb: "start" | "resume",
    queueTimeoutSeconds?: number,
  ): Promise<ApiWakeOperation> {
    return await this.api<ApiWakeOperation>(
      "POST",
      `/sandboxes/${encodeURIComponent(sandboxId)}/${verb}`,
      queueTimeoutSeconds !== undefined
        ? { body: { queue_timeout_seconds: queueTimeoutSeconds } }
        : undefined,
    );
  }

  async stopSandbox(sandboxId: string): Promise<void> {
    await this.api("POST", `/sandboxes/${encodeURIComponent(sandboxId)}/stop`);
  }

  async pauseSandbox(sandboxId: string): Promise<void> {
    await this.api("POST", `/sandboxes/${encodeURIComponent(sandboxId)}/pause`);
  }

  async deleteSandbox(sandboxId: string): Promise<void> {
    await this.api("DELETE", `/sandboxes/${encodeURIComponent(sandboxId)}`, {
      retry: true,
    });
  }

  /**
   * Wait until the sandbox reaches one of `targets`. Waits server-side with
   * `?wait_exact=` long-polls (each up to 60 s) instead of trusting single
   * reads, which can lag right after a transition. Throws on failure states,
   * and on reaching a terminal state that isn't a target.
   */
  async waitForState(
    sandboxId: string,
    targets: SandboxState[],
    options?: { timeoutMs?: number },
  ): Promise<ApiSandbox> {
    const targetSet = new Set<SandboxState>(targets);
    const wireTarget = WIRE_STATUS[targets[0]];
    const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    let last: ApiSandbox | undefined;
    for (;;) {
      const remaining = deadline - Date.now();
      last = await this.untilDeadline(deadline, () =>
        this.getSandbox(
          sandboxId,
          remaining > 0 && wireTarget
            ? {
                waitExact: wireTarget,
                timeoutMs: Math.max(1, Math.min(remaining, MAX_SERVER_WAIT_MS)),
              }
            : undefined,
        ),
      );
      const state = decodeStatus(last.status);
      if (targetSet.has(state)) return last;
      if (TERMINAL_STATES.has(state)) throw terminalStateError(last);
      if (Date.now() >= deadline) break;
    }
    throw new DaytonaApiError(
      `Timed out after ${timeoutMs}ms waiting for sandbox "${sandboxId}" to reach [${targets.join(", ")}]. Last state: "${decodeStatus(last?.status)}".${
        last.status === "queued" || last.status === "pending"
          ? " It still waits for capacity and starts when some frees up; delete it to cancel."
          : ""
      }`,
    );
  }

  /**
   * Wait until an accepted start or resume has the sandbox running. Without
   * free capacity it waits on the server: `start_pending` stays true, whatever
   * the status (`stopped` included). When none frees up in time, the sandbox is
   * back at rest with `last_error: "QUEUE_TIMEOUT"`. Reads older than `version`
   * are from before the request and decide nothing.
   */
  private async waitForWake(
    sandboxId: string,
    version: number,
    options?: { timeoutMs?: number },
  ): Promise<ApiSandbox> {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const sandbox = await this.untilDeadline(deadline, () =>
        this.getSandbox(sandboxId, {
          wait: "running",
          timeoutMs: Math.max(
            1,
            Math.min(deadline - Date.now(), wakePolicy.holdMs),
          ),
        }),
      );
      const state = decodeStatus(sandbox.status);
      const atRest = state === "stopped" || state === "paused";
      if (sandbox.version === undefined || sandbox.version >= version) {
        if (state === "started") return sandbox;
        if (TERMINAL_STATES.has(state)) throw terminalStateError(sandbox);
        // A read that leaves the field out says nothing; a null one counts
        // only when its version places it after the request.
        const over =
          sandbox.start_pending === false ||
          (sandbox.start_pending === null && sandbox.version !== undefined);
        if (atRest && over) {
          if (sandbox.last_error === "QUEUE_TIMEOUT") {
            throw new DaytonaApiError(
              `Sandbox "${sandboxId}" did not start: Daytona found no free capacity in time (QUEUE_TIMEOUT). It is ${state} with its data kept; start it again later.`,
              undefined,
              "QUEUE_TIMEOUT",
            );
          }
          throw new DaytonaApiError(
            `Sandbox "${sandboxId}" did not start: it is ${state} again${sandbox.error ? ` (${sandbox.error})` : ""}.`,
          );
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      // A read below `version` can come back without having been held.
      const pause = atRest ? wakePolicy.pauseMs : wakePolicy.pauseMs / 4;
      await sleep(Math.min(remaining, pause));
    }
    throw new DaytonaApiError(
      `Timed out after ${timeoutMs}ms waiting for sandbox "${sandboxId}" to start. The start still stands: the sandbox runs when capacity frees up. Stop it to cancel.`,
    );
  }

  /**
   * Bring a sandbox to `started`: start a stopped one, resume a paused one,
   * wait out a transition in progress. No-op if it's already running. A start
   * that already waits for capacity is followed, not requested again: Daytona
   * refuses a second one with a 409.
   */
  async ensureStarted(
    sandboxId: string,
    options?: { timeoutMs?: number; queueTimeoutSeconds?: number },
  ): Promise<ApiSandbox> {
    let sandbox = await this.getSandbox(sandboxId);
    let state = decodeStatus(sandbox.status);
    if (state === "started") return sandbox;
    if (!sandbox.start_pending && (state === "stopping" || state === "pausing")) {
      sandbox = await this.waitForState(
        sandboxId,
        [state === "stopping" ? "stopped" : "paused"],
        options,
      );
      state = decodeStatus(sandbox.status);
    }
    if (sandbox.start_pending) {
      return await this.waitForWake(sandboxId, sandbox.version ?? 0, options);
    }
    if (state === "stopped" || state === "paused") {
      let version: number | undefined;
      try {
        const accepted = await this.wakeSandbox(
          sandboxId,
          state === "stopped" ? "start" : "resume",
          options?.queueTimeoutSeconds,
        );
        version = accepted.version;
      } catch (error) {
        if (!(error instanceof DaytonaApiError) || error.status !== 409) throw error;
        // Another call's start got there first (functions often run in parallel).
        const current = await this.getSandbox(sandboxId);
        if (current.start_pending) version = current.version ?? 0;
        else if (!COMING_UP.has(decodeStatus(current.status))) throw error;
      }
      if (version !== undefined) {
        return await this.waitForWake(sandboxId, version, options);
      }
    }
    return await this.waitForState(sandboxId, ["started"], options);
  }

  // ---- Process (toolbox) ----

  /** Create a toolbox process. With `waitMs`, the reply waits for it to finish (up to then). */
  async createProcess(
    sandboxId: string,
    body: Record<string, unknown>,
    waitMs?: number,
  ): Promise<ProcessRecord> {
    return await this.toolboxJson<ProcessRecord>(sandboxId, "POST", "/processes", {
      body,
      query: waitMs !== undefined ? { waitMs, logs: "text" } : undefined,
    });
  }

  /**
   * Long-poll a process for its exit; `reason: "timed_out"` if it's still
   * running. Not retried inside the request (a retry would restart the
   * whole wait); with `retryUntil`, a transient failure repeats the wait
   * until that deadline.
   */
  async waitProcess(
    sandboxId: string,
    processId: string,
    timeoutMs: number,
    options: { retryUntil?: number } = {},
  ): Promise<ExitResult> {
    const wait = () =>
      this.toolboxJson<ExitResult>(
        sandboxId,
        "GET",
        `/processes/${encodeURIComponent(processId)}/wait`,
        { query: { timeoutMs: Math.max(1, Math.floor(timeoutMs)) } },
      );
    return options.retryUntil !== undefined
      ? await this.untilDeadline(options.retryUntil, wait)
      : await wait();
  }

  async getProcess(sandboxId: string, processId: string): Promise<ProcessRecord> {
    return await this.toolboxJson<ProcessRecord>(
      sandboxId,
      "GET",
      `/processes/${encodeURIComponent(processId)}`,
      { retry: true },
    );
  }

  /** One page of a process's logs, after `cursor` (from the start when omitted). */
  async processLogs(
    sandboxId: string,
    processId: string,
    cursor?: string,
  ): Promise<LogPage> {
    return await this.toolboxJson<LogPage>(
      sandboxId,
      "GET",
      `/processes/${encodeURIComponent(processId)}/logs`,
      { query: { cursor: cursor || undefined }, retry: true },
    );
  }

  /**
   * Read log pages after `cursor` until the end of what's available (or
   * `maxChars` of output). Returns the output and the cursor to resume from.
   */
  async drainLogs(
    sandboxId: string,
    processId: string,
    cursor: string | undefined,
    maxChars: number,
  ): Promise<{ frames: LogFrame[]; cursor: string | undefined; eof: boolean }> {
    const frames: LogFrame[] = [];
    let size = 0;
    for (;;) {
      const page = await this.processLogs(sandboxId, processId, cursor);
      frames.push(...page.frames);
      size += page.frames.reduce((n, f) => n + f.data.length, 0);
      const advanced = page.nextCursor && page.nextCursor !== cursor;
      cursor = page.nextCursor || cursor;
      if (page.eof || !advanced || page.frames.length === 0 || size >= maxChars) {
        return { frames, cursor, eof: page.eof };
      }
    }
  }

  /** Kill a process (if running) and delete its record. */
  async deleteProcess(sandboxId: string, processId: string): Promise<void> {
    await this.toolbox(
      sandboxId,
      "DELETE",
      `/processes/${encodeURIComponent(processId)}`,
      { retry: true },
    );
  }

  /** Interrupt a process (a code run: KeyboardInterrupt in the kernel). */
  async signalProcess(
    sandboxId: string,
    processId: string,
    signal: string,
  ): Promise<void> {
    await this.toolbox(
      sandboxId,
      "POST",
      `/processes/${encodeURIComponent(processId)}/signals`,
      { body: { signal } },
    );
  }

  /** Create an interpreter context (session) for code runs; returns its ID. */
  async createCodeSession(
    sandboxId: string,
    kernel: string,
    env?: Record<string, string>,
  ): Promise<string> {
    const session = await this.toolboxJson<{ id: string }>(
      sandboxId,
      "POST",
      "/sessions",
      { body: { kernel, ...(env ? { env } : {}) } },
    );
    return session.id;
  }

  async deleteCodeSession(sandboxId: string, sessionId: string): Promise<void> {
    await this.toolbox(
      sandboxId,
      "DELETE",
      `/sessions/${encodeURIComponent(sessionId)}`,
      { retry: true },
    );
  }

  // ---- Files (toolbox) ----

  async downloadFile(sandboxId: string, path: string): Promise<string> {
    const response = await this.toolbox(sandboxId, "GET", "/files/download", {
      query: { path: absolute(path) },
      retry: true,
    });
    return await response.text();
  }

  /** Raw file contents — no text decoding, so binary files survive intact. */
  async downloadFileBytes(
    sandboxId: string,
    path: string,
  ): Promise<ArrayBuffer> {
    const response = await this.toolbox(sandboxId, "GET", "/files/download", {
      query: { path: absolute(path) },
      retry: true,
    });
    return await response.arrayBuffer();
  }

  async uploadFile(
    sandboxId: string,
    path: string,
    content: string | ArrayBuffer,
  ): Promise<void> {
    const target = absolute(path);
    const form = new FormData();
    const filename = target.split("/").pop() || "upload";
    form.append(
      "file",
      new Blob([content], { type: "application/octet-stream" }),
      filename,
    );
    await this.toolbox(sandboxId, "POST", "/files/upload", {
      body: form,
      query: { path: target },
    });
  }

  async listFiles(sandboxId: string, path: string): Promise<FileInfo[]> {
    const files = await this.toolboxJson<FileInfo[]>(sandboxId, "GET", "/files", {
      query: { path: absolute(path) },
      retry: true,
    });
    return Array.isArray(files) ? files : [];
  }

  async deleteFile(
    sandboxId: string,
    path: string,
    recursive?: boolean,
  ): Promise<void> {
    await this.toolbox(sandboxId, "DELETE", "/files", {
      query: { path: absolute(path), ...(recursive ? { recursive: true } : {}) },
    });
  }

  // ---- Ports / preview URLs ----

  /** Private preview URL; requests send `token` in the `x-daytona-preview-token` header. */
  async previewUrl(sandboxId: string, port: number): Promise<PreviewUrlResponse> {
    return await this.api<PreviewUrlResponse>(
      "POST",
      `/sandboxes/${encodeURIComponent(sandboxId)}/ports/${port}/preview-url`,
    );
  }

  /** Signed preview URL: the token is part of the URL. Server default lifetime 60 s. */
  async signedPreviewUrl(
    sandboxId: string,
    port: number,
    expiresInSeconds?: number,
  ): Promise<PreviewUrlResponse> {
    return await this.api<PreviewUrlResponse>(
      "POST",
      `/sandboxes/${encodeURIComponent(sandboxId)}/ports/${port}/signed-preview-urls`,
      {
        body:
          expiresInSeconds !== undefined
            ? { expires_in_seconds: expiresInSeconds }
            : {},
      },
    );
  }

  /** Expose a port, publicly (no credential needed) or privately. */
  async setPort(
    sandboxId: string,
    port: number,
    isPublic: boolean,
  ): Promise<SandboxPortResponse> {
    return await this.api<SandboxPortResponse>(
      "PUT",
      `/sandboxes/${encodeURIComponent(sandboxId)}/ports/${port}`,
      { body: { public: isPublic } },
    );
  }
}

/** The error for a sandbox in a state it can't leave. */
function terminalStateError(sandbox: ApiSandbox): DaytonaApiError {
  const { error, id, status } = sandbox;
  const state = decodeStatus(status);
  const explained = error ? CREATE_TIMEOUT_REASONS[error] : undefined;
  const reason = explained
    ? `${explained} (${error}). For an hour, a create with the same \`idempotencyKey\` returns this failed sandbox: use a new key, or delete it first`
    : error;
  return new DaytonaApiError(
    `Sandbox "${id}" entered ${state === "error" ? "failure" : "terminal"} state "${state}" (status "${status}")${reason ? `: ${reason}` : ""}`,
  );
}

/** States of a sandbox that's running or on its way there. */
const COMING_UP: ReadonlySet<SandboxState> = new Set([
  "queued",
  "creating",
  "starting",
  "started",
]);

/** State name → the wire status a `?wait_exact=` long-poll waits for. */
const WIRE_STATUS: Partial<Record<SandboxState, string>> = {
  started: "running",
  stopped: "stopped",
  paused: "paused",
  destroyed: "deleted",
};

/** Daytona v2 toolbox file routes refuse relative paths — fail early and clearly. */
function absolute(path: string): string {
  if (!path.startsWith("/")) {
    throw new Error(
      `Sandbox file paths must be absolute (got "${path}"). The default user is root, with home /root.`,
    );
  }
  return path;
}
