/// <reference types="vite/client" />

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { initConvexTest } from "./setup.test.js";
import { parseEventTime, signPayload, verifyWebhook } from "./webhooks.js";

const SECRET = `whsec_${btoa("test-webhook-secret-0123456789")}`;

describe("signature scheme compatibility", () => {
  test("reproduces Svix's published test vector", async () => {
    // From Svix's verification docs: secret, msg id, timestamp, payload and
    // the signature Svix itself produces for them.
    const signature = await signPayload(
      "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
      "msg_p5jXN8AQM9LWM0D4loKWxJek",
      "1614265330",
      '{"test": 2432232314}',
    );
    expect(signature).toBe("g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");

    const headers = new Headers({
      "svix-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
      "svix-timestamp": "1614265330",
      "svix-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    });
    expect(
      await verifyWebhook(
        "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
        headers,
        '{"test": 2432232314}',
        1614265330,
      ),
    ).toEqual({ ok: true });
  });
});

/** RFC 3339 with microseconds, `secondsFromNow` in the future (newer than any seed write). */
const iso = (secondsFromNow: number, micros = 0) => {
  const date = new Date(Date.now() + secondsFromNow * 1000);
  return `${date.toISOString().slice(0, 19)}.${String(date.getUTCMilliseconds() * 1000 + micros).padStart(6, "0")}Z`;
};

const SBX = "sbx_8YYSER3qphcP9YwEeCbHa4-us-east-iad-2";

/** A `v2.sandbox.status_changed` delivery, shaped as the API contract defines it. */
const statusChanged = (
  id: string,
  status: string,
  occurredAt: string,
  options: { from?: string; error?: string | null; type?: string } = {},
) =>
  JSON.stringify({
    type: options.type ?? "v2.sandbox.status_changed",
    timestamp: new Date().toISOString(),
    organization_id: "faf7d9bc-8e4b-4c8c-a383-bc710f97f61b",
    project_id: "7aea3ca7-df9a-4a4e-9964-75dd7a89c26a",
    occurred_at: occurredAt,
    ...(options.type === "v2.sandbox.created" ? {} : { from_status: options.from ?? "running" }),
    sandbox: {
      id,
      name: "convex-test",
      status,
      class: "linux",
      region_id: "us-east-iad-2",
      labels: { purpose: "convex" },
      created_at: "2026-12-22T10:08:02.226650Z",
      error: options.error ?? null,
    },
  });

/**
 * The statuses one live sandbox went through (create, stop, start, pause,
 * resume, delete), as the Daytona v2 events stream reported them on
 * 2026-12-22 (spike S3; versions are the stream's).
 */
const RECORDED_LIFECYCLE: Array<[status: string, version: number]> = [
  ["pending", 2],
  ["booting", 3],
  ["running", 4],
  ["stopping", 7],
  ["stopped", 8],
  ["assigned", 9],
  ["booting", 12],
  ["running", 13],
  ["pausing", 15],
  ["paused", 16],
  ["assigned", 17],
  ["running", 19],
  ["deleting", 21],
  ["deleted", 22],
];

describe("parseEventTime", () => {
  test("keeps microseconds that Date.parse drops", () => {
    const a = parseEventTime("2026-12-22T10:08:02.226650Z");
    const b = parseEventTime("2026-12-22T10:08:02.226651Z");
    expect(b).toBeGreaterThan(a);
    expect(Math.floor(a)).toBe(Date.parse("2026-12-22T10:08:02.226Z"));
    expect(parseEventTime("2026-12-22T11:08:02.5+01:00")).toBe(
      Date.parse("2026-12-22T10:08:02.500Z"),
    );
    expect(parseEventTime("2026-12-22T10:08:02Z")).toBe(Date.parse("2026-12-22T10:08:02Z"));
    expect(parseEventTime("yesterday")).toBeNaN();
  });
});

describe("webhook route", () => {
  beforeEach(() => {
    vi.stubEnv("DAYTONA_WEBHOOK_SECRET", SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function deliver(
    t: ReturnType<typeof initConvexTest>,
    body: string,
    options: {
      secret?: string;
      timestamp?: number;
      headerPrefix?: "svix" | "webhook";
      tamper?: (body: string) => string;
      extraSignatures?: string[];
    } = {},
  ) {
    const id = `msg_${Math.random().toString(36).slice(2)}`;
    const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
    const signature = await signPayload(
      options.secret ?? SECRET,
      id,
      timestamp,
      body,
    );
    const prefix = options.headerPrefix ?? "svix";
    return await t.fetch("/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [`${prefix}-id`]: id,
        [`${prefix}-timestamp`]: timestamp,
        [`${prefix}-signature`]: [
          ...(options.extraSignatures ?? []),
          `v1,${signature}`,
        ].join(" "),
      },
      body: options.tamper ? options.tamper(body) : body,
    });
  }

  async function seed(t: ReturnType<typeof initConvexTest>, sandboxId: string) {
    await t.mutation(internal.sandboxes.upsertSandbox, {
      sandboxId,
      state: "started",
      status: "running",
    });
  }

  const rowOf = async (t: ReturnType<typeof initConvexTest>, id: string) =>
    await t.query(api.sandboxes.get, { sandboxId: id });
  const stateOf = async (t: ReturnType<typeof initConvexTest>, id: string) =>
    (await rowOf(t, id))?.state;

  test("a signed status change updates a tracked sandbox with the decoded state", async () => {
    const t = initConvexTest();
    await seed(t, SBX);
    const response = await deliver(t, statusChanged(SBX, "stopped", iso(60), { from: "stopping" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: "applied" });
    expect(await rowOf(t, SBX)).toMatchObject({ state: "stopped", status: "stopped" });
  });

  test("replaying the recorded live lifecycle in any order converges on the last state", async () => {
    const base = Date.now() + 60_000;
    const deliveries = RECORDED_LIFECYCLE.map(([status], i) => {
      const at = new Date(base + i * 1000).toISOString().replace("Z", "123Z");
      return statusChanged(SBX, status, at, {
        from: i > 0 ? RECORDED_LIFECYCLE[i - 1][0] : "queued",
      });
    });
    const created = statusChanged(SBX, "pending", new Date(base).toISOString(), {
      type: "v2.sandbox.created",
    });

    // In order: every step applies, and the record follows along.
    const inOrder = initConvexTest();
    await seed(inOrder, SBX);
    const seen: string[] = [];
    for (const body of deliveries) {
      expect(await (await deliver(inOrder, body)).json()).toEqual({ result: "applied" });
      seen.push((await stateOf(inOrder, SBX))!);
    }
    expect(seen).toEqual([
      "creating", "starting", "started", "stopping", "stopped", "creating", "starting",
      "started", "pausing", "paused", "creating", "started", "destroying", "destroyed",
    ]);

    // Shuffled, with duplicates (Svix retries): only newer events apply.
    const shuffled = initConvexTest();
    await seed(shuffled, SBX);
    const order = [13, 3, 0, 9, 13, 5, 1, 12, 7, 2, 11, 4, 8, 6, 10, 3];
    for (const i of order) await deliver(shuffled, deliveries[i]);
    await deliver(shuffled, created);
    expect(await rowOf(shuffled, SBX)).toMatchObject({ state: "destroyed", status: "deleted" });
  });

  test("events a microsecond apart are ordered; a tie only moves the sandbox forward", async () => {
    const t = initConvexTest();
    await seed(t, SBX);
    const at = iso(60, 0).slice(0, 23); // to the millisecond
    expect(await (await deliver(t, statusChanged(SBX, "running", `${at}651Z`))).json()).toEqual({
      result: "applied",
    });
    expect(await (await deliver(t, statusChanged(SBX, "booting", `${at}650Z`))).json()).toEqual({
      result: "ignored-stale",
    });
    // Same timestamp, not continuing from "running": a step back is stale,
    // a step forward applies.
    expect(
      await (await deliver(t, statusChanged(SBX, "booting", `${at}651Z`, { from: "pending" }))).json(),
    ).toEqual({ result: "ignored-stale" });
    expect(
      await (await deliver(t, statusChanged(SBX, "deleted", `${at}651Z`, { from: "deleting" }))).json(),
    ).toEqual({ result: "applied" });
    expect(await stateOf(t, SBX)).toBe("destroyed");
  });

  test("a sandbox.created event applies to a tracked sandbox", async () => {
    const t = initConvexTest();
    await t.mutation(internal.sandboxes.upsertSandbox, { sandboxId: SBX, state: "queued", status: "queued" });
    const response = await deliver(
      t,
      statusChanged(SBX, "pending", iso(60), { type: "v2.sandbox.created" }),
    );
    expect(await response.json()).toEqual({ result: "applied" });
    expect(await rowOf(t, SBX)).toMatchObject({ state: "creating", status: "pending" });
  });

  test("on a tie, an event that continues from the recorded status applies", async () => {
    const t = initConvexTest();
    await seed(t, SBX);
    const at = iso(60);
    // running → stopping → stopped, all stamped with one occurred_at.
    for (const [from, status] of [
      ["booting", "running"],
      ["running", "stopping"],
      ["stopping", "stopped"],
    ]) {
      expect(await (await deliver(t, statusChanged(SBX, status, at, { from }))).json()).toEqual({
        result: "applied",
      });
    }
    expect(await rowOf(t, SBX)).toMatchObject({ state: "stopped", status: "stopped" });
    // A duplicate of an earlier step doesn't continue from "stopped".
    expect(
      await (await deliver(t, statusChanged(SBX, "stopping", at, { from: "running" }))).json(),
    ).toEqual({ result: "ignored-stale" });
  });

  test("a failed sandbox records its error", async () => {
    const t = initConvexTest();
    await seed(t, SBX);
    await deliver(t, statusChanged(SBX, "failed", iso(60), { error: "sandbox unavailable" }));
    expect(await rowOf(t, SBX)).toMatchObject({
      state: "error",
      status: "failed",
      lastError: "sandbox unavailable",
    });
  });

  test("Standard Webhooks headers (webhook-*) are accepted too", async () => {
    const t = initConvexTest();
    await seed(t, SBX);
    const response = await deliver(t, statusChanged(SBX, "stopped", iso(60)), {
      headerPrefix: "webhook",
    });
    expect(response.status).toBe(200);
    expect(await stateOf(t, SBX)).toBe("stopped");
  });

  test("any valid entry in a multi-signature header is accepted (rotation)", async () => {
    const t = initConvexTest();
    await seed(t, SBX);
    const response = await deliver(t, statusChanged(SBX, "stopped", iso(60)), {
      extraSignatures: ["v1,bm90LXRoZS1yaWdodC1zaWduYXR1cmU="],
    });
    expect(response.status).toBe(200);
  });

  test("tampered body, wrong secret and stale timestamp are rejected", async () => {
    const t = initConvexTest();
    await seed(t, SBX);
    const body = statusChanged(SBX, "stopped", iso(60));

    const tampered = await deliver(t, body, {
      tamper: (b) => b.replace('"status":"stopped"', '"status":"deleted"'),
    });
    expect(tampered.status).toBe(401);
    const wrongSecret = await deliver(t, body, {
      secret: `whsec_${btoa("some-other-secret")}`,
    });
    expect(wrongSecret.status).toBe(401);
    const replayed = await deliver(t, body, {
      timestamp: Math.floor(Date.now() / 1000) - 10 * 60,
    });
    expect(replayed.status).toBe(401);
    const unsigned = await t.fetch("/webhook", { method: "POST", body });
    expect(unsigned.status).toBe(401);

    expect(await stateOf(t, SBX)).toBe("started");
  });

  test("refuses everything when no secret is configured", async () => {
    const t = initConvexTest();
    await seed(t, SBX);
    vi.stubEnv("DAYTONA_WEBHOOK_SECRET", undefined);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await deliver(t, statusChanged(SBX, "stopped", iso(60)));
      expect(response.status).toBe(500);
      expect(await stateOf(t, SBX)).toBe("started");
    } finally {
      consoleError.mockRestore();
    }
  });

  test("untracked sandboxes, other event types and v0 events are acknowledged, not applied", async () => {
    const t = initConvexTest();
    const unknown = await deliver(t, statusChanged("sbx_someone-elses", "stopped", iso(60)));
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({ result: "ignored-unknown" });
    expect(await stateOf(t, "sbx_someone-elses")).toBeUndefined();

    await seed(t, SBX);
    for (const body of [
      JSON.stringify({ type: "v2.image.status_changed", image: { id: "img_1", status: "ready" } }),
      JSON.stringify({ type: "v2.wallet.low_balance" }),
      // Daytona v0's event (2.x subscribed to it).
      JSON.stringify({
        event: "sandbox.state.updated",
        id: SBX,
        newState: "stopped",
        updatedAt: iso(60),
      }),
    ]) {
      const response = await deliver(t, body);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result: "ignored-event" });
    }
    expect(await stateOf(t, SBX)).toBe("started");
  });

  test("signed but malformed payloads get 400, not a crash", async () => {
    const t = initConvexTest();
    await seed(t, SBX);
    const valid = JSON.parse(statusChanged(SBX, "stopped", iso(60)));
    for (const body of [
      "null",
      "[1,2]",
      "42",
      JSON.stringify({ ...valid, sandbox: null }),
      JSON.stringify({ ...valid, sandbox: { ...valid.sandbox, id: 7 } }),
      JSON.stringify({ ...valid, sandbox: { ...valid.sandbox, status: { x: 1 } } }),
      JSON.stringify({ ...valid, occurred_at: 123 }),
      JSON.stringify({ ...valid, occurred_at: "not a time" }),
    ]) {
      const response = await deliver(t, body);
      expect(response.status, body).toBe(400);
    }
    expect(await stateOf(t, SBX)).toBe("started");
  });

  test("a late event older than an API-observed state is discarded", async () => {
    const t = initConvexTest();
    // The event happened 30s ago, but the component observed the sandbox via
    // the API just now (e.g. a start action), which is newer.
    await seed(t, SBX);
    const late = statusChanged(SBX, "stopped", iso(-30));
    expect(await (await deliver(t, late)).json()).toEqual({ result: "ignored-stale" });
    expect(await stateOf(t, SBX)).toBe("started");
  });
});
