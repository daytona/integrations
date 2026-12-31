import { v, type Infer } from "convex/values";

/**
 * Connection settings for the Daytona API. Components are isolated from the
 * host app's environment variables, so the host-side client (`src/client`)
 * resolves credentials (from options or `process.env`) and passes them into
 * every component action — the same pattern used by other Convex components
 * that wrap external APIs. The exception is `runBackground`, whose poller runs
 * from the scheduler: it reads the API key from the env var the app passes
 * down to the component in `convex.config.ts` instead (see `process.ts`).
 */
export const configValidator = v.object({
  /** Daytona API key (create one at https://app.daytona.com/dashboard/keys). */
  apiKey: v.string(),
  /** API base URL. Defaults to the Daytona v2 API (`https://api.daytona.com`). */
  apiUrl: v.optional(v.string()),
});

export type DaytonaConfig = Infer<typeof configValidator>;

/** A Daytona volume to mount into a sandbox at creation (wire shape: `VolumeMount`). */
export const volumeMountValidator = v.object({
  /** Volume name or `vol_…` ID. */
  volume: v.string(),
  /** Absolute path inside the sandbox where the volume is mounted. */
  mountPath: v.string(),
  /** Mount only this subdirectory (disk) or key prefix (bucket) of the volume. */
  subpath: v.optional(v.string()),
  /** Mount without write access. Supported only for bucket volumes. */
  readOnly: v.optional(v.boolean()),
});

export type VolumeMount = Infer<typeof volumeMountValidator>;

export const DEFAULT_API_URL = "https://api.daytona.com";

/**
 * Resolve the API base URL. A blank value, and the Daytona v0 URL that 2.x
 * used as its default (and that deployments may still have stored in
 * `DAYTONA_API_URL`), mean "use the v2 default".
 */
export function resolveApiUrl(apiUrl: string | undefined): string {
  const trimmed = apiUrl?.trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_API_URL;
  let host: string;
  try {
    host = new URL(trimmed).host;
  } catch {
    return trimmed;
  }
  return host === "app.daytona.io" ? DEFAULT_API_URL : trimmed;
}

/**
 * Sandbox states as the component records them. These are the names the
 * Daytona SDKs use (and close to the v0 names 2.x stored), decoded from the
 * v2 wire `status` — see `decodeStatus`.
 */
export type SandboxState =
  | "queued"
  | "creating"
  | "starting"
  | "started"
  | "stopping"
  | "stopped"
  | "pausing"
  | "paused"
  | "destroying"
  | "destroyed"
  | "error"
  | "unknown";

/** v2 wire status → state name (the SDKs' decoding table). */
const STATUS_TO_STATE: Record<string, SandboxState> = {
  queued: "queued",
  pending: "creating",
  assigned: "creating",
  booting: "starting",
  running: "started",
  pausing: "pausing",
  paused: "paused",
  stopping: "stopping",
  stopped: "stopped",
  deleting: "destroying",
  deleted: "destroyed",
  failed: "error",
  lost: "error",
};

export function decodeStatus(status: string | undefined | null): SandboxState {
  return status && Object.prototype.hasOwnProperty.call(STATUS_TO_STATE, status)
    ? STATUS_TO_STATE[status]
    : "unknown";
}

/** States a sandbox can't leave: waits stop on them. */
export const TERMINAL_STATES: ReadonlySet<SandboxState> = new Set([
  "destroyed",
  "error",
]);

/** `GET /sandboxes/{id}` body (the fields this component reads). */
export interface ApiSandbox {
  id: string;
  name?: string | null;
  status: string;
  error?: string | null;
  region_id?: string | null;
  persistent?: boolean | null;
  labels?: Record<string, string> | null;
  image?: { id: string; name?: string | null } | null;
  toolbox_proxy_url?: string | null;
  /** Whether an accepted start, resume or restart has not reached `running` yet. */
  start_pending?: boolean | null;
  /** Why the last one ended without running the sandbox (`QUEUE_TIMEOUT`). */
  last_error?: string | null;
  /** Increases with every change to the sandbox. */
  version?: number;
  [k: string]: unknown;
}

/** `POST /sandboxes/{id}/start` and `/resume` 202 body (the fields this component reads). */
export interface ApiWakeOperation {
  id: string;
  status: string;
  /** Reads of the sandbox with a lower `version` are from before the request. */
  version?: number;
}

/** `POST /sandboxes` 202 body. */
export interface ApiSandboxCreateOperation {
  id: string;
  name: string;
  status: string;
  toolbox_proxy_url: string;
  image?: { id: string; name?: string | null } | null;
  [k: string]: unknown;
}

export interface LifecyclePolicyRequest {
  timeout_seconds?: number;
  on_timeout?: "stop" | "pause" | "delete";
  idle_expiry_seconds?: number;
  on_idle_timeout?: "stop" | "pause" | "delete";
}

/** `POST /sandboxes` body (the fields this component sends). */
export interface CreateSandboxRequest {
  name?: string;
  image?: string;
  region_id?: string;
  user?: string;
  env?: Record<string, string>;
  labels?: Record<string, string>;
  cpu?: number;
  memory_mib?: number;
  disk_mib?: number;
  persistent: boolean;
  lifecycle_policy: LifecyclePolicyRequest;
  volumes?: Array<{
    volume: string;
    mount_path: string;
    subpath?: string;
    read_only?: boolean;
  }>;
  idempotency_key: string;
  wait_seconds: number;
  create_timeout_seconds?: number;
}

/** One frame of a toolbox process log page. */
export interface LogFrame {
  channel: string;
  data: string;
  cursor?: string;
}

export interface LogPage {
  frames: LogFrame[];
  nextCursor: string;
  eof: boolean;
}

/** Toolbox `ProcessDto` (the fields this component reads). */
export interface ProcessRecord {
  id: string;
  state?: string;
  exitCode?: number | null;
  reason?: string | null;
  signal?: string | null;
  logs?: LogPage | null;
  [k: string]: unknown;
}

/** Toolbox `ExitResult` from `GET /processes/{id}/wait`. */
export interface ExitResult {
  exitCode?: number | null;
  reason?: string | null;
  signal?: string | null;
}

export interface FileInfo {
  name: string;
  isDir: boolean;
  size?: number;
  modTime?: string;
  [k: string]: unknown;
}

export interface PreviewUrlResponse {
  url: string;
  token: string;
  expires_at?: string;
}

export interface SandboxPortResponse {
  port: number;
  public: boolean;
  url: string;
}

/** Cap stored execution output so documents stay far below Convex's 1 MiB doc limit. */
export const MAX_STORED_OUTPUT = 64_000;
/** Cap stored command/code input. */
export const MAX_STORED_INPUT = 4_000;
/** Cap output returned across the Convex function boundary (limit is 16 MiB total). */
export const MAX_RETURNED_OUTPUT = 4_000_000;

/** Clamp caller-provided limits to a sane integer range for `.take()`. */
export function clampLimit(limit: number | undefined, fallback: number): number {
  const floored = Math.floor(limit ?? fallback);
  if (!Number.isFinite(floored)) return fallback;
  return Math.min(Math.max(floored, 1), 500);
}

const TRUNCATION_MARKER = "\n…[truncated]";

/** Truncate to a HARD bound of `max` characters, marker included. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - TRUNCATION_MARKER.length))}${TRUNCATION_MARKER}`;
}
