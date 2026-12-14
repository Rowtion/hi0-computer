# Hi0 Computer Host Plugin Manifests

Official distributable plugin manifests for Tier-1 MCP Apps desktop hosts:

- [`antigravity/`](antigravity/plugin.json) — Google Antigravity plugin manifest (`com.google.antigravity/ui` `global` + `aux_pane` entrypoints).
- [`codex/`](codex/.codex-plugin/plugin.json) — OpenAI `ChatGPT.app` / Codex plugin manifest (`openai/ui` `global` + `thread` entrypoints).
- [`claude-desktop/`](claude-desktop/manifest.json) — Claude Desktop MCPB (`manifest_version: "0.3"`) bundle manifest (`inline` + `fullscreen` MCP Apps display modes).

End users who install `Hi0.dmg` (macOS) or the Windows installer connect detected hosts in one click from Hi0 Computer's first-run onboarding or Settings (`AI Users & MCP`), which configures the local stdio MCP bridge and installs [`skills/hi0-computer/SKILL.md`](../skills/hi0-computer/SKILL.md).
