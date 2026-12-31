import { createRequire } from "node:module";

import { Daytona } from "@daytona/sdk";
import {
  BadRequestError,
  ClientTimeoutError,
  ConflictError,
  InternalServerError,
  LimitExceededError,
  QueueTimeoutError,
  RateLimitError,
  SandboxCreateConnectionError,
  SandboxCreateRequestTimeoutError,
  SandboxTerminalStateError,
  type Sandbox,
} from "@daytona/sdk/v2";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CREATE_ATTEMPTS,
  SandboxCreateTimeoutError,
  IDLE_SECONDS,
  LABELS,
  LIFETIME_SECONDS,
  SandboxLease,
  createOptions,
  ensureRunning,
} from "../src/sandbox.js";
import { fakeDaytona, mockSandbox } from "./helpers.js";

const DEFAULT_LIFECYCLE = {
  timeoutSeconds: LIFETIME_SECONDS,
  onTimeout: "delete",
  idleExpirySeconds: IDLE_SECONDS,
  onIdleTimeout: "delete",
} as const;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The idempotency keys the creates were sent with, in order. */
const keysOf = (create: ReturnType<typeof fakeDaytona>["create"]): readonly (string | undefined)[] =>
  create.mock.calls.map((call) => call[1]?.idempotencyKey);

describe("create options", () => {
  it("keeps caller-owned create params immutable while applying label and lifecycle precedence", () => {
    // Given: caller values that conflict with the package's label and part of its lifecycle.
    const params = {
      image: "my-image",
      labels: { "created-by": "caller", purpose: "demo" },
      env: { OTHER: "caller" },
      lifecyclePolicy: { idleExpirySeconds: 60 },
      region: "us",
    };
    const before = structuredClone(params);

    // When: package defaults are applied.
    const { image, options } = createOptions(params, "delete");

    // Then: the image is split off, labels are package-wins, the lifecycle is merged key by key,
    // and the input is unchanged.
    expect(image).toBe("my-image");
    expect(options).toEqual({
      labels: { "created-by": LABELS["created-by"], purpose: "demo" },
      env: { OTHER: "caller" },
      lifecyclePolicy: { ...DEFAULT_LIFECYCLE, idleExpirySeconds: 60 },
      region: "us",
    });
    expect(params).toEqual(before);
  });

  it("gives a sandbox with no create params the package label and an explicit lifecycle", () => {
    expect(createOptions(undefined, "delete")).toEqual({
      image: undefined,
      options: { labels: LABELS, lifecyclePolicy: DEFAULT_LIFECYCLE },
    });
  });

  it("asks for a persistent sandbox that stops when the driver stops it on close", () => {
    expect(createOptions(undefined, "stop").options).toEqual({
      persistent: true,
      labels: LABELS,
      lifecyclePolicy: { ...DEFAULT_LIFECYCLE, onTimeout: "stop", onIdleTimeout: "stop" },
    });
  });

  it("refuses a sandbox that cannot be stopped when it should stop on close", () => {
    expect(() => createOptions({ persistent: false }, "stop")).toThrow("onClose 'stop' needs a persistent sandbox");
  });

  it.each([
    [{ blockAll: false, allowCidrs: ["10.0.0.0/8"] }],
    [{ blockAll: false, allowDomains: ["example.com"] }],
    [{ blockAll: false, allowCidrs: ["10.0.0.0/8"], allowDomains: ["example.com"] }],
  ])("refuses blockAll: false next to an allow list, %j", (networkPolicy) => {
    expect(() => createOptions({ networkPolicy }, "delete")).toThrow("networkPolicy blockAll: false cannot go with allowCidrs or allowDomains");
  });

  it("accepts blockAll: false on its own and with an empty allowCidrs, as Daytona does", () => {
    expect(createOptions({ networkPolicy: { blockAll: false } }, "delete").options.networkPolicy).toEqual({ blockAll: false });
    expect(createOptions({ networkPolicy: { blockAll: false, allowCidrs: [] } }, "delete").options.networkPolicy).toEqual({ blockAll: false, allowCidrs: [] });
    expect(createOptions({ networkPolicy: { blockAll: false, allowDomains: null } }, "delete").options.networkPolicy).toEqual({ blockAll: false, allowDomains: null });
  });

  it.each([[{ blockAll: false, allowDomains: [] }], [{ blockAll: false, allowCidrs: [], allowDomains: [] }]])("refuses blockAll: false with an empty allowDomains, as the SDK does, %j", (networkPolicy) => {
    expect(() => createOptions({ networkPolicy }, "delete")).toThrow("networkPolicy blockAll: false cannot go with allowCidrs or allowDomains");
  });

  it("refuses an invalid network policy before building an image or creating a sandbox", async () => {
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const defaultImage = vi.fn(async () => "img_default");
    await expect(SandboxLease.acquire(undefined, { daytona, createParams: { networkPolicy: { blockAll: false, allowDomains: ["example.com"] } }, defaultImage })).rejects.toThrow("blockAll: false");
    expect(defaultImage).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a CIDR allow list that would leave egress open, before anything is created", () => {
    expect(() => createOptions({ networkPolicy: { allowCidrs: ["10.0.0.0/8"] } }, "delete")).toThrow("allowCidrs restricts egress only with blockAll set to true or with allowDomains");
    expect(() => createOptions({ networkPolicy: { allowCidrs: ["10.0.0.0/8"], allowDomains: null } }, "delete")).toThrow("allowCidrs restricts egress");
    expect(createOptions({ networkPolicy: { blockAll: true, allowCidrs: ["10.0.0.0/8"] } }, "delete").options.networkPolicy).toEqual({ blockAll: true, allowCidrs: ["10.0.0.0/8"] });
    expect(createOptions({ networkPolicy: { allowCidrs: ["10.0.0.0/8"], allowDomains: ["example.com"] } }, "delete").options.networkPolicy).toBeDefined();
    expect(createOptions({ networkPolicy: { allowCidrs: [] } }, "delete").options.networkPolicy).toEqual({ allowCidrs: [] });
  });

  it("refuses waitSeconds, which createTimeout sets", () => {
    expect(() => createOptions({ waitSeconds: 5 } as never, "delete")).toThrow("use createTimeout instead");
  });
});

describe("sandbox lease", () => {
  it("creates and deletes an owned sandbox exactly once", async () => {
    // Given: a client returning a sandbox.
    const mock = mockSandbox();
    const { daytona } = fakeDaytona(mock.sandbox);

    // When: an owned lease is acquired and released twice.
    const lease = await SandboxLease.acquire(undefined, { daytona });
    await lease.release();
    await lease.release();

    // Then: the owned sandbox is deleted once and never stopped.
    expect(lease.owned).toBe(true);
    expect(mock.raw.delete).toHaveBeenCalledOnce();
    expect(mock.raw.stop).not.toHaveBeenCalled();
  });

  it("passes the image, the options and the timeout through a real Daytona client", async () => {
    // Given: a Daytona client whose v2 create is observed.
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);

    // When: an owned lease is acquired with an image and a non-default timeout.
    await SandboxLease.acquire(undefined, { daytona, createParams: { image: "img_123", env: { A: "1" } }, createTimeout: 45 });

    // Then: the image and the package defaults reach create, with the timeout as the wait budget.
    expect(create).toHaveBeenCalledWith("img_123", { env: { A: "1" }, labels: LABELS, lifecyclePolicy: DEFAULT_LIFECYCLE, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/u), waitSeconds: 45 });
  });

  it("creates through a Daytona client from the SDK's CommonJS build", async () => {
    // Given: a client from `require("@daytona/sdk")`, a different class from the ESM build this package imports.
    const { Daytona: CommonJsDaytona } = createRequire(import.meta.url)("@daytona/sdk") as typeof import("@daytona/sdk");
    expect(CommonJsDaytona).not.toBe(Daytona);
    const mock = mockSandbox();
    const daytona = new CommonJsDaytona({ apiKey: "dtn_test" });
    const create = vi.fn(async () => mock.sandbox);
    daytona.v2.create = create as unknown as Daytona["v2"]["create"];

    // When: an owned lease is acquired with that client.
    await SandboxLease.acquire(undefined, { daytona, createTimeout: 45 });

    // Then: the sandbox is created through its v2 namespace.
    expect(create).toHaveBeenCalledWith(undefined, { labels: LABELS, lifecyclePolicy: DEFAULT_LIFECYCLE, idempotencyKey: expect.any(String), waitSeconds: 45 });
  });

  it("asks for the default image, with the region, only when the caller names none", async () => {
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const defaultImage = vi.fn(async () => "img_default");

    await SandboxLease.acquire(undefined, { daytona, createParams: { region: "eu" }, defaultImage });
    await SandboxLease.acquire(undefined, { daytona, createParams: { image: "mine" }, defaultImage });

    expect(defaultImage.mock.calls).toEqual([[daytona, "eu"]]);
    expect(create.mock.calls.map((call) => call[0])).toEqual(["img_default", "mine"]);
  });

  it("sends the caller's idempotency key, and a fresh one per create otherwise", async () => {
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);

    await SandboxLease.acquire(undefined, { daytona, createParams: { idempotencyKey: "mine" } });
    await SandboxLease.acquire(undefined, { daytona });
    await SandboxLease.acquire(undefined, { daytona });

    const [mine, first, second] = keysOf(create);
    expect(mine).toBe("mine");
    expect(first).toMatch(/^[0-9a-f-]{36}$/u);
    expect(second).not.toBe(first);
  });

  it.each([
    ["a request timeout", (key: string) => new SandboxCreateRequestTimeoutError(key)],
    ["a broken connection", (key: string) => new SandboxCreateConnectionError(key, "socket hang up")],
  ])("sends a create lost to %s again with the same key", async (_name, lost) => {
    vi.useFakeTimers();
    const mock = mockSandbox();
    const { daytona, create } = fakeDaytona(mock.sandbox);
    create.mockImplementationOnce(async (_image, options) => { throw lost(options?.idempotencyKey ?? ""); });
    const remove = vi.fn(async () => undefined);
    daytona.v2.delete = remove as unknown as Daytona["v2"]["delete"];

    const lease = SandboxLease.acquire(undefined, { daytona });
    await vi.runAllTimersAsync();

    expect((await lease).sandbox).toBe(mock.sandbox);
    const [first, second] = keysOf(create);
    expect(create).toHaveBeenCalledTimes(2);
    expect(second).toBe(first);
    expect(remove).not.toHaveBeenCalled();
  });

  it("replays a lost create with the caller's key and identical options, and leaves the caller's params alone", async () => {
    vi.useFakeTimers();
    const mock = mockSandbox();
    const { daytona, create } = fakeDaytona(mock.sandbox);
    create.mockImplementationOnce(async (_image, options) => { throw new SandboxCreateRequestTimeoutError(options?.idempotencyKey ?? ""); });
    const createParams = { image: "img_1", idempotencyKey: "mine", labels: { team: "a" }, env: { A: "1" }, lifecyclePolicy: { idleExpirySeconds: 60 } };
    const before = structuredClone(createParams);

    const lease = SandboxLease.acquire(undefined, { daytona, createParams, createTimeout: 120 });
    await vi.runAllTimersAsync();
    await lease;

    // The first create really was lost and sent again.
    expect(create).toHaveBeenCalledTimes(2);
    const [first, second] = create.mock.calls;
    expect(first?.[0]).toBe("img_1");
    expect(second?.[0]).toBe("img_1");
    const { waitSeconds: firstWait, ...firstOptions } = first?.[1] ?? {};
    const { waitSeconds: secondWait, ...secondOptions } = second?.[1] ?? {};
    expect(secondOptions).toEqual(firstOptions);
    expect(firstOptions.idempotencyKey).toBe("mine");
    // One deadline: the replay gets the time that is left, not the whole budget again.
    expect(firstWait).toBe(120);
    expect(secondWait).toBe(119);
    expect(createParams).toEqual(before);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, "30" as unknown as number])("refuses the createTimeout %s before anything is created", async (createTimeout) => {
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const defaultImage = vi.fn(async () => "img_default");
    await expect(SandboxLease.acquire(undefined, { daytona, createTimeout, defaultImage })).rejects.toThrow("createTimeout must be a finite number of seconds greater than 0");
    expect(defaultImage).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("gives up on a create that has not answered by the deadline, and deletes the sandbox it answers with later", async () => {
    vi.useFakeTimers();
    const mock = mockSandbox();
    const { daytona, create } = fakeDaytona(mock.sandbox);
    let answer: (sandbox: Sandbox) => void = () => undefined;
    create.mockImplementationOnce(() => new Promise<Sandbox>((resolve) => { answer = resolve; }));
    const remove = vi.fn(async () => undefined);
    daytona.v2.delete = remove as unknown as Daytona["v2"]["delete"];

    const lease = SandboxLease.acquire(undefined, { daytona, createTimeout: 30 });
    const outcome = expect(lease).rejects.toThrow(new SandboxCreateTimeoutError("the sandbox was not created within 30 seconds"));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(create).toHaveBeenCalledOnce();

    // The server went on with the create: the late sandbox is deleted when it arrives.
    answer(mock.sandbox);
    await vi.runAllTimersAsync();
    expect(remove).toHaveBeenCalledWith(mock.sandbox.id);
  });

  it("deletes the sandbox a create given up on reports as failed, when it reports it", async () => {
    vi.useFakeTimers();
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    let fail: (error: unknown) => void = () => undefined;
    create.mockImplementationOnce(() => new Promise<Sandbox>((_resolve, reject) => { fail = reject; }));
    const remove = vi.fn(async () => undefined);
    daytona.v2.delete = remove as unknown as Daytona["v2"]["delete"];

    const lease = SandboxLease.acquire(undefined, { daytona, createTimeout: 10 });
    const outcome = expect(lease).rejects.toBeInstanceOf(SandboxCreateTimeoutError);
    await vi.advanceTimersByTimeAsync(10_000);
    await outcome;

    fail(new SandboxTerminalStateError("sbx_late", "error", { operation: "create" }));
    await vi.runAllTimersAsync();
    expect(remove).toHaveBeenCalledWith("sbx_late");
    expect(create).toHaveBeenCalledOnce();
  });

  it("closes its own client only after the late sandbox is deleted", async () => {
    vi.useFakeTimers();
    vi.stubEnv("DAYTONA_API_KEY", "dtn_test");
    const mock = mockSandbox();
    let answer: (sandbox: Sandbox) => void = () => undefined;
    const order: string[] = [];
    const v2 = {
      create: vi.fn(() => new Promise<Sandbox>((resolve) => { answer = resolve; })),
      delete: vi.fn(async (id: string) => { order.push(`delete ${id}`); }),
    };
    vi.spyOn(Daytona.prototype, "v2", "get").mockReturnValue(v2 as unknown as Daytona["v2"]);
    vi.spyOn(Daytona.prototype, "close").mockImplementation(async () => { order.push("close"); });

    const lease = SandboxLease.acquire(undefined, { createTimeout: 5 });
    const outcome = expect(lease).rejects.toBeInstanceOf(SandboxCreateTimeoutError);
    await vi.advanceTimersByTimeAsync(5_000);
    await outcome;
    expect(order).toEqual([]);

    answer(mock.sandbox);
    await vi.runAllTimersAsync();
    expect(order).toEqual([`delete ${mock.sandbox.id}`, "close"]);
  });

  it("makes no replay that the create deadline leaves no time for", async () => {
    vi.useFakeTimers();
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const lost = new SandboxCreateConnectionError("key", "socket hang up");
    create.mockImplementation(async () => {
      // the lost create itself takes up most of the budget
      vi.advanceTimersByTime(4_500);
      throw lost;
    });

    const lease = SandboxLease.acquire(undefined, { daytona, createTimeout: 5 });
    const outcome = expect(lease).rejects.toBe(lost);
    await vi.runAllTimersAsync();
    await outcome;

    expect(create).toHaveBeenCalledOnce();
  });

  it("sends no replay once the pause before it has run past the deadline", async () => {
    vi.useFakeTimers();
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const lost = new SandboxCreateConnectionError("key", "socket hang up");
    create.mockImplementation(async () => {
      // 1.5 s are left, enough for the 1 s pause; then the process stalls during the pause
      // (a busy event loop), so the pause ends past the deadline.
      vi.advanceTimersByTime(3_500);
      setTimeout(() => vi.advanceTimersByTime(2_000), 500);
      throw lost;
    });

    const lease = SandboxLease.acquire(undefined, { daytona, createTimeout: 5 });
    const outcome = expect(lease).rejects.toBe(lost);
    await vi.runAllTimersAsync();
    await outcome;

    expect(create).toHaveBeenCalledOnce();
  });

  it("does not create again after a terminal failure once the deadline has passed, but still deletes the failed sandbox", async () => {
    vi.useFakeTimers();
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const failed = new SandboxTerminalStateError("sbx_failed", "error", { operation: "create" });
    create.mockImplementation(async () => {
      vi.advanceTimersByTime(6_000);
      throw failed;
    });
    const remove = vi.fn(async () => undefined);
    daytona.v2.delete = remove as unknown as Daytona["v2"]["delete"];

    await expect(SandboxLease.acquire(undefined, { daytona, createTimeout: 5 })).rejects.toBe(failed);

    expect(create).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith("sbx_failed");
  });

  it("waits for started only for the time the create left", async () => {
    vi.useFakeTimers();
    const mock = mockSandbox();
    mock.raw.state = "creating";
    const { daytona, create } = fakeDaytona(mock.sandbox);
    create.mockImplementation(async () => {
      vi.advanceTimersByTime(40_000);
      return mock.sandbox;
    });

    await SandboxLease.acquire(undefined, { daytona, createTimeout: 100 });

    expect(mock.raw.wait).toHaveBeenCalledWith({ until: "started", timeoutSeconds: 60 });
  });

  it("gives up on lost creates after the last attempt and rethrows the last error", async () => {
    vi.useFakeTimers();
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    create.mockImplementation(async (_image, options) => { throw new SandboxCreateRequestTimeoutError(options?.idempotencyKey ?? ""); });

    const lease = SandboxLease.acquire(undefined, { daytona });
    const outcome = expect(lease).rejects.toBeInstanceOf(SandboxCreateRequestTimeoutError);
    await vi.runAllTimersAsync();
    await outcome;

    expect(create).toHaveBeenCalledTimes(CREATE_ATTEMPTS);
    expect(new Set(keysOf(create)).size).toBe(1);
  });

  it("deletes a sandbox that failed while being created and creates it once more with a fresh key", async () => {
    const mock = mockSandbox();
    const { daytona, create } = fakeDaytona(mock.sandbox);
    create.mockRejectedValueOnce(new SandboxTerminalStateError("sbx_failed", "error", { operation: "create" }));
    const remove = vi.fn(async () => undefined);
    daytona.v2.delete = remove as unknown as Daytona["v2"]["delete"];

    const lease = await SandboxLease.acquire(undefined, { daytona });

    expect(lease.sandbox).toBe(mock.sandbox);
    expect(remove).toHaveBeenCalledWith("sbx_failed");
    const [first, second] = keysOf(create);
    expect(second).not.toBe(first);
  });

  it("deletes a create that found no capacity in time and does not queue it again", async () => {
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const queued = new QueueTimeoutError("sbx_queued", "error", { rawState: "failed", reason: "queue_timed_out", operation: "create" });
    create.mockRejectedValueOnce(queued);
    const remove = vi.fn(async () => undefined);
    daytona.v2.delete = remove as unknown as Daytona["v2"]["delete"];

    await expect(SandboxLease.acquire(undefined, { daytona, createParams: { createTimeoutSeconds: 10 } })).rejects.toBe(queued);

    expect(remove).toHaveBeenCalledWith("sbx_queued");
    expect(create).toHaveBeenCalledOnce();
  });

  it("deletes both sandboxes and rethrows when the second create fails as well", async () => {
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const second = new SandboxTerminalStateError("sbx_second", "error", { operation: "create" });
    create.mockRejectedValueOnce(new SandboxTerminalStateError("sbx_first", "error", { operation: "create" })).mockRejectedValueOnce(second);
    const remove = vi.fn(async () => undefined);
    daytona.v2.delete = remove as unknown as Daytona["v2"]["delete"];

    await expect(SandboxLease.acquire(undefined, { daytona })).rejects.toBe(second);

    expect(remove.mock.calls).toEqual([["sbx_first"], ["sbx_second"]]);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("recognizes a terminal create error from the SDK's CommonJS build", async () => {
    // v2 errors match across loaded copies of the SDK, so the CommonJS class is caught too.
    const commonJs = createRequire(import.meta.url)("@daytona/sdk/v2") as typeof import("@daytona/sdk/v2");
    expect(commonJs.SandboxTerminalStateError).not.toBe(SandboxTerminalStateError);
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    create.mockRejectedValueOnce(new commonJs.SandboxTerminalStateError("sbx_cjs", "error", { operation: "create" }));
    const remove = vi.fn(async () => undefined);
    daytona.v2.delete = remove as unknown as Daytona["v2"]["delete"];

    await SandboxLease.acquire(undefined, { daytona });

    expect(remove).toHaveBeenCalledWith("sbx_cjs");
  });

  it("does not retry a create the server refused", async () => {
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const refused = new BadRequestError("bad image", { statusCode: 400 });
    create.mockRejectedValueOnce(refused);

    await expect(SandboxLease.acquire(undefined, { daytona })).rejects.toBe(refused);
    expect(create).toHaveBeenCalledOnce();
  });

  it("rethrows the create's own error when closing its own client fails too", async () => {
    vi.stubEnv("DAYTONA_API_KEY", "dtn_test");
    const refused = new BadRequestError("bad image", { statusCode: 400 });
    const v2 = { create: vi.fn(async () => { throw refused; }) };
    vi.spyOn(Daytona.prototype, "v2", "get").mockReturnValue(v2 as unknown as Daytona["v2"]);
    const close = vi.spyOn(Daytona.prototype, "close").mockRejectedValue(new Error("close failed"));
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);

    await expect(SandboxLease.acquire(undefined, {})).rejects.toBe(refused);

    expect(close).toHaveBeenCalledOnce();
    expect(debug).toHaveBeenCalledWith("[daytona-claude-toolsets] could not close the Daytona client: Error");
  });

  it("waits for a created sandbox that is not started yet, and deletes it when the wait fails", async () => {
    const mock = mockSandbox();
    mock.raw.state = "creating";
    mock.raw.wait.mockRejectedValueOnce(new InternalServerError("wait failed", { statusCode: 500 }));
    const { daytona } = fakeDaytona(mock.sandbox);

    await expect(SandboxLease.acquire(undefined, { daytona, createTimeout: 30 })).rejects.toThrow("wait failed");

    expect(mock.raw.wait).toHaveBeenCalledWith({ until: "started", timeoutSeconds: 30 });
    expect(mock.raw.delete).toHaveBeenCalledOnce();
  });

  it("deletes, rather than stops, a sandbox whose wait for started failed", async () => {
    const mock = mockSandbox();
    mock.raw.state = "creating";
    mock.raw.wait.mockRejectedValueOnce(new InternalServerError("wait failed", { statusCode: 500 }));

    await expect(SandboxLease.acquire(undefined, { daytona: fakeDaytona(mock.sandbox).daytona, onClose: "stop" })).rejects.toThrow("wait failed");

    expect(mock.raw.delete).toHaveBeenCalledOnce();
    expect(mock.raw.stop).not.toHaveBeenCalled();
  });

  it("deletes a discarded owned sandbox even when it should stop on close", async () => {
    const mock = mockSandbox();
    const lease = await SandboxLease.acquire(undefined, { daytona: fakeDaytona(mock.sandbox).daytona, onClose: "stop" });

    lease.discard();
    await lease.release();

    expect(mock.raw.delete).toHaveBeenCalledOnce();
    expect(mock.raw.stop).not.toHaveBeenCalled();
  });

  it("stops an owned sandbox when requested", async () => {
    // Given: an owned sandbox lease configured for stop-on-close.
    const mock = mockSandbox();
    const lease = await SandboxLease.acquire(undefined, { daytona: fakeDaytona(mock.sandbox).daytona, onClose: "stop" });

    // When: the lease is released.
    await lease.release();

    // Then: stop is used instead of delete.
    expect(mock.raw.stop).toHaveBeenCalledOnce();
    expect(mock.raw.delete).not.toHaveBeenCalled();
  });

  it("never closes a borrowed sandbox", async () => {
    // Given: a sandbox handed to the driver.
    const mock = mockSandbox();
    const lease = await SandboxLease.acquire(mock.sandbox, { onClose: "delete" });

    // When: the borrowed lease is released.
    await lease.release();

    // Then: the caller's sandbox remains untouched.
    expect(mock.raw.delete).not.toHaveBeenCalled();
    expect(mock.raw.stop).not.toHaveBeenCalled();
  });

  it("refuses a sandbox together with create params, and an unknown onClose", async () => {
    const mock = mockSandbox();
    await expect(SandboxLease.acquire(mock.sandbox, { createParams: {} })).rejects.toThrow("pass either sandbox or createParams, not both");
    await expect(SandboxLease.acquire(mock.sandbox, { onClose: "pause" as never })).rejects.toThrow("onClose must be 'delete' or 'stop'");
  });

  it("swallows release failures and preserves the exact warning text", async () => {
    // Given: deletion fails after an owned sandbox was created.
    const mock = mockSandbox();
    mock.raw.delete.mockRejectedValueOnce(new Error("delete failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const lease = await SandboxLease.acquire(undefined, { daytona: fakeDaytona(mock.sandbox).daytona });

    // When: the lease is released.
    await lease.release();

    // Then: cleanup failure is logged without escaping the close path.
    expect(warn).toHaveBeenCalledWith(
      "[daytona-claude-toolsets] could not delete sandbox sbx-test (Error); remove it by its label created-by=daytona-claude-toolsets",
    );
    warn.mockRestore();
  });
});

describe("ensureRunning", () => {
  it.each([
    ["started", []],
    ["stopped", ["start"]],
    ["paused", ["resume"]],
    ["starting", ["wait"]],
  ] as const)("brings a %s sandbox to started", async (state, calls) => {
    const mock = mockSandbox();
    mock.raw.state = state;
    await ensureRunning(mock.sandbox as Sandbox);
    const made = (["start", "resume", "wait"] as const).filter((name) => mock.raw[name].mock.calls.length > 0);
    expect(made).toEqual(calls);
  });

  it.each(["destroying", "destroyed", "error"])("refuses a %s sandbox with the SDK's terminal-state error", async (state) => {
    const mock = mockSandbox();
    mock.raw.state = state;
    await expect(ensureRunning(mock.sandbox as Sandbox)).rejects.toBeInstanceOf(SandboxTerminalStateError);
  });

  const started = (mock: ReturnType<typeof mockSandbox>): readonly string[] =>
    (["start", "resume"] as const).filter((name) => mock.raw[name].mock.calls.length > 0);

  it.each(["stopped", "paused"])("waits for a start already pending on a %s sandbox instead of requesting another", async (state) => {
    vi.useFakeTimers();
    const mock = mockSandbox();
    mock.raw.state = state;
    let reads = 0;
    // The caller's handle predates the start: only a read shows it.
    mock.raw.refreshData.mockImplementation(async () => {
      reads += 1;
      mock.raw.startPending = reads < 3;
      if (reads === 3) mock.raw.state = "started";
    });

    const running = ensureRunning(mock.sandbox);
    await vi.runAllTimersAsync();
    await running;

    expect(started(mock)).toEqual([]);
    expect(reads).toBe(3);
  });

  it("reports a pending start that found no capacity as a queue timeout", async () => {
    const mock = mockSandbox();
    mock.raw.state = "creating";
    mock.raw.startPending = true;
    mock.raw.wait.mockImplementation(async () => {
      Object.assign(mock.raw, { state: "stopped", startPending: false, lastError: "QUEUE_TIMEOUT" });
      return undefined;
    });

    await expect(ensureRunning(mock.sandbox)).rejects.toMatchObject({ name: "QueueTimeoutError", operation: "start", state: "stopped" });
    expect(started(mock)).toEqual([]);
  });

  it("starts a sandbox whose earlier start timed out in the queue", async () => {
    const mock = mockSandbox();
    Object.assign(mock.raw, { state: "stopped", lastError: "QUEUE_TIMEOUT" });
    mock.raw.start.mockImplementation(async () => { mock.raw.state = "started"; });
    await ensureRunning(mock.sandbox);
    expect(started(mock)).toEqual(["start"]);
  });

  it.each([
    new InternalServerError("bad gateway", { statusCode: 502 }),
    new RateLimitError("slow down", { statusCode: 429, code: "RATE_LIMITED" }),
    new ClientTimeoutError("no answer"),
  ])("keeps following a pending start through a failed read: %s", async (failure) => {
    vi.useFakeTimers();
    const mock = mockSandbox();
    Object.assign(mock.raw, { state: "stopped", startPending: true });
    let reads = 0;
    mock.raw.refreshData.mockImplementation(async () => {
      reads += 1;
      if (reads === 2) throw failure;
      if (reads === 3) Object.assign(mock.raw, { state: "started", startPending: false });
    });
    const running = ensureRunning(mock.sandbox);
    await vi.runAllTimersAsync();
    await running;
    expect(reads).toBe(3);
  });

  it("waits as long as Daytona asks after a throttled read, up to a cap", async () => {
    vi.useFakeTimers();
    const mock = mockSandbox();
    Object.assign(mock.raw, { state: "stopped", startPending: true });
    const at: number[] = [];
    const begin = performance.now();
    const throttled = (hint: { retryAfterSeconds?: number; retryAfterMs?: number }) =>
      new RateLimitError("slow down", { statusCode: 429, code: "RATE_LIMITED", ...hint });
    mock.raw.refreshData.mockImplementation(async () => {
      at.push(Math.round((performance.now() - begin) / 1000));
      if (at.length === 2) throw throttled({ retryAfterSeconds: 5 });
      if (at.length === 3) throw throttled({ retryAfterMs: 3000 });
      if (at.length === 4) throw throttled({ retryAfterSeconds: 60 });
      if (at.length === 5) Object.assign(mock.raw, { state: "started", startPending: false });
    });
    const running = ensureRunning(mock.sandbox);
    await vi.runAllTimersAsync();
    await running;
    expect(at).toEqual([0, 2, 7, 10, 20]);
  });

  it.each([
    [undefined, "QueueTimeoutError"],
    // Already there before the refusal: it says nothing about the other start.
    ["QUEUE_TIMEOUT", "ConflictError"],
  ])("after a refusal, with an earlier error of %s, throws %s", async (earlier, name) => {
    const mock = mockSandbox();
    Object.assign(mock.raw, { state: "stopped", lastError: earlier });
    mock.raw.start.mockRejectedValue(new ConflictError("in progress", { statusCode: 409, code: "CONFLICT" }));
    mock.raw.refreshData.mockImplementation(async () => {
      if (mock.raw.start.mock.calls.length > 0) mock.raw.lastError = "QUEUE_TIMEOUT";
    });
    await expect(ensureRunning(mock.sandbox)).rejects.toMatchObject({ name });
  });

  it("reads the outcome once more at the deadline", async () => {
    vi.useFakeTimers();
    const mock = mockSandbox();
    Object.assign(mock.raw, { state: "stopped", startPending: true });
    const begin = performance.now();
    mock.raw.refreshData.mockImplementation(async () => {
      if (performance.now() - begin >= 60_000) Object.assign(mock.raw, { startPending: false, lastError: "QUEUE_TIMEOUT" });
    });
    const outcome = expect(ensureRunning(mock.sandbox)).rejects.toMatchObject({ name: "QueueTimeoutError" });
    await vi.runAllTimersAsync();
    await outcome;
  });

  it("stops following a pending start on a read refused for good", async () => {
    vi.useFakeTimers();
    const mock = mockSandbox();
    Object.assign(mock.raw, { state: "stopped", startPending: true });
    const refusal = new LimitExceededError("quota", { statusCode: 429, code: "LIMIT_EXCEEDED" });
    mock.raw.refreshData.mockResolvedValueOnce(undefined).mockRejectedValue(refusal);
    const outcome = expect(ensureRunning(mock.sandbox)).rejects.toBe(refusal);
    await vi.runAllTimersAsync();
    await outcome;
  });

  it("stops waiting for a pending start at its own deadline and says the start goes on", async () => {
    vi.useFakeTimers();
    const mock = mockSandbox();
    Object.assign(mock.raw, { state: "stopped", startPending: true });
    const outcome = expect(ensureRunning(mock.sandbox)).rejects.toThrow(/still waiting to start/);
    await vi.runAllTimersAsync();
    await outcome;
    expect(started(mock)).toEqual([]);
  });

  it("joins another caller's start when its own is refused, and keeps any other refusal", async () => {
    const refused = new ConflictError("sandbox start already in progress or state changed", { statusCode: 409, code: "CONFLICT" });
    const joined = mockSandbox();
    joined.raw.state = "stopped";
    joined.raw.start.mockRejectedValue(refused);
    // The first read lags; the one after the refusal shows the other caller's start.
    joined.raw.refreshData.mockImplementation(async () => {
      if (joined.raw.start.mock.calls.length > 0) joined.raw.state = "creating";
    });
    await ensureRunning(joined.sandbox);
    expect(joined.raw.wait).toHaveBeenCalledWith({ until: "started", timeoutSeconds: expect.any(Number) });

    const other = mockSandbox();
    other.raw.state = "stopped";
    other.raw.start.mockRejectedValue(refused);
    await expect(ensureRunning(other.sandbox)).rejects.toBe(refused);
    expect(other.raw.start).toHaveBeenCalledOnce();
  });
});
