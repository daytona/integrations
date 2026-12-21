import base64
import re
from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from daytona.v2 import InterpreterOutput, InterpreterResult

from _client import create_sandbox, delete_quietly, get_sandbox, lifecycle_policy, run

LANGUAGES = ("python", "typescript", "javascript")

_ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def _join_output(*parts: str | None) -> str:
    """Concatenate output streams, each ending on its own line."""
    return "".join(part if part.endswith("\n") else part + "\n" for part in parts if part)


def _is_chart(output: InterpreterOutput) -> bool:
    return any(str(mime).startswith("image/") for mime in output.data)


def _chart_image(output: InterpreterOutput) -> tuple[str, bytes] | None:
    """The chart's image as (MIME type, bytes): PNG when there is one, else the first other image.

    SVG comes as text, the other image types base64-encoded.
    """
    mimes = sorted(
        (str(mime) for mime in output.data if str(mime).startswith("image/")),
        key=lambda mime: mime != "image/png",
    )
    for mime in mimes:
        value = output.data[mime]
        if isinstance(value, str) and value:
            return mime, value.encode() if mime == "image/svg+xml" else base64.b64decode(value)
    return None


def _error_text(result: InterpreterResult) -> str:
    """The traceback of a failed run as plain text (the kernel colors it with ANSI codes)."""
    error = result.error
    if error is None:
        return ""
    lines = [_ANSI_ESCAPE.sub("", line).rstrip("\n") for line in error.traceback]
    text = "\n".join(line for line in lines if line)
    return text or f"{error.name}: {error.value}"


class RunCodeTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        credentials = self.runtime.credentials

        code = tool_parameters.get("code")
        if not code:
            raise ValueError("code is required")

        sandbox_id = tool_parameters.get("sandbox_id", "")
        language = tool_parameters.get("language") or "python"
        if language not in LANGUAGES:
            raise ValueError(
                f"Invalid language: {language}. Must be python, typescript, or javascript."
            )

        async def run_code(daytona: Any) -> tuple[str, InterpreterResult]:
            if sandbox_id:
                sandbox = await get_sandbox(daytona, sandbox_id)
            else:
                sandbox = await create_sandbox(
                    daytona,
                    credentials,
                    lifecycle_policy=lifecycle_policy(persistent=False),
                )
            try:
                # A throwaway interpreter context per call: each call starts with fresh
                # interpreter state, as on Daytona v0, and runs from different workflows
                # sharing a sandbox do not see each other's variables. Files persist.
                result = await sandbox.run_code(code, language=language, isolated=True)
                return sandbox.id, result
            finally:
                if not sandbox_id:
                    await delete_quietly(sandbox)

        used_sandbox_id, result = run(credentials, run_code)

        charts_meta: list[dict[str, Any]] = []
        texts: list[str] = []
        for output in result.results:
            if not _is_chart(output):
                if output.text:
                    texts.append(output.text)
                continue
            image = _chart_image(output)
            if image:
                mime, blob = image
                yield self.create_blob_message(blob=blob, meta={"mime_type": mime})
            charts_meta.append({
                "mime_types": sorted(mime for mime in output.data if mime.startswith("image/")),
                "description": output.text,
            })

        exit_code = result.process.exit_code
        if exit_code is None:
            # The run did not finish: the kernel was lost or the process was killed.
            exit_code = -1
        elif exit_code == 0 and result.error is not None:
            exit_code = 1
        output_text = _join_output(
            result.logs.stdout, result.logs.stderr, *texts, _error_text(result)
        )

        yield self.create_text_message(output_text or "(no output)")
        yield self.create_json_message({
            "exit_code": exit_code,
            "output": output_text,
            "sandbox_id": used_sandbox_id,
            "charts_count": len(charts_meta),
            "charts": charts_meta,
        })
