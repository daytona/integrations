/// <reference types="vite/client" />

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import { initConvexTest } from "./setup.test.js";

const SBX = "sbx_8YYSER3qphcP9YwEeCbHa4-us-east-iad-2";
const TOOLBOX = "https://proxy.daytona.test/toolbox";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const runningSandbox = {
  id: SBX,
  name: "example",
  status: "running",
  region_id: "us-east-iad-2",
  persistent: true,
  image: { id: "img_base", name: "daytona-base" },
  toolbox_proxy_url: TOOLBOX,
};

function stubDaytonaApi() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && url.startsWith(`${TOOLBOX}/${SBX}/processes`)) {
        return json({
          id: "p_1",
          state: "terminal",
          exitCode: 0,
          reason: "exited",
          logs: { frames: [{ channel: "stdout", data: "hi\n", cursor: "c1" }], nextCursor: "c1", eof: true },
        }, 201);
      }
      if (method === "POST" && url === "https://daytona.test/sandboxes") {
        return json({ id: SBX, name: "example", status: "pending", toolbox_proxy_url: TOOLBOX }, 202);
      }
      if (method === "GET" && url.startsWith(`https://daytona.test/sandboxes/${SBX}`)) {
        return json(runningSandbox);
      }
      return new Response(`no stub for ${method} ${url}`, { status: 500 });
    }),
  );
}

beforeEach(() => {
  process.env.DAYTONA_API_KEY = "test-key";
  process.env.DAYTONA_API_URL = "https://daytona.test";
  stubDaytonaApi();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.DAYTONA_API_KEY;
  delete process.env.DAYTONA_API_URL;
});

describe("example app (full consumer path: app → client → component)", () => {
  test("createSandbox, runCommand, and reactive queries", async () => {
    const t = initConvexTest();

    const created = await t.action(api.example.createSandbox, {});
    expect(created).toEqual({ sandboxId: SBX, state: "started" });

    const execution = await t.action(api.example.runCommand, {
      sandboxId: SBX,
      command: "echo hi",
    });
    expect(execution.exitCode).toBe(0);
    expect(execution.result).toBe("hi\n");

    const sandboxes = await t.query(api.example.sandboxes, {});
    expect(sandboxes).toHaveLength(1);
    expect(sandboxes[0].state).toBe("started");

    const executions = await t.query(api.example.executions, {
      sandboxId: SBX,
    });
    expect(executions).toHaveLength(1);
    expect(executions[0].status).toBe("completed");
  });
});

describe("onComplete callbacks (app mutation invoked by the component)", () => {
  let commandDone = false;

  function stubSessionApi() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.startsWith(`https://daytona.test/sandboxes/${SBX}`)) {
          return json(runningSandbox);
        }
        if (method === "POST" && url === `${TOOLBOX}/${SBX}/processes`) {
          return json({ id: "p_bg", state: "running" }, 201);
        }
        if (method === "GET" && url.includes("/processes/p_bg/wait")) {
          return json(commandDone ? { exitCode: 0, reason: "exited" } : { reason: "timed_out" });
        }
        if (method === "GET" && url.includes("/processes/p_bg/logs")) {
          return json({
            frames: [{ channel: "stdout", data: "build ok\n", cursor: "l1" }],
            nextCursor: "l1",
            eof: commandDone,
          });
        }
        if (method === "DELETE" && url.endsWith("/processes/p_bg")) {
          return new Response(null, { status: 204 });
        }
        return new Response(`no stub for ${method} ${url}`, { status: 500 });
      }),
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    commandDone = false;
    stubSessionApi();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("fires with the outcome and context when the command completes", async () => {
    const t = initConvexTest();
    const { executionId } = await t.action(api.example.runBackgroundCommand, {
      sandboxId: SBX,
      command: "cargo build",
      withCallback: true,
    });

    commandDone = true;
    // Runs the component's scheduled poller to completion, which invokes the
    // app's backgroundFinished mutation through the stored function handle.
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const notifications = await t.query(api.example.notifications, {});
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      executionId,
      status: "completed",
      exitCode: 0,
      context: { source: "example" },
    });
  });

  test("fires exactly once with status cancelled on cancellation", async () => {
    const t = initConvexTest();
    const { executionId } = await t.action(api.example.runBackgroundCommand, {
      sandboxId: SBX,
      command: "sleep 600",
      withCallback: true,
    });

    await t.action(api.example.cancelBackgroundCommand, { executionId });
    // The poll that was already scheduled must see the terminal row and
    // neither overwrite it nor notify a second time.
    commandDone = true;
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const notifications = await t.query(api.example.notifications, {});
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      executionId,
      status: "cancelled",
      context: { source: "example" },
    });
    expect(notifications[0].exitCode).toBeUndefined();
  });
});
