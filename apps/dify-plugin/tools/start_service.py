import uuid
from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from daytona import DaytonaError

from _client import get_sandbox, run


class StartServiceTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        sandbox_id = tool_parameters.get("sandbox_id")
        if not sandbox_id:
            raise ValueError("sandbox_id is required")

        command = tool_parameters.get("command")
        if not command:
            raise ValueError("command is required")

        # A UUID keeps sessions unique even when several services are started in
        # the same sandbox within the same second (int(time.time()) collided).
        session_id = f"svc-{uuid.uuid4().hex}"

        async def start(daytona: Any) -> str:
            sandbox = await get_sandbox(daytona, sandbox_id)
            # The session's name is the session_id get_service_logs looks it up by.
            session = await sandbox.process.create_session(name=session_id)
            try:
                # Queues the command in the session's shell and returns without waiting.
                # Its log is kept until the session is deleted, so the output of a service
                # that has exited can still be read.
                handle = await session.start(command, keep_logs="until_cleanup")
            except BaseException:
                # Keep session creation transactional: drop the empty session if the
                # command failed to launch so failures don't accumulate stale sessions.
                try:
                    await session.delete()
                except DaytonaError:
                    pass
                raise
            return handle.id

        cmd_id = run(self.runtime.credentials, start)

        yield self.create_json_message({
            "session_id": session_id,
            "cmd_id": cmd_id,
            "sandbox_id": sandbox_id,
            "command": command,
        })
        yield self.create_text_message(
            f"Service started in session '{session_id}' (cmd_id: {cmd_id}). "
            f"Use get_service_logs with this session_id to retrieve output."
        )
