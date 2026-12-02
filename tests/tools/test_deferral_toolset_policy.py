"""Explicit disclosure config governs assembly and both catalog readers."""

import json

import pytest

from tools.deferral import (
    ToolSearchConfig,
    assemble_tool_defs,
    dispatch_tool_describe,
    dispatch_tool_search,
)


@pytest.mark.parametrize("policy", [
    {"eager_toolsets": ["terminal"], "defer_toolsets": ["terminal"]},
    {"defer_toolsets": ["file"]},
])
def test_explicit_toolset_policy_drives_search_and_describe(policy):
    config = ToolSearchConfig.from_raw(policy)
    definitions = [
        {"type": "function", "function": {"name": "read_file", "description": "Read a file."}},
        {"type": "function", "function": {"name": "terminal", "description": "Run a command."}},
    ]

    assembly = assemble_tool_defs(definitions, config=config)
    exposed = {td["function"]["name"] for td in assembly.tool_defs}
    assert "terminal" in exposed
    assert "read_file" not in exposed

    search = json.loads(dispatch_tool_search(
        {"queries": ["read file", "terminal"]}, current_tool_defs=definitions, config=config,
    ))
    assert set(search["tools"]) == {"read_file"}

    describe = json.loads(dispatch_tool_describe(
        {"names": ["read_file", "terminal"]}, current_tool_defs=definitions, config=config,
    ))
    assert set(describe["tools"]) == {"read_file"}
