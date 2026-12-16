"""Live tests for the Daytona ADK tools (Daytona v2 API)."""

import asyncio
import os
import time
import uuid
from typing import Generator
from unittest.mock import MagicMock

import pytest

from daytona_adk import DaytonaPlugin
from daytona_adk.tools import (
    ExecuteCodeTool,
    ExecuteCommandTool,
    ReadFileTool,
    StartLongRunningCommandTool,
    UploadFileTool,
)

# Skip the whole module without credentials: every test uses the live-sandbox fixture.
pytestmark = pytest.mark.skipif(
    not os.environ.get("DAYTONA_API_KEY"),
    reason="DAYTONA_API_KEY not set; these tests require a live Daytona backend",
)


@pytest.fixture(scope="module")
def plugin() -> Generator[DaytonaPlugin, None, None]:
    """Create a DaytonaPlugin instance shared across tests.

    The first tool call creates the sandbox. Each test runs in its own event loop,
    so the later tests also exercise reattaching to the sandbox from a new loop.
    """
    p = DaytonaPlugin(
        sandbox_name=f"adk-test-{uuid.uuid4().hex[:8]}",
        env_vars={"TEST_ENV": "test_value", "DEBUG": "true"},
        labels={"test": "integration", "project": "daytona-adk"},
        auto_stop_interval=30,
        max_lifetime_seconds=1800,
    )
    yield p
    p.destroy_sandbox()


async def _wait_for_log(plugin: DaytonaPlugin, process_id: str, text: str) -> str:
    """Poll a background process's logs until ``text`` appears, then stop the process."""
    sandbox = await plugin.ensure_sandbox()
    handle = sandbox.process.connect(process_id)
    deadline = time.monotonic() + 10
    output = ""
    while text not in output and time.monotonic() < deadline:
        output = "".join(frame.data for frame in (await handle.logs()).items)
        await asyncio.sleep(0.2)
    await handle.kill()
    return output


@pytest.fixture
def mock_tool_context() -> MagicMock:
    """Create a mock ToolContext - our tools don't use it."""
    return MagicMock()


class TestExecuteCodeTool:
    """Tests for ExecuteCodeTool."""

    @pytest.mark.asyncio
    async def test_execute_python_code(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test executing Python code."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={"code": "print('hello world')"},
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] == 0
        assert "hello world" in result["result"]

    @pytest.mark.asyncio
    async def test_execute_python_with_env(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test executing Python code with environment variables."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={
                "code": "import os; print(os.environ.get('MY_VAR', 'not found'))",
                "env": {"MY_VAR": "test_value"},
            },
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] == 0
        assert "test_value" in result["result"]

    @pytest.mark.asyncio
    async def test_execute_javascript_code(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test executing JavaScript code."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={
                "code": "console.log('hello from js')",
                "language": "javascript",
            },
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] == 0
        assert "hello from js" in result["result"]

    @pytest.mark.asyncio
    async def test_execute_typescript_code(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test executing TypeScript code."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={
                "code": "const msg: string = 'hello from ts'; console.log(msg)",
                "language": "typescript",
            },
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] == 0
        assert "hello from ts" in result["result"]

    @pytest.mark.asyncio
    async def test_execute_python_with_argv(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test that argv reaches sys.argv."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={"code": "import sys; print(sys.argv[1:])", "argv": ["a b", "c"]},
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] == 0
        assert "['a b', 'c']" in result["result"]

    @pytest.mark.asyncio
    async def test_execute_javascript_with_env_and_argv(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test that env and argv reach JavaScript code."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={
                "code": "console.log(process.env.MY_VAR, JSON.stringify(process.argv.slice(2)))",
                "language": "javascript",
                "env": {"MY_VAR": "js_value"},
                "argv": ["x", "y z"],
            },
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] == 0
        assert 'js_value ["x","y z"]' in result["result"]

    @pytest.mark.asyncio
    async def test_execute_python_exception(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test that an exception gives a non-zero exit code and its traceback."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={"code": "print('before')\n1/0"},
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] != 0
        assert "before" in result["result"]
        assert "ZeroDivisionError" in result["result"]

    @pytest.mark.asyncio
    async def test_execute_python_sys_exit(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test that sys.exit(n) reports n."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={"code": "import sys; sys.exit(3)"},
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] == 3

    @pytest.mark.asyncio
    async def test_execute_python_syntax_error(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test Python code with syntax error."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={"code": "print('unclosed"},
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] != 0 or "error" in result

    @pytest.mark.asyncio
    async def test_execute_unsupported_language(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test unsupported language returns error."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={"code": "code", "language": "ruby"},
            tool_context=mock_tool_context,
        )
        assert "error" in result
        assert "Unsupported language" in result["error"]

    @pytest.mark.asyncio
    async def test_execute_python_with_timeout(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test Python code execution with timeout."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={
                "code": "import time; time.sleep(10)",
                "language": "python",
                "timeout": 2,
            },
            tool_context=mock_tool_context,
        )
        # Should timeout and return error
        assert result["exit_code"] != 0 and "error" in result


    @pytest.mark.asyncio
    async def test_execute_javascript_with_timeout(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test that an interrupted JavaScript run reports a timeout."""
        tool = ExecuteCodeTool(plugin)
        result = await tool.run_async(
            args={
                "code": "await new Promise((resolve) => setTimeout(resolve, 10000))",
                "language": "javascript",
                "timeout": 2,
            },
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] != 0 and "error" in result


class TestExecuteCommandTool:
    """Tests for ExecuteCommandTool."""

    @pytest.mark.asyncio
    async def test_execute_simple_command(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test executing a simple shell command."""
        tool = ExecuteCommandTool(plugin)
        result = await tool.run_async(
            args={"command": "echo 'hello shell'"},
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] == 0
        assert "hello shell" in result["result"]

    @pytest.mark.asyncio
    async def test_execute_command_with_cwd(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test executing command with working directory."""
        tool = ExecuteCommandTool(plugin)
        result = await tool.run_async(
            args={"command": "pwd", "cwd": "/tmp"},
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] == 0
        assert "/tmp" in result["result"]

    @pytest.mark.asyncio
    async def test_execute_command_with_env(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test executing command with environment variables."""
        tool = ExecuteCommandTool(plugin)
        result = await tool.run_async(
            args={
                "command": "echo $TEST_VAR",
                "env": {"TEST_VAR": "env_test"},
            },
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] == 0
        assert "env_test" in result["result"]

    @pytest.mark.asyncio
    async def test_execute_failing_command(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test command that fails."""
        tool = ExecuteCommandTool(plugin)
        result = await tool.run_async(
            args={"command": "exit 1"},
            tool_context=mock_tool_context,
        )
        assert result["exit_code"] != 0

    @pytest.mark.asyncio
    async def test_execute_command_with_timeout(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test command execution with timeout."""
        tool = ExecuteCommandTool(plugin)
        result = await tool.run_async(
            args={
                "command": "sleep 10",
                "timeout": 2,
            },
            tool_context=mock_tool_context,
        )
        # Should timeout and return error
        assert result["exit_code"] != 0 and "error" in result


class TestUploadFileTool:
    """Tests for UploadFileTool."""

    @pytest.mark.asyncio
    async def test_upload_file(self, plugin: DaytonaPlugin, mock_tool_context: MagicMock) -> None:
        """Test uploading a file."""
        tool = UploadFileTool(plugin)
        result = await tool.run_async(
            args={
                "file_path": "/tmp/test_upload.txt",
                "content": "test content here",
            },
            tool_context=mock_tool_context,
        )
        assert result["success"] is True
        assert result["path"] == "/tmp/test_upload.txt"

    @pytest.mark.asyncio
    async def test_upload_file_with_special_chars(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test uploading file with special characters."""
        tool = UploadFileTool(plugin)
        content = "line1\nline2\ttabbed\n{'json': 'value'}"
        result = await tool.run_async(
            args={
                "file_path": "/tmp/test_special.txt",
                "content": content,
            },
            tool_context=mock_tool_context,
        )
        assert result["success"] is True


class TestReadFileTool:
    """Tests for ReadFileTool."""

    @pytest.mark.asyncio
    async def test_read_file(self, plugin: DaytonaPlugin, mock_tool_context: MagicMock) -> None:
        """Test reading a file that was uploaded."""
        # First upload a file
        upload_tool = UploadFileTool(plugin)
        await upload_tool.run_async(
            args={
                "file_path": "/tmp/test_read.txt",
                "content": "content to read",
            },
            tool_context=mock_tool_context,
        )

        # Then read it
        read_tool = ReadFileTool(plugin)
        result = await read_tool.run_async(
            args={"file_path": "/tmp/test_read.txt"},
            tool_context=mock_tool_context,
        )
        assert result["content"] == "content to read"
        assert result["path"] == "/tmp/test_read.txt"

    @pytest.mark.asyncio
    async def test_relative_path_roundtrip(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test that relative paths resolve against the sandbox user's home."""
        upload = await UploadFileTool(plugin).run_async(
            args={"file_path": "adk-test/relative.txt", "content": "relative content"},
            tool_context=mock_tool_context,
        )
        assert upload["success"] is True
        assert upload["path"].startswith("/")
        assert upload["path"].endswith("/adk-test/relative.txt")

        read = await ReadFileTool(plugin).run_async(
            args={"file_path": "adk-test/relative.txt"},
            tool_context=mock_tool_context,
        )
        assert read["content"] == "relative content"

        listed = await ExecuteCommandTool(plugin).run_async(
            args={"command": "cat relative.txt", "cwd": "adk-test"},
            tool_context=mock_tool_context,
        )
        assert listed["exit_code"] == 0
        assert "relative content" in listed["result"]

    @pytest.mark.asyncio
    async def test_read_nonexistent_file(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test reading a file that doesn't exist."""
        tool = ReadFileTool(plugin)
        result = await tool.run_async(
            args={"file_path": "/tmp/nonexistent_file_12345.txt"},
            tool_context=mock_tool_context,
        )
        assert "error" in result


class TestStartLongRunningCommandTool:
    """Tests for StartLongRunningCommandTool."""

    @pytest.mark.asyncio
    async def test_start_command(self, plugin: DaytonaPlugin, mock_tool_context: MagicMock) -> None:
        """Test starting a background process and reading its logs by ID."""
        tool = StartLongRunningCommandTool(plugin)
        result = await tool.run_async(
            args={"command": "echo 'process test'; sleep 60"},
            tool_context=mock_tool_context,
        )
        assert "error" not in result
        assert result["process_id"]
        assert result["state"] == "running"
        assert isinstance(result["pid"], int)
        assert "output" in result
        assert result["exit_code"] is None

        output = await _wait_for_log(plugin, result["process_id"], "process test")
        assert "process test" in output

    @pytest.mark.asyncio
    async def test_start_command_with_timeout(
        self, plugin: DaytonaPlugin, mock_tool_context: MagicMock
    ) -> None:
        """Test that timeout kills the background process."""
        tool = StartLongRunningCommandTool(plugin)
        result = await tool.run_async(
            args={"command": "sleep 60", "timeout": 1},
            tool_context=mock_tool_context,
        )
        assert "error" not in result
        sandbox = await plugin.ensure_sandbox()
        waited = await sandbox.process.connect(result["process_id"]).wait(timeout=15)
        assert waited.reason == "timed_out"


class TestToolDeclarations:
    """Test that all tools have valid declarations."""

    def test_execute_code_tool_declaration(self, plugin: DaytonaPlugin) -> None:
        """Test ExecuteCodeTool has valid declaration."""
        tool = ExecuteCodeTool(plugin)
        decl = tool._get_declaration()
        assert decl.name == "execute_code_in_daytona"
        assert decl.parameters is not None
        assert decl.parameters.properties is not None
        assert "code" in decl.parameters.properties
        assert "language" in decl.parameters.properties
        assert decl.parameters.required is not None
        assert "code" in decl.parameters.required

    def test_execute_command_tool_declaration(self, plugin: DaytonaPlugin) -> None:
        """Test ExecuteCommandTool has valid declaration."""
        tool = ExecuteCommandTool(plugin)
        decl = tool._get_declaration()
        assert decl.name == "execute_command_in_daytona"
        assert decl.parameters is not None
        assert decl.parameters.properties is not None
        assert "command" in decl.parameters.properties
        assert "cwd" in decl.parameters.properties
        assert "env" in decl.parameters.properties
        assert "timeout" in decl.parameters.properties
        assert decl.parameters.required is not None
        assert "command" in decl.parameters.required

    def test_upload_file_tool_declaration(self, plugin: DaytonaPlugin) -> None:
        """Test UploadFileTool has valid declaration."""
        tool = UploadFileTool(plugin)
        decl = tool._get_declaration()
        assert decl.name == "upload_file_to_daytona"
        assert decl.parameters is not None
        assert decl.parameters.properties is not None
        assert "file_path" in decl.parameters.properties
        assert "content" in decl.parameters.properties
        assert decl.parameters.required is not None
        assert "file_path" in decl.parameters.required
        assert "content" in decl.parameters.required

    def test_read_file_tool_declaration(self, plugin: DaytonaPlugin) -> None:
        """Test ReadFileTool has valid declaration."""
        tool = ReadFileTool(plugin)
        decl = tool._get_declaration()
        assert decl.name == "read_file_from_daytona"
        assert decl.parameters is not None
        assert decl.parameters.properties is not None
        assert "file_path" in decl.parameters.properties
        assert decl.parameters.required is not None
        assert "file_path" in decl.parameters.required

    def test_start_long_running_command_tool_declaration(self, plugin: DaytonaPlugin) -> None:
        """Test StartLongRunningCommandTool has valid declaration."""
        tool = StartLongRunningCommandTool(plugin)
        decl = tool._get_declaration()
        assert decl.name == "start_long_running_command_daytona"
        assert decl.parameters is not None
        assert decl.parameters.properties is not None
        assert "command" in decl.parameters.properties
        assert "timeout" in decl.parameters.properties
        assert decl.parameters.required is not None
        assert "command" in decl.parameters.required
