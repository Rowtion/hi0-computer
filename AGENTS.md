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
