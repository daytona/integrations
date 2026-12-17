from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import DELETED_STATES, get_sandbox, run


class DestroySandboxTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        sandbox_id = tool_parameters.get("sandbox_id")
        if not sandbox_id:
            raise ValueError("sandbox_id is required")

        async def destroy(daytona: Any) -> None:
            sandbox = await get_sandbox(daytona, sandbox_id, deleted_ok=True)
            # Destroying a sandbox that is already deleted (or being deleted) succeeds.
            if sandbox.state not in DELETED_STATES:
                await sandbox.delete(timeout=150)

        run(self.runtime.credentials, destroy)

        yield self.create_json_message({
            "success": True,
            "sandbox_id": sandbox_id,
        })
