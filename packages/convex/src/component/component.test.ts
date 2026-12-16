/// <reference types="vite/client" />

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { initConvexTest } from "./setup.test.js";

const config = { apiKey: "test-key", apiUrl: "https://daytona.test/api" };

/** Build a fetch stub that routes by method + URL substring. */
function stubFetch(
  routes: Array<{
    method: string;
    match: string;
    response: () => Response;
  }>,
) {
  const calls: Array<{
    method: string;
    url: string;
    body?: string;
    headers: Record<string, string>;
  }> = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url,
      body: typeof init?.body === "string" ? init.body : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const route = routes.find(
      (r) => r.method === method && url.includes(r.match),
    );
    if (!route) {
      return new Response(`no stub for ${method} ${url}`, { status: 500 });
    }
    return route.response();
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

const startedSandbox = {
  id: "sbx-1",
  state: "started",
  toolboxProxyUrl: "https://proxy.daytona.test/toolbox",
};

/**
 * `GET /sandbox/{id}` for a sandbox built from an image. Nullable columns come
 * back as JSON null — `snapshot` has no value, and `labels` is nullable too.
 */
const imageSandbox = {
  id: "sbx-image",
  organizationId: "org-1",
  name: "image-sandbox",
  state: "stopped",
  target: "us",
  snapshot: null,
  labels: null,
  public: false,
  errorReason: null,
  networkAllowList: null,
  domainAllowList: null,
  daemonVersion: null,
  runnerId: null,
  linkedSandboxId: null,
  gpuType: null,
  buildInfo: {
    dockerfileContent: "FROM python:3.12",
    snapshotRef: null,
  },
  toolboxProxyUrl: "https://proxy.daytona.test/toolbox",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("state bookkeeping (queries + internal mutations)", () => {
  test("upsertSandbox inserts then patches without clearing fields", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-1",
      state: "creating",
      snapshot: "snap-a",
      userKey: "user-1",
    });
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-1",
      state: "started",
    });

    const sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-1" });
    expect(sandbox?.state).toBe("started");
    // Partial update must not clear previously known fields.
    expect(sandbox?.snapshot).toBe("snap-a");
    expect(sandbox?.userKey).toBe("user-1");
  });

  test("upsertSandbox keeps snapshot on null and clears labels", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-1",
      state: "creating",
      name: null,
      snapshot: null,
      target: null,
      public: null,
      labels: null,
    });
    let sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-1" });
    expect(sandbox?.state).toBe("creating");
    expect(sandbox?.name).toBeUndefined();
    expect(sandbox?.snapshot).toBeUndefined();
    expect(sandbox?.target).toBeUndefined();
    expect(sandbox?.public).toBeUndefined();
    expect(sandbox?.labels).toBeUndefined();

    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-1",
      state: "started",
      name: "kept",
      snapshot: "snap-a",
      target: "eu",
      public: true,
      labels: { team: "a" },
    });
    // A partial update omits labels, so the stored map stays.
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-1",
      state: "stopping",
    });
    sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-1" });
    expect(sandbox?.labels).toEqual({ team: "a" });
    expect(sandbox?.snapshot).toBe("snap-a");

    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-1",
      state: "stopped",
      name: null,
      snapshot: null,
      target: null,
      public: null,
      labels: null,
    });
    sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-1" });
    expect(sandbox?.state).toBe("stopped");
    expect(sandbox?.name).toBe("kept");
    expect(sandbox?.snapshot).toBe("snap-a");
    expect(sandbox?.target).toBe("eu");
    expect(sandbox?.public).toBe(true);
    expect(sandbox?.labels).toBeUndefined();
  });

  test("list scopes by userKey", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-1",
      state: "started",
      userKey: "user-1",
    });
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-2",
      state: "started",
      userKey: "user-2",
    });

    expect(await t.query(api.sandboxes.list, {})).toHaveLength(2);
    const scoped = await t.query(api.sandboxes.list, { userKey: "user-1" });
    expect(scoped).toHaveLength(1);
    expect(scoped[0].sandboxId).toBe("sbx-1");
  });

  test("execution lifecycle: running → completed", async () => {
    const t = initConvexTest();
    const executionId = await t.mutation(internal.executions.startExecution, {
      sandboxId: "sbx-1",
      kind: "command",
      input: "echo hi",
    });
    let execution = await t.query(api.executions.get, { executionId });
    expect(execution?.status).toBe("running");

    await t.mutation(internal.executions.finishExecution, {
      executionId,
      status: "completed",
      exitCode: 0,
      result: "hi",
    });
    execution = await t.query(api.executions.get, { executionId });
    expect(execution?.status).toBe("completed");
    expect(execution?.exitCode).toBe(0);
    expect(execution?.finishedAt).toBeDefined();

    const history = await t.query(api.executions.list, {
      sandboxId: "sbx-1",
    });
    expect(history).toHaveLength(1);
  });
});

describe("sandbox lifecycle actions", () => {
  test("create records the sandbox and waits for started", async () => {
    const t = initConvexTest();
    let polls = 0;
    stubFetch([
      {
        method: "POST",
        match: "/api/sandbox",
        response: () => json({ id: "sbx-1", state: "creating" }),
      },
      {
        method: "GET",
        match: "/api/sandbox/sbx-1",
        response: () =>
          json(++polls < 2 ? { id: "sbx-1", state: "creating" } : startedSandbox),
      },
    ]);

    const result = await t.action(api.sandboxes.create, {
      config,
      snapshot: "snap-a",
      userKey: "user-1",
    });
    expect(result).toEqual({ sandboxId: "sbx-1", state: "started" });

    const sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-1" });
    expect(sandbox?.state).toBe("started");
    expect(sandbox?.userKey).toBe("user-1");
  });

  test("create rejects resources without image, and snapshot+image together", async () => {
    const t = initConvexTest();
    stubFetch([]);

    await expect(
      t.action(api.sandboxes.create, { config, cpu: 2 }),
    ).rejects.toThrow(/only valid with image-based creation/);
    await expect(
      t.action(api.sandboxes.create, {
        config,
        snapshot: "snap-a",
        image: "python:3.12",
      }),
    ).rejects.toThrow(/not both/);
  });

  test("create from image sends buildInfo and allows resources", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      {
        method: "POST",
        match: "/api/sandbox",
        response: () => json({ id: "sbx-img", state: "pending_build" }),
      },
      {
        method: "GET",
        match: "/api/sandbox/sbx-img",
        response: () => json({ id: "sbx-img", state: "started" }),
      },
    ]);

    const result = await t.action(api.sandboxes.create, {
      config,
      image: "python:3.12",
      cpu: 2,
      memory: 4,
    });
    expect(result).toEqual({ sandboxId: "sbx-img", state: "started" });

    const createCall = calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/api/sandbox"),
    );
    expect(JSON.parse(createCall?.body ?? "{}")).toMatchObject({
      buildInfo: { dockerfileContent: "FROM python:3.12" },
      cpu: 2,
      memory: 4,
    });
  });

  test("create records an image sandbox when the API returns null snapshot and labels", async () => {
    const t = initConvexTest();
    stubFetch([
      {
        method: "POST",
        match: "/api/sandbox",
        response: () =>
          json({
            id: "sbx-img",
            state: "creating",
            snapshot: null,
            labels: null,
            name: null,
            target: null,
            public: null,
            errorReason: null,
          }),
      },
      {
        method: "GET",
        match: "/api/sandbox/sbx-img",
        response: () =>
          json({
            id: "sbx-img",
            state: "started",
            snapshot: null,
            labels: null,
          }),
      },
    ]);

    const result = await t.action(api.sandboxes.create, {
      config,
      image: "python:3.12",
    });
    expect(result).toEqual({ sandboxId: "sbx-img", state: "started" });
    const sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-img" });
    expect(sandbox?.state).toBe("started");
    expect(sandbox?.snapshot).toBeUndefined();
    expect(sandbox?.labels).toBeUndefined();
    expect(sandbox?.name).toBeUndefined();
    expect(sandbox?.target).toBeUndefined();
    expect(sandbox?.public).toBeUndefined();
  });

  test("create mounts the requested volumes", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      {
        method: "POST",
        match: "/api/sandbox",
        response: () => json({ id: "sbx-vol", state: "creating" }),
      },
      {
        method: "GET",
        match: "/api/sandbox/sbx-vol",
        response: () => json({ id: "sbx-vol", state: "started" }),
      },
    ]);
    const volumes = [
      { volumeId: "vol-1", mountPath: "/home/daytona/data" },
      { volumeId: "datasets", mountPath: "/data/train", subpath: "train" },
    ];

    const result = await t.action(api.sandboxes.create, { config, volumes });
    expect(result).toEqual({ sandboxId: "sbx-vol", state: "started" });

    const createCall = calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/api/sandbox"),
    );
    expect(JSON.parse(createCall?.body ?? "{}").volumes).toEqual(volumes);
  });

  test("create surfaces failure states and records the error", async () => {
    const t = initConvexTest();
    stubFetch([
      {
        method: "POST",
        match: "/api/sandbox",
        response: () => json({ id: "sbx-1", state: "creating" }),
      },
      {
        method: "GET",
        match: "/api/sandbox/sbx-1",
        response: () =>
          json({ id: "sbx-1", state: "build_failed", errorReason: "bad image" }),
      },
    ]);

    await expect(
      t.action(api.sandboxes.create, { config }),
    ).rejects.toThrow(/build_failed/);
    const sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-1" });
    expect(sandbox?.lastError).toMatch(/build_failed/);
  });

  test("refresh returns null and marks destroyed on 404", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-gone",
      state: "started",
    });
    stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-gone",
        response: () => new Response("not found", { status: 404 }),
      },
    ]);

    const result = await t.action(api.sandboxes.refresh, {
      config,
      sandboxId: "sbx-gone",
    });
    expect(result).toBeNull();
    const sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-gone" });
    expect(sandbox?.state).toBe("destroyed");
  });

  test("refresh records an image-built sandbox whose snapshot and labels are null", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-image",
      state: "started",
    });
    stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-image",
        response: () => json(imageSandbox),
      },
    ]);

    const result = await t.action(api.sandboxes.refresh, {
      config,
      sandboxId: "sbx-image",
    });
    expect(result).toEqual({ sandboxId: "sbx-image", state: "stopped" });
    const sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-image" });
    expect(sandbox?.state).toBe("stopped");
    expect(sandbox?.name).toBe("image-sandbox");
    expect(sandbox?.target).toBe("us");
    expect(sandbox?.public).toBe(false);
    expect(sandbox?.snapshot).toBeUndefined();
    expect(sandbox?.labels).toBeUndefined();
  });

  test("refresh keeps a stored snapshot and clears labels when the API sends null", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-kept",
      state: "started",
      name: "kept",
      snapshot: "snap-a",
      target: "eu",
      public: true,
      labels: { team: "a" },
    });
    stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-kept",
        response: () =>
          json({
            id: "sbx-kept",
            state: "stopped",
            name: null,
            snapshot: null,
            target: null,
            public: null,
            labels: null,
            errorReason: null,
          }),
      },
    ]);

    await t.action(api.sandboxes.refresh, { config, sandboxId: "sbx-kept" });
    const sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-kept" });
    expect(sandbox?.state).toBe("stopped");
    expect(sandbox?.name).toBe("kept");
    expect(sandbox?.snapshot).toBe("snap-a");
    expect(sandbox?.target).toBe("eu");
    expect(sandbox?.public).toBe(true);
    expect(sandbox?.labels).toBeUndefined();
  });

  test("stop treats an already-deleted sandbox (404) as destroyed", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-ephemeral",
      state: "started",
    });
    stubFetch([
      {
        method: "POST",
        match: "/api/sandbox/sbx-ephemeral/stop",
        response: () => new Response("not found", { status: 404 }),
      },
    ]);

    const result = await t.action(api.sandboxes.stop, {
      config,
      sandboxId: "sbx-ephemeral",
    });
    expect(result).toEqual({ sandboxId: "sbx-ephemeral", state: "destroyed" });
    const sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-ephemeral" });
    expect(sandbox?.state).toBe("destroyed");
  });

  test("previewUrl returns signed URL fields", async () => {
    const t = initConvexTest();
    stubFetch([
      {
        method: "GET",
        match: "/ports/3000/signed-preview-url",
        response: () =>
          json({ url: "https://3000-sbx-1.preview.daytona.test?tkn=abc", port: 3000 }),
      },
    ]);

    const result = await t.action(api.sandboxes.previewUrl, {
      config,
      sandboxId: "sbx-1",
      port: 3000,
    });
    expect(result.url).toContain("preview.daytona.test");
    expect(result.port).toBe(3000);
  });
});

describe("process actions", () => {
  test("run executes via the toolbox and records a completed execution", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-1",
        response: () => json(startedSandbox),
      },
      {
        method: "POST",
        match: "/process/execute",
        response: () => json({ exitCode: 0, result: "hello\n" }),
      },
    ]);

    const result = await t.action(api.process.run, {
      config,
      sandboxId: "sbx-1",
      command: "echo hello",
    });
    expect(result.exitCode).toBe(0);
    expect(result.result).toBe("hello\n");

    // Toolbox URL is composed as {toolboxProxyUrl}/{sandboxId}{path}.
    const executeCall = calls.find((c) => c.url.includes("/process/execute"));
    expect(executeCall?.url).toBe(
      "https://proxy.daytona.test/toolbox/sbx-1/process/execute",
    );
    expect(executeCall?.headers.Authorization).toBe("Bearer test-key");
    expect(JSON.parse(executeCall?.body ?? "{}")).toMatchObject({
      command: "echo hello",
      // Default timeout is bounded below Convex's 10-minute action ceiling.
      timeout: 540,
    });

    const history = await t.query(api.executions.list, {
      sandboxId: "sbx-1",
    });
    expect(history).toHaveLength(1);
    expect(history[0].status).toBe("completed");
    expect(history[0].result).toBe("hello\n");
  });

  test("run records a failed execution when the toolbox errors", async () => {
    const t = initConvexTest();
    stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-1",
        response: () => json(startedSandbox),
      },
      {
        method: "POST",
        match: "/process/execute",
        response: () => new Response("boom", { status: 500 }),
      },
    ]);

    await expect(
      t.action(api.process.run, {
        config,
        sandboxId: "sbx-1",
        command: "exit 1",
      }),
    ).rejects.toThrow(/500/);

    const history = await t.query(api.executions.list, {
      sandboxId: "sbx-1",
    });
    expect(history).toHaveLength(1);
    expect(history[0].status).toBe("failed");
    expect(history[0].error).toMatch(/500/);
  });

  test("runCode posts to code-run and records kind=code", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-1",
        response: () => json(startedSandbox),
      },
      {
        method: "POST",
        match: "/process/code-run",
        response: () => json({ exitCode: 0, result: "42" }),
      },
    ]);

    const result = await t.action(api.process.runCode, {
      config,
      sandboxId: "sbx-1",
      code: "print(42)",
      language: "python",
    });
    expect(result.result).toBe("42");
    const call = calls.find((c) => c.url.includes("/process/code-run"));
    expect(JSON.parse(call?.body ?? "{}")).toMatchObject({
      code: "print(42)",
      language: "python",
    });

    const history = await t.query(api.executions.list, {
      sandboxId: "sbx-1",
    });
    expect(history[0].kind).toBe("code");
  });

  test("run rejects non-positive timeoutSeconds", async () => {
    const t = initConvexTest();
    stubFetch([]);
    await expect(
      t.action(api.process.run, {
        config,
        sandboxId: "sbx-1",
        command: "true",
        timeoutSeconds: -5,
      }),
    ).rejects.toThrow(/positive number/);
  });

  test("run auto-starts a stopped sandbox before executing", async () => {
    const t = initConvexTest();
    let state = "stopped";
    const { calls } = stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-1",
        response: () => json({ ...startedSandbox, state }),
      },
      {
        method: "POST",
        match: "/api/sandbox/sbx-1/start",
        response: () => {
          state = "started";
          return json({});
        },
      },
      {
        method: "POST",
        match: "/process/execute",
        response: () => json({ exitCode: 0, result: "ok" }),
      },
    ]);

    const result = await t.action(api.process.run, {
      config,
      sandboxId: "sbx-1",
      command: "true",
    });
    expect(result.exitCode).toBe(0);
    expect(calls.some((c) => c.url.endsWith("/sandbox/sbx-1/start"))).toBe(true);
  });
});


const sessionRoutes = (commandDone: () => boolean, exitCode = 0) => [
  {
    method: "GET",
    match: "/api/sandbox/sbx-1",
    response: () => json(startedSandbox),
  },
  {
    method: "POST",
    match: "/process/session/convex-exec-",
    response: () => json({ cmdId: "cmd-1" }),
  },
  {
    method: "POST",
    match: "/process/session",
    response: () => json({}),
  },
  {
    // The toolbox serves logs as text/plain.
    method: "GET",
    match: "/command/cmd-1/logs",
    response: () => new Response("partial output\n"),
  },
  {
    method: "GET",
    match: "/command/cmd-1",
    response: () =>
      json(
        commandDone()
          ? { id: "cmd-1", command: "sleep 5", exitCode }
          : { id: "cmd-1", command: "sleep 5" },
      ),
  },
  {
    method: "DELETE",
    match: "/process/session/convex-exec-",
    response: () => new Response("", { status: 200 }),
  },
];


type Test = ReturnType<typeof initConvexTest>;

/** The args each scheduled poll was given (stored as `[args]`). */
const scheduledPolls = (t: Test) =>
  t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).map(
      (job) => job.args[0],
    ),
  );

describe("background QoL (cancel, backoff, purge, delete-404)", () => {
  beforeEach(() => {
    vi.stubEnv("DAYTONA_API_KEY", config.apiKey);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("delete treats an already-gone sandbox (404) as destroyed", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-gone",
      state: "started",
    });
    stubFetch([
      {
        method: "DELETE",
        match: "/api/sandbox/sbx-gone",
        response: () => new Response("not found", { status: 404 }),
      },
    ]);
    await t.action(api.sandboxes.remove, { config, sandboxId: "sbx-gone" });
    const sandbox = await t.query(api.sandboxes.get, { sandboxId: "sbx-gone" });
    expect(sandbox?.state).toBe("destroyed");
  });

  test("list filters by state", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-a",
      state: "started",
    });
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-b",
      state: "destroyed",
    });
    const started = await t.query(api.sandboxes.list, { state: "started" });
    expect(started.map((s) => s.sandboxId)).toEqual(["sbx-a"]);
    const page = await t.query(api.sandboxes.listPaginated, {
      state: "destroyed",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(page.page.map((s) => s.sandboxId)).toEqual(["sbx-b"]);
  });

  test("purge deletes only old terminal rows", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-old",
      state: "destroyed",
    });
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId: "sbx-live",
      state: "started",
    });
    // olderThanMs: 0 => cutoff is "now", everything terminal qualifies.
    const result = await t.mutation(api.sandboxes.purge, { olderThanMs: 0 });
    expect(result.deleted).toBe(1);
    expect(await t.query(api.sandboxes.get, { sandboxId: "sbx-old" })).toBeNull();
    expect(
      (await t.query(api.sandboxes.get, { sandboxId: "sbx-live" }))?.state,
    ).toBe("started");

    const executionId = await t.mutation(internal.executions.startExecution, {
      sandboxId: "sbx-live",
      kind: "command",
      input: "true",
    });
    // Running rows are never purged.
    const kept = await t.mutation(api.executions.purge, { olderThanMs: 0 });
    expect(kept.deleted).toBe(0);
    await t.mutation(internal.executions.finishExecution, {
      executionId,
      status: "completed",
      exitCode: 0,
    });
    const purged = await t.mutation(api.executions.purge, { olderThanMs: 0 });
    expect(purged.deleted).toBe(1);
  });

  test("runBackground clamps poll options and rejects nonsense", async () => {
    const t = initConvexTest();
    stubFetch(sessionRoutes(() => false));
    await expect(
      t.action(api.process.runBackground, {
        apiUrl: config.apiUrl,
        sandboxId: "sbx-1",
        command: "true",
        minPollMs: -5,
      }),
    ).rejects.toThrow(/positive numbers/);

    await t.action(api.process.runBackground, {
      apiUrl: config.apiUrl,
      sandboxId: "sbx-1",
      command: "true",
      minPollMs: 1, // below floor -> clamped to 250
      maxPollMs: 999_999, // above ceiling -> clamped to 120000
    });
    const [pollArgs] = await scheduledPolls(t);
    expect(pollArgs.delayMs).toBe(250);
    expect(pollArgs.maxDelayMs).toBe(120_000);
  });

  test("finishExecution only transitions from running (terminal states are final)", async () => {
    const t = initConvexTest();
    const executionId = await t.mutation(internal.executions.startExecution, {
      sandboxId: "sbx-1",
      kind: "command",
      input: "sleep 600",
    });
    expect(
      await t.mutation(internal.executions.finishExecution, {
        executionId,
        status: "cancelled",
      }),
    ).toBe(true);
    // A poll that read "running" before the cancel lands its finish late:
    // it must lose, leaving "cancelled" intact.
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
  });

  test("cancelExecution keeps the row running when the kill fails", async () => {
    const t = initConvexTest();
    stubFetch(sessionRoutes(() => false));
    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: config.apiUrl,
      sandboxId: "sbx-1",
      command: "sleep 600",
    });
    // Daytona fails the session delete with a transient 500.
    stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-1",
        response: () => json(startedSandbox),
      },
      {
        method: "DELETE",
        match: "/process/session/",
        response: () => new Response("boom", { status: 500 }),
      },
    ]);
    await expect(
      t.action(api.process.cancelExecution, {
        executionId,
        apiUrl: config.apiUrl,
      }),
    ).rejects.toThrow(/500/);
    expect(
      (await t.query(api.executions.get, { executionId }))?.status,
    ).toBe("running");
  });

  test("purge makes progress past a prefix of non-victims", async () => {
    const t = initConvexTest();
    // 205 running rows first (never purgeable), then one finished row.
    for (let i = 0; i < 205; i++) {
      await t.mutation(internal.executions.startExecution, {
        sandboxId: "sbx-1",
        kind: "command",
        input: `running-${i}`,
      });
    }
    const finishedId = await t.mutation(internal.executions.startExecution, {
      sandboxId: "sbx-1",
      kind: "command",
      input: "done",
    });
    await t.mutation(internal.executions.finishExecution, {
      executionId: finishedId,
      status: "completed",
      exitCode: 0,
    });
    const result = await t.mutation(api.executions.purge, { olderThanMs: 0 });
    expect(result).toEqual({ deleted: 1, hasMore: false });
    await expect(
      t.mutation(api.executions.purge, { olderThanMs: -1 }),
    ).rejects.toThrow(/non-negative/);
  });

  test("onComplete is stored on the row; a failing handler never corrupts terminal state", async () => {
    const t = initConvexTest();
    let done = false;
    stubFetch(sessionRoutes(() => done));

    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: config.apiUrl,
      sandboxId: "sbx-1",
      command: "sleep 5",
      // A handle string the test runtime can't resolve — invoking it throws,
      // which must be swallowed (logged), leaving the row terminal.
      onComplete: "function://bogus-handle-for-test",
      onCompleteContext: { appId: "app-1" },
    });

    let execution = await t.query(api.executions.get, { executionId });
    expect(execution?.onComplete).toBe("function://bogus-handle-for-test");
    expect(execution?.onCompleteContext).toEqual({ appId: "app-1" });

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      done = true;
      const [pollArgs] = await scheduledPolls(t);
      await t.action(internal.process.pollExecution, pollArgs);
      execution = await t.query(api.executions.get, { executionId });
      expect(execution?.status).toBe("completed");
      expect(execution?.exitCode).toBe(0);
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringMatching(/onComplete handler failed/),
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  test("cancelExecution stops the command, marks cancelled, loses race to finish", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(sessionRoutes(() => false));

    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: config.apiUrl,
      sandboxId: "sbx-1",
      command: "sleep 600",
    });
    await t.action(api.process.cancelExecution, {
      executionId,
      apiUrl: config.apiUrl,
    });
    const execution = await t.query(api.executions.get, { executionId });
    expect(execution?.status).toBe("cancelled");
    expect(execution?.finishedAt).toBeDefined();
    expect(
      calls.filter(
        (c) => c.method === "DELETE" && c.url.includes("/process/session/"),
      ).length,
    ).toBeGreaterThan(0);

    // Already terminal -> atomic claim refuses.
    await expect(
      t.action(api.process.cancelExecution, {
        executionId,
        apiUrl: config.apiUrl,
      }),
    ).rejects.toThrow(/not running/);

    // A late poll sees the terminal row and does nothing.
    await t.action(internal.process.pollExecution, {
      executionId,
      apiUrl: config.apiUrl,
      delayMs: 1000,
      failures: 0,
    });
    expect(
      (await t.query(api.executions.get, { executionId }))?.status,
    ).toBe("cancelled");
  });
});

describe("background execution", () => {
  // runBackground reads the key from the component's env (passed down by the
  // app in convex.config.ts). convex-test runs everything in this process, so
  // the component sees process.env directly.
  beforeEach(() => {
    vi.stubEnv("DAYTONA_API_KEY", config.apiKey);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });



  /** A running background execution as 1.1.0 left it, mid-poll. */
  const legacyExecution = (t: Test) =>
    t.run(
      async (ctx) =>
        await ctx.db.insert("executions", {
          sandboxId: "sbx-1",
          kind: "command",
          input: "sleep 5",
          status: "running",
          sessionId: "convex-exec-legacy",
          commandId: "cmd-1",
          startedAt: Date.now(),
        }),
    );

  test("runBackground starts a session command and returns immediately", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(sessionRoutes(() => false));

    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: config.apiUrl,
      sandboxId: "sbx-1",
      command: "sleep 5 && echo done",
      cwd: "/home/daytona",
    });

    const execution = await t.query(api.executions.get, { executionId });
    expect(execution?.status).toBe("running");
    expect(execution?.sessionId).toContain("convex-exec-");
    expect(execution?.commandId).toBe("cmd-1");

    // The key comes from the component's env, the URL from the caller.
    expect(calls[0].url).toBe("https://daytona.test/api/sandbox/sbx-1");
    expect(calls[0].headers.Authorization).toBe(`Bearer ${config.apiKey}`);

    const exec = calls.find((c) => c.url.includes("/exec"));
    const body = JSON.parse(exec?.body ?? "{}");
    expect(body.runAsync).toBe(true);
    // cwd is composed into the command — sessions have no cwd param.
    expect(body.command).toBe("cd '/home/daytona' && sleep 5 && echo done");
  });

  test("pollExecution patches logs while running, finishes on exit", async () => {
    const t = initConvexTest();
    let done = false;
    stubFetch(sessionRoutes(() => done));

    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: config.apiUrl,
      sandboxId: "sbx-1",
      command: "sleep 5",
    });

    await t.action(internal.process.pollExecution, {
      executionId,
      delayMs: 1000,
      failures: 0,
    });
    let execution = await t.query(api.executions.get, { executionId });
    expect(execution?.status).toBe("running");
    expect(execution?.result).toBe("partial output\n");

    done = true;
    await t.action(internal.process.pollExecution, {
      executionId,
      delayMs: 1000,
      failures: 0,
    });
    execution = await t.query(api.executions.get, { executionId });
    expect(execution?.status).toBe("completed");
    expect(execution?.exitCode).toBe(0);
    expect(execution?.finishedAt).toBeDefined();
  });

  test("runBackground rejects shell-unsafe env var names", async () => {
    const t = initConvexTest();
    stubFetch(sessionRoutes(() => false));
    await expect(
      t.action(api.process.runBackground, {
        apiUrl: config.apiUrl,
        sandboxId: "sbx-1",
        command: "true",
        envs: { "X=1; touch /tmp/pwn; #": "oops" },
      }),
    ).rejects.toThrow(/Invalid environment variable name/);
  });

  test("pollExecution marks failed on non-zero exit", async () => {
    const t = initConvexTest();
    stubFetch(sessionRoutes(() => true, 2));

    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: config.apiUrl,
      sandboxId: "sbx-1",
      command: "false",
    });
    await t.action(internal.process.pollExecution, {
      executionId,
      delayMs: 1000,
      failures: 0,
    });
    const execution = await t.query(api.executions.get, { executionId });
    expect(execution?.status).toBe("failed");
    expect(execution?.exitCode).toBe(2);
  });

  test("scheduled polls never carry the API key", async () => {
    const t = initConvexTest();
    stubFetch(sessionRoutes(() => false));

    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: config.apiUrl,
      sandboxId: "sbx-1",
      command: "sleep 5",
    });
    // Still running: reschedules with backoff.
    await t.action(internal.process.pollExecution, {
      executionId,
      delayMs: 1000,
      failures: 0,
    });
    // Daytona unreachable: reschedules on the failure path.
    stubFetch([]);
    await t.action(internal.process.pollExecution, {
      executionId,
      delayMs: 1000,
      failures: 0,
    });

    const polls = await scheduledPolls(t);
    expect(polls).toHaveLength(3);
    expect(JSON.stringify(polls)).not.toContain(config.apiKey);
    // Only the URL, which isn't a secret, rides along.
    expect(polls[0]).toEqual({
      executionId,
      apiUrl: config.apiUrl,
      delayMs: 1000,
      maxDelayMs: 10_000,
      failures: 0,
    });
  });

  test("runBackground needs the key passed down to the component", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(sessionRoutes(() => false));
    vi.stubEnv("DAYTONA_API_KEY", undefined);

    await expect(
      t.action(api.process.runBackground, {
        apiUrl: config.apiUrl,
        sandboxId: "sbx-1",
        command: "sleep 5",
      }),
    ).rejects.toThrow(/DAYTONA_API_KEY: app\.env\.DAYTONA_API_KEY/);
    // Checked before anything is recorded or started.
    expect(await t.query(api.executions.list, { sandboxId: "sbx-1" })).toEqual(
      [],
    );
    expect(calls).toEqual([]);
  });

  test("polls pick up a rotated key", async () => {
    const t = initConvexTest();
    let done = false;
    const { calls } = stubFetch(sessionRoutes(() => done));
    const { executionId } = await t.action(api.process.runBackground, {
      apiUrl: config.apiUrl,
      sandboxId: "sbx-1",
      command: "sleep 5",
    });

    // `npx convex env set DAYTONA_API_KEY ...` while the command runs, then
    // the poll runBackground scheduled fires with its stored args.
    vi.stubEnv("DAYTONA_API_KEY", "rotated-key");
    const [pollArgs] = await scheduledPolls(t);
    const before = calls.length;
    done = true;
    await t.action(internal.process.pollExecution, pollArgs);

    expect((await t.query(api.executions.get, { executionId }))?.status).toBe(
      "completed",
    );
    // Status, logs and the session cleanup all used the new key.
    const pollCalls = calls.slice(before);
    expect(pollCalls.map((c) => c.method)).toContain("DELETE");
    expect(new Set(pollCalls.map((c) => c.headers.Authorization))).toEqual(
      new Set(["Bearer rotated-key"]),
    );
  });

  test("polls scheduled by 1.1.0 keep going without passing the key on", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(sessionRoutes(() => false));
    const executionId = await legacyExecution(t);

    // 1.1.0 scheduled its polls with the config in their args.
    await t.action(internal.process.pollExecution, {
      config: { ...config, apiKey: "old-key" },
      executionId,
      delayMs: 1000,
      failures: 0,
    });

    expect((await t.query(api.executions.get, { executionId }))?.result).toBe(
      "partial output\n",
    );
    // It polls with the key passed down to the component, not the old one...
    expect(new Set(calls.map((c) => c.headers.Authorization))).toEqual(
      new Set([`Bearer ${config.apiKey}`]),
    );
    // ...and the next poll doesn't carry either.
    const polls = await scheduledPolls(t);
    expect(polls).toHaveLength(1);
    expect(JSON.stringify(polls)).not.toMatch(/old-key|test-key/);
  });

  test("with no key to use, polls wait instead of failing the execution", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(sessionRoutes(() => false));
    // Restored in finally — a failed assertion must not leave the spy
    // swallowing error logs for the rest of the file.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { executionId } = await t.action(api.process.runBackground, {
        apiUrl: config.apiUrl,
        sandboxId: "sbx-1",
        command: "sleep 5",
      });

      // The key stops being passed down while the command runs.
      vi.stubEnv("DAYTONA_API_KEY", undefined);
      const [pollArgs] = await scheduledPolls(t);
      const before = calls.length;
      await t.action(internal.process.pollExecution, pollArgs);

      // The command may still be running, so the row says so, and the poller
      // logs why and checks again later rather than giving up.
      expect((await t.query(api.executions.get, { executionId }))?.status).toBe(
        "running",
      );
      expect(calls.length).toBe(before);
      expect(error).toHaveBeenCalledWith(
        expect.stringMatching(/passed down to the component/),
      );
      const polls = await scheduledPolls(t);
      expect(polls).toHaveLength(2);
      expect(polls[1]).toEqual(pollArgs);
    } finally {
      error.mockRestore();
    }
  });

  test("a 1.1.0 poll with no key passed down uses its own key once, without passing it on", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch(sessionRoutes(() => false));
    const executionId = await legacyExecution(t);
    vi.stubEnv("DAYTONA_API_KEY", undefined);

    await t.action(internal.process.pollExecution, {
      config: { ...config, apiKey: "old-key" },
      executionId,
      delayMs: 1000,
      failures: 0,
    });

    expect((await t.query(api.executions.get, { executionId }))?.result).toBe(
      "partial output\n",
    );
    expect(new Set(calls.map((c) => c.headers.Authorization))).toEqual(
      new Set(["Bearer old-key"]),
    );
    const polls = await scheduledPolls(t);
    expect(polls).toEqual([
      { executionId, apiUrl: config.apiUrl, delayMs: 2000, failures: 0 },
    ]);
  });
});

describe("binary file actions", () => {
  // Every byte value 0..255: bytes >= 0x80 are invalid standalone UTF-8, so
  // any accidental text decoding/encoding in the path would mangle them.
  const allBytes = () => Uint8Array.from({ length: 256 }, (_, i) => i);

  test("writeFileBytes uploads the exact bytes", async () => {
    const t = initConvexTest();
    let uploaded: Uint8Array | undefined;
    let uploadUrl: string | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/sandbox/sbx-1")) {
          return new Response(JSON.stringify(startedSandbox));
        }
        if (url.includes("/files/upload-v2")) {
          uploadUrl = url;
          const file = (init?.body as FormData).get("file") as Blob;
          uploaded = new Uint8Array(await file.arrayBuffer());
          return new Response("{}");
        }
        return new Response("no stub", { status: 500 });
      }),
    );

    await t.action(api.files.writeFileBytes, {
      config,
      sandboxId: "sbx-1",
      path: "/home/daytona/blob.bin",
      content: allBytes().buffer,
    });
    expect(uploaded).toEqual(allBytes());
    // Targets the requested sandbox and path, not just any upload.
    expect(uploadUrl).toBe(
      "https://proxy.daytona.test/toolbox/sbx-1/files/upload-v2?path=%2Fhome%2Fdaytona%2Fblob.bin",
    );
  });

  test("readFileBytes returns the exact bytes", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-1",
        response: () => json(startedSandbox),
      },
      {
        method: "GET",
        match: "/files/download",
        response: () => new Response(allBytes()),
      },
    ]);

    const bytes = await t.action(api.files.readFileBytes, {
      config,
      sandboxId: "sbx-1",
      path: "/home/daytona/blob.bin",
    });
    expect(new Uint8Array(bytes)).toEqual(allBytes());
    const download = calls.find((c) => c.url.includes("/files/download"));
    expect(download?.url).toBe(
      "https://proxy.daytona.test/toolbox/sbx-1/files/download?path=%2Fhome%2Fdaytona%2Fblob.bin",
    );
  });
});

describe("file actions", () => {
  test("readFile and writeFile round-trip through the toolbox", async () => {
    const t = initConvexTest();
    const { calls } = stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-1",
        response: () => json(startedSandbox),
      },
      {
        method: "POST",
        match: "/files/upload-v2",
        response: () => new Response("", { status: 200 }),
      },
      {
        method: "GET",
        match: "/files/download",
        response: () => new Response("file-content"),
      },
    ]);

    await t.action(api.files.writeFile, {
      config,
      sandboxId: "sbx-1",
      path: "/home/daytona/hello.txt",
      content: "file-content",
    });
    const content = await t.action(api.files.readFile, {
      config,
      sandboxId: "sbx-1",
      path: "/home/daytona/hello.txt",
    });
    expect(content).toBe("file-content");

    const upload = calls.find((c) => c.url.includes("/files/upload-v2"));
    expect(upload?.url).toContain("path=%2Fhome%2Fdaytona%2Fhello.txt");
  });

  test("listFiles maps toolbox file info", async () => {
    const t = initConvexTest();
    stubFetch([
      {
        method: "GET",
        match: "/api/sandbox/sbx-1",
        response: () => json(startedSandbox),
      },
      {
        method: "GET",
        match: "/files?",
        response: () =>
          json([
            { name: "src", isDir: true, extra: "dropped" },
            { name: "main.py", isDir: false, size: 12 },
          ]),
      },
    ]);

    const files = await t.action(api.files.listFiles, {
      config,
      sandboxId: "sbx-1",
      path: "/home/daytona",
    });
    expect(files).toEqual([
      { name: "src", isDir: true, size: undefined, modTime: undefined },
      { name: "main.py", isDir: false, size: 12, modTime: undefined },
    ]);
  });
});
