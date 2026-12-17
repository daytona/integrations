import dataclasses
import json
from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from daytona.v2 import Resources

from _client import create_sandbox, lifecycle_policy, run, to_int

# daytona 2.13 sizes memory and disk in GiB; later releases in MiB (GiB is deprecated).
_RESOURCES_IN_MIB = "memory_mib" in {field.name for field in dataclasses.fields(Resources)}


class CreateSandboxTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        credentials = self.runtime.credentials

        name = tool_parameters.get("name") or None
        snapshot = tool_parameters.get("snapshot") or None
        image = tool_parameters.get("image") or None

        env_vars = self._parse_env_vars(tool_parameters.get("env_vars"))
        resources = self._build_resources(tool_parameters)

        auto_stop_raw = tool_parameters.get("auto_stop_interval")
        if auto_stop_raw is None or auto_stop_raw == "":
            auto_stop_raw = 15
        auto_stop = to_int(auto_stop_raw, "auto_stop_interval")
        if auto_stop < 0:
            raise ValueError("auto_stop_interval must be 0 or more minutes")

        options: dict[str, Any] = {
            # Persistent so that manage_sandbox can stop, start, pause and resume it.
            "persistent": True,
            "lifecycle_policy": lifecycle_policy(persistent=True, idle_minutes=auto_stop),
        }
        if name:
            options["name"] = name
        if env_vars:
            options["env"] = env_vars
        if resources:
            options["resources"] = resources

        sandbox = run(
            credentials,
            lambda daytona: create_sandbox(
                daytona, credentials, image=snapshot, registry_image=image, **options
            ),
        )

        yield self.create_json_message({
            "sandbox_id": sandbox.id,
        })

    @staticmethod
    def _parse_env_vars(raw: Any) -> dict[str, str] | None:
        if not raw:
            return None
        if isinstance(raw, dict):
            return {str(k): str(v) for k, v in raw.items()}
        try:
            parsed = json.loads(raw)
        except (ValueError, TypeError) as e:
            raise ValueError(f"env_vars must be a JSON object string: {e}")
        if not isinstance(parsed, dict):
            raise ValueError("env_vars must be a JSON object")
        return {str(k): str(v) for k, v in parsed.items()}

    @staticmethod
    def _build_resources(tool_parameters: dict[str, Any]) -> Resources | None:
        cpu = tool_parameters.get("cpu")
        memory = tool_parameters.get("memory")
        disk = tool_parameters.get("disk")
        if cpu in (None, "") and memory in (None, "") and disk in (None, ""):
            return None
        # Each value is both the reservation and the limit, a fixed size as on Daytona v0.
        kwargs: dict[str, Any] = {}
        if cpu not in (None, ""):
            # Daytona v2 sizes CPU in cores of 2 vCPUs each.
            cores = to_int(cpu, "cpu") / 2
            kwargs["cpu"] = kwargs["cpu_max"] = cores
        for name in ("memory", "disk"):
            value = tool_parameters.get(name)
            if value in (None, ""):
                continue
            gib = to_int(value, name)
            if _RESOURCES_IN_MIB:
                kwargs[f"{name}_mib"] = kwargs[f"{name}_max_mib"] = gib * 1024
            else:
                kwargs[name] = kwargs[f"{name}_max"] = float(gib)
        return Resources(**kwargs)
