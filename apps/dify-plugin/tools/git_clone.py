from collections.abc import Generator
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import get_sandbox, resolve_path, run


def _redact_url(url: str) -> str:
    """Strip embedded userinfo (user:token@host) so credentials aren't echoed back."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    if not (parts.username or parts.password):
        return url
    # Keep the netloc after the last '@' so only the userinfo is dropped while
    # valid host:port / IPv6 syntax (e.g. [::1]:8080) is preserved. parts.hostname
    # strips IPv6 brackets and parts.port can raise on a malformed port.
    host = parts.netloc.rsplit("@", 1)[-1]
    return urlunsplit((parts.scheme, host, parts.path, parts.query, parts.fragment))


class GitCloneTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        sandbox_id = tool_parameters.get("sandbox_id")
        if not sandbox_id:
            raise ValueError("sandbox_id is required")

        url = tool_parameters.get("url")
        if not url:
            raise ValueError("url is required")

        path = tool_parameters.get("path")
        if not path:
            raise ValueError("path is required")

        commit_id = tool_parameters.get("commit_id") or None
        # A commit id produces a detached checkout and overrides branch, so don't send both.
        branch = None if commit_id else (tool_parameters.get("branch") or None)
        username = tool_parameters.get("username") or None
        password = tool_parameters.get("password") or None

        async def clone(daytona: Any) -> str:
            sandbox = await get_sandbox(daytona, sandbox_id)
            target = await resolve_path(sandbox, path)
            await sandbox.git.clone(
                url,
                target,
                branch=branch,
                commit_id=commit_id,
                username=username,
                password=password,
            )
            return target

        path = run(self.runtime.credentials, clone)

        # Never echo embedded credentials back into tool output.
        safe_url = _redact_url(url)
        yield self.create_json_message({
            "success": True,
            "sandbox_id": sandbox_id,
            "url": safe_url,
            "path": path,
            "branch": branch,
            "commit_id": commit_id,
        })
        yield self.create_text_message(
            f"Repository '{safe_url}' cloned to '{path}' in sandbox '{sandbox_id}'."
        )
