---
version: "1.0"
name: "Hi0 Material Design 3 (Google Gemini Workspace)"
description: "Unified Material Design 3 Expressive design system for Hi0 Computer, aligning all desktop, agent activity, and control surfaces onto Google Material 3 tonal hierarchy, pill geometry, and calm minimalist interaction."
colors:
  # Canonical 49 Material Design 3 Roles (Google Gemini Dark Primary Surface Baseline; Light/Dark compiled via packages/design-system/tokens.json)
  primary: "#A8C7FA"
  on-primary: "#062E6F"
  primary-container: "#0842A0"
  on-primary-container: "#D3E3FD"
  primary-fixed: "#D3E3FD"
  primary-fixed-dim: "#A8C7FA"
  on-primary-fixed: "#041E49"
  on-primary-fixed-variant: "#0842A0"
  secondary: "#7FCFFF"
  on-secondary: "#003355"
  secondary-container: "#004A77"
  on-secondary-container: "#C2E7FF"
  secondary-fixed: "#C2E7FF"
  secondary-fixed-dim: "#7FCFFF"
  on-secondary-fixed: "#001D35"
  on-secondary-fixed-variant: "#004A77"
  tertiary: "#6DD58C"
  on-tertiary: "#0A3818"
  tertiary-container: "#0F5223"
  on-tertiary-container: "#C4EED0"
  tertiary-fixed: "#C4EED0"
  tertiary-fixed-dim: "#6DD58C"
  on-tertiary-fixed: "#072711"
  on-tertiary-fixed-variant: "#0F5223"
  error: "#F2B8B5"
  on-error: "#601410"
  error-container: "#8C1D18"
  on-error-container: "#F9DEDC"
  background: "#131314"
  on-background: "#E3E3E3"
  surface: "#131314"
  on-surface: "#E3E3E3"
  surface-variant: "#444746"
  on-surface-variant: "#C4C7C5"
  surface-dim: "#131314"
  surface-bright: "#37393B"
  surface-container-lowest: "#0E0E0F"
  surface-container-low: "#1B1B1D"
  surface-container: "#1E1F20"
  surface-container-high: "#282A2C"
  surface-container-highest: "#333537"
  outline: "#8E918F"
  outline-variant: "#444746"
  inverse-surface: "#E3E3E3"
  inverse-on-surface: "#303030"
  inverse-primary: "#0B57D0"
  surface-tint: "#A8C7FA"
  shadow: "#000000"
  scrim: "#000000"

typography:
  display-large:
    fontFamily: "Google Sans, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "57px"
    fontWeight: 400
    lineHeight: 1.12
    letterSpacing: "-0.25px"
  display-medium:
    fontFamily: "Google Sans, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "45px"
    fontWeight: 400
    lineHeight: 1.16
    letterSpacing: "0px"
  display-small:
    fontFamily: "Google Sans, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "36px"
    fontWeight: 400
    lineHeight: 1.22
    letterSpacing: "0px"
  headline-large:
    fontFamily: "Google Sans, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "32px"
    fontWeight: 400
    lineHeight: 1.25
    letterSpacing: "0px"
  headline-medium:
    fontFamily: "Google Sans, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "28px"
    fontWeight: 400
    lineHeight: 1.29
    letterSpacing: "0px"
  headline-small:
    fontFamily: "Google Sans, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "24px"
    fontWeight: 400
    lineHeight: 1.33
    letterSpacing: "0px"
  title-large:
    fontFamily: "Google Sans, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "22px"
    fontWeight: 500
    lineHeight: 1.27
    letterSpacing: "0px"
  title-medium:
    fontFamily: "Google Sans Text, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 500
    lineHeight: 1.5
    letterSpacing: "0.15px"
  title-small:
    fontFamily: "Google Sans Text, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 500
    lineHeight: 1.43
    letterSpacing: "0.1px"
  body-large:
    fontFamily: "Google Sans Text, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0.15px"
  body-medium:
    fontFamily: "Google Sans Text, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.43
    letterSpacing: "0.25px"
  body-small:
    fontFamily: "Google Sans Text, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.33
    letterSpacing: "0.4px"
  label-large:
    fontFamily: "Google Sans Text, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 500
    lineHeight: 1.43
    letterSpacing: "0.1px"
  label-medium:
    fontFamily: "Google Sans Text, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: 1.33
    letterSpacing: "0.5px"
  label-small:
    fontFamily: "Google Sans Text, Roboto, Noto Sans SC, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: 1.45
    letterSpacing: "0.5px"

rounded:
  none: "0px"
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  lg-increased: "20px"
  xl: "24px"
  xl-increased: "28px"
  full: "9999px"

spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  2xl: "24px"
  3xl: "32px"
  4xl: "48px"

components:
  button-filled:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label-large}"
    rounded: "{rounded.full}"
    padding: "{spacing.sm} {spacing.xl}"
  button-tonal:
    backgroundColor: "{colors.secondary-container}"
    textColor: "{colors.on-secondary-container}"
    typography: "{typography.label-large}"
    rounded: "{rounded.full}"
    padding: "{spacing.sm} {spacing.lg}"
  button-text:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    typography: "{typography.label-large}"
    rounded: "{rounded.full}"
    padding: "{spacing.sm} {spacing.md}"
  button-danger:
    backgroundColor: "{colors.error-container}"
    textColor: "{colors.on-error-container}"
    typography: "{typography.label-large}"
    rounded: "{rounded.full}"
    padding: "{spacing.sm} {spacing.lg}"
  activity-toggle-button:
    backgroundColor: "{colors.surface-container-high}"
    textColor: "{colors.on-surface}"
    typography: "{typography.label-large}"
    rounded: "{rounded.full}"
    padding: "{spacing.sm}"
  settings-sheet:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-medium}"
    rounded: "{rounded.xl-increased}"
    padding: "{spacing.2xl}"
  settings-segmented-row:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-medium}"
    rounded: "{rounded.xs}"
    padding: "{spacing.md} {spacing.lg}"
  task-card-filled:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    typography: "{typography.title-small}"
    rounded: "{rounded.lg-increased}"
    padding: "{spacing.md} {spacing.lg}"
  scheduled-task-card:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    typography: "{typography.title-small}"
    rounded: "{rounded.lg-increased}"
    padding: "{spacing.md} {spacing.lg}"
  menu-popover:
    backgroundColor: "{colors.surface-container-high}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-medium}"
    rounded: "{rounded.lg}"
    padding: "{spacing.sm}"
  dialog-modal:
    backgroundColor: "{colors.surface-container-high}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-medium}"
    rounded: "{rounded.xl-increased}"
    padding: "{spacing.2xl}"
  text-field-outlined:
    backgroundColor: "{colors.surface-container-lowest}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-medium}"
    rounded: "{rounded.md}"
    padding: "{spacing.sm} {spacing.md}"
  text-field-pill:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-large}"
    rounded: "{rounded.full}"
    padding: "{spacing.md} {spacing.lg}"
  chip-assist:
    backgroundColor: "{colors.surface-container-low}"
    textColor: "{colors.on-surface}"
    typography: "{typography.label-medium}"
    rounded: "{rounded.full}"
    padding: "{spacing.xs} {spacing.md}"
  badge-tertiary:
    backgroundColor: "{colors.tertiary-container}"
    textColor: "{colors.on-tertiary-container}"
    typography: "{typography.label-small}"
    rounded: "{rounded.full}"
    padding: "{spacing.xs} {spacing.sm}"
  modal-scrim:
    backgroundColor: "{colors.scrim}"
    textColor: "{colors.on-surface}"
  elevation-shadow:
    backgroundColor: "{colors.shadow}"
    textColor: "{colors.on-surface}"
---

# Hi0 Material Design 3 System (`DESIGN.md`)

## Overview

Hi0 Computer unifies every desktop shell, conversational agent surface, settings dialog, and background activity sheet under **Google Material Design 3 (M3 Expressive)**—modeled directly after the **Google Gemini Workspace** aesthetic.

Previously competing visual baselines (skeuomorphic `inset 0 1px 0` glossy bevels, high-contrast 42%–62% wireframe borders around every container, boxy `8px` rectangular buttons next to capsules, and cold blue-black `#05070A` next to neutral dark surfaces) are retired in favor of **one single source of truth**:

- **Tonal Surface Hierarchy Over Wireframes**: Containers separate from the canvas through calibrated M3 tonal steps (`surface` → `surface-container-low` → `surface-container` → `surface-container-high` → `surface-container-highest`), never heavy borders or frosted-glass blur (`glassBlur: 0px`).
- **Pill & Large-Radius Geometry**: Interactive actions (`Button`, `IconButton`, chips, Activity trigger) use full pill geometry (`9999px`), task cards use `20px` corners, and side sheets/dialogs use `24px`–`28px` corners.
- **Radical Minimalism in Agent Activity (`活动记录`)**: Following Google Gemini Agent, task cards display only a monochrome status glyph, a single-line title, and a quiet relative timestamp—drilling down in-place inside the sidebar with **`↩ 就任务提问` (`Ask about task`)** as the sole task action.

## Colors

Hi0 compiles all 49 Material Design 3 color roles from `packages/design-system/tokens.json` into `--md-sys-color-*` CSS custom properties across both **Light** (`#F8FAFD` surface, `#0B57D0` Google Blue primary) and **Dark** (`#131314` Gemini Dark surface, `#A8C7FA` primary) schemes:

| M3 Color Role | CSS Token | Light Scheme | Dark Scheme (Gemini) |
| :--- | :--- | :--- | :--- |
| `primary` / `on-primary` | `--md-sys-color-primary` / `--md-sys-color-on-primary` | `#0B57D0` / `#FFFFFF` | `#A8C7FA` / `#062E6F` |
| `primary-container` / `on-primary-container` | `--md-sys-color-primary-container` / `--md-sys-color-on-primary-container` | `#D3E3FD` / `#041E49` | `#0842A0` / `#D3E3FD` |
| `secondary` / `on-secondary` | `--md-sys-color-secondary` / `--md-sys-color-on-secondary` | `#00639B` / `#FFFFFF` | `#7FCFFF` / `#003355` |
| `secondary-container` / `on-secondary-container` | `--md-sys-color-secondary-container` / `--md-sys-color-on-secondary-container` | `#C2E7FF` / `#001D35` | `#004A77` / `#C2E7FF` |
| `tertiary` / `on-tertiary` | `--md-sys-color-tertiary` / `--md-sys-color-on-tertiary` | `#146C2E` / `#FFFFFF` | `#6DD58C` / `#0A3818` |
| `tertiary-container` / `on-tertiary-container` | `--md-sys-color-tertiary-container` / `--md-sys-color-on-tertiary-container` | `#C4EED0` / `#072711` | `#0F5223` / `#C4EED0` |
| `error` / `on-error` | `--md-sys-color-error` / `--md-sys-color-on-error` | `#B3261E` / `#FFFFFF` | `#F2B8B5` / `#601410` |
| `error-container` / `on-error-container` | `--md-sys-color-error-container` / `--md-sys-color-on-error-container` | `#F9DEDC` / `#410E0B` | `#8C1D18` / `#F9DEDC` |
| `surface` / `on-surface` | `--md-sys-color-surface` / `--md-sys-color-on-surface` | `#F8FAFD` / `#1F1F1F` | `#131314` / `#E3E3E3` |
| `on-surface-variant` | `--md-sys-color-on-surface-variant` | `#444746` | `#C4C7C5` |
| `surface-container-lowest` | `--md-sys-color-surface-container-lowest` | `#FFFFFF` | `#0E0E0F` |
| `surface-container-low` | `--md-sys-color-surface-container-low` | `#F0F4F9` | `#1B1B1D` |
| `surface-container` | `--md-sys-color-surface-container` | `#EAEFF7` | `#1E1F20` |
| `surface-container-high` | `--md-sys-color-surface-container-high` | `#E3E9F2` | `#282A2C` |
| `surface-container-highest` | `--md-sys-color-surface-container-highest` | `#DCE3EE` | `#333537` |
| `outline` / `outline-variant` | `--md-sys-color-outline` / `--md-sys-color-outline-variant` | `#747775` / `#C4C7C5` | `#8E918F` / `#444746` |

- **Outline Usage Rule**: `outline` (WCAG ≥ 3.0:1) is reserved strictly for outlined form inputs (`Title` pill input, `计划` multiline box, checkboxes, switches); `outline-variant` is used only for quiet `1px` structural dividers (menu separators, sheet perimeter hairline). Filled cards (`task-card-filled`, `scheduled-task-card`, `频率` card) have **zero border**.

## Typography

Typography follows the 15-level Material Design 3 typescale paired with CJK-harmonized metrics for `zh-Hans` and `en`:

- **Brand & UI Stack**: `"Google Sans", "Google Sans Text", "Roboto", "Noto Sans SC", "Noto Sans CJK SC", "PingFang SC", system-ui, sans-serif`.
- **Monospace Stack**: `"JetBrains Mono", "Roboto Mono", "SF Mono", "Cascadia Mono", "Noto Sans Mono CJK SC", ui-monospace, monospace`.
- **Hierarchy Rules**:
  - Sheet headers (`活动记录`, `已排定的任务`) use `title-medium` / `title-large` (`16px`–`18px`, weight `500`, `on-surface`).
  - Task card titles use `title-small` (`14px`, weight `500`, single-line ellipsis, `on-surface`).
  - Timestamps (`35 分钟前`, `19:21 · 3 次`, `每天08:30 左右执行`) and section eyebrows (`即将开始`, `更早`, `已启用`, `计划`, `频率`) use `body-small` / `label-medium` (`12px`, weight `400`–`500`, `on-surface-variant`).
  - `tabular-nums` is applied to all live clocks, durations, and step counts so digits never jitter.

## Layout

- **4dp Base Spatial Grid**: All padding, gaps, and margins snap to `4px` increments (`4, 8, 12, 16, 20, 24, 32, 48`).
- **Left Hark Floating Card Stream (`活动记录`)**: A fixed-position `38px × 38px` circular toggle button anchored at top-left (`left: 16px; top: 14px`, clearing macOS traffic lights on `data-hi0-shell="macos"`). When open (`data-open="true"`), the circular button highlights in place (`--md-sys-color-inverse-surface` with `--md-sys-color-inverse-on-surface` icon, strictly zero clock/time text), and a transparent `360px` card stream unfolds directly below it (`top: 62px`), rendering smoked-dark floating cards over the desktop wallpaper.
- **In-Place Card Expansion & Schedule Drill-Down**: Clicking any task card expands its execution stream **in-place** directly inside that floating card (zero nested box-in-box, zero avatar cursor ring, zero duplicated title or username), while clicking `即将开始` transitions inside the same `360px` left floating card region (`home` ↔ `scheduled-list` ↔ `scheduled-edit`).
- **Spatial Window Stage & Stacked Miniature Windows (`DesktopWindowsCard`)**: Foreground windows feature clean `×`-only spatial chrome (zero meaningless maximize/restore button and zero browser tab bar) over an optically blurred desktop wallpaper (`data-windows-foreground="true"`). Clicking blank canvas steps from Single-Window Exclusive (`单窗口独占`) to Tiled Canvas (`平铺画布`) and then back to the unblurred Desktop, where live windows park at top-right as a 1:1 optically scaled (`244×164`) stacked card deck that fans open on hover.
- **Spirit Orb, Floating Chat Card, & Bottom-Right Quick Menu (`⋯`)**: The Spirit Orb sits cleanly at bottom-center without idle caption text; hovering reveals the right-side keyboard trigger (left reserved for video), opening a 2-row dark-obsidian M3 input card and scrollable chat panel. `Chromium`, `终端`, `换一张壁纸`, and `设置` live inside the bottom-right M3 `⋯` overflow menu.
- **Single-Column M3 Expressive Settings (`SettingsModal`)**: Opens instantaneously (`0ms`, statically bundled) as a `680px × 680px` single-column M3 sheet organized into three concise sections (`模型与服务`, `偏好与连接`, `系统`) using borderless segmented tonal surface rows (`24px` group corners / `4px` inner joints) and consistent `38×38` circular tonal leading icons.
- **Minimum Hit Targets**: Every interactive button and icon trigger enforces at least `24×24 CSS px` (`--hi0-target-min: 24px`, WCAG 2.2 SC 2.5.8), with primary sheet icon buttons sized to `32px`–`38px` circles.

## Elevation & Depth

- **Tonal Elevation First (`Cloud × Abyss` + `M3 Gemini`)**: Depth is communicated primarily by stepping up M3 surface container lightness in Dark mode (`#131314` → `#1E1F20` → `#282A2C` → `#333537`) and stepping down subtle cool tint in Light mode (`#FFFFFF` / `#F8FAFD` → `#EAEFF7` → `#E3E9F2`), accented with a calibrated `0.5px` top rim light on floating OS shell surfaces.
- **Zero Backdrop Blur (`glassBlur: 0px`, `osSurfaceBlur: none`)**: All static OS shell overlays (Left Rail, Top Agent-Spaces Bar & Execution Popover, Right IM Drawer, Artifacts Library, Apps Launchpad) and live 60–120 FPS Wayland/browser surfaces use crisp matte tonal surfaces (`--hi0-os-surface-bg`, `--hi0-os-pill-bg`) with **zero `backdrop-filter: blur(...)`** and zero nested `:is(:has()):has()` selectors (enforced in `pnpm design:check`).
- **Ambient Shadow Levels**:
  - Level 0 (Task cards, tonal inputs): `none` (pure tonal fill).
  - Level 2 (Activity trigger pill, menus): soft ambient drop shadow without `inset 0 1px 0` glossy specular rims.
  - Level 3 (Floating `活动记录` side sheet, modal dialogs): grounded M3 ambient shadow + `1px solid var(--md-sys-color-outline-variant)` perimeter definition.

## Shapes

All components draw exclusively from the Material Design 3 corner radius scale:

- **`full` (`9999px`)**: All `Button` variants (Filled, Tonal, Text, Danger), `IconButton` circles, top-left `38×38` `活动记录` circular toggle, chips, switches, and scheduled-task Title input.
- **`xl-increased` (`28px`) & `xl` (`24px`)**: Modal `DialogContent` / `SettingsModal` (`28px`), floating `活动记录` stream cards (`24px`), and M3 segmented card group outer corners (`24px`, paired with `4px` `xs` inner row joints).
- **`lg-increased` (`20px`)**: Minimalist 2-line Task Cards, `即将开始` summary card, `已启用` Scheduled Task cards, `计划` multiline editor box, and `频率` card.
- **`lg` (`16px`)**: Contextual M3 overflow menus (`⋯` task menu, `⋮` scheduled task menu).
- **`md` (`12px`)**: Standard form inputs, selects, and compact code blocks.

## Motion & Micro-interaction

- **M3 Expressive Easing & Springs**:
  - Standard spatial curve: `cubic-bezier(0.2, 0, 0, 1)` (`200ms`–`250ms`) for sheet entrances and in-sidebar view transitions.
  - Emphasized decelerate: `cubic-bezier(0.05, 0.7, 0.1, 1)` (`250ms`–`350ms`) for drawer expansion.
  - Fast state layer feedback: `120ms` opacity/background-color transition (`8%` hover state layer, `10%` focus/pressed state layer).
- **Reduced Motion**: Under `@media (prefers-reduced-motion: reduce)`, spatial translations collapse to instant opacity cross-fades (`1ms`) and continuous spinners halt.

## Voice & Content Strategy

- **Quiet, Non-Redundant Controls**: Never clutter desktop triggers with live clocks, cryptic `[ ◧ 9 ]` counters, or always-on hint banners. The top-left `活动记录` toggle is a pure `38×38` icon circle (`aria-label="活动记录"`), and every control inside Settings appears **once**—never duplicating thinking-depth selectors, Gemini provider rows, version/update rows, or meaningless identical model capability badges.
- **Zero Button Clutter**:
  - Task cards have **zero** inline action buttons (no archive button, no pin-as-schedule button, no `+ 定期任务` button, no `归档已完成` footer).
  - Inside Task Detail, the `⋯` menu exposes **only** **`↩ 就任务提问`** (`Ask about task`).
  - Scheduled tasks expose **only** the Gemini Agent canonical lifecycle: click row to edit (`Title`, `计划`, `频率`, `取消` / `保存`), or click `⋮` for **`立即运行`**, **`暂停` / `恢复`**, **`在对话中修改`**, and **`删除`**.
- **Bilingual Parity**: Every user-visible string ships in `zh-Hans` and `en` with 1:1 key parity enforced by `pnpm design:check`.

## Components

- **Buttons (`src/ui` `Button`, `IconButton`)**: Full-pill (`9999px`) M3 Filled, Filled Tonal, Text/Ghost, and Error Tonal variants. Zero glossy top bevels.
- **Activity Toggle Button (`ActivitySidebar`)**: Fixed-position top-left `38px × 38px` circular toggle (`data-hi0-scope="dark-obsidian"`, zero clock/time) displaying a `History` glyph (or live spinner when running) in `surface-container-high` when closed and highlighted `inverse-surface` when open.
- **Activity Floating Card Stream (`ActivitySidebar`)**: Transparent container below the fixed toggle button (`data-hi0-scope="dark-obsidian"`, zero opaque sidebar wall and zero pure-white surfaces) presenting `即将开始` scheduled summary card, `正在进行` / `更早` minimalist 2-line floating task cards, and in-place drill-down surface cards (`task-detail`, `scheduled-list`, `scheduled-edit`).
- **In-Place Expandable Task Card**: `surface` `24px` floating card with monochrome leading icon (`✓` completed, `📄` document, `🔍` research/scheduled, spinner when running), title, and relative time (`35 分钟前` or `上次运行时间：31 分钟前`). Clicking expands the card in-place to reveal the top-right `⋯` menu (solely `↩ 就任务提问`) and chromeless `ActivityTimeline` (`embedded`, preserving phase/step counts, elapsed clock, phase progress segments, expandable L3 phases, and L4 subway track rail with command copy & deliverable chips — without nested box-in-box, avatar cursor dot, or username).
- **Scheduled Tasks List & Editor**: Grouped under `已启用` / `已暂停` with `🕒` icon, schedule subtitle, `›` drill-down into the pill-title + `计划` + `频率` editor (`取消` / `保存`, using Gemini's 6 canonical cadences while keeping agent-authored `自定义` schedules fixed and read-only), and `⋮` M3 menu (`立即运行`, `暂停`, `在对话中修改`, divider, red `删除`).
- **Settings Sheet & Inline Provider Manager (`SettingsModal`, `AgentModelsSettingsSection`, `StageModelPopover`)**: Unified single-column M3 sheet where active model selection uses a clean dark-obsidian M3 combobox popover (inset search bar without clipped rectangular focus rings, themed scrollbar, zero duplicate thinking bar, and zero repetitive capability pill spam), and provider API keys expand inline for editing, testing (with localized `formatUserError` messages), and removal without ever kicking back to first-boot Onboarding.

## Do's and Don'ts

- **DO** use `src/ui` primitives (`Button`, `IconButton`, `ChromeButton`, `Input`, `Textarea`, `Select`, `DropdownMenu`, `Dialog`, `InertLayer`) and `--md-sys-*` / `--hi0-*` tokens for every UI control and style rule.
- **DO** separate cards from sheets using M3 tonal surface containers (`--md-sys-color-surface-container` on `--md-sys-color-surface`) rather than heavy borders.
- **DO** keep task cards strictly 2-line minimalist items (monochrome icon + title + relative timestamp) that drill down inside the `活动记录` sidebar.
- **DON'T** add archive buttons, `+ 定期任务` creation buttons, pin-to-schedule buttons, step counters, or progress bars onto task cards.
- **DON'T** introduce raw HTML `<button>`, `<input>`, `<select>`, `<textarea>`, `role="dialog"`, hardcoded hex/rgb colors, or pixel `border-radius` values in feature `.tsx`/`.css` files (enforced by `pnpm design:check`).
- **DON'T** use `backdrop-filter: blur(...)`, skeuomorphic `inset 0 1px 0` specular bevels on buttons/cards, or banned AI cliché sparkles (`Sparkles` / `✨`).
