"""What a session's model sees up front, for the startup panel.

Every enabled toolset with how many of its tools are eager (schemas sent directly) versus deferred
behind Tool Search, whether the deferred catalog is embedded in the bridge description, whether the
``<available_skills>`` index is in the system prompt (``agent/system_prompt.py::_skills_prompt``), and
which ``skills.auto_load`` skills are pinned (``_auto_load_parts``: skill tools reachable directly or
via ``tool_call``). Read-only; callers wrap it so a failure only blanks this section.
"""
from __future__ import annotations

from typing import Any, Iterable, Optional

_BRIDGE_TOOLS = frozenset({"tool_search", "tool_describe", "tool_call"})
_SKILL_TOOLS = frozenset({"skills_list", "skill_view", "skill_manage"})
# tools/tool_search_catalog.py::build_catalog_listing_with_form header — present iff a listing is embedded.
_CATALOG_HEADER = "Deferred tool catalog"


def _name(tool: Any) -> str:
    return str(((tool or {}).get("function") or {}).get("name") or "") if isinstance(tool, dict) else ""


def prompt_inventory(
    visible_tools: Optional[Iterable[dict]], enabled_toolsets: Optional[list[str]] = None,
    disabled_toolsets: Optional[list[str]] = None, *, drops: Iterable[str] = (),
    auto_load: Optional[Iterable[str]] = None,
) -> dict:
    """``visible_tools`` are the defs the model receives (after Tool Search assembly); the full set is
    rebuilt for the same toolsets with assembly skipped, as the ``tool_call`` bridge dispatches against."""
    import model_tools

    visible_defs = list(visible_tools or [])
    visible = {_name(t) for t in visible_defs} - {""}
    full = model_tools.get_tool_definitions(enabled_toolsets=enabled_toolsets, disabled_toolsets=disabled_toolsets,
                                            quiet_mode=True, skip_tool_search_assembly=True) or []
    skip = _BRIDGE_TOOLS | set(drops)
    names = {_name(t) for t in full} | visible  # visible-only extras: memory-provider tools injected post-build
    by_toolset: dict[str, list[str]] = {}
    for name in sorted(names - skip - {""}):
        by_toolset.setdefault(model_tools.get_toolset_for_tool(name) or "other", []).append(name)
    all_names = {n for group in by_toolset.values() for n in group}
    deferred = all_names - visible
    bridge_desc = next((str((t.get("function") or {}).get("description") or "")
                        for t in visible_defs if _name(t) == "tool_search"), "")
    skills_listed = bool(visible & _SKILL_TOOLS)
    skills_reachable = skills_listed or ("tool_call" in visible and bool(all_names & _SKILL_TOOLS))
    pinned = [s.strip() for s in (auto_load or []) if isinstance(s, str) and s.strip()]
    return {
        "toolsets": [{"name": ts, "tools": len(group), "eager": sum(1 for n in group if n in visible)}
                     for ts, group in sorted(by_toolset.items())],
        "eager_tools": len(all_names & visible),
        "deferred_tools": len(deferred),
        "deferred_listed": bool(deferred) and _CATALOG_HEADER in bridge_desc,
        "skills_listed": skills_listed,
        "skills_pinned": list(dict.fromkeys(pinned)) if skills_reachable else [],
    }


def agent_prompt_inventory(agent: Any, config: Optional[dict] = None) -> dict:
    """:func:`prompt_inventory` for a built agent (its tool snapshot and toolset scope)."""
    if config is None:
        from hermes_cli.config import load_config_readonly
        config = load_config_readonly() or {}
    result = getattr(agent, "_auto_load_skills_result", None)
    auto_load: Any = (config.get("skills") or {}).get("auto_load")
    if getattr(agent, "_auto_load_skills_resolved", False) and isinstance(result, tuple) and len(result) > 1:
        auto_load = result[1]
    return prompt_inventory(getattr(agent, "tools", None), getattr(agent, "enabled_toolsets", None),
                            getattr(agent, "disabled_toolsets", None),
                            auto_load=auto_load if isinstance(auto_load, list) else None)
