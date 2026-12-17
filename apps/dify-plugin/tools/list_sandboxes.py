from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import run, to_int

# Daytona caps the page size of a sandbox list.
MAX_PAGE_SIZE = 100


class ListSandboxesTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        limit_raw = tool_parameters.get("limit")
        limit = 50 if limit_raw in (None, "") else to_int(limit_raw, "limit")
        if limit <= 0:
            raise ValueError("limit must be a positive whole number")

        async def list_sandboxes(daytona: Any) -> list[dict[str, Any]]:
            # iter() walks the project page by page; stop once we have collected `limit`.
            result: list[dict[str, Any]] = []
            async for sb in daytona.iter(limit=min(limit, MAX_PAGE_SIZE)):
                result.append({
                    "id": sb.id,
                    "name": sb.name,
                    "state": sb.state,
                    "persistent": sb.persistent,
                })
                if len(result) >= limit:
                    break
            return result

        result = run(self.runtime.credentials, list_sandboxes)

        yield self.create_json_message({
            "sandboxes": result,
            "count": len(result),
        })
        if result:
            lines = [f"- {sb['id']} ({sb['state']})" for sb in result]
            yield self.create_text_message(
                f"Found {len(result)} sandbox(es):\n" + "\n".join(lines)
            )
        else:
            yield self.create_text_message("No sandboxes found.")
