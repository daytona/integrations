"""The synchronous Daytona client refuses calls from a thread running an event loop
(Jupyter, async agents); the tool must still work there."""

import asyncio
from io import BytesIO
from typing import Any
from unittest.mock import DEFAULT, MagicMock

import pytest  # type: ignore
from daytona import Daytona, DaytonaConfig, DaytonaError  # type: ignore
from daytona.v2 import InterpreterLogs, InterpreterProcess, InterpreterResult  # type: ignore

from langchain_daytona_data_analysis.tools import DaytonaDataAnalysisTool

from .conftest import process_result


def test_sync_client_refuses_calls_from_a_running_loop() -> None:
    client = Daytona(DaytonaConfig(api_key="test-key"))

    async def call_in_loop() -> None:
        client.v2.get("sbx_unit")

    try:
        with pytest.raises(DaytonaError, match="cannot be called from a running event loop"):
            asyncio.run(call_in_loop())
    finally:
        client.close()


def _refuse_in_running_loop(*_args: Any, **_kwargs: Any) -> Any:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return DEFAULT
    raise RuntimeError("the synchronous client was called from a running event loop")


def test_tool_works_from_a_running_loop(
    daytona: MagicMock, client: MagicMock, sandbox: MagicMock
) -> None:
    sandbox.run_code.return_value = InterpreterResult(
        process=InterpreterProcess(reason="exited", exit_code=0, process_id="proc_unit"),
        logs=InterpreterLogs(stdout="Hello World\n"),
    )
    sandbox.fs.read_bytes.return_value = b"x"
    guarded = [
        client.create_from_build,
        client.get,
        client.delete,
        daytona.return_value.close,
        sandbox.exec,
        sandbox.run_code,
        sandbox.interpreter.create_context,
        sandbox.interpreter.delete_context,
        sandbox.process.connect,
        sandbox.fs.write_bytes,
        sandbox.fs.read_bytes,
        sandbox.fs.remove,
    ]
    for method in guarded:
        method.side_effect = _refuse_in_running_loop

    async def use_tool() -> None:
        tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")
        assert tool.invoke({"data_analysis_python_code": "print('Hello World')"}) == (
            "Hello World"
        )
        assert await tool.ainvoke({"data_analysis_python_code": "print('Hello World')"}) == (
            "Hello World"
        )
        file = BytesIO(b"x")
        file.name = "x.txt"
        uploaded = tool.upload_file(file, "")
        assert tool.download_file("x.txt") == b"x"
        tool.remove_uploaded_file(uploaded)
        sandbox.exec.return_value = process_result()
        tool.install_python_packages("polars")
        tool.get_sandbox()
        tool.close()

    asyncio.run(use_tool())

    for method in guarded:
        assert method.called, method
