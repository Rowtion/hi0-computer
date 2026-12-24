# AGENTS.md

Instructions for developers and coding agents working in the `hi0-computer` monorepo.

## Workspace Layout

Defined in `pnpm-workspace.yaml`:

- `apps/space-console` (`@hi0/space-console`) — React 19 + Vite web console
- `packages/design-system` (`@hi0/design-system`) — Design tokens & verification scripts
- `packages/hi0-managed-agent` (`@hi0/managed-agent`) — Managed agent runtime
- `packages/mcp-server` (`@hi0/mcp-server`) — MCP stdio server
- `packages/protocol` (`@hi0/protocol`) — Shared protocol types
- `packages/wland-hub` (`@hi0/wland-hub`) — Local hub server, CLI, and Wayland/browser orchestration
- `scripts/` — Release and end-to-end verification scripts (`.mjs`, `.sh`, `.ps1`)

## Local Verification Commands (CI Parity)

Run these commands from the repository root before pushing commits. All commands match the strict gates enforced in `.github/workflows/ci.yml` and `.github/workflows/build-windows.yml`.

### Linting & Formatting (Biome)

Configuration lives in root `biome.json` (2-space indent, single quotes, semicolons, trailing commas, LF line endings, recommended JS/TS/React rules including `useExhaustiveDependencies` and `noControlCharactersInRegex`).

```bash
# Lint all workspace packages and scripts (exits non-zero on errors)
pnpm lint

# Verify formatting without modifying files (exits non-zero on drift)
pnpm format:check

# Auto-format all tracked JS/TS/JSX/TSX/MJS files in place
pnpm format
```

### Build, Typecheck & Tests

```bash
# Build all workspace packages
pnpm build

# Typecheck all workspace packages
pnpm typecheck

# Run unit tests across all workspace packages
pnpm test

# Verify design system tokens, WCAG contrast, and zero-drift outputs
pnpm design:check

# Check for dead code, unused dependencies, cycles, and duplicates (Knip, max-issues 0)
pnpm deadcode:check

# Run container launcher Python unit tests
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s container/tests
```

## Guardrails

- Do not bypass `pnpm lint` or `pnpm format:check` with `|| true` or warning-only overrides.
- When an intentional exception to a Biome rule is required (for example, an intentional ANSI/control-character regex or a non-memoized React effect trigger), add a targeted `// biome-ignore <rule>: <concise rationale>` comment directly above the affected statement rather than disabling the rule globally.
- Keep `pnpm deadcode:check` passing with `--max-issues 0` when adding or removing files or dependencies.
- After editing `packages/design-system/tokens.json`, run `pnpm design:build` and verify `pnpm design:check`.
