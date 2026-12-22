"""process_manage wait on a running notify_on_complete process is cut to terminal.notified_wait_max_seconds."""

import json
import time

import pytest

from tools import process_manage_tool
import terminal_backends.process_registry as pr


def _home(tmp_path, monkeypatch, cap) -> None:
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    body = "" if cap is None else f"terminal:\n  notified_wait_max_seconds: {cap}\n"
    (tmp_path / "config.yaml").write_text(body, encoding="utf-8")


@pytest.fixture
def can_deliver(monkeypatch):
    monkeypatch.setattr("tools.process_registry_wait_policy._can_deliver_completion", lambda: True)


@pytest.fixture
def spawn(tmp_path):
    started = []

    def _spawn(command: str, *, notify: bool, **kw):
        session = pr.process_registry.spawn_local(command, cwd=str(tmp_path), task_id=kw.pop("task_id", "t-cap"), **kw)
        session.notify_on_complete = notify
        started.append(session)
        return session
    yield _spawn
    for session in started:
        pr.process_registry.kill_process(session.id)


def _wait(sid, timeout, **kw):
    t0 = time.monotonic()
    result = json.loads(process_manage_tool._handle_process(
        {"action": "wait", "session_id": sid, "timeout": timeout}, **kw))
    return result, time.monotonic() - t0


def test_notified_process_wait_is_capped_and_tells_model_to_stop(tmp_path, monkeypatch, can_deliver, spawn):
    _home(tmp_path, monkeypatch, 1)
    session = spawn("sleep 30", notify=True)
    result, elapsed = _wait(session.id, 60)
    assert result["status"] == "timeout" and result["process_running"] is True
    assert elapsed < 5
    assert result["notify_on_complete"] is True
    assert "Wait capped at 1s (requested 60s)" in result["timeout_note"]
    assert f"Do NOT call process_manage wait or poll on {session.id}" in result["timeout_note"]


def test_near_done_notified_process_still_returns_its_exit_inline(tmp_path, monkeypatch, can_deliver, spawn):
    _home(tmp_path, monkeypatch, 5)
    session = spawn("sleep 0.3; echo finished", notify=True)
    result, _elapsed = _wait(session.id, 60)
    assert result["status"] == "exited" and "finished" in result["output"]


def test_default_cap_is_fifteen_seconds(tmp_path, monkeypatch):
    from tools.process_registry_wait_policy import _notified_wait_max
    _home(tmp_path, monkeypatch, None)
    assert _notified_wait_max() == 15


def test_process_without_notify_keeps_the_requested_wait(tmp_path, monkeypatch, can_deliver, spawn):
    _home(tmp_path, monkeypatch, 1)
    session = spawn("sleep 30", notify=False)
    result, elapsed = _wait(session.id, 2)
    assert result["status"] == "timeout" and elapsed >= 1.9
    assert "Wait capped" not in result["timeout_note"]


def test_zero_disables_the_cap(tmp_path, monkeypatch, can_deliver, spawn):
    _home(tmp_path, monkeypatch, 0)
    session = spawn("sleep 30", notify=True)
    result, elapsed = _wait(session.id, 2)
    assert result["status"] == "timeout" and elapsed >= 1.9
    assert "Wait capped" not in result["timeout_note"]


def test_undeliverable_completion_keeps_the_requested_wait(tmp_path, monkeypatch, spawn):
    """One-shot runs, cron, subagents: nothing would start a turn for the notice."""
    _home(tmp_path, monkeypatch, 1)
    monkeypatch.setattr("tools.process_registry_wait_policy._can_deliver_completion", lambda: False)
    session = spawn("sleep 30", notify=True)
    result, elapsed = _wait(session.id, 2)
    assert result["status"] == "timeout" and elapsed >= 1.9
    assert "Wait capped" not in result["timeout_note"]


def test_caller_that_does_not_own_the_completion_keeps_the_requested_wait(tmp_path, monkeypatch, can_deliver, spawn):
    _home(tmp_path, monkeypatch, 1)
    session = spawn("sleep 30", notify=True, task_id="owner-a", session_key="owner-a")
    monkeypatch.setenv("HERMES_SESSION_KEY", "caller-b")
    result, elapsed = _wait(session.id, 2, task_id="owner-a")
    assert result["status"] == "timeout" and elapsed >= 1.9
    assert "Wait capped" not in result["timeout_note"]


def test_finite_turn_caps_only_a_wait_its_stop_gate_will_answer(tmp_path, monkeypatch, can_deliver, spawn):
    """``hermes chat -q``: the stop gate waits only on the calling task's own processes, so another
    task's process has no completion to promise and keeps the requested wait."""
    from gateway.session_finite import finite_turn_scope
    from tools.process_registry_wait_policy import cap_notified_wait
    _home(tmp_path, monkeypatch, 1)
    session = spawn("sleep 30", notify=True, task_id="turn-task")
    session.owner_task_id = "turn-task"
    with finite_turn_scope(True):
        assert cap_notified_wait(session.id, 60, "turn-task") == (1, 60)
        assert cap_notified_wait(session.id, 60, "other-task") is None
        assert cap_notified_wait(session.id, 60) is None
