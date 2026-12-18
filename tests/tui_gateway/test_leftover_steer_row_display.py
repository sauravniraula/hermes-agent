"""A user row that opens with the /steer marker but carries no ``display_kind`` shows the user's words.

Such a row holds a steer that a turn finished before absorbing, folded in front of the next prompt
(``[OUT-OF-BAND USER MESSAGE …]\\n<steer>\\n[/OUT-OF-BAND USER MESSAGE]\\n\\n<prompt>``): the shape an
alternation repair writes when it welds a replayed steer row, which has lost its ``display_kind``, to the
next prompt. Rows like this are already in users' state.db. Every history surface shows the steer's
words, then the prompt, and never the wrapper; the stored ``content`` (what the model replays) is untouched.
"""
from __future__ import annotations

from agent.prompt_builder import STEER_MARKER_CLOSE, STEER_MARKER_OPEN, format_steer_marker

STEER = "can you do this soon"
PROMPT = "why is it sometimes showing this in chat instead of just message?"
MERGED = f"{STEER_MARKER_OPEN}\n{STEER}\n{STEER_MARKER_CLOSE}\n\n{PROMPT}"
SHOWN = f"{STEER}\n\n{PROMPT}"


def _legacy_row(**extra):
    return {"role": "user", "content": MERGED, "timestamp": 5.0, **extra}


def test_tui_history_projection_unwraps_a_leftover_steer_merged_into_the_next_prompt():
    from tui_gateway.server import _history_to_messages

    shown = _history_to_messages([_legacy_row()])

    assert [m["text"] for m in shown] == [SHOWN]
    assert "OUT-OF-BAND" not in str(shown)


def test_rest_projection_unwraps_it_and_keeps_the_stored_content():
    from hermes_cli.web_routers.sessions import _project_for_display

    row = _legacy_row(id=7)
    projected = _project_for_display([row])

    assert projected[0]["display_content"] == SHOWN
    assert projected[0]["content"] == MERGED  # the model's replay copy keeps the marker
    assert "display_content" not in row


def test_cli_resume_recap_unwraps_it():
    from hermes_cli.cli_agent_setup_mixin import _collect_resume_entries

    entries, _, _ = _collect_resume_entries([_legacy_row()], {"resume_max_user_chars": 1000}, str)

    assert entries == [("user", SHOWN)]


def test_timeline_prompt_preview_unwraps_it():
    from persistence.sqlite.conversation._store.timeline import _prompt_preview

    assert _prompt_preview(None, MERGED, None, 0, None) == " ".join(SHOWN.split())


def test_a_bare_steer_without_display_kind_shows_only_its_words():
    from tui_gateway.server import _history_to_messages

    row = {"role": "user", "content": format_steer_marker(STEER).lstrip()}

    assert [m["text"] for m in _history_to_messages([row])] == [STEER]


def test_rows_that_only_mention_the_marker_are_left_alone():
    from tui_gateway.server import _history_to_messages

    quoted = f"what does this mean?\n\n{MERGED}"
    unclosed = f"{STEER_MARKER_OPEN}\n{STEER}"
    rows = [{"role": "user", "content": text} for text in (quoted, unclosed)]
    # A non-steer display kind keeps its own projection.
    rows.append({"role": "user", "content": MERGED, "display_kind": "process_complete"})

    assert [m["text"] for m in _history_to_messages(rows)][:2] == [quoted, unclosed]
