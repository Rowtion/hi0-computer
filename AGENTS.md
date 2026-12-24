# AGENTS.md

Instructions for contributors and coding agents working in the **Hi0 Computer** repository.

## Repository Layout

- `packages/` — TypeScript workspace packages (`protocol`, `design-system`, `hi0-managed-agent`, `wland-hub`, `mcp-server`)
- `apps/space-console/` — TypeScript / React desktop console web app
- `apps/mac-shell/` — macOS native shell (Swift)
- `apps/win-shell/` — Windows native shell (Rust)
- `container/` — Linux micro-VM runtime scripts and Python unit tests (`container/tests/`)
- `scripts/` — Build, release, Git hook, and local verification helpers

## Local Verification (CI Parity)

Run all portable CI checks plus host-matching macOS Swift or Windows Rust checks in one command:

```bash
pnpm verify:local
```

Every individual check enforced by `.github/workflows/ci.yml` and `.github/workflows/build-windows.yml`:

### 1. Build Workspace

```bash
pnpm build
```

### 2. Typecheck Workspace (TypeScript)

```bash
pnpm typecheck
```

### 3. Unit Tests (TypeScript)

Standard command (macOS and general local runs):

```bash
pnpm test
```

Concurrency-capped command used on Linux and Windows CI runners (avoids headless Chrome contention in `@hi0/wland-hub`):

```bash
pnpm --filter @hi0/protocol build
pnpm --filter @hi0/managed-agent build
pnpm --filter @hi0/wland-hub build
pnpm -r --filter '!@hi0/wland-hub' test
pnpm --filter @hi0/wland-hub exec node --import tsx --test --test-concurrency=2 tests/*.test.ts
```

### 4. Design System Verification

```bash
pnpm design:check
```

### 5. Dead Code, Cycles & Duplicates (`knip`, `--max-issues 0`)

```bash
pnpm deadcode:check
```

### 6. Python Container Unit Tests

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s container/tests
```

Verbose output (used in Windows workflow's `test-container` job):

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s container/tests -v
```

### 7. macOS Native Shell Typecheck (Swift — macOS only)

```bash
swiftc -typecheck -target arm64-apple-macosx15.0 -framework Cocoa -framework WebKit -framework AVFoundation apps/mac-shell/Sources/main.swift
```

### 8. Windows Native Shell Unit Tests (Rust — Windows only)

```bash
cd apps/win-shell && cargo test --target x86_64-pc-windows-msvc
```

### 9. Layer-1 Offline Release Verification (Optional)

```bash
pnpm verify:release -- --offline
```

## Git Hooks

Running `pnpm install` executes the `prepare` script (`scripts/setup-git-hooks.mjs`), which automatically sets `git config core.hooksPath .githooks` in local clones (and exits cleanly in CI or when `.git` is absent).

On `git commit`, `.githooks/pre-commit` runs `scripts/pre-commit.mjs` (also runnable manually via `pnpm hooks:pre-commit`), which inspects staged files and runs matching checks in strict mode:

| Staged Path | Check(s) Executed |
| :--- | :--- |
| `packages/design-system/` | `pnpm design:check` |
| TypeScript workspace files (`packages/`, `apps/space-console/`, root manifests/configs, `scripts/*.{mjs,cjs,js,ts}`) | `pnpm typecheck` and `pnpm deadcode:check` |
| `container/` | `PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s container/tests` |
| `apps/mac-shell/` | `swiftc -typecheck ... apps/mac-shell/Sources/main.swift` (on macOS; skipped with notice on other OSes) |
| `apps/win-shell/` | `cargo test --target x86_64-pc-windows-msvc` in `apps/win-shell` (on Windows; skipped with notice on other OSes) |

## Formatting & Line Endings

Follow the root `.editorconfig` and `.gitattributes`:

- UTF-8 encoding, LF line endings (`container/**`, `*.sh`, and `.githooks/*` enforce LF across all platforms), final newline, and trimmed trailing whitespace.
- 2-space indentation for TypeScript, JavaScript, JSON, YAML, and Markdown files.
- 4-space indentation for Python, Swift, and Rust files.
