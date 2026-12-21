import type { ProcessHandle } from "@daytona/sdk/v2";
import {
  getSandbox,
  getSandboxHome,
  resolveSandboxPath,
  type SandboxState,
} from "./utils.js";

export const CODE_RUN_TIMEOUT_SECONDS = 300;
export const SHELL_COMMAND_TIMEOUT_SECONDS = 600;
export const DEV_SERVER_PROCESS_NAME = "start-dev-server";

export type CodeLanguage = "python" | "typescript" | "javascript";

export async function runCode(
  state: SandboxState,
  {
    code,
    argv,
    env,
    language,
  }: {
    code: string;
    argv?: string[] | null;
    env?: Record<string, string> | null;
    language?: CodeLanguage | null;
  }
): Promise<string> {
  if (argv && argv.length > 0)
    return "Code execution error: command line arguments (argv) are not supported. Hard-code the values in the code, pass them through env, or write the code to a file and run it with shellTool.";
  const sandbox = await getSandbox(state);
  const home = await getSandboxHome(state);
  // An isolated kernel starts clean for every run and is the only way to pass env per run.
  const result = await sandbox.runCode(code, {
    language: language ?? "python",
    isolated: true,
    cwd: home,
    env: env ?? {},
    timeoutSeconds: CODE_RUN_TIMEOUT_SECONDS,
  });
  const exitCode = result.process.exitCode ?? result.process.reason;
  const resultTexts = result.results
    .map((output) => output.text)
    .filter((text): text is string => !!text);
  return [
    `Code run exit code: ${exitCode}`,
    result.logs.stdout ? `Stdout: ${result.logs.stdout}` : "",
    result.logs.stderr ? `Stderr: ${result.logs.stderr}` : "",
    resultTexts.length > 0 ? `Result: ${resultTexts.join("\n")}` : "",
    result.error ? `Error: ${result.error.name}: ${result.error.value}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export async function runShellCommand(
  state: SandboxState,
  { shellCommand, env }: { shellCommand: string; env?: Record<string, string> | null }
): Promise<string> {
  const sandbox = await getSandbox(state);
  const home = await getSandboxHome(state);
  const result = await sandbox.exec(shellCommand, {
    cwd: home,
    env: env ?? {},
    executionTimeoutSeconds: SHELL_COMMAND_TIMEOUT_SECONDS,
  });
  const exitCode =
    result.reason === "exited" ? result.exitCode : `${result.reason}`;
  return [
    `Command exit code: ${exitCode}`,
    result.stdout ? `Stdout: ${result.stdout}` : "",
    result.stderr ? `Stderr: ${result.stderr}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export async function uploadFiles(
  state: SandboxState,
  files: { path: string; content: string }[]
): Promise<string> {
  const sandbox = await getSandbox(state);
  const home = await getSandboxHome(state);
  const encoder = new TextEncoder();
  const result = await sandbox.fs.writeMany(
    Object.fromEntries(
      files.map((file) => [
        resolveSandboxPath(home, file.path),
        encoder.encode(file.content),
      ])
    )
  );
  // Returned rather than thrown, so the agent sees which files failed and can retry them.
  if (result.errors.length > 0)
    return `Files create/upload error: some files could not be written: ${result.errors.join(
      "; "
    )}. Files written: ${result.files.map((f) => f.path).join(", ") || "none"}`;
  return `Successfully created or updated files: ${files
    .map((f) => f.path)
    .join(", ")}`;
}

export async function readFile(state: SandboxState, filePath: string): Promise<string> {
  const sandbox = await getSandbox(state);
  const home = await getSandboxHome(state);
  return sandbox.fs.readText(resolveSandboxPath(home, filePath));
}

export async function deleteFile(state: SandboxState, filePath: string): Promise<string> {
  const sandbox = await getSandbox(state);
  const home = await getSandboxHome(state);
  await sandbox.fs.remove(resolveSandboxPath(home, filePath));
  return `Successfully deleted file: ${filePath}`;
}

export async function createDirectory(
  state: SandboxState,
  directoryPath: string
): Promise<string> {
  const sandbox = await getSandbox(state);
  const home = await getSandboxHome(state);
  await sandbox.fs.mkdir(resolveSandboxPath(home, directoryPath), { mode: "0755" });
  return `Successfully created directory: ${directoryPath}`;
}

export async function deleteDirectory(
  state: SandboxState,
  directoryPath: string
): Promise<string> {
  const sandbox = await getSandbox(state);
  const home = await getSandboxHome(state);
  await sandbox.fs.remove(resolveSandboxPath(home, directoryPath), {
    recursive: true,
  });
  return `Successfully deleted directory: ${directoryPath}`;
}

export async function startDevServer(
  state: SandboxState,
  startCommand: string
): Promise<string> {
  const sandbox = await getSandbox(state);
  const home = await getSandboxHome(state);
  // A process name is unique while the process runs, so a restart stops the previous server first.
  const running = await sandbox.process.list({
    name: DEV_SERVER_PROCESS_NAME,
    state: "running",
  });
  for (const info of running.items) {
    const previous = sandbox.process.connect(info.id);
    await previous.kill({ escalateAfterSeconds: 5 });
    await previous.wait({ timeoutSeconds: 15 });
  }
  const handle = await sandbox.process.start(startCommand, {
    name: DEV_SERVER_PROCESS_NAME,
    cwd: home,
  });
  state.devServerProcessId = handle.id;
  return `Successfully ${
    running.items.length > 0 ? "restarted" : "started"
  } dev server with command: ${startCommand}`;
}

async function readAllLogs(handle: ProcessHandle) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await handle.logs(cursor ? { cursor } : {});
    for (const frame of page.items) {
      if (frame.channel === "stdout") stdout.push(frame.data);
      else if (frame.channel === "stderr") stderr.push(frame.data);
    }
    if (page.items.length === 0 || page.eof || !page.nextCursor || page.nextCursor === cursor)
      break;
    cursor = page.nextCursor;
  }
  return { stdout: stdout.join(""), stderr: stderr.join("") };
}

export async function checkDevServerHealth(state: SandboxState): Promise<string> {
  if (!state.devServerProcessId)
    return "No dev server has been started yet. Start it with startDevServerTool first.";
  const sandbox = await getSandbox(state);
  const handle = sandbox.process.connect(state.devServerProcessId);
  const info = await handle.get();
  const logs = await readAllLogs(handle);
  const status =
    info.state === "terminal"
      ? `stopped (${info.reason}${
          info.exitCode !== undefined ? `, exit code ${info.exitCode}` : ""
        })`
      : info.state;
  return `Dev server health check result:\nProcess state: ${status}\nStdout: ${logs.stdout}\nStderr: ${logs.stderr}`;
}

export async function getPreviewUrl(state: SandboxState, port: number): Promise<string> {
  const sandbox = await getSandbox(state);
  return (await sandbox.ports.previewLink(port)).url;
}
