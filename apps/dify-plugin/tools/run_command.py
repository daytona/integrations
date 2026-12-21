import json
from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import (
    create_sandbox,
    delete_quietly,
    get_sandbox,
    lifecycle_policy,
    resolve_path,
    run,
    to_int,
)


class RunCommandTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        credentials = self.runtime.credentials

        sandbox_id = tool_parameters.get("sandbox_id", "")

        command = tool_parameters.get("command")
        if not command:
            raise ValueError("command is required")
        cwd = tool_parameters.get("cwd") or None
        env_vars = self._parse_env_vars(tool_parameters.get("env_vars"))

        timeout = tool_parameters.get("timeout")
        timeout = None if timeout in (None, "") else to_int(timeout, "timeout")
        if timeout is not None and timeout < 0:
            raise ValueError("timeout must be greater than or equal to 0 (0 means no timeout)")

        async def run_command(daytona: Any) -> tuple[str, Any]:
            if sandbox_id:
                sandbox = await get_sandbox(daytona, sandbox_id)
            else:
                sandbox = await create_sandbox(
                    daytona,
                    credentials,
                    lifecycle_policy=lifecycle_policy(persistent=False),
                )
            try:
                if cwd:
                    workdir = await resolve_path(sandbox, cwd)
                else:
                    workdir = None
                # The sandbox kills the command when execution_timeout runs out.
                result = await sandbox.exec(
                    command, cwd=workdir, env=env_vars, execution_timeout=timeout or None
                )
                return sandbox.id, result
            finally:
                if not sandbox_id:
                    await delete_quietly(sandbox)

        used_sandbox_id, response = run(credentials, run_command)

        exit_code = response.exit_code
        output = response.output or ""
        if response.reason == "timed_out":
            output += f"\n[command timed out after {timeout} seconds]"
        if exit_code is None:
            # Killed by a signal or by the timeout, or the sandbox lost the process.
            exit_code = -1

        yield self.create_text_message(output or "(no output)")
        yield self.create_json_message({
            "exit_code": exit_code,
            "output": output,
            "stdout": response.stdout,
            "stderr": response.stderr,
            "sandbox_id": used_sandbox_id,
        })

    @staticmethod
    def _parse_env_vars(raw: Any) -> dict[str, str] | None:
        if not raw:
            return None
        if isinstance(raw, dict):
            return {str(k): str(v) for k, v in raw.items()}
        try:
            parsed = json.loads(raw)
        except (ValueError, TypeError) as e:
            raise ValueError(f"env_vars must be a JSON object string: {e}")
        if not isinstance(parsed, dict):
            raise ValueError("env_vars must be a JSON object")
        return {str(k): str(v) for k, v in parsed.items()}
