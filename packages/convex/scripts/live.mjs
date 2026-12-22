/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live end-to-end test: runs the example app on a real (anonymous local)
 * Convex deployment against real Daytona v2 sandboxes, calling every public
 * function of the component through the example app. Exercises the component
 * inside Convex's actual runtime — which convex-test's edge-runtime simulation
 * cannot fully match (e.g. it caught a `URLSearchParams.size` incompatibility
 * that dropped query strings). Needs DAYTONA_API_KEY.
 */

import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const apiKey = process.env.DAYTONA_API_KEY;
if (!apiKey) {
  console.error("DAYTONA_API_KEY is required for live tests");
  process.exit(1);
}
const purpose = process.env.LIVE_LABEL_PURPOSE || "convex-live-e2e";
const runId = randomBytes(4).toString("hex");

// Invoke the locally installed Convex CLI through the current Node binary —
// no npx, no shell: works identically on every platform and never re-parses
// JSON arguments through cmd.exe.
const convexBin = join(
  dirname(createRequire(import.meta.url).resolve("convex/package.json")),
  "bin/main.js",
);

const convex = (...args) =>
  execFileSync(process.execPath, [convexBin, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 300_000,
  });

const run = (fn, args = {}) => {
  const stdout = convex("run", fn, JSON.stringify(args));
  return stdout.trim() ? JSON.parse(stdout) : null;
};

/** Run a function that is expected to throw; returns the error output. */
const runFails = (fn, args = {}) => {
  try {
    execFileSync(process.execPath, [convexBin, "run", fn, JSON.stringify(args)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 300_000,
    });
  } catch (error) {
    return `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
  throw new Error(`${fn} was expected to fail`);
};

const assert = (condition, message) => {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
  console.log(`✓ ${message}`);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `check` every second until it returns a truthy value (or time out). */
const eventually = async (check, seconds = 60) => {
  for (let i = 0; i < seconds; i++) {
    const value = check();
    if (value) return value;
    await sleep(1000);
  }
  return check();
};

// The suite also calls the Daytona API directly: for the shared volume it
// mounts and to confirm cleanup.
const configuredUrl = process.env.DAYTONA_API_URL?.trim().replace(/\/+$/, "");
const daytonaApiUrl =
  configuredUrl && new URL(configuredUrl).host !== "app.daytona.io"
    ? configuredUrl
    : "https://api.daytona.com";
const daytonaApi = async (method, path, body) => {
  const response = await fetch(`${daytonaApiUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  if (!response.ok) {
    throw Object.assign(
      new Error(`Daytona API ${method} ${path} failed with ${response.status}: ${text.slice(0, 300)}`),
      { status: response.status },
    );
  }
  return text ? JSON.parse(text) : null;
};

/**
 * A bucket volume shared by every run (each run mounts its own subpath).
 * It is never deleted: Daytona can take hours to release a volume after its
 * sandbox is deleted. Returns null where volumes aren't enabled.
 */
const sharedVolume = async () => {
  const name = "convex-live-e2e";
  try {
    return await daytonaApi("GET", `/volumes/${name}`);
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  try {
    return await daytonaApi("POST", "/volumes", { name, type: "bucket" });
  } catch (error) {
    // Another run created it in the meantime.
    if (error.status === 409) return await daytonaApi("GET", `/volumes/${name}`);
    if (error.status === 403) {
      console.log(`- volumes not enabled for this project, skipping mount checks (${error.message})`);
      return null;
    }
    throw error;
  }
};

if (!existsSync("dist/component/convex.config.js")) {
  console.error("dist/ missing — run `npm run build` first");
  process.exit(1);
}
if (!existsSync(".env.local")) {
  convex("init");
}
convex("env", "set", "DAYTONA_API_KEY", apiKey);
// A throwaway webhook secret: the suite signs deliveries itself (Daytona can't
// reach a local backend), exercising the mounted route in the real runtime.
const webhookSecret = `whsec_${randomBytes(24).toString("base64")}`;
convex("env", "set", "DAYTONA_WEBHOOK_SECRET", webhookSecret);
if (process.env.DAYTONA_API_URL) {
  convex("env", "set", "DAYTONA_API_URL", process.env.DAYTONA_API_URL);
}
convex("dev", "--once");
// Scheduled functions (runBackground's poller) only execute while a dev
// process is attached to the local backend — keep one alive for the test.
const devProcess = spawn(process.execPath, [convexBin, "dev"], {
  stdio: "ignore",
  detached: false,
});
// Unreferenced so the child can't keep this script's event loop alive after
// the assertions finish; the exit handler then reaps it.
devProcess.unref();
process.on("exit", () => devProcess.kill());
await sleep(5000);
console.log("✓ example app deployed to local Convex with the daytona component");

const sandboxIds = [];
try {
  const volume = await sharedVolume();
  const mountPath = "/mnt/live";
  // No volume on this one: Daytona can't pause a sandbox with a volume attached.
  const created = run("example:createSandbox", { labels: { purpose, run: runId } });
  const sandboxId = created.sandboxId;
  sandboxIds.push(sandboxId);
  assert(created.state === "started", `createSandbox → started (${sandboxId})`);
  const record = run("example:sandbox", { sandboxId });
  assert(
    record.persistent === true && record.image === "daytona-base" && Boolean(record.region),
    `getSandbox: persistent, image ${record.image}, region ${record.region}`,
  );
  const page = run("example:sandboxesPage", { numItems: 10, cursor: null });
  assert(page.page.some((s) => s.sandboxId === sandboxId), "listSandboxesPaginated includes it");
  assert(
    run("example:sandboxes", { state: "started" }).some((s) => s.sandboxId === sandboxId),
    "listSandboxes({ state: 'started' }) includes it",
  );

  const exec = run("example:runCommand", {
    sandboxId,
    command: 'echo "live-e2e $GREETING"; pwd; echo warn >&2; id -un',
    cwd: "/tmp",
    envs: { GREETING: "hi" },
  });
  assert(
    exec.exitCode === 0 &&
      exec.stdout === "live-e2e hi\n/tmp\nroot\n" &&
      exec.stderr === "warn\n" &&
      exec.result.includes("warn"),
    "run: exit code, cwd, env, separate stdout/stderr",
  );
  const failing = run("example:runCommand", { sandboxId, command: "exit 3" });
  assert(failing.exitCode === 3, "run reports a non-zero exit code");

  const py = run("example:runPython", { sandboxId, code: "print(6*7)" });
  assert(py.result.trim() === "42" && py.exitCode === 0, "runCode(python) prints 42");
  const expr = run("example:runPython", { sandboxId, code: "40 + 2" });
  assert(expr.outputs.some((o) => o["text/plain"] === "42"), "runCode returns the last expression as a MIME bundle");
  const raised = run("example:runPython", { sandboxId, code: "raise ValueError('boom')" });
  assert(
    raised.exitCode === 1 && raised.error?.name === "ValueError" && raised.result.includes("ValueError"),
    "runCode reports an exception",
  );
  const withEnv = run("example:runPython", {
    sandboxId,
    code: "import os; print(os.environ['LIVE_X'])",
    envs: { LIVE_X: "isolated-env" },
  });
  assert(withEnv.result.trim() === "isolated-env", "runCode with envs runs in its own context");

  const content = run("example:writeAndReadFile", {
    sandboxId,
    path: "/root/live-e2e.txt",
    content: "convex-live-e2e ✓",
  });
  assert(content === "convex-live-e2e ✓", "writeFile/readFile round-trip");
  const binary = run("example:binaryRoundTrip", { sandboxId });
  assert(binary.roundTripOk, "writeFileBytes/readFileBytes round-trip all 256 byte values intact");
  assert(binary.pngSignatureOk, "readFileBytes reads a sandbox-generated binary (PNG signature) intact");
  const listing = run("example:listFiles", { sandboxId, path: "/root" });
  assert(listing.some((f) => f.name === "live-e2e.txt" && !f.isDir), "listFiles lists the written file");
  run("example:deleteFile", { sandboxId, path: "/root/live-e2e.txt" });
  assert(
    !run("example:listFiles", { sandboxId, path: "/root" }).some((f) => f.name === "live-e2e.txt"),
    "deleteFile removed it",
  );

  const bg = run("example:runBackgroundCommand", {
    sandboxId,
    command: 'for i in 1 2 3; do echo "tick $i $WHO"; sleep 1; done; echo background-done',
    cwd: "/tmp",
    envs: { WHO: "bg" },
    withCallback: true,
  });
  assert(typeof bg.executionId === "string", "runBackground returned immediately with executionId");
  const bgRow = await eventually(() => {
    const row = run("example:execution", { executionId: bg.executionId });
    return row && row.status !== "running" ? row : null;
  });
  assert(
    bgRow?.status === "completed" &&
      bgRow.exitCode === 0 &&
      bgRow.result === "tick 1 bg\ntick 2 bg\ntick 3 bg\nbackground-done\n",
    "background execution completed via scheduled long-polls, with its full output",
  );
  const notification = await eventually(() =>
    run("example:notifications", {}).find((n) => n.executionId === bg.executionId),
  );
  assert(
    notification?.status === "completed" && notification.exitCode === 0,
    "onComplete callback wrote a notification into the app's table",
  );

  const cancelTarget = run("example:runBackgroundCommand", {
    sandboxId,
    command: "sleep 600",
    withCallback: true,
  });
  run("example:cancelBackgroundCommand", { executionId: cancelTarget.executionId });
  assert(
    run("example:execution", { executionId: cancelTarget.executionId })?.status === "cancelled",
    "cancelExecution killed the command and marked the row cancelled",
  );
  const cancelNote = await eventually(() =>
    run("example:notifications", {}).find((n) => n.executionId === cancelTarget.executionId),
  );
  assert(cancelNote?.status === "cancelled", "onComplete fired for the cancelled execution too");
  const sleeping = run("example:runCommand", {
    sandboxId,
    command: "grep -lx sleep /proc/[0-9]*/comm 2>/dev/null | wc -l",
  });
  assert(sleeping.result.trim() === "0", "the cancelled command is no longer running");

  // A server for the preview checks, run as a background execution.
  const server = run("example:runBackgroundCommand", {
    sandboxId,
    command: "python3 -m http.server 8080 --bind 0.0.0.0",
  });
  const signed = run("example:previewUrl", { sandboxId, port: 8080, expiresInSeconds: 300 });
  assert(
    signed.url.startsWith("https://") && typeof signed.expiresAt === "string",
    "signed preview URL with expiry",
  );
  // The server needs a moment to start listening.
  let signedStatus = 0;
  for (let i = 0; i < 30 && signedStatus !== 200; i++) {
    signedStatus = await fetch(signed.url).then((r) => r.status, () => 0);
    if (signedStatus !== 200) await sleep(1000);
  }
  assert(signedStatus === 200, "signed preview URL serves the port");
  const privateUrl = run("example:previewUrl", { sandboxId, port: 8080, signed: false });
  assert((await fetch(privateUrl.url, { redirect: "manual" })).status === 401, "private preview URL refuses requests without the token");
  assert(
    (await fetch(privateUrl.url, { headers: { "x-daytona-preview-token": privateUrl.token } })).status === 200,
    "private preview URL serves requests with the x-daytona-preview-token header",
  );
  const exposed = run("example:exposePort", { sandboxId, port: 8080, public: true });
  assert(exposed.public === true, "exposePort made the port public");
  let publicOk = false;
  for (let i = 0; i < 10 && !publicOk; i++) {
    publicOk = (await fetch(exposed.url)).status === 200;
    if (!publicOk) await sleep(1000);
  }
  assert(publicOk, "public port serves requests without a token");
  run("example:cancelBackgroundCommand", { executionId: server.executionId });

  // Webhook route (Daytona can't reach a local backend, so the suite signs a
  // v2 delivery itself with the endpoint secret).
  const siteUrl = readFileSync(".env.local", "utf8").match(/CONVEX_SITE_URL=(\S+)/)?.[1];
  assert(siteUrl, ".env.local provides CONVEX_SITE_URL for the webhook route");
  const deliverStatusEvent = async (status, secret = webhookSecret) => {
    const body = JSON.stringify({
      type: "v2.sandbox.status_changed",
      timestamp: new Date().toISOString(),
      organization_id: "live-test",
      project_id: "live-test",
      occurred_at: new Date(Date.now() + 1000).toISOString(),
      from_status: "running",
      sandbox: {
        id: sandboxId,
        name: "live",
        status,
        class: "linux",
        region_id: record.region,
        labels: {},
        created_at: new Date().toISOString(),
        error: null,
      },
    });
    const msgId = `msg_live_${Date.now()}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    const signature = createHmac("sha256", key).update(`${msgId}.${ts}.${body}`).digest("base64");
    return fetch(`${siteUrl}/daytona/webhook`, {
      method: "POST",
      headers: { "svix-id": msgId, "svix-timestamp": ts, "svix-signature": `v1,${signature}` },
      body,
    });
  };
  const forged = await deliverStatusEvent("deleted", `whsec_${randomBytes(24).toString("base64")}`);
  assert(forged.status === 401, "webhook route rejects a wrongly-signed delivery");
  const delivered = await deliverStatusEvent("stopped");
  const synced = run("example:sandbox", { sandboxId });
  assert(
    delivered.status === 200 && synced.state === "stopped" && synced.status === "stopped",
    "signed v2.sandbox.status_changed webhook synced the sandbox record",
  );
  const refreshed = run("example:refreshSandbox", { sandboxId });
  assert(refreshed?.state === "started", "refreshSandbox re-read the real state (started)");

  // Lifecycle: stop, auto-start on run, pause, resume.
  assert(run("example:stopSandbox", { sandboxId }).state === "stopped", "stopSandbox → stopped");
  const afterStop = run("example:runCommand", { sandboxId, command: "cat /root/all-bytes.bin | wc -c" });
  assert(afterStop.result.trim() === "256", "run auto-started the stopped sandbox; its disk was kept");
  assert(run("example:pauseSandbox", { sandboxId }).state === "paused", "pauseSandbox → paused");
  assert(run("example:startSandbox", { sandboxId }).state === "started", "startSandbox resumed the paused sandbox");

  const executions = run("example:executions", { sandboxId });
  const byStatus = (status) => executions.filter((e) => e.status === status).length;
  assert(
    executions.length === 12 && byStatus("completed") === 10 && byStatus("cancelled") === 2,
    `executions table recorded ${executions.length} runs (${byStatus("completed")} completed, ${byStatus("cancelled")} cancelled)`,
  );

  // A second, non-persistent sandbox from a registry image, with the volume.
  const fromRef = run("example:createSandbox", {
    imageRef: "python:3.12-slim",
    persistent: false,
    labels: { purpose, run: runId },
    ...(volume ? { volumes: [{ volume: volume.name, mountPath, subpath: `run-${runId}` }] } : {}),
  });
  sandboxIds.push(fromRef.sandboxId);
  assert(fromRef.state === "started", `createSandbox({ imageRef }) pulled the image and started (${fromRef.sandboxId})`);
  const version = run("example:runCommand", { sandboxId: fromRef.sandboxId, command: "python3 --version" });
  assert(version.result.startsWith("Python 3.12"), `sandbox runs the pulled image (${version.result.trim()})`);
  if (volume) {
    const onVolume = run("example:writeAndReadFile", {
      sandboxId: fromRef.sandboxId,
      path: `${mountPath}/live-e2e.txt`,
      content: `convex-live-e2e-volume ${runId}`,
    });
    assert(onVolume === `convex-live-e2e-volume ${runId}`, "createSandbox mounted the bucket volume (subpath)");
    run("example:deleteFile", { sandboxId: fromRef.sandboxId, path: `${mountPath}/live-e2e.txt` });
  }
  assert(
    runFails("example:stopSandbox", { sandboxId: fromRef.sandboxId }).includes("only persistent sandboxes"),
    "stopSandbox explains that a non-persistent sandbox can't stop",
  );

  for (const id of [...sandboxIds]) {
    run("example:deleteSandbox", { sandboxId: id });
    assert(run("example:sandbox", { sandboxId: id }).state === "destroyed", `deleteSandbox marks ${id} destroyed`);
  }
  const gone = await eventually(() => run("example:refreshSandbox", { sandboxId }) === null, 30);
  assert(gone, "refreshSandbox returns null for the deleted sandbox");
  sandboxIds.length = 0;

  const purged = run("example:purge", { olderThanMs: 0 });
  assert(
    purged.executions.deleted >= 13 && purged.sandboxes.deleted >= 2,
    `purgeExecutions/purgeSandboxes cleared ${purged.executions.deleted} executions and ${purged.sandboxes.deleted} sandbox rows`,
  );

  console.log("\nALL LIVE E2E CHECKS PASSED");
} finally {
  for (const id of sandboxIds) {
    try {
      run("example:deleteSandbox", { sandboxId: id });
      console.log(`✓ cleanup: deleted sandbox ${id}`);
    } catch (error) {
      console.error(`cleanup failed for sandbox ${id}:`, error.message);
    }
  }
}
