import os

import yaml
from dify_plugin.core.entities.plugin.setup import PluginConfiguration
from dify_plugin.entities.tool import ToolLabelEnum

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def test_provider_declares_tool_labels_dify_accepts() -> None:
    # Without tags of its own, the plugin daemon gives the provider the manifest's tags,
    # and Dify refuses marketplace-only ones such as `agent`: the package can't be installed.
    with open(os.path.join(APP_DIR, "provider", "daytona.yaml")) as f:
        tags = yaml.safe_load(f)["identity"].get("tags")
    assert tags
    for tag in tags:
        ToolLabelEnum(tag)


def test_manifest_is_a_valid_plugin_configuration() -> None:
    with open(os.path.join(APP_DIR, "manifest.yaml")) as f:
        manifest = PluginConfiguration.model_validate(yaml.safe_load(f))
    assert manifest.meta.minimum_dify_version
