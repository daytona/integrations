from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import get_sandbox, run, to_int


class GetPreviewUrlTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        sandbox_id = tool_parameters.get("sandbox_id")
        if not sandbox_id:
            raise ValueError("sandbox_id is required")

        port = tool_parameters.get("port")
        if port is None:
            raise ValueError("port is required")
        port = to_int(port, "port")
        if not (1 <= port <= 65535):
            raise ValueError(f"Invalid port number: {port}")

        async def preview_link(daytona: Any) -> Any:
            sandbox = await get_sandbox(daytona, sandbox_id)
            # Exposes the port (privately) if it is not exposed yet.
            return await sandbox.ports.preview_link(port)

        preview = run(self.runtime.credentials, preview_link)

        yield self.create_json_message({
            "url": preview.url,
            "token": preview.token,
            "token_expires_at": preview.expires_at.isoformat() if preview.expires_at else None,
            "port": port,
            "sandbox_id": sandbox_id,
        })
