import base64
import dataclasses
import json
import re
from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from daytona import DaytonaError
from daytona.v2 import InterpreterOutput, InterpreterResult

from _client import create_sandbox, delete_quietly, get_sandbox, lifecycle_policy, run

LANGUAGES = ("python", "typescript", "javascript")

_ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def _join_output(*parts: str | None) -> str:
    """Concatenate output streams, each ending on its own line."""
    return "".join(part if part.endswith("\n") else part + "\n" for part in parts if part)


def _is_chart(output: InterpreterOutput) -> bool:
    return any(str(mime).startswith("image/") for mime in output.data)


def _error_text(result: InterpreterResult) -> str:
    """The traceback of a failed run as plain text (the kernel colors it with ANSI codes)."""
    error = result.error
    if error is None:
        return ""
    lines = [_ANSI_ESCAPE.sub("", line).rstrip("\n") for line in error.traceback]
    text = "\n".join(line for line in lines if line)
    return text or f"{error.name}: {error.value}"


def _output_from_payload(payload: Any, channel: str) -> InterpreterOutput | None:
    if not isinstance(payload, dict):
        return None
    bundle = payload.get("data")
    if not isinstance(bundle, dict):
        bundle = payload
    data = {str(mime): value for mime, value in bundle.items()}

    def text(mime: str) -> str | None:
        value = data.get(mime)
        return value if isinstance(value, str) else None

    return InterpreterOutput(
        data=data,
        is_main_result=channel == "execute_result",
        text=text("text/plain"),
        html=text("text/html"),
        png=text("image/png"),
        svg=text("image/svg+xml"),
        json=data.get("application/json"),
    )


def _outputs_from_frames(frames: list[Any]) -> list[InterpreterOutput]:
    """Rebuild a run's rich outputs from its log frames, joining outputs split across frames."""
    outputs = []
    channel, buffer = "", ""
    for frame in frames:
        if frame.channel not in ("display", "execute_result"):
            continue
        if frame.channel != channel:
            channel, buffer = frame.channel, ""
        buffer += frame.data
        try:
            payload = json.loads(buffer)
        except ValueError:
            continue
        output = _output_from_payload(payload, channel)
        if output is not None:
            outputs.append(output)
        buffer = ""
    return outputs


async def _with_split_outputs(sandbox: Any, result: InterpreterResult) -> InterpreterResult:
    """Recover rich outputs (charts) that `run_code` dropped.

    The sandbox splits an output larger than 64 KiB across several log frames, and the
    SDK parses each frame on its own, so a chart of more than about 48 KB is missing from
    `result.results` (daytona/clients#975). Reading the run's log again (an explicit
    context keeps it) and joining the frames restores it.
    """
    process_id = result.process.process_id
    if process_id is None:
        return result
    try:
        handle = sandbox.process.connect(process_id)
        frames: list[Any] = []
        cursor: str | None = None
        while True:
            page = await handle.logs(cursor=cursor)
            frames.extend(page.items)
            if page.eof or not page.items or page.next_cursor == cursor:
                break
            cursor = page.next_cursor
    except DaytonaError:
        return result
    outputs = _outputs_from_frames(frames)
    if len(outputs) <= len(result.results):
        return result
    return dataclasses.replace(result, results=tuple(outputs))


async def _run_code(sandbox: Any, code: str, language: str) -> InterpreterResult:
    """Run code in a throwaway interpreter context, like a fresh `python main.py`.

    Each call starts with fresh interpreter state, as on Daytona v0; files persist.
    """
    context = await sandbox.interpreter.create_context(language=language)
    try:
        result = await sandbox.run_code(code, context=context)
        return await _with_split_outputs(sandbox, result)
    finally:
        try:
            await sandbox.interpreter.delete_context(context)
        except DaytonaError:
            pass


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
                return sandbox.id, await _run_code(sandbox, code, language)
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
            png = output.data.get("image/png")
            if isinstance(png, str) and png:
                yield self.create_blob_message(
                    blob=base64.b64decode(png), meta={"mime_type": "image/png"}
                )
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
