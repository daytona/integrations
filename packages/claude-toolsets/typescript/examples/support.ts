/**
 * What the two live exercise scripts share: reading a `tool_result` the way the model receives it,
 * and the sandbox bookkeeping around a run.
 *
 * Nothing here talks to a toolset. Each exercise keeps its own calling convention, because the two
 * differ (the computer exercise tracks which members it has covered, the browser exercise checks a
 * `browser_state` block on every answered call).
 */
import { strict as assert } from "node:assert";
import { pathToFileURL } from "node:url";

import type { BetaToolResultBlockParam } from "@anthropic-ai/sdk/resources/beta";
import { Daytona, DaytonaError } from "@daytona/sdk";
import type { Sandbox } from "@daytona/sdk/v2";

import { IDLE_SECONDS, LABELS, LIFETIME_SECONDS, type CreateParams } from "../src/sandbox.js";

/** One block of a `tool_result`, as the model receives it. */
export type ResultBlock = Exclude<BetaToolResultBlockParam["content"], string | undefined>[number];

/** The PNG magic number, so a screenshot is read as an image rather than taken on trust. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const sleep = (seconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, seconds * 1000);
  });

export const blocksOf = (result: BetaToolResultBlockParam): readonly ResultBlock[] => {
  const content = result.content ?? "";
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
};

export const textOf = (result: BetaToolResultBlockParam): string =>
  blocksOf(result)
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");

export const pngOf = (result: BetaToolResultBlockParam): Buffer => {
  for (const block of blocksOf(result)) {
    if (block.type === "image" && block.source.type === "base64") {
      return Buffer.from(block.source.data, "base64");
    }
  }
  return Buffer.alloc(0);
};

export const pngSize = (png: Buffer): readonly [number, number] => {
  assert.ok(png.subarray(0, 8).equals(PNG_SIGNATURE), "expected a PNG");
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
};

/**
 * Print a result's blocks as the model would see them, with the image bytes replaced by `elided`
 * and each line cut at `limit` characters.
 */
export const printBlocks = (
  result: BetaToolResultBlockParam,
  elided: string,
  limit = Number.POSITIVE_INFINITY,
): void => {
  for (const block of blocksOf(result)) {
    const shown =
      block.type === "image" ? { ...block, source: { ...block.source, data: elided } } : block;
    const text = JSON.stringify(shown);
    console.log(`  ${text.length < limit ? text : `${text.slice(0, limit)} …`}`);
  }
};

/** The one client the examples share, closed by {@link closeClient} so the process can exit. */
let client: Daytona | undefined;
export const daytona = (): Daytona => (client ??= new Daytona());
export const closeClient = async (): Promise<void> => {
  await client?.close();
  client = undefined;
};

/**
 * Extra labels for every sandbox the examples create, from `CTTS_LABELS` (`key=value,key=value`), so
 * a harness can find and clean up what a run left behind.
 */
export const exampleLabels = (): Readonly<Record<string, string>> => {
  const labels: Record<string, string> = {};
  for (const pair of (process.env["CTTS_LABELS"] ?? "").split(",")) {
    const at = pair.indexOf("=");
    if (at > 0) labels[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
  return labels;
};

/** `createParams` for a driver-created sandbox carrying {@link exampleLabels}, or `undefined` without any. */
export const exampleCreateParams = (extra: CreateParams = {}): CreateParams | undefined => {
  const labels = exampleLabels();
  return Object.keys(labels).length === 0 && Object.keys(extra).length === 0
    ? undefined
    : { ...extra, labels: { ...labels, ...(extra.labels ?? {}) } };
};

/**
 * The sandbox named by `CTTS_SANDBOX_ID`, or `undefined` to let the driver create its own.
 *
 * This is the handoff the live-exercise harness uses: it leases one sandbox, names it here, and the
 * script borrows it instead of paying for another one. A borrowed sandbox is not the script's to
 * delete, so the run ends by checking it is still there rather than that it is gone.
 */
export const borrowedSandbox = async (): Promise<Sandbox | undefined> => {
  const id = process.env["CTTS_SANDBOX_ID"];
  return id === undefined || id === "" ? undefined : daytona().v2.get(id);
};

/**
 * The sandbox's state: `destroyed` once it has been deleted.
 *
 * v2 keeps answering for a deleted sandbox, with the state `destroyed`; only a not-found error is
 * read as gone as well. Any other failure is thrown, so a transient API error or a bad credential
 * cannot pass for a deleted sandbox.
 */
export const stateOfSandbox = async (sandboxId: string): Promise<string> => {
  try {
    return String((await daytona().v2.get(sandboxId)).state);
  } catch (error: unknown) {
    if (error instanceof DaytonaError && error.statusCode === 404) return "destroyed";
    throw error;
  }
};

/**
 * A sandbox of this package's own making, for the checks about a sandbox the caller passes in, with
 * the same label and lifecycle a driver gives the sandboxes it creates.
 */
export const throwawaySandbox = async (image?: string): Promise<Sandbox> =>
  daytona().v2.create(image, {
    labels: { ...exampleLabels(), ...LABELS },
    lifecyclePolicy: {
      timeoutSeconds: LIFETIME_SECONDS,
      onTimeout: "delete",
      idleExpirySeconds: IDLE_SECONDS,
      onIdleTimeout: "delete",
    },
  });

/**
 * Check that a sandbox the caller passed in is still running after the driver closed.
 *
 * A state read can lag a sandbox that was just created (it reads `creating` for a moment), so this
 * waits for `started` instead of reading once; a stopped or deleted sandbox fails the check.
 */
export const assertStillRunning = async (sandbox: Sandbox): Promise<void> => {
  await sandbox.wait({ until: "started", timeoutSeconds: 30 });
  assert.equal(String(sandbox.state), "started", "expected that a passed-in sandbox survives close()");
};

/** Whether this module's file is the one node was asked to run, rather than one a harness imported. */
export const invokedDirectly = (moduleUrl: string): boolean => {
  const entry = process.argv[1];
  return entry !== undefined && moduleUrl === pathToFileURL(entry).href;
};

/** Report a failure the way the Python examples do, and leave a non-zero exit status behind. */
export const reportFailure = (error: unknown): never => {
  const described =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  console.error(`error: ${described}`);
  return process.exit(1);
};
