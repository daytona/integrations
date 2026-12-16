import { posix } from "node:path";
import { Daytona } from "@daytona/sdk";
import { ImageBuilder } from "@daytona/sdk/v2";
import type { CreateSandboxOptions, Sandbox } from "@daytona/sdk/v2";
import { AgentResult } from "@inngest/agent-kit";
import type { TextMessage } from "@inngest/agent-kit";

// Sandbox data the tools share through the AgentKit network state (`network.state.data`).
export interface SandboxState {
  sandbox?: Sandbox;
  sandboxHome?: string;
  devServerProcessId?: string;
  devServerPort?: number;
}

export const DEFAULT_BASE_IMAGE = "node:22-bookworm";
export const DEFAULT_SANDBOX_TIMEOUT_SECONDS = 3600;
export const DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS = 900;

export function extractTextMessageContent(
  result: AgentResult | undefined
): string {
  const textMessage = result?.output.find(
    (msg) => msg.type === "text"
  ) as TextMessage;
  if (!textMessage || !textMessage.content) return "";
  if (typeof textMessage.content === "string") return textMessage.content;
  if (Array.isArray(textMessage.content)) {
    return textMessage.content.map((c) => c.text).join("");
  }
  return "";
}

// The Daytona v2 default image has no Node.js, so the agent runs on a Node image. node:22-bookworm
// ships python3 without venv, which the Python code interpreter needs to install its kernel.
export function defaultImageBuilder(): ImageBuilder {
  return ImageBuilder.fromRegistry(DEFAULT_BASE_IMAGE).runCommands(
    "apt-get update && apt-get install -y --no-install-recommends python3-venv && rm -rf /var/lib/apt/lists/*"
  );
}

function positiveIntegerFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive whole number of seconds, got "${raw}"`);
  return value;
}

export function sandboxCreateOptions(
  labels: Record<string, string> = {}
): CreateSandboxOptions {
  return {
    labels: { "created-by": "inngest-agentkit-coding-agent", ...labels },
    lifecyclePolicy: {
      timeoutSeconds: positiveIntegerFromEnv(
        "DAYTONA_SANDBOX_TIMEOUT_SECONDS",
        DEFAULT_SANDBOX_TIMEOUT_SECONDS
      ),
      onTimeout: "delete",
      idleExpirySeconds: positiveIntegerFromEnv(
        "DAYTONA_SANDBOX_IDLE_TIMEOUT_SECONDS",
        DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS
      ),
      onIdleTimeout: "delete",
    },
  };
}

async function createFromConfiguredImage(
  daytona: Daytona,
  options: CreateSandboxOptions
): Promise<Sandbox> {
  const image = process.env.DAYTONA_IMAGE?.trim();
  // Anonymous builds of the same steps resolve to the same image, so only the first run builds.
  if (!image) return daytona.v2.createFromBuild(defaultImageBuilder(), options);
  // Image names can't contain ":" or "/", so such a value is a registry reference to import first.
  if (/[:/]/.test(image)) {
    const pulled = await daytona.v2.images.pull(image);
    return daytona.v2.create(pulled.id, options);
  }
  return daytona.v2.create(image, options);
}

export async function createSandbox(
  state?: SandboxState,
  labels: Record<string, string> = {}
): Promise<Sandbox> {
  const daytona = new Daytona();
  let sandbox: Sandbox;
  try {
    sandbox = await createFromConfiguredImage(daytona, sandboxCreateOptions(labels));
  } catch (error) {
    throw new Error(`Failed to create Daytona sandbox: ${error}`, {
      cause: error,
    });
  }
  if (state) state.sandbox = sandbox;
  return sandbox;
}

export async function getSandbox(state?: SandboxState): Promise<Sandbox> {
  return state?.sandbox ?? (await createSandbox(state));
}

// v2 file-system calls take absolute paths only; the agent works relative to the sandbox user's home.
export async function getSandboxHome(state: SandboxState): Promise<string> {
  if (state.sandboxHome) return state.sandboxHome;
  const sandbox = await getSandbox(state);
  const result = await sandbox.exec('printf %s "$HOME"');
  if (result.exitCode !== 0 || !result.stdout.startsWith("/"))
    throw new Error(
      `Could not resolve the sandbox home directory (exit code ${result.exitCode}): ${result.stderr}`
    );
  state.sandboxHome = result.stdout;
  return state.sandboxHome;
}

export function resolveSandboxPath(home: string, path: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return posix.join(home, path.slice(2));
  return posix.resolve(home, path);
}

export const logDebug = (message: string) => {
  const enableDebugLogs = process.env.ENABLE_DEBUG_LOGS === "true";
  if (enableDebugLogs) console.log(message);
};
