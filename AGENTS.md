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
- The Rust toolchain version, components (`clippy`, `rustfmt`), and target (`x86_64-pc-windows-msvc`) are pinned in `apps/win-shell/rust-toolchain.toml` (matching `rust-version` in `apps/win-shell/Cargo.toml`); `rustup` automatically selects this pinned toolchain inside `apps/win-shell`, and Windows CI installs the same channel from that file.
- `apps/win-shell/Cargo.lock` is committed and enforced with `--locked` in CI and `scripts/build-win.ps1`. Whenever you update dependencies in `apps/win-shell/Cargo.toml`, regenerate and commit `apps/win-shell/Cargo.lock`.
- Format code with `cargo fmt --all` inside `apps/win-shell` so `cargo fmt --all -- --check` exits with code 0.
- Do not suppress `clippy` warnings globally; fix reported lints directly.

## Container Python Checks (`container/`)

The guest runtime (including `container/firewall.py`) and tests under `container/` target Python 3.13 (matching `debian:trixie-slim` in `container/Containerfile`) and are configured in the root `pyproject.toml`.

Run the full Python check suite (identical to CI, covering `container/firewall.py` and all other Python modules under `container/`) before pushing:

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

# Unit tests (Python 3.13 via uv)
PYTHONDONTWRITEBYTECODE=1 uv run --no-project --python 3.13 python -B -m unittest discover -s container/tests -v
```

To auto-format Python files under `container/`:

```bash
uvx ruff==0.17.6 format container
```

## Infrastructure Checks (Shell, Containerfile, Workflows & PowerShell)

Run the exact CI infrastructure linters before committing changes to shell scripts, `container/Containerfile`, `.github/workflows/`, or PowerShell scripts.

### Shell Scripts (`shellcheck` v0.10.0)

```bash
set -euo pipefail
scripts=()
while IFS= read -r -d '' script; do
  scripts+=("$script")
done < <(git ls-files -z -- '*.sh')
if ((${#scripts[@]} == 0)); then
  echo "No tracked .sh files found" >&2
  exit 1
fi
shellcheck -- "${scripts[@]}"
```

### Containerfile (`hadolint` v2.12.0)

```bash
hadolint container/Containerfile
```

### GitHub Actions Workflows (`actionlint` v1.7.7)

```bash
actionlint -shellcheck "$(command -v shellcheck)" .github/workflows/*.yml
```

### PowerShell Scripts (`PSScriptAnalyzer` 1.23.0)

```powershell
$ErrorActionPreference = 'Stop'
if (-not (Get-Module -ListAvailable -Name PSScriptAnalyzer | Where-Object { $_.Version -eq [version]'1.23.0' })) {
  Install-Module -Name PSScriptAnalyzer -RequiredVersion 1.23.0 -Scope CurrentUser -Force -SkipPublisherCheck
}
Import-Module PSScriptAnalyzer -RequiredVersion 1.23.0
$scripts = @(git ls-files -- '*.ps1')
if ($LASTEXITCODE -ne 0) {
  throw "git ls-files failed with exit code $LASTEXITCODE"
}
if ($scripts.Count -eq 0) {
  throw 'No tracked .ps1 files found'
}
$results = @(
  foreach ($script in $scripts) {
    Invoke-ScriptAnalyzer -Path $script -Severity Error,Warning
  }
)
if ($results.Count -gt 0) {
  $results | Format-Table ScriptName, Line, Severity, RuleName, Message -AutoSize -Wrap
  exit 1
}
```

## Workspace Checks

```bash
pnpm build
pnpm typecheck:only
pnpm verify:release --offline
pnpm test
pnpm design:check
pnpm deadcode:check
```

Notes:
- `pnpm typecheck:only` skips rebuilding core workspace packages when `pnpm build` has already run (matching CI); `pnpm typecheck` and `pnpm test` remain self-contained for standalone local runs.
- `pnpm design:check` runs the design-system token and ratchet verification standalone (`pnpm test` only runs `@hi0/design-system` unit tests).
- Set `HI0_WLAND_TEST_CONCURRENCY=2` and `HI0_CONSOLE_TEST_CONCURRENCY=2` with `pnpm -r --workspace-concurrency=2 test` (matching Linux CI; `HI0_WLAND_TEST_CONCURRENCY=2` also applies on Windows and scheduled macOS CI) to cap concurrent workspace packages, `@hi0/wland-hub` test processes, and `@hi0/space-console` test workers.

### macOS Native Shell (`apps/mac-shell`)

Run these checks locally on macOS when modifying Swift sources or macOS bundle scripts:

```bash
swift test --package-path apps/mac-shell
HI0_BUNDLE_RUNTIME=0 pnpm mac:build
```

### Windows Installer & Bundle Verification

Run these checks locally on Windows when modifying `apps/win-shell/`, `apps/win-installer/`, `plugins/`, or Windows packaging/verification scripts:

```powershell
pwsh -File scripts/build-win.ps1 -Arch x64
$env:TARGET_ARCH = 'x64'
node scripts/verify-release.mjs --require-win --offline
```

### Dead-Code Ratchet (`pnpm deadcode:check`)

`pnpm deadcode:check` runs two Knip gates:

1. `files,dependencies,unlisted,binaries,cycles,duplicates` with `--max-issues 0` (must always stay at `0`).
2. `exports,types` with `--max-issues <N>` capped at the current monorepo baseline in `package.json`.

When auditing a package to remove unused exports or types:

1. Delete the dead exports/types in that package and verify `pnpm build`, `pnpm typecheck`, and `pnpm test`.
2. Re-measure the remaining `exports,types` count (e.g. `pnpm exec knip --include exports,types`).
3. Lower `--max-issues` in `package.json`'s `deadcode:check` script to the new lower count in the same PR so the cap ratchets down toward `0` and never regresses.
