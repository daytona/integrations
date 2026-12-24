import { createRequire } from "node:module";

import { Daytona } from "@daytona/sdk";
import { InternalServerError, SandboxTerminalStateError, type Sandbox } from "@daytona/sdk/v2";
import { describe, expect, it, vi } from "vitest";

import {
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
    expect(create).toHaveBeenCalledWith("img_123", { env: { A: "1" }, labels: LABELS, lifecyclePolicy: DEFAULT_LIFECYCLE, waitSeconds: 45 });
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
    expect(create).toHaveBeenCalledWith(undefined, { labels: LABELS, lifecyclePolicy: DEFAULT_LIFECYCLE, waitSeconds: 45 });
  });

  it("asks for the default image, with the region, only when the caller names none", async () => {
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const defaultImage = vi.fn(async () => "img_default");

    await SandboxLease.acquire(undefined, { daytona, createParams: { region: "eu" }, defaultImage });
    await SandboxLease.acquire(undefined, { daytona, createParams: { image: "mine" }, defaultImage });

    expect(defaultImage.mock.calls).toEqual([[daytona, "eu"]]);
    expect(create.mock.calls.map((call) => call[0])).toEqual(["img_default", "mine"]);
  });

  it("deletes a sandbox whose create was accepted and then failed, and rethrows", async () => {
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    const failure = new SandboxTerminalStateError("sbx_failed", "error", { operation: "create" });
    create.mockRejectedValueOnce(failure);
    const remove = vi.fn(async () => undefined);
    daytona.v2.delete = remove as unknown as Daytona["v2"]["delete"];

    await expect(SandboxLease.acquire(undefined, { daytona })).rejects.toBe(failure);

    expect(remove).toHaveBeenCalledWith("sbx_failed");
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
});
