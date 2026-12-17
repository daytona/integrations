from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import MAX_FILE_SIZE, get_sandbox, resolve_path, run


class ReadFileTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        sandbox_id = tool_parameters.get("sandbox_id")
        if not sandbox_id:
            raise ValueError("sandbox_id is required")

        remote_path = tool_parameters.get("remote_path")
        if not remote_path:
            raise ValueError("remote_path is required")

        async def read(daytona: Any) -> tuple[str, bytes]:
            sandbox = await get_sandbox(daytona, sandbox_id)
            path = await resolve_path(sandbox, remote_path)
            file_info = await sandbox.fs.stat(path)
            if file_info.size and file_info.size > MAX_FILE_SIZE:
                raise ValueError(
                    f"File size ({file_info.size} bytes) exceeds maximum allowed size "
                    f"({MAX_FILE_SIZE} bytes)."
                )
            return path, await sandbox.fs.read_bytes(path, max_response_bytes=MAX_FILE_SIZE)

        path, file_data = run(self.runtime.credentials, read)
        if len(file_data) > MAX_FILE_SIZE:
            raise ValueError(
                f"Downloaded file size ({len(file_data)} bytes) exceeds maximum allowed size "
                f"({MAX_FILE_SIZE} bytes)."
            )

        content = file_data.decode("utf-8")

        yield self.create_text_message(content)
        yield self.create_json_message({
            "success": True,
            "sandbox_id": sandbox_id,
            "remote_path": path,
            "size_bytes": len(file_data),
        })
