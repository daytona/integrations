/// <reference types="vite/client" />

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { retryPolicy, wakePolicy } from "./daytona.js";
import { decodeStatus } from "./types.js";
import { initConvexTest } from "./setup.test.js";

const API = "https://daytona.test";
const TOOLBOX = "https://proxy.daytona.test/toolbox";
const SBX = "sbx_8YYSER3qphcP9YwEeCbHa4-us-east-iad-2";
const config = { apiKey: "test-key", apiUrl: API };

type Call = {
  method: string;
  url: string;
  body?: string;
  form?: FormData;
  headers: Record<string, string>;
};

type Route = {
  method: string;
  match: string;
  response: (call: Call) => Response | Promise<Response>;
};

/** Build a fetch stub that routes by method + URL substring (first match wins). */
function stubFetch(routes: Route[]) {
  const calls: Call[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      body: typeof init?.body === "string" ? init.body : undefined,
      form: init?.body instanceof FormData ? init.body : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    const route = routes.find(
      (r) => r.method === call.method && call.url.includes(r.match),
    );
    if (!route) {
      return new Response(`no stub for ${call.method} ${call.url}`, { status: 500 });
    }
    return await route.response(call);
  });
  vi.stubGlobal("fetch", mock);
  return { calls, mock };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A Daytona error envelope. */
function apiError(status: number, code: string, message = code.toLowerCase()) {
  return json({ code, message, source: "DAYTONA_API" }, status);
}

/** `GET /sandboxes/{id}`, as observed live (trimmed to the fields that matter). */
const sandbox = (status: string, extra: Record<string, unknown> = {}) => ({
  id: SBX,
  name: "convex-test",
  status,
  error: null,
  class: "linux",
  region_id: "us-east-iad-2",
  persistent: true,
  labels: { team: "a" },
  image: { id: "img_RgQKk2FKX9FSqH5cqPMJQX", name: "daytona-base" },
  toolbox_proxy_url: TOOLBOX,
  ...extra,
});

/** `POST /sandboxes` 202 body. */
const createOperation = {
  id: SBX,
  name: "convex-test",
  status: "pending",
  toolbox_proxy_url: TOOLBOX,
  image: { id: "img_RgQKk2FKX9FSqH5cqPMJQX", name: "daytona-base" },
  access_token: "dtnv_create",
  wait_cap_seconds: 3,
};

/** A `ProcessDto` with an inline logs page. */
function processRecord(options: {
  id?: string;
  state?: string;
  exitCode?: number;
  reason?: string;
  frames?: Array<[string, string]>;
  eof?: boolean;
  nextCursor?: string;
}) {
  return {
    id: options.id ?? "p_1",
    kind: "exec",
    state: options.state ?? "terminal",
    ...(options.exitCode !== undefined ? { exitCode: options.exitCode } : {}),
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
    logs: {
      frames: (options.frames ?? []).map(([channel, data], i) => ({
        channel,
        data,
        cursor: `c${i + 1}`,
        timestamp: 0,
      })),
      nextCursor: options.nextCursor ?? "c-end",
      truncatedHead: false,
      eof: options.eof ?? true,
    },
  };
}

function logPage(
  frames: Array<[string, string]>,
  options: { eof?: boolean; nextCursor?: string } = {},
) {
  return json({
    frames: frames.map(([channel, data], i) => ({ channel, data, cursor: `l${i}`, timestamp: 0 })),
    nextCursor: options.nextCursor ?? "l-next",
    truncatedHead: false,
    eof: options.eof ?? false,
  });
}

/** Route answering every sandbox read with a running sandbox. */
const runningRoute: Route = {
  method: "GET",
  match: `/sandboxes/${SBX}`,
  response: () => json(sandbox("running")),
};

const query = (url: string) => Object.fromEntries(new URL(url).searchParams);

beforeEach(() => {
  // No backoff sleeps in tests: retries happen back to back.
  retryPolicy.baseMs = 0;
  wakePolicy.pauseMs = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("state bookkeeping (queries + internal mutations)", () => {
  test("upsertSandbox inserts then patches without clearing fields", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: SBX,
      state: "creating",
      image: "daytona-base",
      persistent: true,
      userKey: "user-1",
    });
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: SBX,
      state: "started",
      status: "running",
    });
    const row = await t.query(api.sandboxes.get, { sandboxId: SBX });
    expect(row).toMatchObject({
      state: "started",
      status: "running",
      image: "daytona-base",
      persistent: true,
      userKey: "user-1",
    });
  });

  test("a null keeps stored fields, except labels: null clears the map", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: SBX,
      state: "started",
      name: "kept",
      region: "us-east-iad-2",
      labels: { team: "a" },
    });
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: SBX,
      state: "stopped",
      name: null,
      region: null,
      persistent: null,
      labels: null,
    });
    const row = await t.query(api.sandboxes.get, { sandboxId: SBX });
    expect(row?.state).toBe("stopped");
    expect(row?.name).toBe("kept");
    expect(row?.region).toBe("us-east-iad-2");
    expect(row?.labels).toBeUndefined();
  });

  test("rows written by 2.x (v0 fields) still validate and are purgeable", async () => {
    const t = initConvexTest();
    await t.run(async (ctx) => {
      await ctx.db.insert("sandboxes", {
        sandboxId: "0b4e9d6a-v0",
        state: "build_failed",
        snapshot: "snap-a",
        target: "us",
        public: false,
        createdAt: 0,
        updatedAt: 0,
      });
    });
    expect((await t.query(api.sandboxes.list, {}))[0].snapshot).toBe("snap-a");
    expect(await t.mutation(api.sandboxes.purge, { olderThanMs: 0 })).toEqual({
      deleted: 1,
      hasMore: false,
    });
  });

  test("list scopes by userKey and filters by state", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-a",
      state: "started",
      userKey: "user-1",
    });
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-b",
      state: "destroyed",
      userKey: "user-2",
    });
    expect(await t.query(api.sandboxes.list, {})).toHaveLength(2);
    const scoped = await t.query(api.sandboxes.list, { userKey: "user-1" });
    expect(scoped.map((s) => s.sandboxId)).toEqual(["sbx-a"]);
    const started = await t.query(api.sandboxes.list, { state: "started" });
    expect(started.map((s) => s.sandboxId)).toEqual(["sbx-a"]);
    const page = await t.query(api.sandboxes.listPaginated, {
      state: "destroyed",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(page.page.map((s) => s.sandboxId)).toEqual(["sbx-b"]);
  });

  test("purge deletes only old terminal rows; executions purge skips running rows", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, { sandboxId: "old", state: "destroyed" });
    await t.mutation(internal.sandboxes.upsertSandbox, { sandboxId: "err", state: "error" });
    await t.mutation(internal.sandboxes.upsertSandbox, { sandboxId: "live", state: "started" });
    expect((await t.mutation(api.sandboxes.purge, { olderThanMs: 0 })).deleted).toBe(2);
    expect((await t.query(api.sandboxes.get, { sandboxId: "live" }))?.state).toBe("started");

    const executionId = await t.mutation(internal.executions.startExecution, {
      sandboxId: "live",
      kind: "command",
      input: "true",
    });
    expect((await t.mutation(api.executions.purge, { olderThanMs: 0 })).deleted).toBe(0);
    await t.mutation(internal.executions.finishExecution, {
      executionId,
      status: "completed",
      exitCode: 0,
    });
    expect((await t.mutation(api.executions.purge, { olderThanMs: 0 })).deleted).toBe(1);
    await expect(
      t.mutation(api.executions.purge, { olderThanMs: -1 }),
    ).rejects.toThrow(/non-negative/);
  });

  test("purge makes progress past a prefix of non-victims", async () => {
    const t = initConvexTest();
    for (let i = 0; i < 205; i++) {
      await t.mutation(internal.executions.startExecution, {
        sandboxId: "sbx",
        kind: "command",
        input: `running-${i}`,
      });
    }
    const finishedId = await t.mutation(internal.executions.startExecution, {
      sandboxId: "sbx",
      kind: "command",
      input: "done",
    });
    await t.mutation(internal.executions.finishExecution, {
      executionId: finishedId,
      status: "completed",
      exitCode: 0,
    });
    expect(await t.mutation(api.executions.purge, { olderThanMs: 0 })).toEqual({
      deleted: 1,
      hasMore: false,
    });
  });

  test("finishExecution only transitions from running (terminal states are final)", async () => {
    const t = initConvexTest();
    const executionId = await t.mutation(internal.executions.startExecution, {
      sandboxId: SBX,
      kind: "command",
      input: "sleep 600",
    });
    expect(
      await t.mutation(internal.executions.finishExecution, {
        executionId,
        status: "cancelled",
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.executions.finishExecution, {
        executionId,
        status: "completed",
        exitCode: 0,
      }),
    ).toBe(false);
    const execution = await t.query(api.executions.get, { executionId });
    expect(execution?.status).toBe("cancelled");
    expect(execution?.exitCode).toBeUndefined();
    expect(await t.query(api.executions.list, { sandboxId: SBX })).toHaveLength(1);
  });
});

describe("create", () => {
  test("creates a persistent sandbox with a 24 h stop lifetime and waits by long-polling", async () => {
    const t = initConvexTest();
    let reads = 0;
    const { calls } = stubFetch([
      { method: "POST", match: `${API}/sandboxes`, response: () => json(createOperation, 202) },
      {
        method: "GET",
        match: `/sandboxes/${SBX}`,
        // The first long-poll ends at its server timeout still booting.
        response: () => json(sandbox(++reads < 2 ? "booting" : "running")),
      },
    ]);

    const result = await t.action(api.sandboxes.create, {
      config,
      name: "convex-test",
      region: "us",
      envVars: { FOO: "bar" },
      labels: { team: "a" },
      cpu: 1,
      memory: 2,
      disk: 10,
      volumes: [{ volume: "models", mountPath: "/mnt/models", subpath: "v1", readOnly: true }],
      userKey: "user-1",
    });
    expect(result).toEqual({ sandboxId: SBX, state: "started" });

    const create = calls[0];
    expect(create.url).toBe(`${API}/sandboxes`);
    expect(create.headers.Authorization).toBe("Bearer test-key");
    const body = JSON.parse(create.body!);
    expect(body).toMatchObject({
      name: "convex-test",
      region_id: "us",
      env: { FOO: "bar" },
      labels: { team: "a" },
      cpu: 1,
      memory_mib: 2048,
      disk_mib: 10240,
      persistent: true,
      lifecycle_policy: {
        timeout_seconds: 86400,
        on_timeout: "stop",
        idle_expiry_seconds: 900,
        on_idle_timeout: "stop",
      },
      volumes: [{ volume: "models", mount_path: "/mnt/models", subpath: "v1", read_only: true }],
      wait_seconds: 0,
    });
    expect(body.idempotency_key).toMatch(/^convex-/);
    expect(body.image).toBeUndefined();

    // Waits are server-side long-polls, not single reads.
    const waits = calls.filter((c) => c.method === "GET");
    expect(waits).toHaveLength(2);
    for (const wait of waits) {
      expect(query(wait.url)).toMatchObject({ wait_exact: "running" });
      expect(Number(query(wait.url).timeout_ms)).toBeLessThanOrEqual(60_000);
    }

    expect(await t.query(api.sandboxes.get, { sandboxId: SBX })).toMatchObject({
      state: "started",
      status: "running",
      name: "convex-test",
      image: "daytona-base",
      region: "us-east-iad-2",
      persistent: true,
      labels: { team: "a" },
      userKey: "user-1",
    });
  });

  test("persistent: false deletes at the end of its lifetime; autoStopInterval 0 disables idle expiry", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      { method: "POST", match: `${API}/sandboxes`, response: () => json(createOperation, 202) },
      runningRoute,
    ]);
    await t.action(api.sandboxes.create, { config, persistent: false });
    await t.action(api.sandboxes.create, {
      config,
      persistent: false,
      lifetimeSeconds: 600,
      autoStopInterval: 0,
      wait: false,
    });
    const [first, second] = calls
      .filter((c) => c.method === "POST")
      .map((c) => JSON.parse(c.body!));
    expect(first.persistent).toBe(false);
    expect(first.lifecycle_policy).toEqual({
      timeout_seconds: 3600,
      on_timeout: "delete",
      idle_expiry_seconds: 900,
      on_idle_timeout: "delete",
    });
    expect(second.lifecycle_policy).toEqual({ timeout_seconds: 600, on_timeout: "delete" });
    // Every create gets its own idempotency key.
    expect(first.idempotency_key).not.toBe(second.idempotency_key);
  });

  test("removed 2.x arguments are refused with what to use instead", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([]);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ snapshot: "snap-a" }, /`snapshot` is not supported.*`image`.*`imageRef`/],
      [{ target: "us" }, /`target` is now `region`/],
      [{ public: true }, /exposePort/],
      [{ autoArchiveInterval: 60 }, /never archived/],
      [{ autoDeleteInterval: -1 }, /persistent: false.*lifetimeSeconds/],
      [{ image: "a", imageRef: "python:3.12" }, /not both/],
      [{ cpu: 0 }, /`cpu` must be a positive number/],
      [{ lifetimeSeconds: -5 }, /`lifetimeSeconds` must be a positive number/],
      [{ autoStopInterval: -1 }, /`autoStopInterval` must be 0/],
    ];
    for (const [args, message] of cases) {
      await expect(
        t.action(api.sandboxes.create, { config, ...args }),
      ).rejects.toThrow(message);
    }
    expect(calls).toEqual([]);
  });

  test("imageRef pulls the registry image, waits until ready, then creates from its ID", async () => {
    const t = initConvexTest();
    let imageReads = 0;
    const { calls } = stubFetch([
      {
        method: "POST",
        match: `${API}/images`,
        response: () => json({ id: "img_pulled", status: "pending" }, 202),
      },
      {
        method: "GET",
        match: `${API}/images/img_pulled`,
        response: () =>
          ++imageReads === 1
            ? new Response("bad gateway", { status: 502 }) // transient (rlp#8209)
            : json({ id: "img_pulled", status: imageReads < 3 ? "pending" : "ready" }),
      },
      { method: "POST", match: `${API}/sandboxes`, response: () => json(createOperation, 202) },
      runningRoute,
    ]);
    await t.action(api.sandboxes.create, {
      config,
      imageRef: "python:3.12-slim",
      region: "us",
    });
    const pull = calls.find((c) => c.url === `${API}/images`)!;
    expect(JSON.parse(pull.body!)).toEqual({
      source: { type: "registry", ref: "python:3.12-slim" },
      region_id: "us",
    });
    const imageWait = calls.find((c) => c.url.includes("/images/img_pulled"))!;
    expect(query(imageWait.url)).toMatchObject({ wait: "ready" });
    const create = calls.find((c) => c.url === `${API}/sandboxes`)!;
    expect(JSON.parse(create.body!).image).toBe("img_pulled");
  });

  test("a failed image pull is reported before any sandbox is created", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      { method: "POST", match: `${API}/images`, response: () => json({ id: "img_bad", status: "pending" }, 202) },
      {
        method: "GET",
        match: "/images/img_bad",
        response: () => json({ id: "img_bad", status: "failed", error: "manifest unknown" }),
      },
    ]);
    await expect(
      t.action(api.sandboxes.create, { config, imageRef: "nope:latest" }),
    ).rejects.toThrow(/Pulling image "nope:latest" failed: manifest unknown/);
    expect(calls.some((c) => c.url === `${API}/sandboxes`)).toBe(false);
  });

  test("a create that hits a 5xx or a dropped connection is retried with the same idempotency key", async () => {
    const t = initConvexTest();
    let posts = 0;
    const { calls } = stubFetch([
      {
        method: "POST",
        match: `${API}/sandboxes`,
        response: () => {
          posts++;
          if (posts === 1) return new Response("upstream", { status: 503 });
          if (posts === 2) throw new TypeError("fetch failed: socket hang up");
          return json(createOperation, 202);
        },
      },
      runningRoute,
    ]);
    await t.action(api.sandboxes.create, { config });
    const keys = calls
      .filter((c) => c.method === "POST")
      .map((c) => JSON.parse(c.body!).idempotency_key);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
  });

  test("4xx answers are not retried and carry Daytona's error code", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      {
        method: "POST",
        match: `${API}/sandboxes`,
        response: () =>
          apiError(400, "BAD_REQUEST", "timeout_seconds (90000) exceeds the organization's plan maximum (86400)"),
      },
    ]);
    await expect(
      t.action(api.sandboxes.create, { config, lifetimeSeconds: 90_000 }),
    ).rejects.toThrow(/400 BAD_REQUEST: timeout_seconds \(90000\) exceeds/);
    expect(calls).toHaveLength(1);
  });

  test("a failed sandbox is recorded with its error", async () => {
    const t = initConvexTest();
    stubFetch([
      { method: "POST", match: `${API}/sandboxes`, response: () => json(createOperation, 202) },
      {
        method: "GET",
        match: `/sandboxes/${SBX}`,
        response: () => json(sandbox("failed", { error: "image could not boot" })),
      },
    ]);
    await expect(t.action(api.sandboxes.create, { config })).rejects.toThrow(
      /failure state "error" \(status "failed"\): image could not boot/,
    );
    expect(await t.query(api.sandboxes.get, { sandboxId: SBX })).toMatchObject({
      state: "error",
      status: "failed",
      lastError: expect.stringMatching(/image could not boot/),
    });
  });

  test("a stored Daytona v0 URL counts as unset", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      {
        method: "POST",
        match: "https://api.daytona.com/sandboxes",
        response: () => json(createOperation, 202),
      },
    ]);
    await t.action(api.sandboxes.create, {
      config: { apiKey: "k", apiUrl: "https://app.daytona.io/api/" },
      wait: false,
    });
    expect(calls[0].url).toBe("https://api.daytona.com/sandboxes");
  });

  test("a caller-supplied idempotency key is sent; the requested region is recorded at once", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      { method: "POST", match: `${API}/sandboxes`, response: () => json(createOperation, 202) },
    ]);
    await t.action(api.sandboxes.create, {
      config,
      idempotencyKey: "job-42",
      region: "us",
      wait: false,
    });
    expect(JSON.parse(calls[0].body!).idempotency_key).toBe("job-42");
    expect(await t.query(api.sandboxes.get, { sandboxId: SBX })).toMatchObject({
      state: "creating",
      region: "us",
    });
  });

  test("throttling (429) is retried unless the quota is used up", async () => {
    let posts = 0;
    const t = initConvexTest();
    stubFetch([
      {
        method: "POST",
        match: `${API}/sandboxes`,
        response: () =>
          ++posts === 1
            ? new Response(JSON.stringify({ code: "RATE_LIMITED", message: "slow down", source: "DAYTONA_API" }), {
                status: 429,
                headers: { "Retry-After": "0" },
              })
            : json(createOperation, 202),
      },
    ]);
    await t.action(api.sandboxes.create, { config, wait: false });
    expect(posts).toBe(2);

    const { calls } = stubFetch([
      {
        method: "POST",
        match: `${API}/sandboxes`,
        response: () => apiError(429, "LIMIT_EXCEEDED", "sandbox limit reached"),
      },
    ]);
    await expect(t.action(api.sandboxes.create, { config, wait: false })).rejects.toThrow(
      /429 LIMIT_EXCEEDED/,
    );
    expect(calls).toHaveLength(1);
  });

  test("a long-poll that fails transiently is repeated, not retried inside the request", async () => {
    const t = initConvexTest();
    let reads = 0;
    const { calls } = stubFetch([
      { method: "POST", match: `${API}/sandboxes`, response: () => json(createOperation, 202) },
      {
        method: "GET",
        match: `/sandboxes/${SBX}`,
        response: () =>
          ++reads === 1 ? new Response("bad gateway", { status: 502 }) : json(sandbox("running")),
      },
    ]);
    expect(await t.action(api.sandboxes.create, { config })).toEqual({
      sandboxId: SBX,
      state: "started",
    });
    const waits = calls.filter((c) => c.method === "GET");
    expect(waits).toHaveLength(2);
    expect(waits.every((c) => query(c.url).wait_exact === "running")).toBe(true);
  });

  test("decodeStatus maps wire statuses and nothing else", () => {
    expect(decodeStatus("running")).toBe("started");
    expect(decodeStatus("lost")).toBe("error");
    expect(decodeStatus("constructor")).toBe("unknown");
    expect(decodeStatus(undefined)).toBe("unknown");
  });
});

describe("lifecycle actions", () => {
  test("start cold-boots a stopped sandbox; a paused one is resumed; a running one is left alone", async () => {
    for (const [status, route] of [
      ["stopped", "/start"],
      ["paused", "/resume"],
      ["running", undefined],
    ] as const) {
      const t = initConvexTest();
      let started = false;
      const { calls } = stubFetch([
        {
          method: "POST",
          match: `/sandboxes/${SBX}/`,
          response: () => {
            started = true;
            return json({ id: SBX, status: "assigned" }, 202);
          },
        },
        {
          method: "GET",
          match: `/sandboxes/${SBX}`,
          response: () => json(sandbox(started ? "running" : status)),
        },
      ]);
      const result = await t.action(api.sandboxes.start, { config, sandboxId: SBX });
      expect(result).toEqual({ sandboxId: SBX, state: "started" });
      const posts = calls.filter((c) => c.method === "POST").map((c) => c.url);
      expect(posts).toEqual(route ? [`${API}/sandboxes/${SBX}${route}`] : []);
    }
  });

  test("start waits out a stop in progress before starting", async () => {
    const t = initConvexTest();
    let phase = "stopping";
    const { calls } = stubFetch([
      {
        method: "POST",
        match: `/sandboxes/${SBX}/start`,
        response: () => {
          phase = "running";
          return json({ id: SBX, status: "assigned" }, 202);
        },
      },
      {
        method: "GET",
        match: `/sandboxes/${SBX}`,
        response: (call) => {
          if (phase === "stopping" && query(call.url).wait_exact === "stopped") {
            phase = "stopped";
          }
          return json(sandbox(phase));
        },
      },
    ]);
    await t.action(api.sandboxes.start, { config, sandboxId: SBX });
    expect(calls.map((c) => `${c.method} ${query(c.url).wait_exact ?? ""}`)).toEqual([
      "GET ",
      "GET stopped",
      "POST ",
      "GET running",
    ]);
  });

  describe("waiting for capacity", () => {
    const accepted = { id: SBX, status: "assigned", version: 11, start_pending: true };
    const pending = (status: string, version = 11) =>
      sandbox(status, { version, start_pending: true });
    const settled = (status: string, version: number, extra = {}) =>
      sandbox(status, { version, start_pending: false, ...extra });
    const conflict = () =>
      apiError(409, "CONFLICT", "sandbox start already in progress or state changed");

    /** Reads answer `reads` in order (the last one repeats); a POST answers `post`. */
    function stubWake(reads: unknown[], post: () => Response = () => json(accepted, 202)) {
      let n = 0;
      const { calls } = stubFetch([
        { method: "POST", match: `/sandboxes/${SBX}/`, response: post },
        {
          method: "GET",
          match: `/sandboxes/${SBX}`,
          response: () => json(reads[Math.min(n++, reads.length - 1)]),
        },
      ]);
      return {
        calls,
        posts: () => calls.filter((c) => c.method === "POST").map((c) => new URL(c.url).pathname),
      };
    }
    const start = (extra = {}) =>
      initConvexTest().action(api.sandboxes.start, { config, sandboxId: SBX, ...extra });

    test("a queued start is followed; reads from before it are ignored", async () => {
      const { calls, posts } = stubWake([
        settled("stopped", 10, { last_error: "QUEUE_TIMEOUT" }), // decides to start
        settled("stopped", 10, { last_error: "QUEUE_TIMEOUT" }), // a lagging read
        settled("running", 9), // an even older one
        pending("stopped", 12),
        settled("running", 14),
      ]);
      expect((await start()).state).toBe("started");
      expect(posts()).toEqual([`/sandboxes/${SBX}/start`]);
      expect(calls).toHaveLength(6);
      expect(query(calls[2].url)).toEqual({ wait: "running", timeout_ms: "5000" });
    });

    test("a start already pending is followed, not requested again", async () => {
      for (const status of ["stopped", "paused", "stopping", "assigned"]) {
        const { posts } = stubWake([pending(status), pending(status), settled("running", 12)]);
        expect((await start()).state).toBe("started");
        expect(posts()).toEqual([]);
      }
    });

    test("no capacity in time is reported as QUEUE_TIMEOUT and recorded", async () => {
      for (const [status, verb] of [["stopped", "start"], ["paused", "resume"]] as const) {
        const t = initConvexTest();
        await t.mutation(internal.sandboxes.upsertSandbox, { sandboxId: SBX, state: status });
        const { calls } = stubWake([
          settled(status, 10),
          settled(status, 12, { last_error: "QUEUE_TIMEOUT" }),
        ]);
        await expect(
          t.action(api.sandboxes.start, { config, sandboxId: SBX, queueTimeoutSeconds: 30 }),
        ).rejects.toThrow(/no free capacity in time \(QUEUE_TIMEOUT\)/);
        const post = calls.find((c) => c.method === "POST")!;
        expect(post.url).toBe(`${API}/sandboxes/${SBX}/${verb}`);
        expect(JSON.parse(post.body!)).toEqual({ queue_timeout_seconds: 30 });
        expect(await t.query(api.sandboxes.get, { sandboxId: SBX })).toMatchObject({
          state: status,
          lastError: expect.stringMatching(/QUEUE_TIMEOUT/),
        });
      }
    });

    test("a read that leaves start_pending out doesn't end the wait", async () => {
      stubWake([settled("stopped", 10), sandbox("stopped", { version: 12 }), settled("running", 14)]);
      expect((await start()).state).toBe("started");
    });

    test("a null start_pending after the request means the start is over", async () => {
      stubWake([
        settled("stopped", 10),
        sandbox("stopped", { version: 12, start_pending: null, last_error: "QUEUE_TIMEOUT" }),
      ]);
      await expect(start()).rejects.toThrow(/QUEUE_TIMEOUT/);
    });

    test("a refused start joins the one that got there first; other refusals stand", async () => {
      const joined = stubWake(
        [settled("stopped", 10), pending("assigned"), settled("running", 12)],
        conflict,
      );
      expect((await start()).state).toBe("started");
      expect(joined.posts()).toHaveLength(1);

      stubWake([settled("stopped", 10)], conflict);
      await expect(start()).rejects.toThrow(/409 CONFLICT/);
    });

    test("a start still waiting when the call gives up is not reported as lost", async () => {
      stubWake([settled("stopped", 10), pending("assigned")]);
      await expect(start({ waitTimeoutMs: 20 })).rejects.toThrow(/The start still stands/);
    });

    test("queueTimeoutSeconds is validated, and bounds a create too", async () => {
      await expect(start({ queueTimeoutSeconds: 0 })).rejects.toThrow(/from 1 to 86400/);

      const { calls } = stubFetch([
        { method: "POST", match: `${API}/sandboxes`, response: () => json(createOperation, 202) },
        {
          method: "GET",
          match: `/sandboxes/${SBX}`,
          response: () => json(sandbox("failed", { error: "queue_timed_out" })),
        },
      ]);
      await expect(
        initConvexTest().action(api.sandboxes.create, { config, queueTimeoutSeconds: 30 }),
      ).rejects.toThrow(/no free capacity for it in time \(queue_timed_out\).*use a new key/);
      expect(JSON.parse(calls[0].body!).create_timeout_seconds).toBe(30);
    });
  });

  test("start of a deleted sandbox fails clearly and records the error", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, { sandboxId: SBX, state: "started" });
    stubFetch([
      { method: "GET", match: `/sandboxes/${SBX}`, response: () => json(sandbox("deleted")) },
    ]);
    await expect(t.action(api.sandboxes.start, { config, sandboxId: SBX })).rejects.toThrow(
      /terminal state "destroyed"/,
    );
    expect((await t.query(api.sandboxes.get, { sandboxId: SBX }))?.lastError).toMatch(
      /destroyed/,
    );
  });

  test("stop and pause wait for their resting state", async () => {
    for (const [action, route, status, state] of [
      [api.sandboxes.stop, "/stop", "stopped", "stopped"],
      [api.sandboxes.pause, "/pause", "paused", "paused"],
    ] as const) {
      const t = initConvexTest();
      const { calls } = stubFetch([
        {
          method: "POST",
          match: `/sandboxes/${SBX}${route}`,
          response: () => json({ id: SBX, status: "stopping" }, 202),
        },
        { method: "GET", match: `/sandboxes/${SBX}`, response: () => json(sandbox(status)) },
      ]);
      expect(await t.action(action, { config, sandboxId: SBX })).toEqual({
        sandboxId: SBX,
        state,
      });
      expect(query(calls[1].url).wait_exact).toBe(status);
      expect((await t.query(api.sandboxes.get, { sandboxId: SBX }))?.state).toBe(state);
    }
  });

  test("stop explains that only persistent sandboxes can stop", async () => {
    const t = initConvexTest();
    stubFetch([
      {
        method: "POST",
        match: `/sandboxes/${SBX}/stop`,
        response: () =>
          apiError(409, "CONFLICT", "conflict: sandbox is not persistent; warm stop is unavailable (delete instead)"),
      },
    ]);
    await expect(t.action(api.sandboxes.stop, { config, sandboxId: SBX })).rejects.toThrow(
      /409 CONFLICT.*only persistent sandboxes can be stopped or paused/,
    );
  });

  test("other conflicts pass through as Daytona words them", async () => {
    const t = initConvexTest();
    stubFetch([
      {
        method: "POST",
        match: `/sandboxes/${SBX}/pause`,
        response: () =>
          apiError(409, "CONFLICT", "conflict: pause is unavailable for a sandbox with an attached volume (v1)"),
      },
    ]);
    const error = await t
      .action(api.sandboxes.pause, { config, sandboxId: SBX })
      .catch((e: Error) => e);
    expect(String(error)).toMatch(/pause is unavailable for a sandbox with an attached volume/);
    expect(String(error)).not.toMatch(/only persistent/);
  });

  test("stop of a sandbox that's already gone (404) records it destroyed", async () => {
    const t = initConvexTest();
    stubFetch([
      { method: "POST", match: `/sandboxes/${SBX}/stop`, response: () => apiError(404, "NOT_FOUND") },
    ]);
    expect(await t.action(api.sandboxes.stop, { config, sandboxId: SBX })).toEqual({
      sandboxId: SBX,
      state: "destroyed",
    });
  });

  test("remove deletes (404 counts as done) and keeps the row as destroyed", async () => {
    for (const response of [
      () => json({ id: SBX, status: "deleting" }, 202),
      () => apiError(404, "NOT_FOUND"),
    ]) {
      const t = initConvexTest();
      await t.mutation(internal.sandboxes.upsertSandbox, { sandboxId: SBX, state: "started" });
      const { calls } = stubFetch([{ method: "DELETE", match: `/sandboxes/${SBX}`, response }]);
      await t.action(api.sandboxes.remove, { config, sandboxId: SBX });
      expect(calls[0].url).toBe(`${API}/sandboxes/${SBX}`);
      expect((await t.query(api.sandboxes.get, { sandboxId: SBX }))?.state).toBe("destroyed");
    }
  });

  test("refresh records the observed fields; a deleted or unknown sandbox returns null", async () => {
    const t = initConvexTest();
    let body: unknown = sandbox("stopped", { labels: null });
    let status = 200;
    stubFetch([
      { method: "GET", match: `/sandboxes/${SBX}`, response: () => json(body, status) },
    ]);
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: SBX,
      state: "started",
      labels: { old: "x" },
    });
    expect(await t.action(api.sandboxes.refresh, { config, sandboxId: SBX })).toEqual({
      sandboxId: SBX,
      state: "stopped",
    });
    const row = await t.query(api.sandboxes.get, { sandboxId: SBX });
    expect(row).toMatchObject({ state: "stopped", status: "stopped", region: "us-east-iad-2" });
    expect(row?.labels).toBeUndefined();

    // A deleted sandbox stays readable (200, status "deleted") for a while.
    body = sandbox("deleted");
    expect(await t.action(api.sandboxes.refresh, { config, sandboxId: SBX })).toBeNull();
    expect((await t.query(api.sandboxes.get, { sandboxId: SBX }))?.state).toBe("destroyed");

    body = { code: "NOT_FOUND", message: "not found", source: "DAYTONA_API" };
    status = 404;
    expect(await t.action(api.sandboxes.refresh, { config, sandboxId: SBX })).toBeNull();
  });

  test("previewUrl: signed links POST their lifetime; private links return the header token", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      {
        method: "POST",
        match: "/ports/3000/signed-preview-urls",
        response: () =>
          json({ url: "https://3000-tok.proxy.test/", token: "tok", expires_at: "2026-12-22T10:10:19Z" }, 201),
      },
      {
        method: "POST",
        match: "/ports/3000/preview-url",
        response: () => json({ url: `https://3000-${SBX}.proxy.test/`, token: "hdr" }, 201),
      },
    ]);
    expect(
      await t.action(api.sandboxes.previewUrl, {
        config,
        sandboxId: SBX,
        port: 3000,
        expiresInSeconds: 120,
      }),
    ).toEqual({
      url: "https://3000-tok.proxy.test/",
      token: "tok",
      port: 3000,
      expiresAt: "2026-12-22T10:10:19Z",
    });
    expect(JSON.parse(calls[0].body!)).toEqual({ expires_in_seconds: 120 });

    expect(
      await t.action(api.sandboxes.previewUrl, { config, sandboxId: SBX, port: 3000, signed: false }),
    ).toEqual({ url: `https://3000-${SBX}.proxy.test/`, token: "hdr", port: 3000 });

    await expect(
      t.action(api.sandboxes.previewUrl, { config, sandboxId: SBX, port: 70000 }),
    ).rejects.toThrow(/port must be an integer/);
  });

  test("exposePort sets a port's visibility", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      {
        method: "PUT",
        match: `/sandboxes/${SBX}/ports/8080`,
        response: () => json({ port: 8080, public: true, url: "https://8080-x.proxy.test/", created_at: "now" }),
      },
    ]);
    expect(
      await t.action(api.sandboxes.exposePort, { config, sandboxId: SBX, port: 8080, public: true }),
    ).toEqual({ port: 8080, public: true, url: "https://8080-x.proxy.test/" });
    expect(JSON.parse(calls[0].body!)).toEqual({ public: true });
  });
});

describe("run and runCode", () => {
  test("run executes a toolbox process and returns ordered output", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      runningRoute,
      {
        method: "POST",
        match: `${TOOLBOX}/${SBX}/processes`,
        response: () =>
          json(
            processRecord({
              exitCode: 3,
              reason: "exited",
              frames: [
                ["stdout", "out\n"],
                ["stderr", "err\n"],
                ["stdout", "root\n"],
              ],
            }),
            201,
          ),
      },
    ]);
    const result = await t.action(api.process.run, {
      config,
      sandboxId: SBX,
      command: "echo out; echo err >&2; id -un; exit 3",
      cwd: "/tmp",
      envs: { BAR: "baz" },
      timeoutSeconds: 10,
    });
    expect(result).toMatchObject({
      exitCode: 3,
      result: "out\nerr\nroot\n",
      stdout: "out\nroot\n",
      stderr: "err\n",
    });
    const call = calls.find((c) => c.method === "POST")!;
    expect(query(call.url)).toEqual({ waitMs: "15000", logs: "text" });
    expect(JSON.parse(call.body!)).toEqual({
      kind: "exec",
      shellCommand: "echo out; echo err >&2; id -un; exit 3",
      cwd: "/tmp",
      env: { BAR: "baz" },
      timeoutMs: 10000,
    });
    expect(call.headers.Authorization).toBe("Bearer test-key");
    const [row] = await t.query(api.executions.list, { sandboxId: SBX });
    expect(row).toMatchObject({ status: "completed", exitCode: 3, result: "out\nerr\nroot\n" });
  });

  test("run reads the rest of a long log, and waits when the reply came back early", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      runningRoute,
      {
        method: "POST",
        match: "/processes",
        response: () =>
          json(processRecord({ state: "running", frames: [["stdout", "a"]], eof: false, nextCursor: "c1" }), 201),
      },
      {
        method: "GET",
        match: "/processes/p_1/wait",
        response: () => json({ exitCode: 0, reason: "exited" }),
      },
      {
        method: "GET",
        match: "/processes/p_1/logs",
        response: (call) =>
          query(call.url).cursor === "c1"
            ? logPage([["stdout", "b"]], { nextCursor: "c2" })
            : logPage([["stdout", "c"]], { eof: true, nextCursor: "c3" }),
      },
    ]);
    const result = await t.action(api.process.run, { config, sandboxId: SBX, command: "x" });
    expect(result.result).toBe("abc");
    expect(result.exitCode).toBe(0);
    expect(calls.filter((c) => c.url.includes("/logs")).map((c) => query(c.url).cursor)).toEqual([
      "c1",
      "c2",
    ]);
  });

  test("a transient failure while waiting for a command is retried; a lasting one kills the command", async () => {
    for (const [waitResponses, ok] of [
      [[() => new Response("bad gateway", { status: 502 }), () => json({ exitCode: 0, reason: "exited" })], true],
      [[() => apiError(429, "RATE_LIMITED", "slow down"), () => json({ exitCode: 0, reason: "exited" })], true],
      [[() => apiError(400, "BAD_REQUEST", "bad wait")], false],
    ] as const) {
      const t = initConvexTest();
      let waits = 0;
      const { calls } = stubFetch([
        runningRoute,
        { method: "POST", match: "/processes", response: () => json(processRecord({ state: "running" }), 201) },
        { method: "GET", match: "/processes/p_1/wait", response: () => waitResponses[Math.min(waits++, waitResponses.length - 1)]() },
        { method: "GET", match: "/processes/p_1/logs", response: () => logPage([], { eof: true }) },
        { method: "DELETE", match: "/processes/p_1", response: () => new Response(null, { status: 204 }) },
      ]);
      const outcome = t.action(api.process.run, { config, sandboxId: SBX, command: "make" });
      if (ok) {
        expect((await outcome).exitCode).toBe(0);
        expect(waits).toBe(2);
      } else {
        await expect(outcome).rejects.toThrow(/bad wait/);
        expect(calls.some((c) => c.method === "DELETE")).toBe(true);
      }
    }
  });

  test("run fails the execution when the command times out", async () => {
    const t = initConvexTest();
    stubFetch([
      runningRoute,
      {
        method: "POST",
        match: "/processes",
        response: () => json({ ...processRecord({ reason: "timed_out" }), signal: "SIGKILL" }, 201),
      },
    ]);
    await expect(
      t.action(api.process.run, { config, sandboxId: SBX, command: "sleep 5", timeoutSeconds: 1 }),
    ).rejects.toThrow(/timed out after 1s/);
    const [row] = await t.query(api.executions.list, { sandboxId: SBX });
    expect(row.status).toBe("failed");
  });

  test("run validates its timeout before doing anything, and records toolbox failures", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      runningRoute,
      { method: "POST", match: "/processes", response: () => apiError(400, "INVALID_FILE_PATH", "cwd must be absolute") },
    ]);
    await expect(
      t.action(api.process.run, { config, sandboxId: SBX, command: "true", timeoutSeconds: 0 }),
    ).rejects.toThrow(/positive number/);
    expect(calls).toEqual([]);
    await expect(
      t.action(api.process.run, { config, sandboxId: SBX, command: "true", cwd: "tmp" }),
    ).rejects.toThrow(/INVALID_FILE_PATH/);
    const [row] = await t.query(api.executions.list, { sandboxId: SBX });
    expect(row).toMatchObject({ status: "failed", error: expect.stringMatching(/cwd must be absolute/) });
  });

  test("run starts a stopped sandbox first (autoStart)", async () => {
    const t = initConvexTest();
    let started = false;
    const { calls } = stubFetch([
      {
        method: "POST",
        match: `/sandboxes/${SBX}/start`,
        response: () => {
          started = true;
          return json({ id: SBX, status: "assigned" }, 202);
        },
      },
      { method: "GET", match: `/sandboxes/${SBX}`, response: () => json(sandbox(started ? "running" : "stopped")) },
      { method: "POST", match: "/processes", response: () => json(processRecord({ exitCode: 0, reason: "exited" }), 201) },
    ]);
    await t.action(api.process.run, { config, sandboxId: SBX, command: "true" });
    expect(calls.map((c) => c.method + " " + new URL(c.url).pathname.split("/").pop())).toEqual([
      `GET ${SBX}`,
      "POST start",
      `GET ${SBX}`,
      "POST processes",
    ]);
    expect((await t.query(api.sandboxes.get, { sandboxId: SBX }))?.state).toBe("started");
  });

  test("runCode returns stdout, rich outputs and the exception", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      runningRoute,
      {
        method: "POST",
        match: "/processes",
        response: () =>
          json(
            processRecord({
              exitCode: 1,
              reason: "exited",
              frames: [
                ["setup", "python kernel ready.\n"],
                ["stdout", "hello\n"],
                ["display", JSON.stringify({ "image/png": "iVBORw0KGgo=", "text/plain": "<Figure>" })],
                ["execute_result", JSON.stringify({ "text/plain": "42" })],
                [
                  "error",
                  JSON.stringify({
                    ename: "ValueError",
                    evalue: "boom",
                    traceback: ["\u001b[0;31mValueError\u001b[0m: boom"],
                  }),
                ],
              ],
            }),
            201,
          ),
      },
    ]);
    const result = await t.action(api.process.runCode, {
      config,
      sandboxId: SBX,
      language: "python",
      code: "print('hello')",
    });
    expect(result).toMatchObject({
      exitCode: 1,
      stdout: "hello\n",
      result: "hello\nValueError: boom\n",
      outputs: [
        { "image/png": "iVBORw0KGgo=", "text/plain": "<Figure>" },
        { "text/plain": "42" },
      ],
      error: { name: "ValueError", value: "boom", traceback: "ValueError: boom" },
    });
    expect(JSON.parse(calls.find((c) => c.method === "POST")!.body!)).toEqual({
      kind: "code",
      language: "python",
      code: "print('hello')",
    });
    const [row] = await t.query(api.executions.list, { sandboxId: SBX });
    expect(row).toMatchObject({ kind: "code", status: "completed", exitCode: 1 });
  });

  test("runCode with envs (or isolated) runs in its own interpreter context, then deletes it", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      runningRoute,
      { method: "POST", match: "/sessions", response: () => json({ id: "s_1" }, 201) },
      { method: "DELETE", match: "/sessions/s_1", response: () => new Response(null, { status: 204 }) },
      {
        method: "POST",
        match: "/processes",
        response: () => json(processRecord({ exitCode: 0, reason: "exited", frames: [["stdout", "1\n"]] }), 201),
      },
    ]);
    await t.action(api.process.runCode, {
      config,
      sandboxId: SBX,
      language: "python",
      code: "import os; print(os.environ['X'])",
      envs: { X: "1" },
    });
    await t.action(api.process.runCode, {
      config,
      sandboxId: SBX,
      language: "javascript",
      code: "console.log(1)",
      isolated: true,
    });
    const sessions = calls.filter((c) => c.url.endsWith("/sessions"));
    expect(sessions.map((c) => JSON.parse(c.body!))).toEqual([
      { kernel: "python", env: { X: "1" } },
      { kernel: "javascript" },
    ]);
    const runs = calls.filter((c) => c.url.includes("/processes"));
    expect(runs.map((c) => JSON.parse(c.body!).sessionId)).toEqual(["s_1", "s_1"]);
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
  });

  test("runCode refuses argv and unknown languages", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([]);
    await expect(
      t.action(api.process.runCode, { config, sandboxId: SBX, language: "python", code: "x", argv: ["a"] }),
    ).rejects.toThrow(/`argv` is not supported/);
    await expect(
      t.action(api.process.runCode, { config, sandboxId: SBX, language: "ruby", code: "x" }),
    ).rejects.toThrow(/Unsupported language "ruby"/);
    expect(calls).toEqual([]);
  });

  test("runCode interrupts a run that outlives its timeout", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      runningRoute,
      { method: "POST", match: "/processes/p_1/signals", response: () => new Response(null, { status: 204 }) },
      { method: "POST", match: "/processes", response: () => json(processRecord({ state: "running" }), 201) },
      { method: "GET", match: "/processes/p_1/wait", response: () => json({ exitCode: 1, reason: "exited" }) },
    ]);
    await expect(
      t.action(api.process.runCode, {
        config,
        sandboxId: SBX,
        language: "python",
        code: "while True: pass",
        timeoutSeconds: 2,
      }),
    ).rejects.toThrow(/timed out after 2s and was interrupted/);
    expect(query(calls.find((c) => c.url.endsWith("/processes") || c.url.includes("/processes?"))!.url).waitMs).toBe(
      "2000",
    );
    const signal = calls.find((c) => c.url.endsWith("/signals"))!;
    expect(JSON.parse(signal.body!)).toEqual({ signal: "SIGINT" });
  });

  test("runCode kills a run that ignores the interrupt", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      runningRoute,
      { method: "POST", match: "/processes/p_1/signals", response: () => new Response(null, { status: 204 }) },
      { method: "POST", match: "/processes", response: () => json(processRecord({ state: "running" }), 201) },
      { method: "GET", match: "/processes/p_1/wait", response: () => json({ reason: "timed_out" }) },
      { method: "DELETE", match: "/processes/p_1", response: () => new Response(null, { status: 204 }) },
    ]);
    await expect(
      t.action(api.process.runCode, {
        config,
        sandboxId: SBX,
        language: "python",
        code: "import signal; signal.signal(signal.SIGINT, signal.SIG_IGN)\nwhile True: pass",
        timeoutSeconds: 1,
      }),
    ).rejects.toThrow(/timed out/);
    expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/processes/p_1"))).toBe(true);
  });

  test("runCode caps a huge exception", async () => {
    const t = initConvexTest();
    stubFetch([
      runningRoute,
      {
        method: "POST",
        match: "/processes",
        response: () =>
          json(
            processRecord({
              exitCode: 1,
              reason: "exited",
              frames: [
                ["error", JSON.stringify({ ename: "E", evalue: "v".repeat(200_000), traceback: ["t".repeat(200_000)] })],
              ],
            }),
            201,
          ),
      },
    ]);
    const result = await t.action(api.process.runCode, { config, sandboxId: SBX, language: "python", code: "x" });
    expect(result.error!.value.length).toBeLessThanOrEqual(64_000);
    expect(result.error!.traceback.length).toBeLessThanOrEqual(64_000);
  });

  test("runCode reports a run that could not start (no interpreter in the image)", async () => {
    const t = initConvexTest();
    stubFetch([
      runningRoute,
      {
        method: "POST",
        match: "/processes",
        response: () =>
          json(
            processRecord({
              reason: "failed",
              frames: [["setup", "code run failed: no python in the image; install python3 to use the python interpreter\n"]],
            }),
            201,
          ),
      },
    ]);
    await expect(
      t.action(api.process.runCode, { config, sandboxId: SBX, language: "python", code: "1" }),
    ).rejects.toThrow(/failed before running: code run failed: no python in the image/);
  });
});

type Test = ReturnType<typeof initConvexTest>;

/** The args each scheduled poll was given (stored as `[args]`), oldest first. */
const scheduledPolls = (t: Test) =>
  t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect())
      .sort((a, b) => a._creationTime - b._creationTime)
      .map((job) => ({ args: job.args[0], at: job.scheduledTime })),
  );

/** Toolbox routes for one background process. `exit()` decides what `/wait` answers. */
function backgroundRoutes(
  exit: () => Response,
  logs: () => Response = () => logPage([], { eof: false, nextCursor: "l0" }),
): Route[] {
  return [
    runningRoute,
    {
      method: "POST",
      match: `${TOOLBOX}/${SBX}/processes`,
      response: () => json(processRecord({ id: "p_bg", state: "running" }), 201),
    },
    { method: "GET", match: "/processes/p_bg/wait", response: exit },
    { method: "GET", match: "/processes/p_bg/logs", response: logs },
    { method: "DELETE", match: "/processes/p_bg", response: () => new Response(null, { status: 204 }) },
  ];
}

const stillRunning = () => json({ reason: "timed_out" });
const exited = (exitCode: number) => () => json({ exitCode, reason: "exited" });

describe("background execution", () => {
  // runBackground reads the key from the component's env (passed down by the
  // app in convex.config.ts). convex-test runs everything in this process, so
  // the component sees process.env directly.
  beforeEach(() => {
    vi.stubEnv("DAYTONA_API_KEY", config.apiKey);
    // Polls are scheduled with runAfter(0): fake timers keep convex-test from
    // running them on its own, so each test drives the polls it inspects.
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("runBackground starts a named process with native cwd/env and returns immediately", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(backgroundRoutes(stillRunning));
    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: API,
      sandboxId: SBX,
      command: "sleep 5 && echo done",
      cwd: "/root",
      envs: { "WEIRD NAME": "kept as data, not shell" },
    });

    const execution = await t.query(api.executions.get, { executionId });
    expect(execution).toMatchObject({ status: "running", processId: "p_bg" });
    const create = calls.find((c) => c.method === "POST")!;
    expect(create.url).toBe(`${TOOLBOX}/${SBX}/processes`);
    expect(create.headers.Authorization).toBe(`Bearer ${config.apiKey}`);
    expect(JSON.parse(create.body!)).toEqual({
      kind: "exec",
      shellCommand: "sleep 5 && echo done",
      cwd: "/root",
      env: { "WEIRD NAME": "kept as data, not shell" },
      name: `convex-exec-${executionId}`,
      tag: `convex-exec-${executionId}`,
      keepLogs: "until_cleanup",
    });
    // The first long-poll runs right away.
    const [poll] = await scheduledPolls(t);
    expect(poll.args).toEqual({
      executionId,
      apiUrl: API,
      delayMs: 1000,
      maxDelayMs: 60_000,
      failures: 0,
    });
  });

  test("runBackground kills the command by name when the create's response is lost", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      runningRoute,
      {
        method: "POST",
        match: `${TOOLBOX}/${SBX}/processes`,
        response: () => {
          throw new TypeError("fetch failed: socket hang up");
        },
      },
      { method: "DELETE", match: "/processes/convex-exec-", response: () => new Response(null, { status: 204 }) },
    ]);
    await expect(
      t.action(api.process.runBackground, { apiUrl: API, sandboxId: SBX, command: "sleep 600" }),
    ).rejects.toThrow(/socket hang up/);
    const [row] = await t.query(api.executions.list, { sandboxId: SBX });
    expect(row.status).toBe("failed");
    expect(
      calls.some((c) => c.method === "DELETE" && c.url.endsWith(`/processes/convex-exec-${row._id}`)),
    ).toBe(true);
  });

  test("runBackground clamps poll options and rejects nonsense", async () => {
    const t = initConvexTest();
    stubFetch(backgroundRoutes(stillRunning));
    await expect(
      t.action(api.process.runBackground, {
        apiUrl: API,
        sandboxId: SBX,
        command: "true",
        minPollMs: -5,
      }),
    ).rejects.toThrow(/positive numbers/);
    await t.action(api.process.runBackground, {
      apiUrl: API,
      sandboxId: SBX,
      command: "true",
      minPollMs: 1, // below floor -> 250
      maxPollMs: 999_999, // above ceiling -> 300000
    });
    const [poll] = await scheduledPolls(t);
    expect(poll.args.delayMs).toBe(250);
    expect(poll.args.maxDelayMs).toBe(300_000);
  });

  test("a running command: logs are appended incrementally and the next long-poll is longer", async () => {
    const t = initConvexTest();
    let pages = 0;
    let done = false;
    const { calls } = stubFetch(
      backgroundRoutes(
        () => (done ? exited(0)() : stillRunning()),
        () =>
          ++pages === 1
            ? logPage([["stdout", "tick 1\n"]], { nextCursor: "l1" })
            : pages === 2
              ? logPage([], { nextCursor: "l1" })
              : logPage([["stdout", "tick 2\n"], ["stderr", "bye\n"]], { eof: true, nextCursor: "l2" }),
      ),
    );
    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: API,
      sandboxId: SBX,
      command: "for i in 1 2; do echo tick $i; done",
    });
    const [first] = await scheduledPolls(t);
    await t.action(internal.process.pollExecution, first.args);

    let execution = await t.query(api.executions.get, { executionId });
    expect(execution).toMatchObject({ status: "running", result: "tick 1\n", logCursor: "l1" });
    const wait = calls.find((c) => c.url.includes("/wait"))!;
    expect(query(wait.url)).toEqual({ timeoutMs: "1000" });

    const second = (await scheduledPolls(t))[1];
    expect(second.args.delayMs).toBe(2000);
    done = true;
    await t.action(internal.process.pollExecution, second.args);
    execution = await t.query(api.executions.get, { executionId });
    expect(execution).toMatchObject({
      status: "completed",
      exitCode: 0,
      result: "tick 1\ntick 2\nbye\n",
    });
    // Logs resume from the stored cursor; the finished process record is removed.
    const logReads = calls.filter((c) => c.url.includes("/logs"));
    expect(logReads.map((c) => query(c.url).cursor)).toEqual([undefined, "l1", "l1"]);
    expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/processes/p_bg"))).toBe(true);
  });

  test("non-zero exits fail; an exit without a code is reported", async () => {
    for (const [exit, expected] of [
      [exited(2), { status: "failed", exitCode: 2 }],
      [
        () => json({ reason: "signaled", signal: "SIGKILL" }),
        { status: "failed", error: expect.stringMatching(/without an exit code \(reason: signaled, signal SIGKILL\)/) },
      ],
    ] as const) {
      const t = initConvexTest();
      stubFetch(backgroundRoutes(exit));
      const { executionId } = await t.action(api.process.runBackground, {
        apiUrl: API,
        sandboxId: SBX,
        command: "false",
      });
      const [poll] = await scheduledPolls(t);
      await t.action(internal.process.pollExecution, poll.args);
      expect(await t.query(api.executions.get, { executionId })).toMatchObject(expected);
    }
  });

  test("a lost process (sandbox stopped, paused or deleted) fails at once", async () => {
    for (const lost of [
      () => apiError(404, "PROCESS_NOT_FOUND", 'no process "p_bg"'),
      () => apiError(409, "SANDBOX_NOT_RUNNING", "sandbox not running"),
    ]) {
      const t = initConvexTest();
      stubFetch(backgroundRoutes(lost));
      const { executionId } = await t.action(api.process.runBackground, {
        apiUrl: API,
        sandboxId: SBX,
        command: "sleep 600",
      });
      const [poll] = await scheduledPolls(t);
      await t.action(internal.process.pollExecution, poll.args);
      expect(await t.query(api.executions.get, { executionId })).toMatchObject({
        status: "failed",
        error: expect.stringMatching(/stopped or paused/),
      });
      expect(await scheduledPolls(t)).toHaveLength(1);
    }
  });

  test("transient failures are retried, then the command is killed and the row fails", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(backgroundRoutes(() => new Response("bad gateway", { status: 502 })));
    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: API,
      sandboxId: SBX,
      command: "sleep 600",
    });
    for (let i = 0; i < 3; i++) {
      const polls = await scheduledPolls(t);
      await t.action(internal.process.pollExecution, polls[polls.length - 1].args);
    }
    const polls = await scheduledPolls(t);
    expect(polls.map((p) => p.args.failures)).toEqual([0, 1, 2]);
    expect(await t.query(api.executions.get, { executionId })).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/502/),
    });
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  test("scheduled polls never carry the API key; polls pick up a rotated key", async () => {
    const t = initConvexTest();
    let done = false;
    const { calls } = stubFetch(backgroundRoutes(() => (done ? exited(0)() : stillRunning())));
    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: API,
      sandboxId: SBX,
      command: "sleep 5",
    });
    await t.action(internal.process.pollExecution, (await scheduledPolls(t))[0].args);
    const polls = await scheduledPolls(t);
    expect(polls).toHaveLength(2);
    expect(JSON.stringify(polls)).not.toContain(config.apiKey);

    vi.stubEnv("DAYTONA_API_KEY", "rotated-key");
    const before = calls.length;
    done = true;
    await t.action(internal.process.pollExecution, polls[1].args);
    expect((await t.query(api.executions.get, { executionId }))?.status).toBe("completed");
    expect(new Set(calls.slice(before).map((c) => c.headers.Authorization))).toEqual(
      new Set(["Bearer rotated-key"]),
    );
  });

  test("runBackground needs the key passed down to the component", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(backgroundRoutes(stillRunning));
    vi.stubEnv("DAYTONA_API_KEY", undefined);
    await expect(
      t.action(api.process.runBackground, { apiUrl: API, sandboxId: SBX, command: "sleep 5" }),
    ).rejects.toThrow(/DAYTONA_API_KEY: app\.env\.DAYTONA_API_KEY/);
    expect(await t.query(api.executions.list, { sandboxId: SBX })).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("with no key to use, polls wait instead of failing the execution", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(backgroundRoutes(stillRunning));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { executionId } = await t.action(api.process.runBackground, {
        apiUrl: API,
        sandboxId: SBX,
        command: "sleep 5",
      });
      vi.stubEnv("DAYTONA_API_KEY", undefined);
      const [poll] = await scheduledPolls(t);
      const before = calls.length;
      await t.action(internal.process.pollExecution, poll.args);
      expect((await t.query(api.executions.get, { executionId }))?.status).toBe("running");
      expect(calls.length).toBe(before);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/passed down to the component/));
      const polls = await scheduledPolls(t);
      expect(polls).toHaveLength(2);
      expect(polls[1].args).toEqual(poll.args);
    } finally {
      error.mockRestore();
    }
  });

  test("executions started by 2.x on Daytona v0 are failed, not polled", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([]);
    const executionId = await t.run(
      async (ctx) =>
        await ctx.db.insert("executions", {
          sandboxId: "0b4e9d6a-v0",
          kind: "command",
          input: "sleep 5",
          status: "running",
          sessionId: "convex-exec-legacy",
          commandId: "cmd-1",
          startedAt: Date.now(),
        }),
    );
    await expect(
      t.action(api.process.cancelExecution, { executionId, apiUrl: API }),
    ).rejects.toThrow(/started by @daytona\/convex 2\.x/);
    // A poll 1.1.0 scheduled (with the key in its args) still validates.
    await t.action(internal.process.pollExecution, {
      config: { ...config, apiKey: "old-key" },
      executionId,
      delayMs: 1000,
      failures: 0,
    });
    expect(await t.query(api.executions.get, { executionId })).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/2\.x on Daytona v0/),
    });
    expect(calls).toEqual([]);
  });

  test("cancelExecution kills the process, marks the row cancelled, and loses to a finished row", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(backgroundRoutes(stillRunning));
    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: API,
      sandboxId: SBX,
      command: "sleep 600",
    });
    await t.action(api.process.cancelExecution, { executionId, apiUrl: API });
    const cancelled = await t.query(api.executions.get, { executionId });
    expect(cancelled).toMatchObject({ status: "cancelled", finishedAt: expect.any(Number) });
    expect(cancelled?.cancelRequestedAt).toBeUndefined();
    expect(
      calls.some((c) => c.method === "DELETE" && c.url === `${TOOLBOX}/${SBX}/processes/p_bg`),
    ).toBe(true);
    await expect(
      t.action(api.process.cancelExecution, { executionId, apiUrl: API }),
    ).rejects.toThrow(/not running/);
    // A late poll sees the terminal row and does nothing.
    const before = calls.length;
    await t.action(internal.process.pollExecution, (await scheduledPolls(t))[0].args);
    expect(calls.length).toBe(before);
    expect((await t.query(api.executions.get, { executionId }))?.status).toBe("cancelled");
  });

  test("a poll that sees the cancel's kill leaves the row to the cancel", async () => {
    const t = initConvexTest();
    stubFetch(backgroundRoutes(() => json({ reason: "signaled", signal: "SIGKILL" })));
    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: API,
      sandboxId: SBX,
      command: "sleep 600",
    });
    // cancelExecution has marked the row and killed the process, but hasn't
    // recorded "cancelled" yet when this poll observes the kill.
    await t.mutation(internal.executions.requestCancel, { executionId });
    await t.action(internal.process.pollExecution, (await scheduledPolls(t))[0].args);
    expect((await t.query(api.executions.get, { executionId }))?.status).toBe("running");
    expect(await scheduledPolls(t)).toHaveLength(2);
    expect(
      await t.mutation(internal.executions.finishExecution, { executionId, status: "cancelled" }),
    ).toBe(true);
  });

  test("cancelExecution keeps the row running when the kill fails", async () => {
    const t = initConvexTest();
    stubFetch([
      ...backgroundRoutes(stillRunning).filter((r) => r.method !== "DELETE"),
      { method: "DELETE", match: "/processes/p_bg", response: () => new Response("boom", { status: 500 }) },
    ]);
    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: API,
      sandboxId: SBX,
      command: "sleep 600",
    });
    await expect(
      t.action(api.process.cancelExecution, { executionId, apiUrl: API }),
    ).rejects.toThrow(/500/);
    const execution = await t.query(api.executions.get, { executionId });
    expect(execution?.status).toBe("running");
    // The poller supervises it again.
    expect(execution?.cancelRequestedAt).toBeUndefined();
  });

  test("onComplete is stored on the row; a failing handler never corrupts terminal state", async () => {
    const t = initConvexTest();
    stubFetch(backgroundRoutes(exited(0)));
    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: API,
      sandboxId: SBX,
      command: "sleep 5",
      onComplete: "function://bogus-handle-for-test",
      onCompleteContext: { appId: "app-1" },
    });
    expect(await t.query(api.executions.get, { executionId })).toMatchObject({
      onComplete: "function://bogus-handle-for-test",
      onCompleteContext: { appId: "app-1" },
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await t.action(internal.process.pollExecution, (await scheduledPolls(t))[0].args);
      expect(await t.query(api.executions.get, { executionId })).toMatchObject({
        status: "completed",
        exitCode: 0,
      });
      expect(consoleError).toHaveBeenCalledWith(expect.stringMatching(/onComplete handler failed/));
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("file actions", () => {
  const allBytes = () => Uint8Array.from({ length: 256 }, (_, i) => i);

  test("writeFile/readFile and the byte variants go through /files/upload and /files/download", async () => {
    const t = initConvexTest();
    const stored = new Map<string, Uint8Array<ArrayBuffer>>();
    const { calls } = stubFetch([
      runningRoute,
      {
        method: "POST",
        match: `${TOOLBOX}/${SBX}/files/upload`,
        response: async (call) => {
          const file = call.form!.get("file") as File;
          stored.set(query(call.url).path, new Uint8Array(await file.arrayBuffer()));
          return new Response(null, { status: 200 });
        },
      },
      {
        method: "GET",
        match: `${TOOLBOX}/${SBX}/files/download`,
        response: (call) =>
          new Response(stored.get(query(call.url).path) ?? new Uint8Array(), {
            headers: { "content-type": "application/octet-stream" },
          }),
      },
    ]);
    await t.action(api.files.writeFile, { config, sandboxId: SBX, path: "/root/a.txt", content: "héllo\n" });
    expect(await t.action(api.files.readFile, { config, sandboxId: SBX, path: "/root/a.txt" })).toBe("héllo\n");

    await t.action(api.files.writeFileBytes, {
      config,
      sandboxId: SBX,
      path: "/root/all.bin",
      content: allBytes().buffer,
    });
    const back = new Uint8Array(
      await t.action(api.files.readFileBytes, { config, sandboxId: SBX, path: "/root/all.bin" }),
    );
    expect(Array.from(back)).toEqual(Array.from(allBytes()));
    expect(calls.some((c) => c.url.includes("upload-v2"))).toBe(false);
  });

  test("relative paths are refused before any request", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([runningRoute]);
    await expect(
      t.action(api.files.readFile, { config, sandboxId: SBX, path: "a.txt" }),
    ).rejects.toThrow(/must be absolute.*\/root/);
    expect(calls.filter((c) => c.url.includes("/files"))).toEqual([]);
  });

  test("listFiles maps file info; deleteFile passes recursive", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      runningRoute,
      {
        method: "GET",
        match: "/files?",
        response: () =>
          json([
            {
              name: "a.txt",
              path: "/root/s3dir/a.txt",
              isDir: false,
              size: 7,
              mode: "-rw-r--r--",
              modTime: "2026-12-22 10:08:16",
              modifiedAt: "2026-12-22T10:08:16Z",
              owner: "0",
              group: "0",
              permissions: "0644",
            },
          ]),
      },
      { method: "DELETE", match: "/files?", response: () => new Response(null, { status: 204 }) },
    ]);
    expect(await t.action(api.files.listFiles, { config, sandboxId: SBX, path: "/root/s3dir" })).toEqual([
      { name: "a.txt", isDir: false, size: 7, modTime: "2026-12-22 10:08:16" },
    ]);
    await t.action(api.files.deleteFile, { config, sandboxId: SBX, path: "/root/s3dir", recursive: true });
    expect(query(calls[calls.length - 1].url)).toEqual({ path: "/root/s3dir", recursive: "true" });
  });
});
