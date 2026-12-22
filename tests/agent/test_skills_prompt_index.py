"""skills.prompt_index — full / names / off sizing of the system-prompt skill catalog."""
from types import SimpleNamespace

import pytest

from agent.prompt_builder import build_skills_system_prompt, clear_skills_system_prompt_cache
from agent.skill_utils import get_skill_prompt_index_mode
from agent.skills_index_delta import index_entries, stage_skills_index_note


@pytest.fixture(autouse=True)
def _fresh_cache():
    clear_skills_system_prompt_cache(clear_snapshot=True)
    yield
    clear_skills_system_prompt_cache(clear_snapshot=True)


@pytest.fixture
def home(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    for rel, desc in (("creative/ascii-art", "ASCII art banners."), ("creative/pixel-art", "Pixel art sprites."),
                      ("computer-use", "Drive the desktop.")):
        d = tmp_path / "skills" / rel
        d.mkdir(parents=True)
        (d / "SKILL.md").write_text(f"---\nname: {d.name}\ndescription: {desc}\n---\n\nBody.\n", encoding="utf-8")
    return tmp_path


def _set_mode(home, raw: str) -> None:
    (home / "config.yaml").write_text(f"skills:\n  prompt_index: {raw}\n", encoding="utf-8")


@pytest.mark.parametrize(("raw", "mode"), [
    (None, "off"), ("full", "full"), ("names", "names"), ("off", "off"), (" OFF ", "off"),
    ("false", "off"), ("no", "off"), ("true", "full"), ("bogus", "off"), ("3", "off"),
])
def test_mode_parsing(home, raw, mode):
    if raw is not None:
        _set_mode(home, repr(raw) if raw.strip() != raw else raw)
    assert get_skill_prompt_index_mode() == mode


def test_off_is_the_default_for_unset_profiles(home):
    """Default and new profiles carry no skills.prompt_index: they get the pointer, not the catalog."""
    prompt = build_skills_system_prompt()
    assert "<available_skills>" not in prompt and "Drive the desktop." not in prompt
    assert "skill_view(name)" in prompt


def test_shipped_defaults_agree_on_off():
    """config_defaults and the cli-config.yaml.example that seeds new profiles both say off."""
    import re
    from pathlib import Path

    from hermes_cli.config_defaults import DEFAULT_CONFIG

    assert DEFAULT_CONFIG["skills"]["prompt_index"] == "off"
    example = (Path(__file__).resolve().parents[2] / "cli-config.yaml.example").read_text(encoding="utf-8")
    assert re.findall(r"^  prompt_index:\s*(\S+)", example, re.MULTILINE) == ["off"]


def test_full_carries_descriptions(home):
    _set_mode(home, "full")
    prompt = build_skills_system_prompt()
    assert "Drive the desktop." in prompt and "Pixel art sprites." in prompt
    assert set(index_entries(prompt)) == {"ascii-art", "pixel-art", "computer-use"}


def test_names_mode_drops_every_description_but_keeps_every_name(home):
    _set_mode(home, "full")
    full = build_skills_system_prompt()
    _set_mode(home, "names")
    names = build_skills_system_prompt()  # same process: the LRU must key on the mode
    assert "Drive the desktop." in full
    assert "Drive the desktop." not in names and "Pixel art sprites." not in names
    assert "Descriptions omitted" in names and "outside the current coding" not in names
    assert set(index_entries(names)) == {"ascii-art", "pixel-art", "computer-use"}
    assert all(row == "" for row in index_entries(names).values())  # every row is names-only


def test_off_mode_has_no_catalog_only_a_pointer(home):
    _set_mode(home, "off")
    prompt = build_skills_system_prompt(available_tools={"skills_list", "skill_view"})
    assert "<available_skills>" not in prompt and "ascii-art" not in prompt
    assert "skills_list()" in prompt and "skill_view(name)" in prompt
    assert index_entries(prompt) == {}
    # Only the skill tools the session has are named.
    assert "skills_list" not in build_skills_system_prompt(available_tools={"skill_view"})


def test_off_mode_with_no_skills_installed_stays_empty(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    _set_mode(tmp_path, "off")
    assert build_skills_system_prompt() == ""


def test_off_mode_never_stages_skill_change_notes(home, monkeypatch):
    """No baseline catalog in the prompt -> nothing to diff, so a skill added mid-session sends no note."""
    _set_mode(home, "off")
    prompt = build_skills_system_prompt()
    agent = SimpleNamespace(provider="anthropic", api_mode="chat_completions", session_id="s")
    monkeypatch.setattr("agent.system_prompt._skills_prompt", lambda _agent: build_skills_system_prompt())
    d = home / "skills" / "new-skill"
    d.mkdir()
    (d / "SKILL.md").write_text("---\nname: new-skill\ndescription: Fresh.\n---\n\nBody.\n", encoding="utf-8")
    assert stage_skills_index_note(agent, prompt, []) is False
    assert not hasattr(agent, "_skills_index_note")
