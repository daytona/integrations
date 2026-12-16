from io import BytesIO
from unittest.mock import ANY, MagicMock

import pytest  # type: ignore
from daytona import DaytonaConnectionError  # type: ignore
from daytona.v2 import ImageBuilder  # type: ignore
from daytona.v2.errors import ConnectionError as SdkConnectionError  # type: ignore
from daytona.v2.errors import create_error  # type: ignore

from langchain_daytona_data_analysis.tools import (
    DEFAULT_MAX_LIFETIME_SECONDS,
    DaytonaDataAnalysisTool,
    default_image,
    tool_base_description,
)

from .conftest import process_result

DEFAULT_POLICY = {"timeout_seconds": DEFAULT_MAX_LIFETIME_SECONDS, "on_timeout": "delete"}


def test_default_sandbox_is_built_from_the_data_science_image(
    daytona: MagicMock, client: MagicMock
) -> None:
    DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert daytona.call_args.args[0].api_key == "test-key"
    client.create.assert_not_called()
    client.create_from_build.assert_called_once()
    builder = client.create_from_build.call_args.args[0]
    assert builder.to_dockerfile() == default_image().to_dockerfile()
    assert client.create_from_build.call_args.kwargs == {
        "labels": None,
        "lifecycle_policy": DEFAULT_POLICY,
        "idempotency_key": ANY,
    }


def test_default_image_ships_the_promised_packages() -> None:
    dockerfile = default_image().to_dockerfile()

    for package in ("ipykernel", "matplotlib", "numpy", "pandas", "scipy", "seaborn"):
        assert package in dockerfile
    assert "pandas" in tool_base_description and "seaborn" in tool_base_description


def test_registered_image_name_creates_from_it(client: MagicMock) -> None:
    DaytonaDataAnalysisTool(daytona_api_key="test-key", image="my-data-image")

    client.create_from_build.assert_not_called()
    client.create.assert_called_once_with(
        "my-data-image", labels=None, lifecycle_policy=DEFAULT_POLICY, idempotency_key=ANY
    )


def test_image_builder_is_built(client: MagicMock) -> None:
    builder = ImageBuilder.from_registry("python:3.12-slim").pip_install("ipykernel", "polars")

    DaytonaDataAnalysisTool(daytona_api_key="test-key", image=builder)

    assert client.create_from_build.call_args.args[0] is builder


def test_lifetime_and_labels_are_passed_to_create(client: MagicMock) -> None:
    DaytonaDataAnalysisTool(
        daytona_api_key="test-key", max_lifetime_seconds=600, labels={"team": "data"}
    )

    assert client.create_from_build.call_args.kwargs == {
        "labels": {"team": "data"},
        "lifecycle_policy": {"timeout_seconds": 600, "on_timeout": "delete"},
        "idempotency_key": ANY,
    }


def test_dropped_connection_retries_create_with_the_same_key(client: MagicMock) -> None:
    sandbox = client.create_from_build.return_value
    client.create_from_build.side_effect = [
        SdkConnectionError("peer closed connection"),
        sandbox,
    ]

    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert tool._sandbox is sandbox
    first, second = client.create_from_build.call_args_list
    assert first == second
    assert first.kwargs["idempotency_key"].startswith("langchain-daytona-data-analysis-")


def test_create_gives_up_after_a_second_dropped_connection(client: MagicMock) -> None:
    client.create_from_build.side_effect = SdkConnectionError("peer closed connection")

    with pytest.raises(DaytonaConnectionError):
        DaytonaDataAnalysisTool(daytona_api_key="test-key")
    assert client.create_from_build.call_count == 2


def test_each_tool_uses_its_own_idempotency_key(client: MagicMock) -> None:
    DaytonaDataAnalysisTool(daytona_api_key="test-key")
    DaytonaDataAnalysisTool(daytona_api_key="test-key")

    first, second = client.create_from_build.call_args_list
    assert first.kwargs["idempotency_key"] != second.kwargs["idempotency_key"]


@pytest.mark.parametrize("value", [0, -1, True, 1.5])
def test_invalid_max_lifetime_is_rejected(client: MagicMock, value: object) -> None:
    with pytest.raises(ValueError):
        DaytonaDataAnalysisTool(daytona_api_key="test-key", max_lifetime_seconds=value)
    client.create_from_build.assert_not_called()


def test_upload_goes_to_the_home_directory(sandbox: MagicMock) -> None:
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")
    first = BytesIO(b"a,b\n1,2\n")
    first.name = "/local/dir/data.csv"
    second = BytesIO(b"{}")
    second.name = "meta.json"

    uploaded = tool.upload_file(first, "Sales data")
    tool.upload_file(second, "")

    assert uploaded.remote_path == "/root/data.csv"
    assert uploaded.name == "data.csv"
    sandbox.fs.write_bytes.assert_any_call("/root/data.csv", b"a,b\n1,2\n")
    sandbox.fs.write_bytes.assert_any_call("/root/meta.json", b"{}")
    sandbox.exec.assert_called_once_with('printf %s "$HOME"')
    assert tool.description == (
        tool_base_description
        + "\nThe following files available in the sandbox:\n"
        "- path: `/root/data.csv` \n description: `Sales data`\n"
        "- path: `/root/meta.json`"
    )


def test_text_upload_is_encoded(sandbox: MagicMock) -> None:
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")
    file = MagicMock()
    file.name = "notes.txt"
    file.read.return_value = "héllo"

    tool.upload_file(file, "")

    sandbox.fs.write_bytes.assert_called_once_with("/root/notes.txt", "héllo".encode())


def test_unresolvable_home_raises(sandbox: MagicMock) -> None:
    sandbox.exec.return_value = process_result(exit_code=1, stderr="boom")
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    with pytest.raises(RuntimeError, match="home directory"):
        tool.home_dir


def test_download_resolves_relative_paths_against_home(sandbox: MagicMock) -> None:
    sandbox.fs.read_bytes.return_value = b"png"
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert tool.download_file("out/chart.png") == b"png"
    tool.download_file("/tmp/x.csv")

    assert [c.args for c in sandbox.fs.read_bytes.call_args_list] == [
        ("/root/out/chart.png",),
        ("/tmp/x.csv",),
    ]


def test_remove_uploaded_file(sandbox: MagicMock) -> None:
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")
    file = BytesIO(b"x")
    file.name = "x.txt"
    uploaded = tool.upload_file(file, "X")

    tool.remove_uploaded_file(uploaded)

    sandbox.fs.remove.assert_called_once_with("/root/x.txt")
    assert tool._sandbox_uploaded_files == []
    assert tool.description.rstrip() == tool_base_description


def test_install_python_packages(sandbox: MagicMock) -> None:
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")
    sandbox.exec.return_value = process_result()

    tool.install_python_packages("polars==1.0 pyarrow")
    tool.install_python_packages(["numpy", "dask[dataframe]"])

    assert [c.args for c in sandbox.exec.call_args_list] == [
        ("pip install polars==1.0 pyarrow",),
        ("pip install numpy 'dask[dataframe]'",),
    ]


def test_failed_install_raises(sandbox: MagicMock) -> None:
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")
    sandbox.exec.return_value = process_result(
        exit_code=1, stderr="ERROR: No matching distribution found for nope\n"
    )

    with pytest.raises(RuntimeError, match="No matching distribution found for nope"):
        tool.install_python_packages("nope")


def test_get_sandbox_reads_it_again(client: MagicMock, sandbox: MagicMock) -> None:
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert tool.get_sandbox() is client.get.return_value
    client.get.assert_called_once_with("sbx_unit")


def test_close_deletes_the_sandbox_once(
    daytona: MagicMock, client: MagicMock, sandbox: MagicMock
) -> None:
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")
    file = BytesIO(b"x")
    file.name = "x.txt"
    tool.upload_file(file, "")

    tool.close()
    tool.close()

    client.delete.assert_called_once_with(sandbox)
    daytona.return_value.close.assert_called_once_with()
    assert tool._sandbox_uploaded_files == []


def test_close_tolerates_an_already_deleted_sandbox(
    daytona: MagicMock, client: MagicMock
) -> None:
    client.delete.side_effect = create_error("sandbox not found", 404, "NOT_FOUND", "API")
    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    tool.close()

    daytona.return_value.close.assert_called_once_with()
