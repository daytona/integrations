from typing import Any, Optional, Sequence
from unittest.mock import MagicMock, Mock

import pytest  # type: ignore
from daytona.v2 import (  # type: ignore
    InterpreterError,
    InterpreterLogs,
    InterpreterOutput,
    InterpreterProcess,
    InterpreterResult,
)
from langchain_core.messages import ToolMessage

from langchain_daytona_data_analysis.tools import DaytonaDataAnalysisTool

PNG_BASE64 = "iVBORw0KGgo" + "A" * 2_000_000


def _chart(text: Optional[str] = "<Figure size 640x480 with 1 Axes>") -> InterpreterOutput:
    data: dict = {"image/png": PNG_BASE64}
    if text is not None:
        data["text/plain"] = text
    return InterpreterOutput(data=data, is_main_result=False, text=text, png=PNG_BASE64)


def _respond(
    sandbox: MagicMock,
    stdout: str = "",
    results: Sequence[InterpreterOutput] = (),
    *,
    stderr: str = "",
    error: Optional[InterpreterError] = None,
    exit_code: Optional[int] = 0,
    reason: str = "exited",
) -> InterpreterResult:
    result = InterpreterResult(
        process=InterpreterProcess(reason=reason, exit_code=exit_code, process_id="proc_unit"),
        results=tuple(results),
        logs=InterpreterLogs(stdout=stdout, stderr=stderr),
        error=error,
    )
    sandbox.run_code.return_value = result
    return result


def _tool_call(tool: DaytonaDataAnalysisTool) -> Any:
    return tool.invoke(
        {
            "args": {"data_analysis_python_code": "print('done')"},
            "id": "call-1",
            "name": tool.name,
            "type": "tool_call",
        }
    )


def test_chart_image_data_stays_out_of_model_content(sandbox: MagicMock) -> None:
    result = _respond(
        sandbox,
        "done\n",
        [_chart(), _chart("<Figure size 1000x600\nwith 2 Axes>"), _chart(None)],
    )
    on_result = Mock()
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key", on_result=on_result)

    message = _tool_call(tool)

    assert isinstance(message, ToolMessage)
    assert message.content == (
        "done\n\n"
        "Generated 3 chart(s). The image data was passed to the application "
        "and is not included here:\n"
        "- Figure size 640x480 with 1 Axes\n"
        "- Figure size 1000x600 with 2 Axes\n"
        "- chart"
    )
    assert message.artifact is result
    on_result.assert_called_once_with(result)


def test_code_runs_in_a_fresh_kernel_in_the_home_directory(sandbox: MagicMock) -> None:
    _respond(sandbox, "5\n")
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    tool._run("x = 5\nx")

    sandbox.run_code.assert_called_once_with(
        tool._add_last_line_print("x = 5\nx"),
        language="python",
        isolated=True,
        cwd="/root",
        timeout=None,
    )


def test_code_timeout_is_passed_to_the_interpreter(sandbox: MagicMock) -> None:
    _respond(sandbox, "")
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key", code_timeout_seconds=30)

    tool._run("x = 1")

    assert sandbox.run_code.call_args.kwargs["timeout"] == 30


def test_invoke_with_args_returns_model_text(sandbox: MagicMock) -> None:
    _respond(sandbox, "Hello World\n")
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert tool.invoke({"data_analysis_python_code": "print('Hello World')"}) == "Hello World"


def test_stderr_and_displayed_text_reach_the_model(sandbox: MagicMock) -> None:
    table = InterpreterOutput(
        data={"text/plain": "   a\n0  1", "text/html": "<table></table>"},
        is_main_result=False,
        text="   a\n0  1",
        html="<table></table>",
    )
    _respond(sandbox, "out\n", [table], stderr="FutureWarning: soon\n")
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    content, _ = tool._run("display(df)")

    assert content == "out\nFutureWarning: soon\n   a\n0  1"


def test_run_without_output_says_so(sandbox: MagicMock) -> None:
    _respond(sandbox, "")
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    content, _ = tool._run("x = 1")

    assert content == "Python code executed successfully with no output."


def test_long_output_keeps_beginning_and_end(sandbox: MagicMock) -> None:
    _respond(sandbox, "HEAD" + "x" * 10_000 + "TAIL")
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key", max_output_chars=100)

    content, result = tool._run("print(df)")

    assert content.startswith("HEAD")
    assert content.endswith("TAIL")
    assert "\n... [9947 characters truncated] ...\n" in content
    assert len(content) <= 100
    assert len(result.logs.stdout) == 10_008


@pytest.mark.parametrize("limit", [1, 10, 37, 38, 39, 100, 5_000])
def test_truncation_never_exceeds_max_output_chars(sandbox: MagicMock, limit: int) -> None:
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key", max_output_chars=limit)

    assert len(tool._truncate("x" * 10_008)) <= limit


def test_failed_run_output_is_bounded_and_plain_text(sandbox: MagicMock) -> None:
    error = InterpreterError(
        name="ZeroDivisionError",
        value="division by zero",
        traceback=(
            "\x1b[31mZeroDivisionError\x1b[39m          Traceback (most recent call last)",
            "\x1b[32m----> \x1b[39m\x1b[32m2\x1b[39m \x1b[32m1\x1b[39m/\x1b[32m0\x1b[39m\n",
            "\x1b[31mZeroDivisionError\x1b[39m: division by zero",
        ),
    )
    result = _respond(sandbox, "row\n" * 5_000, error=error, exit_code=1)
    on_result = Mock()
    tool = DaytonaDataAnalysisTool(
        daytona_api_key="test-key", on_result=on_result, max_output_chars=200
    )

    content, artifact = tool._run("print(df); 1 / 0")

    assert content.startswith("Python code execution exited with code 1\nResult: row")
    assert content.endswith("----> 2 1/0\nZeroDivisionError: division by zero\n")
    assert "\x1b" not in content
    assert len(content) <= len("Python code execution exited with code 1\nResult: ") + 200
    assert artifact is result
    on_result.assert_not_called()


def test_failed_run_without_traceback_names_the_exception(sandbox: MagicMock) -> None:
    error = InterpreterError(name="SystemExit", value="3")
    _respond(sandbox, "", stderr="UserWarning: To exit\n", error=error, exit_code=1)
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    content, _ = tool._run("import sys; sys.exit(3)")

    assert content == (
        "Python code execution exited with code 1\nResult: UserWarning: To exit\nSystemExit: 3\n"
    )


def test_interrupted_run_is_reported_as_failure(sandbox: MagicMock) -> None:
    # What a run cut off by `code_timeout_seconds` returns: no error, KeyboardInterrupt.
    _respond(sandbox, "s\n", stderr="\nKeyboardInterrupt\n\n", exit_code=1)
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key", code_timeout_seconds=3)

    content, _ = tool._run("import time; time.sleep(30)")

    assert content.startswith("Python code execution exited with code 1\nResult: s\n")
    assert "KeyboardInterrupt" in content


def test_run_that_never_started_reports_its_reason(sandbox: MagicMock) -> None:
    _respond(sandbox, exit_code=None, reason="timed_out")
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key", code_timeout_seconds=1)

    content, _ = tool._run("x = 1")

    assert content == "Python code execution did not finish (timed_out)\nResult: "


def test_max_output_chars_must_be_positive(sandbox: MagicMock) -> None:
    with pytest.raises(ValueError):
        DaytonaDataAnalysisTool(daytona_api_key="test-key", max_output_chars=0)
