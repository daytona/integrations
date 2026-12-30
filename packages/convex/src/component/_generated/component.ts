/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    executions: {
      get: FunctionReference<
        "query",
        "internal",
        { executionId: string },
        null | {
          _creationTime: number;
          _id: string;
          cancelRequestedAt?: number;
          commandId?: string;
          cwd?: string;
          error?: string;
          exitCode?: number;
          finishedAt?: number;
          input: string;
          kind: "command" | "code";
          logCursor?: string;
          onComplete?: string;
          onCompleteContext?: any;
          processId?: string;
          result?: string;
          sandboxId: string;
          sessionId?: string;
          startedAt: number;
          status: "running" | "completed" | "failed" | "cancelled";
        },
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        { limit?: number; sandboxId: string },
        Array<{
          _creationTime: number;
          _id: string;
          cancelRequestedAt?: number;
          commandId?: string;
          cwd?: string;
          error?: string;
          exitCode?: number;
          finishedAt?: number;
          input: string;
          kind: "command" | "code";
          logCursor?: string;
          onComplete?: string;
          onCompleteContext?: any;
          processId?: string;
          result?: string;
          sandboxId: string;
          sessionId?: string;
          startedAt: number;
          status: "running" | "completed" | "failed" | "cancelled";
        }>,
        Name
      >;
      purge: FunctionReference<
        "mutation",
        "internal",
        { olderThanMs: number; sandboxId?: string },
        { deleted: number; hasMore: boolean },
        Name
      >;
    };
    files: {
      deleteFile: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          path: string;
          recursive?: boolean;
          sandboxId: string;
        },
        null,
        Name
      >;
      listFiles: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          path: string;
          sandboxId: string;
        },
        Array<{
          isDir: boolean;
          modTime?: string;
          name: string;
          size?: number;
        }>,
        Name
      >;
      readFile: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          path: string;
          sandboxId: string;
        },
        string,
        Name
      >;
      readFileBytes: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          path: string;
          sandboxId: string;
        },
        ArrayBuffer,
        Name
      >;
      writeFile: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          content: string;
          path: string;
          sandboxId: string;
        },
        null,
        Name
      >;
      writeFileBytes: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          content: ArrayBuffer;
          path: string;
          sandboxId: string;
        },
        null,
        Name
      >;
    };
    process: {
      cancelExecution: FunctionReference<
        "action",
        "internal",
        { apiUrl?: string; executionId: string },
        null,
        Name
      >;
      run: FunctionReference<
        "action",
        "internal",
        {
          autoStart?: boolean;
          command: string;
          config: { apiKey: string; apiUrl?: string };
          cwd?: string;
          envs?: Record<string, string>;
          sandboxId: string;
          timeoutSeconds?: number;
        },
        {
          executionId: string;
          exitCode: number;
          result: string;
          stderr: string;
          stdout: string;
        },
        Name
      >;
      runBackground: FunctionReference<
        "action",
        "internal",
        {
          apiUrl?: string;
          autoStart?: boolean;
          command: string;
          cwd?: string;
          envs?: Record<string, string>;
          maxPollMs?: number;
          minPollMs?: number;
          onComplete?: string;
          onCompleteContext?: any;
          sandboxId: string;
        },
        { executionId: string },
        Name
      >;
      runCode: FunctionReference<
        "action",
        "internal",
        {
          argv?: Array<string>;
          autoStart?: boolean;
          code: string;
          config: { apiKey: string; apiUrl?: string };
          envs?: Record<string, string>;
          isolated?: boolean;
          language: string;
          sandboxId: string;
          timeoutSeconds?: number;
        },
        {
          error?: { name: string; traceback: string; value: string };
          executionId: string;
          exitCode: number;
          outputs: Array<Record<string, any>>;
          result: string;
          stderr: string;
          stdout: string;
        },
        Name
      >;
    };
    sandboxes: {
      create: FunctionReference<
        "action",
        "internal",
        {
          autoArchiveInterval?: number;
          autoDeleteInterval?: number;
          autoStopInterval?: number;
          config: { apiKey: string; apiUrl?: string };
          cpu?: number;
          disk?: number;
          envVars?: Record<string, string>;
          idempotencyKey?: string;
          image?: string;
          imageRef?: string;
          imageTimeoutMs?: number;
          labels?: Record<string, string>;
          lifetimeSeconds?: number;
          memory?: number;
          name?: string;
          persistent?: boolean;
          public?: boolean;
          queueTimeoutSeconds?: number;
          region?: string;
          snapshot?: string;
          target?: string;
          user?: string;
          userKey?: string;
          volumes?: Array<{
            mountPath: string;
            readOnly?: boolean;
            subpath?: string;
            volume: string;
          }>;
          wait?: boolean;
          waitTimeoutMs?: number;
        },
        { sandboxId: string; state: string },
        Name
      >;
      exposePort: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          port: number;
          public: boolean;
          sandboxId: string;
        },
        { port: number; public: boolean; url: string },
        Name
      >;
      get: FunctionReference<
        "query",
        "internal",
        { sandboxId: string },
        null | {
          _creationTime: number;
          _id: string;
          createdAt: number;
          image?: string;
          labels?: Record<string, string>;
          lastError?: string;
          name?: string;
          persistent?: boolean;
          public?: boolean;
          region?: string;
          remoteUpdatedAt?: number;
          sandboxId: string;
          snapshot?: string;
          state: string;
          status?: string;
          target?: string;
          updatedAt: number;
          userKey?: string;
        },
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        { limit?: number; state?: string; userKey?: string },
        Array<{
          _creationTime: number;
          _id: string;
          createdAt: number;
          image?: string;
          labels?: Record<string, string>;
          lastError?: string;
          name?: string;
          persistent?: boolean;
          public?: boolean;
          region?: string;
          remoteUpdatedAt?: number;
          sandboxId: string;
          snapshot?: string;
          state: string;
          status?: string;
          target?: string;
          updatedAt: number;
          userKey?: string;
        }>,
        Name
      >;
      listPaginated: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          state?: string;
          userKey?: string;
        },
        any,
        Name
      >;
      pause: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          sandboxId: string;
          waitTimeoutMs?: number;
        },
        { sandboxId: string; state: string },
        Name
      >;
      previewUrl: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          expiresInSeconds?: number;
          port: number;
          sandboxId: string;
          signed?: boolean;
        },
        { expiresAt?: string; port: number; token?: string; url: string },
        Name
      >;
      purge: FunctionReference<
        "mutation",
        "internal",
        { olderThanMs: number },
        { deleted: number; hasMore: boolean },
        Name
      >;
      refresh: FunctionReference<
        "action",
        "internal",
        { config: { apiKey: string; apiUrl?: string }; sandboxId: string },
        null | { sandboxId: string; state: string },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        { config: { apiKey: string; apiUrl?: string }; sandboxId: string },
        null,
        Name
      >;
      start: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          queueTimeoutSeconds?: number;
          sandboxId: string;
          waitTimeoutMs?: number;
        },
        { sandboxId: string; state: string },
        Name
      >;
      stop: FunctionReference<
        "action",
        "internal",
        {
          config: { apiKey: string; apiUrl?: string };
          sandboxId: string;
          waitTimeoutMs?: number;
        },
        { sandboxId: string; state: string },
        Name
      >;
    };
  };
