from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import get_sandbox, resolve_path, run


class FindInFilesTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        sandbox_id = tool_parameters.get("sandbox_id")
        if not sandbox_id:
            raise ValueError("sandbox_id is required")

        path = tool_parameters.get("path")
        if not path:
            raise ValueError("path is required")

        pattern = tool_parameters.get("pattern")
        if not pattern:
            raise ValueError("pattern is required")

        async def grep(daytona: Any) -> tuple[str, Any]:
            sandbox = await get_sandbox(daytona, sandbox_id)
            root = await resolve_path(sandbox, path)
            # grep matches the literal text; each FileMatch has .file / .line / .content.
            return root, (await sandbox.fs.grep(root, pattern)).items

        root, results = run(self.runtime.credentials, grep)

        matches = [
            {
                "file": m.file,
                "line_number": m.line,
                "line_content": m.content,
            }
            for m in results
        ]

        yield self.create_json_message({
            "sandbox_id": sandbox_id,
            "path": root,
            "pattern": pattern,
            "matches": matches,
            "count": len(matches),
        })
