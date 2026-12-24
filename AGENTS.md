# AGENTS.md

Guidelines for developers and coding agents working in `hi0-computer`.

## Rust (`apps/win-shell`)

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

## Container Python Checks (`container/`)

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

## Workspace Checks

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm design:check
pnpm deadcode:check
```
