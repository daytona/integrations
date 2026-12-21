from typing import Any

from daytona import (
    DaytonaAuthenticationError,
    DaytonaConnectionError,
    DaytonaForbiddenError,
    DaytonaInternalServerError,
    DaytonaRateLimitError,
    DaytonaServiceUnavailableError,
    DaytonaTimeoutError,
)
from dify_plugin import ToolProvider
from dify_plugin.entities.credential import CredentialCheckResult
from dify_plugin.errors.tool import ToolProviderCredentialValidationError

from _client import run

# Outcomes Dify can classify (detailed credential checks). A legacy check, which only
# knows valid or not, reports the reason code as the error. Other errors keep their
# message. Other 5xx statuses (502, 504) are DaytonaInternalServerError in the SDK.
_UNAVAILABLE_REASONS = {
    DaytonaRateLimitError: "provider_rate_limited",
    DaytonaTimeoutError: "provider_timeout",
    DaytonaConnectionError: "provider_network_error",
    DaytonaInternalServerError: "provider_unavailable",
    DaytonaServiceUnavailableError: "provider_unavailable",
}


class DaytonaProvider(ToolProvider):
    def _validate_credentials(self, credentials: dict[str, Any]) -> CredentialCheckResult | None:
        try:
            # One page of a single sandbox is enough to surface an invalid key without
            # loading the whole project.
            run(credentials, lambda daytona: daytona.list(limit=1))
        except (DaytonaAuthenticationError, DaytonaForbiddenError):
            # A key that may not list sandboxes is as unusable for the plugin as a bad one.
            return CredentialCheckResult(
                status="invalid", reason_code="credential_invalid", retryable=False
            )
        except tuple(_UNAVAILABLE_REASONS) as e:
            reason = next(r for error, r in _UNAVAILABLE_REASONS.items() if isinstance(e, error))
            return CredentialCheckResult(
                status="temporarily_unavailable", reason_code=reason, retryable=True
            )
        except Exception as e:
            raise ToolProviderCredentialValidationError(str(e)) from e
        return None
