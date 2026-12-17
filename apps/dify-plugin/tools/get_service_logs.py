from collections.abc import Generator
from typing import Any

from daytona import DaytonaNotFoundError
from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import get_sandbox, run


class GetServiceLogsTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        sandbox_id = tool_parameters.get("sandbox_id")
        if not sandbox_id:
            raise ValueError("sandbox_id is required")

        session_id = tool_parameters.get("session_id")
        if not session_id:
            raise ValueError("session_id is required")

        cmd_id = tool_parameters.get("cmd_id") or None

        async def read_logs(daytona: Any) -> tuple[str, Any, list[Any]]:
            sandbox = await get_sandbox(daytona, sandbox_id)
            command_id = cmd_id
            if not command_id:
                try:
                    # Looks the session up by its name (or its process id).
                    session = await sandbox.process.get(session_id)
                except DaytonaNotFoundError as e:
                    raise ValueError(
                        f"Session '{session_id}' not found in sandbox '{sandbox_id}'. "
                        "Sessions end when the sandbox stops."
                    ) from e
                commands = (await sandbox.process.list(session_id=session.id)).items
                if not commands:
                    raise ValueError(
                        f"Could not determine cmd_id for session '{session_id}'. "
                        "Provide cmd_id explicitly (from start_service output)."
                    )
                command_id = max(commands, key=lambda c: c.created_at).id
            handle = sandbox.process.connect(command_id)
            try:
                info = await handle.get()
            except DaytonaNotFoundError as e:
                raise ValueError(
                    f"Command '{command_id}' not found in sandbox '{sandbox_id}'."
                ) from e
            frames: list[Any] = []
            cursor: str | None = None
            while True:
                page = await handle.logs(cursor=cursor)
                frames.extend(page.items)
                if page.eof or not page.items or page.next_cursor == cursor:
                    break
                cursor = page.next_cursor
            return command_id, info, frames

        cmd_id, info, frames = run(self.runtime.credentials, read_logs)

        stdout = "".join(f.data for f in frames if f.channel == "stdout")
        stderr = "".join(f.data for f in frames if f.channel == "stderr")
        # The frames keep the order the service wrote them in, across both streams.
        combined = "".join(f.data for f in frames if f.channel in ("stdout", "stderr"))

        yield self.create_text_message(combined or "(no output)")
        yield self.create_json_message({
            "session_id": session_id,
            "cmd_id": cmd_id,
            "sandbox_id": sandbox_id,
            "stdout": stdout,
            "stderr": stderr,
            "running": info.state != "terminal",
            "exit_code": info.exit_code,
        })
