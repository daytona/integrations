"""Daytona sandboxes for Scale AI's AgentEnv framework, on Daytona's v2 API.

Installing this package registers the ``daytona-v2`` sandbox provider through the
``agent_env.sandbox_providers`` entry point; select it with ``--sandbox daytona-v2``.
"""

from agentenv_daytona.config import PROVIDER_NAME
from agentenv_daytona.provider import DaytonaSandboxProvider
from agentenv_daytona.sandbox import DaytonaSandbox

__all__ = ["PROVIDER_NAME", "DaytonaSandbox", "DaytonaSandboxProvider"]
