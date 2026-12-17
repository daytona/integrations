import mimetypes
import os
from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import MAX_FILE_SIZE, get_sandbox, resolve_path, run


class DownloadFileTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        sandbox_id = tool_parameters.get("sandbox_id")
        if not sandbox_id:
            raise ValueError("sandbox_id is required")

        remote_path = tool_parameters.get("remote_path")
        if not remote_path:
            raise ValueError("remote_path is required")

        async def download(daytona: Any) -> tuple[str, bytes]:
            sandbox = await get_sandbox(daytona, sandbox_id)
            path = await resolve_path(sandbox, remote_path)
            info = await sandbox.fs.stat(path)
            if info.size and info.size > MAX_FILE_SIZE:
                raise ValueError(
                    f"File size ({info.size} bytes) exceeds maximum allowed size "
                    f"({MAX_FILE_SIZE} bytes)."
                )
            return path, await sandbox.fs.read_bytes(path, max_response_bytes=MAX_FILE_SIZE)

        path, content = run(self.runtime.credentials, download)
        if len(content) > MAX_FILE_SIZE:
            raise ValueError(
                f"Downloaded file size ({len(content)} bytes) exceeds maximum allowed size "
                f"({MAX_FILE_SIZE} bytes)."
            )

        filename = os.path.basename(path) or "downloaded_file"
        mime_type, _ = mimetypes.guess_type(filename)
        if not mime_type:
            mime_type = "application/octet-stream"

        yield self.create_blob_message(
            blob=content,
            meta={"mime_type": mime_type, "filename": filename},
        )
        yield self.create_json_message({
            "success": True,
            "sandbox_id": sandbox_id,
            "remote_path": path,
            "size_bytes": len(content),
            "mime_type": mime_type,
            "filename": filename,
        })
