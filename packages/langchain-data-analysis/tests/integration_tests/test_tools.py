import asyncio
import base64
import os
from io import BytesIO
from typing import Iterator, Type
from unittest.mock import Mock

import pytest  # type: ignore
from daytona import Daytona, DaytonaConfig, DaytonaNotFoundError  # type: ignore
from daytona.v2 import InterpreterResult, ProcessResult  # type: ignore
from langchain_core.messages import ToolMessage
from langchain_tests.integration_tests import ToolsIntegrationTests  # type: ignore

from langchain_daytona_data_analysis.tools import (
    DaytonaDataAnalysisTool,
    SandboxUploadedFile,
    tool_base_description,
)

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


class TestDaytonaDataAnalysisToolIntegration(ToolsIntegrationTests):
    @pytest.fixture
    def tool(self) -> Iterator[DaytonaDataAnalysisTool]:
        tool = self.tool_constructor(**self.tool_constructor_params)
        try:
            yield tool
        finally:
            tool.close()

    @property
    def tool_constructor(self) -> Type[DaytonaDataAnalysisTool]:
        return DaytonaDataAnalysisTool

    @property
    def tool_constructor_params(self) -> dict:
        purpose = os.environ.get(
            "DAYTONA_TEST_PURPOSE", "langchain-data-analysis-integration-tests"
        )
        return { 'daytona_api_key': os.environ.get('DAYTONA_API_KEY', ''),
                 'on_result': None,
                 'max_lifetime_seconds': 900,
                 'labels': {'purpose': purpose}}

    @property
    def tool_invoke_params_example(self) -> dict:
        return { 'data_analysis_python_code': "print('Hello World')"}

    def test_upload_and_download_file(self, tool: DaytonaDataAnalysisTool) -> None:
        file_content = b"test data"
        file_name = "test.txt"
        file_description = "Test file description"
        file_obj = BytesIO(file_content)
        file_obj.name = file_name

        uploaded_file = tool.upload_file(file_obj, description=file_description)
        
        assert isinstance(uploaded_file, SandboxUploadedFile)
        assert len(tool._sandbox_uploaded_files) == 1

        assert uploaded_file.name == file_name
        assert uploaded_file.description == file_description
        assert uploaded_file.remote_path == f"{tool.home_dir}/{file_name}"

        expected_description = tool_base_description + "\n" + tool._uploaded_files_description
        assert tool.description == expected_description 

        expected_uploaded_files_description = (
            "The following files available in the sandbox:\n"
            f"- path: `{uploaded_file.remote_path}` \n description: `{uploaded_file.description}`"
        )
        assert tool._uploaded_files_description == expected_uploaded_files_description 

        downloaded = tool.download_file(uploaded_file.remote_path)
        assert downloaded == file_content
        assert tool.download_file(file_name) == file_content

    def test_code_reads_uploaded_file_and_writes_results(
        self, tool: DaytonaDataAnalysisTool
    ) -> None:
        csv = BytesIO(b"product,revenue\na,10\nb,32\n")
        csv.name = "sales.csv"
        uploaded = tool.upload_file(csv, "Sales")

        content, _ = tool._run(
            "import pandas as pd\n"
            f"df = pd.read_csv({uploaded.remote_path!r})\n"
            "df.describe().to_csv('summary.csv')\n"
            "int(df['revenue'].sum())"
        )

        assert content == "42"
        assert tool.download_file("summary.csv").startswith(b",revenue")

    def test_remove_uploaded_file(self, tool: DaytonaDataAnalysisTool) -> None:
        file_content = b"to be removed"
        file_obj = BytesIO(file_content)
        file_obj.name = "remove.txt"

        uploaded_file = tool.upload_file(file_obj, description="Remove me")

        tool.remove_uploaded_file(uploaded_file)

        assert tool._sandbox_uploaded_files == []
        assert tool._uploaded_files_description == ""
        assert tool.description.rstrip() == tool_base_description.rstrip()

        with pytest.raises(Exception):
            tool.download_file(uploaded_file.remote_path)

    def test_run(self, tool: DaytonaDataAnalysisTool) -> None:
        mock_on_result = Mock()
        tool._on_result = mock_on_result

        code = "print('Integration test')"
        content, result = tool._run(code)
        assert content == "Integration test"
        assert isinstance(result, InterpreterResult)
        assert "Integration test" in result.logs.stdout

        mock_on_result.assert_called_once_with(result)

    def test_runs_do_not_share_state(self, tool: DaytonaDataAnalysisTool) -> None:
        tool._run("x = 41")
        content, result = tool._run("print(x)")

        assert content.startswith("Python code execution exited with code 1\nResult: ")
        assert "NameError: name 'x' is not defined" in content
        assert "\x1b" not in content
        assert result.error is not None and result.error.name == "NameError"

    def test_chart_image_data_stays_out_of_tool_message(
        self, tool: DaytonaDataAnalysisTool
    ) -> None:
        code = (
            "import matplotlib.pyplot as plt\n"
            "import numpy as np\n"
            "rng = np.random.default_rng(0)\n"
            "plt.scatter(rng.random(50000), rng.random(50000), s=1)\n"
            "plt.title('50k points')\n"
            "plt.show()\n"
            "print('done')"
        )
        message = tool.invoke(
            {
                "args": {"data_analysis_python_code": code},
                "id": "1",
                "name": tool.name,
                "type": "tool_call",
            }
        )

        assert isinstance(message, ToolMessage)
        assert isinstance(message.content, str)
        assert message.content == (
            "done\n\nGenerated 1 chart(s). The image data was passed to the application "
            "and is not included here:\n- Figure size 640x480 with 1 Axes"
        )
        assert isinstance(message.artifact, InterpreterResult)
        (chart,) = message.artifact.results
        assert base64.b64decode(chart.data["image/png"]).startswith(PNG_MAGIC)

    def test_close(self, tool: DaytonaDataAnalysisTool) -> None:
        sandbox_id = tool._sandbox.id
        try:
            tool.close()
        except Exception as e:
            pytest.fail(f"tool.close() raised an exception: {e}")
        assert tool._sandbox_uploaded_files == []

        checker = Daytona(DaytonaConfig(api_key=os.environ.get("DAYTONA_API_KEY")))
        try:
            assert checker.v2.get(sandbox_id).state in ("destroying", "destroyed")
        except DaytonaNotFoundError:
            pass
        finally:
            checker.close()

    def test_install_python_packages(self, tool: DaytonaDataAnalysisTool) -> None:
        package_name = "hello-world-py"
        tool.install_python_packages(package_name)
        response: ProcessResult = tool._sandbox.exec(f"pip show {package_name}")
        assert package_name in response.stdout

        with pytest.raises(RuntimeError):
            tool.install_python_packages("this-package-does-not-exist-langchain-daytona")

    def test_works_from_a_running_event_loop(self) -> None:
        # As in a Jupyter notebook or an async agent.
        async def use_tool() -> None:
            tool = self.tool_constructor(**self.tool_constructor_params)
            try:
                file_obj = BytesIO(b"7")
                file_obj.name = "seven.txt"
                tool.upload_file(file_obj, "")
                code = "print(int(open('seven.txt').read()) * 6)"
                assert tool.invoke({"data_analysis_python_code": code}) == "42"
                assert await tool.ainvoke({"data_analysis_python_code": code}) == "42"
            finally:
                tool.close()

        asyncio.run(use_tool())

    def test_trailing_plt_show_adds_no_none_line(self, tool: DaytonaDataAnalysisTool) -> None:
        code = (
            "import matplotlib.pyplot as plt\n"
            "print('real output')\n"
            "plt.plot([1, 2], [3, 4])\n"
            "plt.show()"
        )
        execution = tool._sandbox.run_code(
            tool._add_last_line_print(code), language="python", isolated=True
        )
        assert execution.process.exit_code == 0
        assert execution.logs.stdout == "real output\n"
