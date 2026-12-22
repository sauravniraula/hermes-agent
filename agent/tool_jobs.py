"""Auto-background for slow tool calls (``tools.auto_background_after``, default 10 s).

A tool call that is still running after the configured seconds stops blocking the turn: the model gets a
``running_in_background`` result with a job id right away, the call keeps running on its worker thread, and
its real result arrives later as a ``tool_job`` notification on the shared completion queue (the channel
background processes and async delegations already use, so CLI, TUI and Desktop deliver it and start a
turn for it). A foreground ``terminal`` command on the local backend is handed to the process registry
instead (``terminal_backends.environment._wait_for_process``), so it stays poll/kill-able.

Only where a late result can reach this agent: never for one-shot runs, cron, Kanban workers, delegated
children, stateless channels, profiles with background notifications off
(``process_registry_wait_policy._can_deliver_completion``), and never on messaging-gateway platforms,
whose completions route through per-process watchers rather than the queue drained here. Tools that wait
on the user or orchestrate their own background work are exempt (:data:`NEVER_AUTO_BACKGROUND`), and
time spent waiting on a human approval prompt does not count toward the threshold.
"""
from __future__ import annotations

import itertools
import json
import logging
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Optional

logger = logging.getLogger(__name__)

DEFAULT_AUTO_BACKGROUND_AFTER = 10.0

# Tools that must keep blocking: they wait on the user (clarify, approval-backed setup flows), manage
# background work themselves (process_manage, delegate_task), or are bookkeeping the next step reads.
NEVER_AUTO_BACKGROUND = frozenset({
    "clarify", "process_manage", "delegate_task", "manage_connections", "manage_catalog", "setup_beat",
    "set_theme", "todo", "memory", "tool_search", "tool_describe",
})

# Session platforms whose completions are drained from the shared queue (CLI, TUI, Desktop).
_QUEUE_DRAINED_PLATFORMS = frozenset({"", "cli", "tui", "local", "desktop"})

# A local terminal command is handed to the process registry at the threshold; the generic thread
# detach waits a little longer so the richer process handoff wins the race.
_TERMINAL_GENERIC_GRACE_S = 5.0

# Result text carried by a completion event (the full result can be far larger than a notification).
_MAX_RESULT_CHARS = 20_000

_ids = itertools.count(1)


def auto_background_after() -> Optional[float]:
    """``tools.auto_background_after`` seconds from the effective config; ``None`` = disabled (0 or
    negative). Unset or unreadable -> :data:`DEFAULT_AUTO_BACKGROUND_AFTER`."""
    try:
        from hermes_cli.config import cfg_get
        from hermes_cli.config_effective import load_user_config_effective
        raw = cfg_get(load_user_config_effective(), "tools", "auto_background_after",
                      default=DEFAULT_AUTO_BACKGROUND_AFTER)
    except Exception:
        logger.debug("tools.auto_background_after unreadable; using default", exc_info=True)
        raw = DEFAULT_AUTO_BACKGROUND_AFTER
    if isinstance(raw, bool):
        return DEFAULT_AUTO_BACKGROUND_AFTER if raw else None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_AUTO_BACKGROUND_AFTER
    return value if value > 0 else None


def _session_can_receive() -> bool:
    from gateway.session_context import get_session_env
    platform = str(get_session_env("HERMES_SESSION_PLATFORM", "") or "").strip().lower()
    if platform not in _QUEUE_DRAINED_PLATFORMS:
        return False
    from tools.process_registry_wait_policy import _can_deliver_completion
    return _can_deliver_completion()


def threshold_for(tool_name: str, *, generic: bool = True) -> Optional[float]:
    """Seconds after which *tool_name* moves to the background in this session, or ``None`` (never).
    ``generic=False`` asks for the terminal tool's own process handoff (no grace added)."""
    if tool_name in NEVER_AUTO_BACKGROUND:
        return None
    after = auto_background_after()
    if after is None:
        return None
    try:
        if not _session_can_receive():
            return None
    except Exception:
        logger.debug("auto-background delivery check failed; keeping the call in the foreground", exc_info=True)
        return None
    if generic and tool_name == "terminal":
        return after + _TERMINAL_GENERIC_GRACE_S
    return after


@dataclass
class ToolJob:
    """One detached tool call; routing is captured on the agent thread when the call detaches."""
    id: str
    tool: str
    call_preview: str
    started: float
    detached_at: float
    session_key: str = ""
    task_id: str = ""
    owner_task_id: str = ""
    untrusted_entry: Optional[str] = None  # first web/browser/MCP entry of a ``tool_call`` batch
    _done: bool = field(default=False, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)


def _preview_args(args: Any, limit: int = 160) -> str:
    try:
        text = json.dumps(args, ensure_ascii=False, default=str)
    except Exception:
        text = str(args)
    return text if len(text) <= limit else text[: limit - 3] + "..."


def detach(tool_name: str, args: Any, *, started: float, task_id: str = "") -> ToolJob:
    """Create the job record for a call that is being moved to the background (agent thread)."""
    from agent.tool_dispatch_helpers import untrusted_bridge_entry
    from gateway.session_context import get_session_env
    job = ToolJob(
        id=f"tooljob_{next(_ids)}_{uuid.uuid4().hex[:6]}", tool=tool_name,
        call_preview=f"{tool_name}({_preview_args(args)})", started=started, detached_at=time.monotonic(),
        session_key=get_session_env("HERMES_SESSION_KEY", "") or "", task_id=task_id or "",
        owner_task_id=task_id or "", untrusted_entry=untrusted_bridge_entry(tool_name, args))
    logger.info("tool %s still running after %.1fs; moved to background as %s",
                tool_name, job.detached_at - started, job.id)
    return job


def placeholder_result(job: ToolJob) -> str:
    """The tool result the model gets in place of the still-running call."""
    elapsed = max(0.0, job.detached_at - job.started)
    return json.dumps({
        "status": "running_in_background",
        "job_id": job.id,
        "tool": job.tool,
        "elapsed_seconds": round(elapsed, 1),
        "note": (f"This {job.tool} call was still running after {elapsed:.0f}s, so it was moved to the "
                 "background (tools.auto_background_after) and is still running. Do NOT call it again. Its "
                 "result arrives as a notification when it finishes; continue with other work or end your "
                 "turn — do not poll for it."),
    }, ensure_ascii=False)


def _result_text(tool_name: str, result: Any, untrusted_source: Optional[str] = None) -> str:
    """The notification payload: capped, secret-redacted, and — for high-risk tools (web, browser,
    MCP) or a result the tool gateway tagged (*untrusted_source*) — wrapped in the same untrusted-data
    delimiters a normal tool message gets (``make_tool_result_message``), so a late web result cannot
    inject instructions."""
    if isinstance(result, str):
        text = result
    else:
        try:
            text = json.dumps(result, ensure_ascii=False, default=str)
        except Exception:
            text = str(result)
    if len(text) > _MAX_RESULT_CHARS:
        cut = len(text) - _MAX_RESULT_CHARS
        text = f"...(first {cut} characters cut)\n" + text[-_MAX_RESULT_CHARS:]
    from agent.tool_dispatch_helpers import _is_untrusted_tool, _maybe_wrap_untrusted, _redact_secret_source_content
    text = _redact_secret_source_content(text)
    if untrusted_source is None and not _is_untrusted_tool(tool_name):
        return text
    return _maybe_wrap_untrusted(untrusted_source or tool_name, text)


def complete(job: ToolJob, result: Any, *, is_error: bool = False, untrusted_source: Optional[str] = None) -> bool:
    """Publish *job*'s final result once (worker thread). Returns False when already published.
    *untrusted_source* is the connector tool the dispatch recorded as untrusted (``DispatchFacts``)."""
    with job._lock:
        if job._done:
            return False
        job._done = True
    evt = {
        "type": "tool_job",
        "session_id": job.id,
        "tool": job.tool,
        "command": job.call_preview,
        "output": _result_text(job.tool, result, untrusted_source or job.untrusted_entry),
        "exit_code": 1 if is_error else 0,
        "duration": round(max(0.0, time.monotonic() - job.started), 1),
        "completed_at": time.time(),
        **({"session_key": job.session_key} if job.session_key else {}),
        **({"task_id": job.task_id, "owner_task_id": job.owner_task_id} if job.task_id else {}),
    }
    try:
        from terminal_backends.process_registry import process_registry
        process_registry.completion_queue.put(evt)
    except Exception:
        logger.error("background tool job %s finished but its result could not be queued", job.id, exc_info=True)
        return False
    logger.info("background tool job %s (%s) finished; result queued", job.id, job.tool)
    return True


def complete_from_future(job: ToolJob, future: Any) -> None:
    """``future.add_done_callback`` adapter for the sequential executor's ``_ManagedToolResult``."""
    try:
        managed = future.result()
        result = getattr(managed, "result", managed)
        untrusted_source = getattr(getattr(managed, "facts", None), "untrusted_source", None)
    except BaseException as exc:  # the worker raised: report it as the job's result
        complete(job, f"Error executing tool '{job.tool}': {exc}", is_error=True)
        return
    try:
        from agent.display import _detect_tool_failure
        is_error = bool(_detect_tool_failure(job.tool, result)[0])
    except Exception:
        is_error = False
    complete(job, result, is_error=is_error, untrusted_source=untrusted_source)
