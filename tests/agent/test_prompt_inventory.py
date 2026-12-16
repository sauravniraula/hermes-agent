"""agent/prompt_inventory.py: eager vs deferred toolsets and what the prompt lists, for the startup panel."""

from __future__ import annotations

from unittest.mock import patch


def _td(name, description=""):
    return {"type": "function", "function": {"name": name, "description": description, "parameters": {}}}


_TOOLSET = {"read_file": "file", "write_file": "file", "terminal": "terminal",
            "skill_view": "skills", "skill_manage": "skills", "web_search": "web"}
_FULL = [_td(n) for n in _TOOLSET]


def _run(visible, **kwargs):
    from agent.prompt_inventory import prompt_inventory

    with patch("tools.schemas.get_tool_definitions", return_value=_FULL) as get_defs, \
         patch("tools.schemas.get_toolset_for_tool", side_effect=_TOOLSET.get):
        result = prompt_inventory(visible, ["file", "terminal", "skills", "web"], ["x"], **kwargs)
    assert get_defs.call_args.kwargs["skip_tool_search_assembly"] is True
    assert get_defs.call_args.kwargs["disabled_toolsets"] == ["x"]
    return result


def test_deferred_skills_unlisted_index_but_pinned_and_catalog_detection():
    bridge = [_td("tool_search", "Search deferred tools."), _td("tool_describe"), _td("tool_call")]
    visible = [_td("read_file"), _td("write_file"), _td("terminal"), *bridge]
    inv = _run(visible, auto_load=["writing-skills", " writing-skills ", ""])
    assert inv["toolsets"] == [
        {"name": "file", "tools": 2, "eager": 2}, {"name": "skills", "tools": 2, "eager": 0},
        {"name": "terminal", "tools": 1, "eager": 1}, {"name": "web", "tools": 1, "eager": 0}]
    assert (inv["eager_tools"], inv["deferred_tools"]) == (3, 3)
    assert inv["deferred_listed"] is False and inv["skills_listed"] is False
    assert inv["skills_pinned"] == ["writing-skills"]  # reachable via tool_call, so auto_load applies

    listed = [_td("tool_search", "Deferred tool catalog (call schemas via ...):\n- web_search: Search"),
              *visible[:3], _td("tool_call")]
    assert _run(listed)["deferred_listed"] is True


def test_eager_skills_list_the_index_and_no_bridge_means_no_pins():
    visible = [_td(n) for n in _TOOLSET]  # Tool Search off: everything eager
    inv = _run(visible, auto_load=["a"])
    assert inv["deferred_tools"] == 0 and inv["skills_listed"] is True and inv["skills_pinned"] == ["a"]

    no_skills = [_td("read_file"), _td("terminal")]  # skills neither visible nor behind a bridge
    assert _run(no_skills, auto_load=["a"])["skills_pinned"] == []
