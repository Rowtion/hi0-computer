# Native Fusion prototype (`Hi0Fusion`)

A minimal interactive macOS prototype of the 无界原生融合 (Native Fusion) direction
(spec dated 2026-12-30). It drops the virtual-desktop main window. What's left of
Hi0 is a corner capsule, real native windows, and a summon-on-demand panel.

> [!NOTE]
> The agent here is a **scripted mock** (`MockAgent.swift`), and the isolated apps
> are local WebViews standing in for the container's Chromium, foot, and Wayland apps.
> The goal is to tune **window choreography and hand-feel**, not to connect to the runtime.

## Run

```bash
bash apps/mac-shell/fusion-build.sh --run    # build dist/Hi0Fusion.app and launch
bash apps/mac-shell/fusion-build.sh --demo   # launch and auto-run the 东京机票调研 demo
swift test --package-path apps/mac-shell     # FusionCore unit tests (run in CI)
```

Hotkeys: `⌃⌥Space` opens the panel, `⌃⌥N` types into the capsule, and `⌃⌥V`
shows or hides the live viewport. Right-click the capsule for docking corners and demos.

Dev hooks (only when launched with `--debug-hooks`; `--run` and `--demo` add it):
`bash apps/mac-shell/fusion-debug.sh <cmd>`. Commands: `present-active`, `park-active`, `panel`,
`corner:<topLeft|topRight|bottomLeft|bottomRight>`, `hotzones:on|off`, `demo:<flight|debug|report>`,
`yield`, `handback`, `contrast`, `framing:<fit|fillFollow|zoomFollow>`, `input`.

## What maps to the spec

| Spec | Prototype |
| --- | --- |
| §2.1 Capsule (orb + island) with high-contrast physical border | `ZeroSpiritOrbView.swift` + `CapsuleViews.swift`. Reuses the real 2-pass WebGL `ZeroSpiritOrb` shader (`FRAG_SCENE` + `FRAG_COMPOUND_BLUR`), 3D floating capsule eyes with live macOS desktop cursor gaze tracking, and all 8 `ORB_PRESET_DEFINITIONS` (`ink`, `cloud`, `auto`, `nebula`, `slate`, `cobalt`, `jade`, `amber`). Housed in Hi0 HIG v2.0 Dark Obsidian or Cloud White physical border (`tokens.json`), with a subtle control style for A/B tests. |
| §2.1 Live Viewport under the island | `LiveViewport` with a dedicated 26pt matte header strip (never overlaps page content), fed by WebKit snapshots at 8 fps plus the real `AgentPointerOverlay` target highlight box and cursor at 30 Hz. Three sizes and three framings: fit, fill and follow the cursor, or 1.8× zoom and follow. Click expands it to the native window. It collapses automatically while that window is on screen. |
| §2.1 Four-corner docking and zero-blocking transparent areas | Drag the capsule and it snaps to the nearest corner on any display. Only the capsule, chips, and viewport accept the mouse (a 30 Hz hit-mask poll toggles `ignoresMouseEvents`). Everything else is click-through. |
| §2.1 Top-right conflict | Corner lab overlay (`hotzones:on`) shows the Control Center/Siri cluster, the notification banner column, configured hot corners (read from `com.apple.dock`), and the Stage Manager strip. Top-right avoidance options: flush, drop below banners, or shift left of them. |
| §2.2 Artifacts as clean native windows with hot refresh | File-backed artifacts reload on write and show a "已热更新" toast. Windows are normal `NSWindow`s, so drag to another display, tiling, ⌘-Tab, and the Window menu all work. |
| §2.2 Identity: `✦ 任务 · 角色`, ✦ Hi0 badge, AI glow edge | `FusionNaming` adds dedupe suffixes (`终端 2`). The title bar has a `✦ Hi0` badge plus a "Hi0 操作中 / 你在操作" status. A faint salt-lake conic glow runs only while the agent drives the window. |
| §2.2 Human/AI collision yields automatically | A local `NSEvent` monitor (our windows only, no permissions needed) feeds the per-window `WindowArbiter`. Any click, key, or scroll yields: the agent pauses mid-keystroke, the glow drops, the cursor dims, and the banner and capsule offer "交还给 Hi0". |
| §2.2 Closing keeps the task alive | Closing parks the window: transparent, click-through, out of ⌘-` and Mission Control. WebKit keeps rendering at full rate, whereas an ordered-out window is throttled to about 1 Hz (measured). |
| §2.2 Dock phase 1 | One Hi0 Dock icon with a running-task badge. The app is `.regular` only while a Hi0 window is presented and is otherwise just the capsule (`LSUIElement`). |
| §2.3 Light panel | Native SwiftUI panel with tabs 任务, 作品, 车间, and 实验室. Esc or clicking away closes it, and the view tree is released after 30 s. |
| §3.1 Zero host permissions | No screen recording, accessibility, or input monitoring. Idle time comes from `IOHIDSystem/HIDIdleTime`, and global hotkeys use Carbon `RegisterEventHotKey`. Drag detection reads only the drag pasteboard `changeCount`, never its contents before a drop. |
| §3.1 Human hand-off | Drag a URL, file, or text onto the capsule (it turns into a drop target as soon as any drag starts), or paste a URL into the capsule input. Files are **copied** into the workshop and the original is never touched. |
| §3.2 No private Spaces API | Native windows follow the system's own Spaces and multi-display behavior. |

## Field-test checklist (spec §4)

Every event is appended to `~/Library/Application Support/Hi0Fusion/lab-log.jsonl`
(corner snaps, yields, hand-backs, deliveries, viewport toggles), so sessions can be compared.

- [ ] **Wake word vs. Siri**: voice is off in this build. Candidates to test, kept away from the "Hey Siri" /h/-diphthong + 2-syllable shape: hold-to-talk on the orb or `⌃⌥Space` (default); "零号 / Líng-hào"; "Hi0 同学"; a user-defined name. Record false-trigger counts next to the HomePod/iPhone.
- [ ] **Four corners**: live with each corner for half a day. Turn on the hot-zone overlay. Compare the three top-right avoidance modes against real notifications, Control Center, and Siri. Check that dragging past a configured hot corner doesn't fire it.
- [ ] **Border contrast**: 实验室 → 打开对比背景 (pure white, dark IDE, saturated gradient). A/B the physical border against the subtle one.
- [ ] **Viewport scale and rhythm**: compare S/M/L × fit/fill/zoom. Hover the capsule to show controls, click to expand, and use `⌃⌥V` to collapse. Note when auto-collapse feels wrong.
- [ ] **Agent cursor across scales**: tune the mini (8–20 pt) and native (14–32 pt) sliders independently. Toggle the trail. Watch it on white and dark pages.
- [ ] **Delivery without disruption**: switch between `轻提示`, `直接弹出（不抢焦点）`, and `智能（等我停手）` while typing in another app. Smart mode waits for 2.5 s of host idle (max 45 s).
- [ ] **Memory with many native windows**: run all three demos together and watch WebContent process RSS in Activity Monitor. Parked windows still render, so check whether parked frames should be throttled.

## Known gaps / next steps

1. **Runtime wiring**: replace `MockAgent` with hub events. Map the task, caption, and progress stream to `AppState`, and the agent cursor to the hub's cursor/activity feed.
2. **Linux Wayland windows**: stream individual windows via `display-mux`. This needs **per-window-ID subscribe filtering** so N native windows don't each decode the full stream (spec §4).
3. **`/?artifact=<id>` view**: the spec assumes it exists, but no artifact route was found in this branch's `space-console`. Artifacts here are files.
4. **Dock phase 2**: signed App Shim per app or artifact to get an "app icon + Hi0 corner badge" in the Dock and ⌘-Tab.
5. **Windows parity** (design only so far): layered `WS_EX_TOOLWINDOW` topmost capsule with per-pixel hit-test (`WM_NCHITTEST → HTTRANSPARENT`), `ITaskbarList3::SetOverlayIcon`, WebView2 artifact windows, `RegisterHotKey`, `GetLastInputInfo` for idle.
