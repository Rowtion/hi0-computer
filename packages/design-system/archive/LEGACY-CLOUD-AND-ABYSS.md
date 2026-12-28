# Archived Legacy Design Paradigms (Retired in v0.4 Material Design 3 Unification)

> **Status:** Archived / Superseded.  
> **Single Active Specification:** [`packages/design-system/DESIGN.md`](../DESIGN.md) (`Hi0 Material Design 3 System v3.0.0`).

This archive records retired UI paradigms and obsolete visual tokens from earlier Hi0 iterations so future contributors and coding agents do **not** reintroduce them.

## 1. Retired Visual Language ("Cloud & Abyss" / HIG v2.0–v2.2)

- **Cold Blue-Black Surfaces & Glossy Rim Bevels:** Replaced `#05070A` / `#0B0E13` cold navy surfaces and `inset 0 1px 0` specular rim highlights with Google Material Design 3 neutral dark obsidian (`#131314` → `#1E1F20` → `#282A2C` → `#333537`) and tonal light surfaces (`#F8FAFD` → `#EAEFF7` → `#E3E9F2`).
- **High-Contrast Wireframe Card Borders & Boxy Radii:** Replaced `1px solid` 42%–62% borders around every container and mixed `6px`/`8px`/`10px` square controls with borderless M3 tonal surface-on-surface hierarchy, full-pill actions (`9999px`), and expressive segmented card stacks (`24px` outer / `4px` inner).
- **Retained Engineering Constraint (`glassBlur: 0px`):** The strict ban on `backdrop-filter: blur(...)` over live 60–120 FPS Wayland surfaces and the ban on AI cliché `Sparkles` / `✨` remain enforced in `pnpm design:check`, now expressed as solid M3 tonal elevation (with optical blur reserved solely for the underlying static desktop wallpaper image when foreground windows are active).

## 2. Retired Desktop Chrome & Activity Layouts

- **Top-Edge Morphing Notch & Bento Workspace Dashboard:** Retired.
- **Static Desktop `Tasks` & `Apps` Cards:** Retired. `Chromium`, `Terminal`, `Shuffle Wallpaper`, and `Settings` live inside the bottom-right M3 `⋯` overflow menu; active/parked windows appear as a 1:1 optically scaled stacked miniature window card (`DesktopWindowsCard`) that fans open on hover.
- **Right-Side `活动记录` Sheet, Gemini Hero Header, & Clock Trigger Pill:** Retired. `活动记录` is anchored at top-left as a fixed `38×38` circular icon toggle (strictly zero clock/time text) that unfolds a transparent floating dark card stream below it, expanding task timelines (`ActivityTimeline`) in-place without box-in-box chrome.
- **Always-On Orb Caption Pill & Persistent Action Buttons:** Retired. The idle `"点击开启语音对话 · ⌘K 文字输入"` caption pill is removed; hovering the Spirit Orb reveals the right-side text input pill (reserving the left slot for video), expanding into a 2-row dark-obsidian M3 floating chat card and panel.
- **Spatial Window Maximize/Restore (`□`) & Tab Bar:** Retired in spatial stage mode (`×` close only; clicking blank space steps `单窗口独占 → 平铺画布 → 桌面`).

## 3. Retired Settings Patterns (`apps/space-console/src/settings/`)

- **Dual-Column macOS Sidebar, Account Card, AI Users Orb Grid, & Manual CPU/RAM Sliders (`ResourcesSettingsSection`):** Retired in favor of a single-column M3 Expressive segmented settings sheet (`680px × 680px`, `0ms` static open).
- **Kick-Out-To-First-Boot-Onboarding Actions:** Adding or editing provider API keys happens inline inside Settings, never closing Settings to reopen full-screen first-boot Onboarding.
- **Duplicated Gemini Rows, Duplicate Thinking-Depth Bars, & Spammed Model Capability Pills:** Consolidated so each provider is a single clean M3 row (covering both chat and Gemini Live voice where applicable), thinking depth is never duplicated on the same screen, and model pickers omit repetitive identical `1M · 思考 · 视觉` pill noise.
- **Over-Engineered Subtitle Toy Studio & Fragmented 9-Row System List:** Simplified Voice settings to voice persona + clean subtitle toggle, hid connector write-policy toggles when zero connectors are active, and consolidated `关于` + `软件更新` + `诊断与支持` + `开源许可` + `文档与反馈` into a unified **About Hi0** drill-down.
