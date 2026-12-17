from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import MAX_FILE_SIZE, get_sandbox, resolve_path, run


class WriteFileTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        sandbox_id = tool_parameters.get("sandbox_id")
        if not sandbox_id:
            raise ValueError("sandbox_id is required")

        remote_path = tool_parameters.get("remote_path")
        if not remote_path:
            raise ValueError("remote_path is required")

        content = tool_parameters.get("content")
        if content is None:
            raise ValueError("content is required")

        encoded = content.encode("utf-8")
        if len(encoded) > MAX_FILE_SIZE:
            raise ValueError(
                f"Content size ({len(encoded)} bytes) exceeds maximum allowed size "
                f"({MAX_FILE_SIZE} bytes)."
            )

        async def write(daytona: Any) -> str:
            sandbox = await get_sandbox(daytona, sandbox_id)
            path = await resolve_path(sandbox, remote_path)
            # Creates missing parent directories.
            await sandbox.fs.write_bytes(path, encoded)
            return path

        path = run(self.runtime.credentials, write)

        yield self.create_json_message({
            "success": True,
            "sandbox_id": sandbox_id,
            "remote_path": path,
            "size_bytes": len(encoded),
        })
