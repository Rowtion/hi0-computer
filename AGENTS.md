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
```

### Container Python Checks (`container/`)

The guest runtime and tests under `container/` target Python 3.13 (matching `debian:trixie-slim` in `container/Containerfile`) and are configured in the root `pyproject.toml`.

Run the full Python check suite (identical to CI) before pushing:

```bash
pnpm python:check
```

Or run each check individually with pinned `uvx` tool versions:

```bash
# Lint (Ruff)
uvx ruff==0.17.6 check container

# Formatting check (Ruff)
uvx ruff==0.17.6 format --check container

# Type check (mypy)
uvx mypy==2.4.1 container

# Unit tests
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s container/tests -v
```

To auto-format Python files under `container/`:

```bash
uvx ruff==0.17.6 format container
```

### Rust (`apps/win-shell`)

Run the exact CI checks inside `apps/win-shell` before committing Rust changes:

```bash
cd apps/win-shell
cargo fmt --all -- --check
cargo clippy --all-targets --target x86_64-pc-windows-msvc --locked -- -D warnings
cargo test --locked --target x86_64-pc-windows-msvc
cargo check --release --locked --target x86_64-pc-windows-msvc
```

Notes:
- `apps/win-shell/Cargo.lock` is committed and enforced with `--locked` in CI and `scripts/build-win.ps1`. Whenever you update dependencies in `apps/win-shell/Cargo.toml`, regenerate and commit `apps/win-shell/Cargo.lock`.
- Format code with `cargo fmt --all` inside `apps/win-shell` so `cargo fmt --all -- --check` exits with code 0.
- Do not suppress `clippy` warnings globally; fix reported lints directly.

## Guardrails

- Do not bypass `pnpm lint` or `pnpm format:check` with `|| true` or warning-only overrides.
- When an intentional exception to a Biome rule is required (for example, an intentional ANSI/control-character regex or a non-memoized React effect trigger), add a targeted `// biome-ignore <rule>: <concise rationale>` comment directly above the affected statement rather than disabling the rule globally.
- Keep `pnpm deadcode:check` passing with `--max-issues 0` when adding or removing files or dependencies.
- After editing `packages/design-system/tokens.json`, run `pnpm design:build` and verify `pnpm design:check`.
