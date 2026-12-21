# Coding Agent Example (AgentKit + Daytona)

## Overview

This project demonstrates a fully autonomous coding agent capable of performing software development tasks in a [Daytona](https://daytona.io) sandbox environment. The agent is built using [AgentKit](https://agentkit.inngest.com/) and leverages Daytona sandboxes for secure, isolated execution. The agent can create simple web apps, run tests, execute scripts, and more - all by reasoning about the user's request and automating the necessary steps.

## Features

- **Multi-language support:** The agent can use any language supported by Daytona sandboxes
- **Web app creation:** Automatically scaffolds and builds simple web applications.
- **Dev server orchestration:** Detects when a development server is needed, starts it, and generates a preview link for live app inspection.
- **File and directory management:** Creates, uploads, reads, and deletes files and directories as needed.
- **Script and test execution:** Runs arbitrary scripts and test suites.
- **Automated reasoning:** Plans and executes multi-step development workflows based on user prompts.
- **Debug logging:** Detailed agent flow tracking, disabled by default and enabled by setting `ENABLE_DEBUG_LOGS=true`.

## Requirements

- **Node.js:** Version 22.15 or higher is required.
- **Daytona SDK:** `@daytona/sdk` 2.x (`^2.13.0`), using the Daytona **v2** API (`daytona.v2`).
- **Daytona v0 API or self-hosted Daytona:** this app runs on the Daytona v2 API only, and the v2 API has no custom or self-hosted API URL. To stay on the v0 API, use the app at [`3bd4842`](https://github.com/daytona/integrations/tree/3bd48429d02d68d71bf1a335921298509c950143/apps/inngest-agentkit-coding-agent) (SDK 2.x, v0 namespace). The last version built on Daytona SDK 0.x, for a self-hosted Daytona, is the app at [`b69e306`](https://github.com/daytona/integrations/tree/b69e306b58fb2722acebd784c7c84f9ac8b7ede0/apps/inngest-agentkit-coding-agent).

## Environment Variables

To run the coding agent, you need to set the following environment variables:

- `DAYTONA_API_KEY`: Required for access to Daytona sandboxes. Get it from [Daytona Dashboard](https://app.daytona.io/dashboard/keys)
- `ANTHROPIC_API_KEY`: Because Anthropic is the default model provider, you must set `ANTHROPIC_API_KEY` in your environment. By default the agent uses `claude-haiku-4-5` model with a preset token limit. Newer Claude models (such as Claude Haiku 5.5 or Claude Sonnet 5) can return `thinking` content blocks, which `@inngest/agent-kit` 0.13.2 cannot parse (the run fails with `TypeError: acc is not iterable`), and AgentKit does not forward a `thinking` setting to turn them off. Keep `claude-haiku-4-5` until AgentKit supports them.

> [!Note] 
> You can change the token setting and the model (see all available Anthropic models at [AgentKit Supported Models](https://agentkit.inngest.com/concepts/models#list-of-supported-models)). To use a different model provider, follow the instructions at [AgentKit Model Setup](https://agentkit.inngest.com/concepts/models#create-a-model-instance).

Optional sandbox settings:

- `DAYTONA_IMAGE`: The image the sandbox starts from. A registry reference (it contains `:` or `/`, for example `node:24-bookworm`) is pulled into your Daytona project first; any other value is used as the name or ID of an image that already exists in your project. When unset, the app builds `node:22-bookworm` plus `python3-venv` (needed by the Python code interpreter). Daytona reuses that build, so only the first run waits for it. A custom image needs Node.js and npm for the web apps the agent creates, and Python 3 with `venv` (or `ipykernel`) for Python code runs.
- `DAYTONA_SANDBOX_TIMEOUT_SECONDS`: The maximum lifetime of the sandbox, after which Daytona deletes it. Default: `3600` (1 hour).
- `DAYTONA_SANDBOX_IDLE_TIMEOUT_SECONDS`: Daytona deletes the sandbox after this many seconds without activity (tool calls or authenticated preview requests). Default: `900` (15 minutes).

See the `.env.example` file for the exact structure and variable names. Copy `.env.example` to `.env` and fill in your API keys before running the agent.


## Getting Started

Before proceeding with either Local or Docker setup, complete the following steps:
1. Clone this repository to your local machine
2. Change into the app directory: `cd apps/inngest-agentkit-coding-agent`
3. Copy `.env.example` to `.env` and add your API keys

### 1. Local Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Run the agent:

   ```bash
   npm run start
   ```

### 2. Docker Setup

> [!Note]
> Your `.env` file is intentionally excluded from the image (via `.dockerignore`), so your API keys are never baked into the build. They are injected at runtime with `--env-file` instead (see the run command below).

1. Build the Docker image:

   ```bash
   docker buildx build . -t coding-agent
   ```

2. Run the container (API keys are injected at runtime from your `.env`):

   ```bash
   docker run --rm -it --env-file .env coding-agent
   ```


## Configuration

- **Prompt Setting:** The main prompt for the agent is configured in the `network.run(...)` call inside [`src/index.ts`](src/index.ts). You can edit this prompt to change the agent's task or try different app ideas and workflows.

- **Debug Logs:** Detailed agent flow tracking is disabled by default. Enable it by setting `ENABLE_DEBUG_LOGS=true` in your environment (for example, in your `.env` file). This will log all agent iterations and tool actions for transparency and troubleshooting.

## Sandbox Behavior

- **Lifecycle:** Every sandbox is created with an explicit lifecycle policy: Daytona deletes it after `DAYTONA_SANDBOX_TIMEOUT_SECONDS` (default 1 hour) or after `DAYTONA_SANDBOX_IDLE_TIMEOUT_SECONDS` without activity (default 15 minutes), whichever comes first. When the agent finishes without reporting a dev server port (`DEV_SERVER_PORT=<port>` in its output), the app deletes the sandbox right away. When it reports one, the sandbox stays up for the preview until one of these limits deletes it.
- **Workspace:** The agent works in the sandbox user's home directory (`/root` on the default image). Relative paths in the file tools are resolved against it, and shell commands, code runs and the dev server start in it.
- **Code runs:** Each `codeRunTool` call runs in a fresh, isolated interpreter (`python` by default, or `typescript`/`javascript`), with a 300-second limit. Command-line arguments (`argv`) are not supported; the tool returns an error message telling the agent to use `env` or a script file instead. Shell commands are stopped after 600 seconds.
- **Dev server:** The dev server runs as a background process named `start-dev-server`. Starting it again stops the previous one first, and the health check reports whether the process is still running together with its output. The preview link reaches only servers that listen on all interfaces (`0.0.0.0`), and Vite also needs `server.allowedHosts: true`, because preview requests arrive with a host name it doesn't know; the agent's system prompt tells it to do both.
- **Preview link:** The printed preview link is private. Open it in a browser signed in to your Daytona account, or send the `X-Daytona-Preview-Token` header from `sandbox.ports.previewLink(port)`. To share the app with someone without a Daytona account, create a signed link with `sandbox.ports.signedPreviewLink(port, { expiresInSeconds })`.

## Example Usage

To showcase the agent, try running the default prompt in `src/index.ts`:

```typescript
const result = await network.run(
  `Create a minimal React app called "Notes" that lets users add, view, and delete notes. Each note should have a title and content. Use Create React App or Vite for setup. Include a simple UI with a form to add notes and a list to display them.`
);
```


The agent will:
- Scaffold the app
- Install dependencies
- Start the dev server
- Generate a preview link for you to view the app

You can inspect the terminal logs to monitor what the agent is doing, observe its evolution, and see how it corrects mistakes from errors during the process.

When the agent finishes, you should see terminal output like:

> ✔️ App is ready!
> Preview: https://5173-&lt;sandbox&gt;.ash-1.daytonaproxy03.net/

You can view the app on the given preview link above. The image below shows the result generated in this run:

![Notes App Demo](./assets/notes-app-demo.png)

## License

ISC

## References

- [AgentKit](https://agentkit.inngest.com/)
- [Daytona](https://daytona.io)
