"""H-15 lightweight structured logging (FINAL §4.4 desensitization first).

Single whitelist formatter shared by Python modules; the TS sidecar
mirrors the same field whitelist (see agent-sidecar/src/log.ts).
Correlation uses ONLY the existing three keys — conversation_id,
client_request_id, route (plus run_id where the caller already has it);
no new request_id is invented or threaded.

Field whitelist is closed: anything not listed is dropped, and secret-
shaped keys/values (token/credential/secret/key/password/authorization,
`_attempt_*`, request_token) are redacted by name AND by value pattern
before they can reach a log line (FINAL §4.4 round-3 constraint: attempt
credentials never enter plaintext channels — logs included).
"""
from __future__ import annotations

import json
import logging
import re
import time

# Closed field whitelist (values only; order is the emitted order).
LOG_FIELDS = (
    "ts", "level", "logger", "event", "route",
    "conversation_id", "client_request_id", "run_id", "wid",
    "status", "error_code", "message", "detail",
)
_SECRET_KEY_RE = re.compile(r"token|credential|secret|password|authorization|api[_-]?key|attempt", re.I)
_SECRET_VALUE_RE = re.compile(
    r"(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|"
    r"(?:api[_-]?key|secret|password|attempt[_-]?token|token)[=:]\s*\S+)", re.I)
# message and detail share one cap by design (bound together: change
# both or neither, so a log line never carries an unbounded tail).
_MAX_DETAIL = 300
_MAX_MESSAGE = _MAX_DETAIL


def _clean(value, *, is_detail: bool = False) -> str:
    text = "" if value is None else str(value)
    text = _SECRET_VALUE_RE.sub("[redacted]", text)
    if is_detail:
        text = text[:_MAX_DETAIL]
    return text


def log_record(level: str, logger_name: str, event: str, *, route: str = "",
               conversation_id: str = "", client_request_id: str = "",
               run_id: str = "", wid: str = "", status=None,
               error_code: str = "", message: str = "", detail: str = "") -> dict:
    """Build one whitelisted record (extra kwargs are impossible by
    signature — callers cannot smuggle token/credential fields in)."""
    return {
        "ts": _clean(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())),
        "level": _clean(level),
        "logger": _clean(logger_name),
        "event": _clean(event),
        "route": _clean(route),
        "conversation_id": _clean(conversation_id),
        "client_request_id": _clean(client_request_id),
        "run_id": _clean(run_id),
        "wid": _clean(wid),
        "status": status if isinstance(status, int) else None,
        "error_code": _clean(error_code),
        "message": _clean(message)[:_MAX_MESSAGE],
        "detail": _clean(detail, is_detail=True),
    }


def emit(logger: logging.Logger, level: int, event: str, **kw) -> None:
    """Log one JSON line through `logger` at `level`.

    Kwargs are filtered to the correlation keys; secret-shaped keys are
    dropped silently (defense in depth — log_record has no slot for
    them anyway). Never raises: logging must not break the request path.
    """
    try:
        safe = {k: v for k, v in (kw or {}).items()
                if not _SECRET_KEY_RE.search(str(k))}
        # Single path through JsonFormatter (extra= carries the
        # correlation keys; the formatter renders the whitelist JSON).
        logger.log(level, "%s", str(safe.get("message") or event),
                   extra={**{k: safe.get(k, "") for k in
                             ("route", "conversation_id", "client_request_id",
                              "run_id", "wid", "error_code")},
                          "event": event,
                          "status": safe.get("status") if isinstance(safe.get("status"), int) else None,
                          "detail": safe.get("detail", "")})
    except Exception:
        pass


class JsonFormatter(logging.Formatter):
    """Render any log record as one whitelisted JSON line. Extra
    attributes attached by callers (e.g. `extra={...}`) are honored
    ONLY when they match the closed correlation whitelist."""

    def format(self, record: logging.LogRecord) -> str:
        extra = {}
        for key in ("route", "conversation_id", "client_request_id", "run_id",
                    "wid", "status", "error_code", "event", "detail"):
            if hasattr(record, key):
                extra[key] = getattr(record, key)
        status = extra.get("status") if isinstance(extra.get("status"), int) else None
        out = log_record(
            record.levelname, record.name, str(extra.get("event") or record.getMessage().split()[0][:40]),
            route=str(extra.get("route") or ""),
            conversation_id=str(extra.get("conversation_id") or ""),
            client_request_id=str(extra.get("client_request_id") or ""),
            run_id=str(extra.get("run_id") or ""),
            wid=str(extra.get("wid") or ""),
            status=status,
            error_code=str(extra.get("error_code") or ""),
            message=record.getMessage(),
            detail=str(extra.get("detail") or record.exc_text or ""),
        )
        return json.dumps(out, ensure_ascii=False)


def configure() -> None:
    """Install the JSON formatter on the workbench logger tree root
    (idempotent; called lazily by server.handle on first use)."""
    root = logging.getLogger("workbench")
    if any(isinstance(h.formatter, JsonFormatter) for h in root.handlers):
        return
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    root.addHandler(handler)
    root.setLevel(logging.INFO)
    root.propagate = False
