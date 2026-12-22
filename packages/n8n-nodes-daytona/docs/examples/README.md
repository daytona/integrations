# Example workflows

Three importable n8n workflow JSONs demonstrating common Daytona node patterns. They use node version 2 (Daytona v2 API).

## How to import

In n8n: **Workflows → Import from File** → select the JSON. After import, click each Daytona node and re-pick your credential (n8n needs you to select your actual credential from the dropdown; the workflow's saved credential ID won't match yours).

## Workflows

### `run-python-ephemeral.json`

The simplest possible code-execution workflow. AI agents and ad-hoc analysis use this pattern.

```
Manual Trigger → Daytona.RunCode (ephemeral, python)
```

A single Daytona node creates a temporary non-persistent sandbox, runs Python, and deletes the sandbox afterwards. A few seconds end to end.

### `clone-build-download.json`

CI-style flow that creates a sandbox, uses it across the workflow steps, and deletes it.

```
Manual Trigger → Sandbox.Create → Git.Clone → Code.RunCommand (build) → File.Download → Sandbox.Delete
```

Demonstrates passing `sandboxId` between operations using `={{ $('Create Sandbox').item.json.id }}` expressions, and cleanup via Sandbox.Delete on the success path. The sandbox is created with a 1-hour lifetime and a 15-minute idle timeout, so the platform deletes it even when a mid-workflow error skips the Delete node; for production, also route failures into a Sandbox.Delete (for example via an error branch).

### `web-app-with-preview.json`

Run a web service in a sandbox and return a shareable preview URL.

```
Manual Trigger → Sandbox.Create → Code.RunCommand (start server) → Sandbox.GetPreviewUrl
```

The server binds `0.0.0.0` so the preview proxy can reach it. The sandbox has a 1-hour lifetime and a 30-minute idle timeout, after which it is deleted (the preview URL stops working then). The Get Preview URL node returns a signed URL with the token embedded, valid for 1 hour: share it directly without custom headers. Add a Sandbox.Delete node to free the sandbox earlier.
