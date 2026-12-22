"""The script the runc shim runs to give a container the egress proxy's CA, run on sample OCI files."""

from __future__ import annotations

import json
import shutil
import subprocess
from importlib import resources
from pathlib import Path

import pytest

needs_jq = pytest.mark.skipif(
    shutil.which("jq") is None or shutil.which("sh") is None,
    reason="container-ca needs sh and jq, as the host image has",
)
SCRIPT = str(resources.files("agentenv_daytona").joinpath("host", "container-ca"))
CA_VARS = {
    "SSL_CERT_FILE": "/etc/rlp/ca-bundle.pem",
    "REQUESTS_CA_BUNDLE": "/etc/rlp/ca-bundle.pem",
    "CURL_CA_BUNDLE": "/etc/rlp/ca-bundle.pem",
    "GIT_SSL_CAINFO": "/etc/rlp/ca-bundle.pem",
    "DENO_CERT": "/etc/rlp/ca-bundle.pem",
    "NODE_EXTRA_CA_CERTS": "/etc/rlp/ca.pem",
}


def run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["sh", SCRIPT, *args], capture_output=True, text=True, check=False)


def bundle(tmp_path: Path, config: dict) -> Path:
    path = tmp_path / "bundle"
    path.mkdir()
    (path / "config.json").write_text(json.dumps(config))
    return path


def env_of(entries: list[str]) -> dict[str, str]:
    return dict(entry.split("=", 1) for entry in entries)


@needs_jq
def test_create_mounts_the_ca_files_read_only_and_points_tls_clients_at_them(
    tmp_path: Path,
) -> None:
    path = bundle(
        tmp_path,
        {
            "process": {"env": ["PATH=/usr/bin", "CURL_CA_BUNDLE=/cacert.pem"]},
            "mounts": [{"destination": "/proc", "type": "proc", "source": "proc"}],
        },
    )

    result = run(
        "--root",
        "/run/runc",
        "--log",
        "/l",
        "--log-format",
        "json",
        "create",
        "--bundle",
        str(path),
        "--pid-file",
        "/p",
        "container-1",
    )

    assert result.returncode == 0, result.stderr
    config = json.loads((path / "config.json").read_text())
    mounts = {m["destination"]: m for m in config["mounts"]}
    for destination in ("/etc/rlp/ca-bundle.pem", "/etc/rlp/ca.pem"):
        assert mounts[destination]["source"] == destination
        assert mounts[destination]["type"] == "bind" and "ro" in mounts[destination]["options"]
    env = env_of(config["process"]["env"])
    assert env["PATH"] == "/usr/bin"
    # An image's own bundle can't verify the proxy's certificates, so the CA's replaces it.
    assert {name: env[name] for name in CA_VARS} == CA_VARS
    assert len(config["process"]["env"]) == 1 + len(CA_VARS)


@needs_jq
def test_create_twice_changes_nothing_more(tmp_path: Path) -> None:
    path = bundle(tmp_path, {"process": {"env": []}})
    run("create", "--bundle", str(path), "c")
    once = (path / "config.json").read_text()

    run("create", f"--bundle={path}", "c")

    assert json.loads((path / "config.json").read_text()) == json.loads(once)


@needs_jq
def test_other_runc_commands_and_missing_files_are_left_alone(tmp_path: Path) -> None:
    path = bundle(tmp_path, {"process": {"env": []}})
    before = (path / "config.json").read_text()

    for args in (
        ("start", "c"),
        ("delete", "--force", "c"),
        ("state", "c"),
        ("create", "c"),
        ("create", "--bundle", str(tmp_path / "missing"), "c"),
    ):
        assert run(*args).returncode == 0

    assert (path / "config.json").read_text() == before


@needs_jq
def test_exec_into_a_container_without_the_ca_mount_is_left_alone(tmp_path: Path) -> None:
    process = tmp_path / "process.json"
    process.write_text(json.dumps({"env": ["A=1"], "args": ["sh"]}))

    # No container state can be read here, so the process spec stays as it is.
    assert (
        run("--root", str(tmp_path), "exec", "--process", str(process), "--detach", "c").returncode
        == 0
    )

    assert json.loads(process.read_text()) == {"env": ["A=1"], "args": ["sh"]}


@needs_jq
def test_create_replaces_a_mount_at_either_ca_path_and_adds_the_other(tmp_path: Path) -> None:
    path = bundle(
        tmp_path,
        {
            "process": {"env": []},
            "mounts": [
                {"destination": "/etc/rlp/ca-bundle.pem", "source": "/elsewhere", "type": "bind"}
            ],
        },
    )

    assert run("create", "--bundle", str(path), "c").returncode == 0

    mounts = json.loads((path / "config.json").read_text())["mounts"]
    assert sorted((m["destination"], m["source"]) for m in mounts) == [
        ("/etc/rlp/ca-bundle.pem", "/etc/rlp/ca-bundle.pem"),
        ("/etc/rlp/ca.pem", "/etc/rlp/ca.pem"),
    ]


def _shim(tmp_path: Path, *, helper_exit: int) -> tuple[Path, Path, Path]:
    """The shipped shim with its three fixed paths pointed into ``tmp_path``: the CA, the helper (which
    records its argv) and the real runc (which records its argv)."""
    ca, calls = tmp_path / "ca-bundle.pem", tmp_path / "calls"
    helper, runc = tmp_path / "container-ca", tmp_path / "runc"
    helper.write_text(f'#!/bin/sh\necho "helper $*" >> {calls}\nexit {helper_exit}\n')
    runc.write_text(f'#!/bin/sh\necho "runc $*" >> {calls}\n')
    for stub in (helper, runc):
        stub.chmod(0o755)
    text = resources.files("agentenv_daytona").joinpath("host", "runc").read_text()
    for real, stand_in in (
        ("/etc/rlp/ca-bundle.pem", ca),
        ("/usr/local/lib/agentenv-daytona/container-ca", helper),
        ("/usr/bin/runc", runc),
    ):
        assert real in text
        text = text.replace(real, str(stand_in))
    shim = tmp_path / "shim"
    shim.write_text(text)
    return shim, ca, calls


@pytest.mark.skipif(shutil.which("sh") is None, reason="needs sh")
@pytest.mark.parametrize("helper_exit", [0, 1])
def test_the_shim_runs_the_helper_only_while_the_proxy_ca_exists_and_always_runs_runc(
    tmp_path: Path, helper_exit: int
) -> None:
    shim, ca, calls = _shim(tmp_path, helper_exit=helper_exit)
    args = ["--root", "/run/runc", "create", "--bundle", "/b", "id with space"]

    first = subprocess.run(["sh", str(shim), *args], capture_output=True, text=True, check=False)
    ca.write_text("CA")
    second = subprocess.run(["sh", str(shim), *args], capture_output=True, text=True, check=False)

    assert (first.returncode, second.returncode) == (0, 0)
    joined = " ".join(args)
    assert calls.read_text().splitlines() == [
        f"runc {joined}",  # no CA yet: runc only
        f"helper {joined}",  # a failing helper never stops runc
        f"runc {joined}",
    ]
