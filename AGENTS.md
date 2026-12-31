# AGENTS.md

Guidelines for developers and coding agents working in `hi0-computer`.

## Architecture, File-Size Ratchet & Integration Rules

1. **File-Size Ratchet (`pnpm arch:check`)**: New production source files must stay `<= 800` lines (`<= 1,500` lines for test files). Legacy oversized files tracked in `scripts/architecture-ratchet-baseline.json` (including `packages/wland-hub/src/host-browser-manager.ts`, `apps/win-shell/src/main.rs`, `packages/wland-hub/src/server.ts`, `packages/wland-hub/src/mcp-runtime.ts`, `apps/space-console/src/App.tsx`, `packages/wland-hub/src/managed-agent-host.ts`, `packages/wland-hub/src/vm-driver.ts`, `packages/hi0-managed-agent/src/session-store.ts`, `packages/hi0-managed-agent/src/live/gemini-live-transport.ts`, `apps/space-console/src/WlandStage.tsx`, `packages/wland-hub/src/live/live-session-controller.ts`, `apps/space-console/src/managed-agent/SpiritOrbDock.tsx`, `packages/hi0-managed-agent/src/fx-driver.ts`, and `packages/hi0-managed-agent/src/sandbox-kernel-tools.ts`) are frozen against net growth beyond their baseline cap. When adding non-trivial logic to a ratcheted file, first extract a cohesive submodule (`<= 500` lines) in a dedicated structural PR and run `pnpm arch:ratchet` to lock in the lower cap, then land the behavioral change cleanly.
2. **Single-Direction Cross-Layer Event Contracts (`@hi0/protocol`)**: Do not introduce new ad-hoc callbacks, shared mutable refs, or cross-layer timers to couple `packages/hi0-managed-agent/src/live/*`, `packages/hi0-managed-agent/src/fx-driver.ts` / `sqlite-world.ts`, `packages/wland-hub/src/live/*`, and `apps/space-console/src/*`. New or modified cross-layer state transitions (Act 0–3 voice bootstrap handoff, pre-connect audio flush -> VM ready, mid-flight voice supersede canceling active turn obligations, approval/takeover pause & resume, spatial deliverable promotion) must be modeled as explicit, narrow discriminated-union contracts (recommended `<= 300` lines per new contract file) in `packages/protocol/src/` and projected unidirectionally.
3. **3-Minute Golden-Path Invariant**: Changes touching `packages/hi0-managed-agent/src/live/*`, `packages/wland-hub/src/live/*`, `packages/hi0-managed-agent/src/fx-driver.ts`, `packages/wland-hub/src/managed-agent-host.ts`, `apps/space-console/src/onboarding/Hi0Onboarding.tsx`, `apps/space-console/src/App.tsx`, or `apps/space-console/src/WlandStage.tsx` must protect the primary end-to-end user path (native launch -> Four-Act Spirit Orb voice bootstrap -> real browser/container task dispatch -> live window + `SpatialDeliverableCard` on stage -> mid-flight voice redirect) with zero silent error swallowing and zero unrequested UI surface sprawl.
4. **Headless Deterministic Replay First**: For fixes or features spanning two or more runtime layers (voice <-> Hub controller <-> `libfx` turn <-> spatial stage), prefer adding a fast (`< 2s`), deterministic in-memory scenario replay test using fake transports/clocks (or minimal local fakes) before wiring shell or UI changes. Do not append to `10,000+` line monolith test files (`packages/wland-hub/tests/managed-live-ws.test.ts`, `apps/space-console/tests/live-duplex-voice.test.ts`); place new focused scenario tests in dedicated `*.test.ts` files (recommended `<= 800` lines; hard ratchet ceiling `<= 1,500` lines).
5. **One Structural Extraction Slice per PR**: Never refactor more than one ratcheted mega-file family in a single PR, and keep structural module extraction separate from behavioral changes.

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
pnpm test:scripts
pnpm test
pnpm design:check
pnpm deadcode:check
pnpm arch:check
```

Notes:
- `pnpm typecheck:only` skips rebuilding core workspace packages when `pnpm build` has already run (matching CI); `pnpm typecheck` and `pnpm test` remain self-contained for standalone local runs.
- `pnpm test:scripts` runs all four root `scripts/*.test.mjs` suites (`check-version-parity.test.mjs`, `verify-win-bundle.test.mjs`, `run-package-tests.test.mjs`, and `check-architecture-ratchet.test.mjs`) and is invoked by both `pnpm test` and Linux/Windows CI.
- `pnpm design:check` runs the design-system token and ratchet verification standalone (`pnpm test` only runs `@hi0/design-system` unit tests).
- Set `HI0_WLAND_TEST_CONCURRENCY=2` and `HI0_CONSOLE_TEST_CONCURRENCY=2` with `pnpm -r --workspace-concurrency=2 test` (matching Linux CI; `HI0_WLAND_TEST_CONCURRENCY=2` also applies on scheduled macOS CI) to cap concurrent workspace packages, `@hi0/wland-hub` test processes, and `@hi0/space-console` test workers.

### macOS Native Shell (`apps/mac-shell`)

Run these checks locally on macOS when modifying Swift sources or macOS bundle scripts:

```bash
swift test --package-path apps/mac-shell
HI0_BUNDLE_RUNTIME=0 pnpm mac:build
```

### Windows Unit & Script Tests

Windows CI (`build-windows.yml`) splits unit and script tests into isolated matrix jobs with `--workspace-concurrency=1` and uploads failure logs (`output.log` + `summary.json`) per suite under `Windows CI Gate`. Run the matching commands locally on Windows:

```powershell
pnpm build
pnpm typecheck:only
pnpm test:scripts

$env:HI0_VAULT_KEYFILE_ONLY = '0'
$env:HI0_WLAND_TEST_CONCURRENCY = '2'
$env:HI0_CONSOLE_TEST_CONCURRENCY = '2'
$env:HI0_WLAND_TEST_TIMEOUT_MS = '120000'
$env:HI0_WLAND_TEST_FORCE_EXIT = '1'

pnpm -r --workspace-concurrency=1 --filter './packages/*' --filter '!@hi0/managed-agent' --filter '!@hi0/wland-hub' test
pnpm -r --workspace-concurrency=1 --filter @hi0/managed-agent test
pnpm -r --workspace-concurrency=1 --filter @hi0/wland-hub test
pnpm -r --workspace-concurrency=1 --filter @hi0/space-console test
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
