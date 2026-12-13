/**
 * Hi0 Studio Kit — Universal Deliverable Studio Design Grammar & Control Catalog.
 *
 * Served locally by Hi0 Hub under `/api/mcp-app-proxy/frame/<token>/__hi0/studio.css`
 * and `/__hi0/studio.js` (zero external CDN, 100% offline-safe inside opaque-origin
 * MCP App iframes).
 *
 * Design DNA (Cloud & Abyss v2.1): solid matte surfaces (`glassBlur: 0px` on structural
 * chrome), neutral Cloud light sheet & deep obsidian Abyss dark surface, sliding pill
 * indicators, filled slider tracks with double-click-to-reset, hairline borders,
 * tabular-nums readouts, and an unmistakable 3-zone spatial grammar:
 *   1. Stage (Left / Main)        — 100% creative freedom for the deliverable itself
 *   2. Inspector Rail (Right)     — 3–6 standardized controls (`segmented`, `slider`,
 *                                   `swatches`, `toggle`, `select`, `metrics`)
 *   3. Action Dock (Bottom-Right) — one unmistakable Primary CTA + concise on-demand status
 */

export const HI0_STUDIO_KIT_CSS = `/* Hi0 Studio Kit v2 — Cloud & Abyss Matte Grammar */
:root {
  --hi0-bg: #0b0e13;
  --hi0-stage: #05070a;
  --hi0-surface: #0b0e13;
  --hi0-surface-solid: #0b0e13;
  --hi0-control: #121720;
  --hi0-control-shadow: 0 1px 3px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(196, 226, 248, 0.14);
  --hi0-capsule: #121720;
  --hi0-capsule-hover: #181f2b;
  --hi0-sunken: #0e131b;
  --hi0-sunken-hover: #181f2b;
  --hi0-fg: #eaf0f7;
  --hi0-muted: #92a2b4;
  --hi0-faint: #7e8fa3;
  --hi0-border: rgba(196, 226, 248, 0.08);
  --hi0-border-subtle: rgba(196, 226, 248, 0.045);
  --hi0-track: rgba(196, 226, 248, 0.14);
  --hi0-track-fill: #eaf0f7;
  --hi0-cta-bg: #ffffff;
  --hi0-cta-fg: #0b0e13;
  --hi0-accent: #3888f0;
  --hi0-ok: #2bc268;
  --hi0-warn: #f2a63b;
  --hi0-err: #f06a6a;
  --hi0-shadow-stage: 0 18px 46px rgba(0, 0, 0, 0.38), 0 2px 8px rgba(0, 0, 0, 0.2);
  --hi0-shadow-pill: 0 6px 20px rgba(0, 0, 0, 0.26), 0 1px 3px rgba(0, 0, 0, 0.16);
  --hi0-ease: cubic-bezier(0.22, 1, 0.36, 1);
  --hi0-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
  --hi0-mono: ui-monospace, SFMono-Regular, "SF Mono", "Cascadia Mono", Menlo, Consolas, monospace;
  color-scheme: dark;
}

:root[data-theme="light"],
:root[data-hi0-theme="light"] {
  --hi0-bg: #ffffff;
  --hi0-stage: #f9f9fa;
  --hi0-surface: #ffffff;
  --hi0-surface-solid: #ffffff;
  --hi0-control: #ffffff;
  --hi0-control-shadow: 0 1px 2.5px rgba(17, 19, 24, 0.08), 0 0 0 0.5px rgba(17, 19, 24, 0.055);
  --hi0-capsule: #ffffff;
  --hi0-capsule-hover: #eaeaef;
  --hi0-sunken: #efeff2;
  --hi0-sunken-hover: #e1e1e8;
  --hi0-fg: #111318;
  --hi0-muted: #525866;
  --hi0-faint: #616775;
  --hi0-border: rgba(17, 19, 24, 0.085);
  --hi0-border-subtle: rgba(17, 19, 24, 0.045);
  --hi0-track: rgba(17, 19, 24, 0.12);
  --hi0-track-fill: #1c1f26;
  --hi0-cta-bg: #111318;
  --hi0-cta-fg: #ffffff;
  --hi0-accent: #1868c4;
  --hi0-ok: #16803f;
  --hi0-warn: #a65d08;
  --hi0-err: #c93838;
  --hi0-shadow-stage: 0 16px 40px rgba(17, 19, 24, 0.08), 0 1px 4px rgba(17, 19, 24, 0.04);
  --hi0-shadow-pill: 0 6px 18px rgba(17, 19, 24, 0.07), 0 1px 3px rgba(17, 19, 24, 0.04);
  color-scheme: light;
}

*, *::before, *::after { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  background: var(--hi0-bg);
  color: var(--hi0-fg);
  font-family: var(--hi0-font);
  font-size: 13px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
  overflow: hidden;
}

.hi0-studio {
  display: grid;
  grid-template-columns: minmax(0, 1fr) clamp(236px, 31%, 272px);
  width: 100%;
  height: 100vh;
  height: 100dvh;
  min-height: 0;
  background: var(--hi0-bg);
  overflow: hidden;
}

/* ---------- 1. Left / Main Stage (canvas artboard OR full-bleed) ---------- */
.hi0-stage {
  position: relative;
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 16px 20px 20px;
  gap: 12px;
  overflow: hidden;
  background: var(--hi0-stage);
}

.hi0-stage[data-stage-mode="bleed"] {
  padding: 0;
  gap: 0;
  background: var(--hi0-stage);
}

.hi0-stage-topbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 0;
  z-index: 12;
}

.hi0-stage[data-stage-mode="bleed"] .hi0-stage-topbar {
  position: absolute;
  top: 12px;
  left: 12px;
  right: 12px;
  pointer-events: none;
}

.hi0-stage[data-stage-mode="bleed"] .hi0-stage-topbar > * {
  pointer-events: auto;
}

.hi0-stage-history {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: var(--hi0-capsule);
  border: 1px solid var(--hi0-border);
  box-shadow: var(--hi0-shadow-pill);
}

.hi0-stage-history button {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--hi0-fg);
  width: 26px;
  height: 24px;
  padding: 0;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 120ms ease, opacity 120ms ease;
}

.hi0-stage-history button:hover:not(:disabled) { background: var(--hi0-sunken); }
.hi0-stage-history button:focus-visible {
  outline: 2px solid var(--hi0-accent);
  outline-offset: 1px;
}
.hi0-stage-history button:disabled { opacity: 0.28; cursor: default; }
.hi0-stage-history svg {
  width: 13px;
  height: 13px;
  display: block;
  stroke: currentColor;
  fill: none;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.hi0-stage-canvas {
  position: relative;
  flex: 1 1 0;
  width: 100%;
  min-width: 0;
  min-height: 0;
  container-type: size;
  display: flex;
  align-items: center;
  justify-content: center;
}

.hi0-stage[data-stage-mode="bleed"] .hi0-stage-canvas > * {
  width: 100%;
  height: 100%;
}

.hi0-stage-frame {
  border-radius: 12px;
  overflow: hidden;
  border: 1px solid var(--hi0-border);
  box-shadow: var(--hi0-shadow-stage);
  background: var(--hi0-surface-solid);
  max-width: 100%;
  max-height: 100%;
}

/* Shared sliding pill indicator inside stageViews & segmented controls */
.hi0-pill-indicator {
  position: absolute;
  top: 2px;
  bottom: 2px;
  left: 0;
  width: 0;
  opacity: 0;
  pointer-events: none;
  z-index: 0;
  background: var(--hi0-control);
  box-shadow: var(--hi0-control-shadow);
  transition: transform 200ms var(--hi0-ease), width 200ms var(--hi0-ease), opacity 120ms ease;
}

.hi0-pill-indicator[data-instant="1"] {
  transition: none !important;
}

/* Floating view-switcher capsule (sits cleanly in stage topbar, never covers artwork) */
.hi0-stage-views {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: var(--hi0-capsule);
  border: 1px solid var(--hi0-border);
  box-shadow: var(--hi0-shadow-pill);
}

.hi0-stage-views .hi0-pill-indicator {
  border-radius: 999px;
}

.hi0-stage-views button {
  position: relative;
  z-index: 1;
  appearance: none;
  border: none;
  background: transparent;
  color: var(--hi0-muted);
  font: 550 11.5px/1 var(--hi0-font);
  height: 24px;
  padding: 0 11px;
  border-radius: 999px;
  cursor: pointer;
  white-space: nowrap;
  transition: color 140ms ease;
}

.hi0-stage-views button:hover { color: var(--hi0-fg); }
.hi0-stage-views button:focus-visible {
  outline: 2px solid var(--hi0-accent);
  outline-offset: 1px;
}

.hi0-stage-views button[aria-pressed="true"] {
  color: var(--hi0-fg);
}

.hi0-stage-views:not([data-pill-ready="1"]) button[aria-pressed="true"] {
  background: var(--hi0-control);
  box-shadow: var(--hi0-control-shadow);
}

/* Bottom-center caption pill (hidden when empty or embedded per DESIGN.md §5.2) */
.hi0-caption {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  z-index: 12;
  display: none;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  max-width: min(520px, calc(100% - 32px));
  padding: 6px 15px;
  border-radius: 999px;
  background: var(--hi0-capsule);
  border: 1px solid var(--hi0-border);
  box-shadow: var(--hi0-shadow-pill);
  pointer-events: none;
}

.hi0-caption:empty,
.hi0-caption[data-empty="1"] {
  display: none !important;
}

.hi0-caption-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--hi0-fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.hi0-caption-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: var(--hi0-mono);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  color: var(--hi0-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.hi0-caption-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--hi0-accent);
  flex: none;
}

/* ---------- 2. Right Inspector Rail (pure matte sheet, zero blur) ---------- */
.hi0-rail {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--hi0-surface);
  border-left: 1px solid var(--hi0-border);
}

.hi0-rail-hdr {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 13px 16px 11px;
  border-bottom: 1px solid var(--hi0-border-subtle);
}

.hi0-rail-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.hi0-rail-glyph {
  width: 14px;
  height: 14px;
  border-radius: 3.5px;
  border: 1.3px solid var(--hi0-fg);
  position: relative;
  flex: none;
  opacity: 0.88;
}

.hi0-rail-glyph::after {
  content: "";
  position: absolute;
  left: 3.8px;
  top: 2.8px;
  width: 1.6px;
  height: 6.4px;
  border-radius: 1px;
  background: var(--hi0-fg);
}

.hi0-rail-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--hi0-fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hi0-rail-badge {
  font-family: var(--hi0-mono);
  font-size: 10px;
  letter-spacing: 0.05em;
  color: var(--hi0-muted);
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--hi0-sunken);
  border: 1px solid var(--hi0-border-subtle);
  flex: none;
}

.hi0-controls {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  padding: 15px 15px 12px;
  display: flex;
  flex-direction: column;
  gap: 15px;
}

.hi0-controls::-webkit-scrollbar { width: 5px; }
.hi0-controls::-webkit-scrollbar-track { background: transparent; }
.hi0-controls::-webkit-scrollbar-thumb {
  background: transparent;
  border-radius: 999px;
}
.hi0-controls:hover::-webkit-scrollbar-thumb {
  background: var(--hi0-border);
}

.hi0-field {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.hi0-field-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 24px;
}

.hi0-label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-weight: 540;
  color: var(--hi0-muted);
  user-select: none;
}

.hi0-readout {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-family: var(--hi0-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--hi0-fg);
  font-weight: 500;
}

.hi0-readout[data-modified="1"]::before {
  content: "";
  width: 4px;
  height: 4px;
  border-radius: 999px;
  background: var(--hi0-accent);
  opacity: 0.85;
}

/* Primitive 1: Segmented control with gliding elevated thumb */
.hi0-seg {
  position: relative;
  display: flex;
  padding: 2px;
  border-radius: 8px;
  background: var(--hi0-sunken);
  gap: 2px;
}

.hi0-seg .hi0-pill-indicator {
  border-radius: 6px;
}

.hi0-seg button {
  position: relative;
  z-index: 1;
  flex: 1 1 0;
  min-width: 0;
  appearance: none;
  border: none;
  background: transparent;
  color: var(--hi0-muted);
  font: 550 11.5px/1 var(--hi0-font);
  height: 26px;
  padding: 0 8px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: color 140ms ease;
}

.hi0-seg button:hover { color: var(--hi0-fg); }
.hi0-seg button:focus-visible {
  outline: 2px solid var(--hi0-accent);
  outline-offset: -1px;
}

.hi0-seg button[aria-pressed="true"] {
  color: var(--hi0-fg);
}

.hi0-seg:not([data-pill-ready="1"]) button[aria-pressed="true"] {
  background: var(--hi0-control);
  box-shadow: var(--hi0-control-shadow);
}

/* Primitive 2: Filled-track Slider (double-click to reset default) */
.hi0-range {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 4px;
  border-radius: 999px;
  background: linear-gradient(
    to right,
    var(--hi0-track-fill) 0%,
    var(--hi0-track-fill) var(--fill-pct, 50%),
    var(--hi0-track) var(--fill-pct, 50%),
    var(--hi0-track) 100%
  );
  outline: none;
  margin: 6px 0 2px;
  cursor: pointer;
}

.hi0-range::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: #ffffff;
  border: 1.5px solid rgba(17, 19, 24, 0.24);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.28);
  cursor: pointer;
  transition: transform 120ms var(--hi0-ease), box-shadow 120ms ease;
}

.hi0-range::-webkit-slider-thumb:hover {
  transform: scale(1.12);
}

.hi0-range:focus-visible::-webkit-slider-thumb {
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--hi0-accent) 28%, transparent);
}

.hi0-range::-moz-range-thumb {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: #ffffff;
  border: 1.5px solid rgba(17, 19, 24, 0.24);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.28);
  cursor: pointer;
}

.hi0-range-bounds {
  display: flex;
  justify-content: space-between;
  font-family: var(--hi0-mono);
  font-size: 10px;
  color: var(--hi0-faint);
}

/* Primitive 3: Swatches */
.hi0-swatches {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 1px 0;
}

.hi0-swatch {
  width: 22px;
  height: 22px;
  border-radius: 999px;
  padding: 0;
  border: none;
  background: var(--sw-color, var(--hi0-accent));
  box-shadow: inset 0 0 0 1px rgba(127, 127, 127, 0.34);
  cursor: pointer;
  transition: transform 120ms var(--hi0-ease), box-shadow 120ms ease;
}

.hi0-swatch:hover { transform: scale(1.09); }
.hi0-swatch:focus-visible {
  outline: 2px solid var(--hi0-accent);
  outline-offset: 2px;
}

.hi0-swatch[aria-pressed="true"] {
  box-shadow:
    inset 0 0 0 1px rgba(127, 127, 127, 0.28),
    0 0 0 2px var(--hi0-surface),
    0 0 0 3.5px var(--hi0-fg);
}

.hi0-color-wrap {
  position: relative;
  width: 22px;
  height: 22px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: conic-gradient(from 90deg, #f43f5e, #f59e0b, #22c55e, #38bdf8, #818cf8, #f43f5e);
  padding: 2px;
  cursor: pointer;
  transition: transform 120ms var(--hi0-ease);
}

.hi0-color-wrap:hover { transform: scale(1.09); }
.hi0-color-wrap:focus-within {
  outline: 2px solid var(--hi0-accent);
  outline-offset: 2px;
}

.hi0-color-pick {
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  cursor: pointer;
}

.hi0-color-pick::-webkit-color-swatch-wrapper { padding: 0; }
.hi0-color-pick::-webkit-color-swatch {
  border-radius: 999px;
  border: 1.5px solid var(--hi0-surface);
}

/* Primitive 4: Desktop Toggle Switch */
.hi0-switch {
  position: relative;
  width: 34px;
  height: 19px;
  border-radius: 999px;
  border: 1px solid var(--hi0-border);
  background: var(--hi0-sunken);
  padding: 0;
  cursor: pointer;
  flex: none;
  transition: background-color 160ms ease, border-color 160ms ease;
}

.hi0-switch::after {
  content: "";
  position: absolute;
  top: 1.5px;
  left: 1.5px;
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: #ffffff;
  box-shadow: 0 1px 2.5px rgba(0, 0, 0, 0.26);
  transition: transform 160ms var(--hi0-ease);
}

:root:not([data-theme="light"]):not([data-hi0-theme="light"]) .hi0-switch:not([aria-checked="true"])::after {
  background: #aeb9c8;
}

.hi0-switch[aria-checked="true"] {
  background: var(--hi0-accent);
  border-color: var(--hi0-accent);
}

.hi0-switch[aria-checked="true"]::after {
  transform: translateX(15px);
  background: #ffffff;
}
.hi0-switch:focus-visible {
  outline: 2px solid var(--hi0-accent);
  outline-offset: 2px;
}

/* Primitive 5: Custom Popover Select (32px trigger + 28px menu items, zero OS chrome) */
.hi0-select-wrap {
  position: relative;
  width: 100%;
}

.hi0-select-trigger {
  appearance: none;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--hi0-border);
  background: var(--hi0-sunken);
  color: var(--hi0-fg);
  font: 500 12px/1 var(--hi0-font);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  outline: none;
  cursor: pointer;
  text-align: left;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.hi0-select-trigger:hover { background: var(--hi0-sunken-hover); }
.hi0-select-trigger:focus-visible,
.hi0-select-trigger[aria-expanded="true"] {
  border-color: var(--hi0-accent);
}

.hi0-select-value {
  flex: 1 1 0;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hi0-select-chevron {
  width: 13px;
  height: 13px;
  color: var(--hi0-muted);
  flex: none;
  transition: transform 150ms var(--hi0-ease);
}

.hi0-select-trigger[aria-expanded="true"] .hi0-select-chevron {
  transform: rotate(180deg);
}

.hi0-select-chevron svg {
  width: 100%;
  height: 100%;
  display: block;
  stroke: currentColor;
  fill: none;
  stroke-width: 1.75;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.hi0-select-menu {
  position: fixed;
  z-index: 90;
  padding: 4px;
  border-radius: 10px;
  background: var(--hi0-surface-solid);
  border: 1px solid var(--hi0-border);
  box-shadow: var(--hi0-shadow-stage);
  max-height: 216px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
  animation: hi0-menu-in 120ms var(--hi0-ease) both;
}

@keyframes hi0-menu-in {
  from { opacity: 0; transform: translateY(-3px) scale(0.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

.hi0-select-option {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--hi0-fg);
  font: 500 12px/1 var(--hi0-font);
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease;
}

.hi0-select-option:hover,
.hi0-select-option:focus-visible {
  background: var(--hi0-sunken);
  outline: none;
}

.hi0-select-option[aria-selected="true"] {
  font-weight: 600;
}

.hi0-select-option-label {
  flex: 1 1 0;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hi0-select-check {
  width: 12px;
  height: 12px;
  flex: none;
  color: var(--hi0-accent);
  opacity: 0;
}

.hi0-select-option[aria-selected="true"] .hi0-select-check {
  opacity: 1;
}

.hi0-select-check svg {
  width: 100%;
  height: 100%;
  display: block;
  stroke: currentColor;
  fill: none;
  stroke-width: 2.1;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* Primitive 6: Metrics grid */
.hi0-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(76px, 1fr));
  gap: 6px;
}

.hi0-metric {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--hi0-sunken);
  min-width: 0;
}

.hi0-metric-k {
  font-family: var(--hi0-mono);
  font-size: 9.5px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--hi0-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hi0-metric-v {
  margin-top: 3px;
  font-family: var(--hi0-mono);
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--hi0-fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hi0-metric-d {
  margin-top: 1px;
  font-family: var(--hi0-mono);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  color: var(--hi0-ok);
}

/* ---------- 3. Sticky Action Dock ---------- */
.hi0-dock {
  flex: 0 0 auto;
  padding: 11px 15px 13px;
  border-top: 1px solid var(--hi0-border-subtle);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.hi0-btn-primary {
  appearance: none;
  width: 100%;
  height: 34px;
  padding: 0 14px;
  border-radius: 9px;
  border: none;
  background: var(--hi0-cta-bg);
  color: var(--hi0-cta-fg);
  font: 600 12.5px/1 var(--hi0-font);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  cursor: pointer;
  transition: opacity 130ms ease, transform 110ms var(--hi0-ease), background-color 150ms ease, color 150ms ease;
}

.hi0-btn-primary:hover:not(:disabled) { opacity: 0.91; }
.hi0-btn-primary:focus-visible {
  outline: 2px solid var(--hi0-accent);
  outline-offset: 2px;
}
.hi0-btn-primary:active:not(:disabled) { transform: scale(0.985); }
.hi0-btn-primary:disabled { opacity: 0.62; cursor: progress; }

.hi0-btn-primary[data-flash="ok"] {
  background: var(--hi0-ok);
  color: #ffffff;
}

.hi0-btn-glyph {
  display: none;
  width: 13px;
  height: 13px;
  flex: none;
}

.hi0-btn-glyph svg {
  width: 100%;
  height: 100%;
  display: block;
  stroke: currentColor;
  fill: none;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.hi0-btn-primary[data-busy="1"] .hi0-btn-glyph--spin,
.hi0-btn-primary[data-flash="ok"] .hi0-btn-glyph--ok {
  display: inline-flex;
}

.hi0-btn-glyph--spin svg {
  animation: hi0-spin 680ms linear infinite;
}

.hi0-btn-glyph--ok path {
  stroke-dasharray: 20;
  stroke-dashoffset: 0;
  animation: hi0-check-draw 200ms var(--hi0-ease) both;
}

@keyframes hi0-spin {
  to { transform: rotate(360deg); }
}

@keyframes hi0-check-draw {
  from { stroke-dashoffset: 20; }
  to { stroke-dashoffset: 0; }
}

.hi0-dock-secondary {
  display: flex;
  align-items: center;
  gap: 6px;
}

.hi0-btn-secondary {
  appearance: none;
  flex: 1 1 0;
  height: 29px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--hi0-border);
  background: var(--hi0-sunken);
  color: var(--hi0-fg);
  font: 550 11.5px/1 var(--hi0-font);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background-color 120ms ease;
}

.hi0-btn-secondary:hover:not(:disabled) { background: var(--hi0-sunken-hover); }
.hi0-btn-secondary:focus-visible {
  outline: 2px solid var(--hi0-accent);
  outline-offset: 2px;
}
.hi0-btn-secondary:disabled { opacity: 0.45; cursor: default; }

.hi0-status {
  margin: 0;
  font-family: var(--hi0-mono);
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--hi0-muted);
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hi0-status:empty {
  display: none;
}

.hi0-status[data-tone="ok"] { color: var(--hi0-ok); }
.hi0-status[data-tone="err"] { color: var(--hi0-err); }

/* ---------- 4. Narrow-Column Single-Scroll Editorial Grammar (Briefings, Digests, Tables) ---------- */
.hi0-editorial {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100vh;
  height: 100dvh;
  background: var(--hi0-bg);
  color: var(--hi0-fg);
  overflow: hidden;
}

.hi0-toolbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 42px;
  padding: 7px 14px;
  border-bottom: 1px solid var(--hi0-border);
  background: var(--hi0-bg);
}

.hi0-seg-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--hi0-sunken);
  border: 1px solid var(--hi0-border-subtle);
}

.hi0-seg-tabs button {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--hi0-muted);
  border-radius: 6px;
  height: 24px;
  padding: 0 9px;
  font: 540 11.5px/1 var(--hi0-font);
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease;
}

.hi0-seg-tabs button:hover { color: var(--hi0-fg); }
.hi0-seg-tabs button[aria-pressed="true"],
.hi0-seg-tabs button.active {
  background: var(--hi0-control);
  color: var(--hi0-fg);
  box-shadow: var(--hi0-control-shadow);
}

.hi0-list {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 0 18px;
}

.hi0-row {
  padding: 11px 16px;
  border-bottom: 1px solid var(--hi0-border-subtle);
  cursor: pointer;
  transition: background-color 110ms ease;
}

.hi0-row:hover {
  background: var(--hi0-sunken);
}

.hi0-row[data-open="true"] {
  background: var(--hi0-sunken);
}

/* Responsive stack for narrow inline cards (~600-680px chat columns) */
@media (max-width: 680px) {
  .hi0-studio {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(250px, 1fr) auto;
  }
  .hi0-stage { padding: 14px 14px 16px; }
  .hi0-rail {
    border-left: 0;
    border-top: 1px solid var(--hi0-border);
    max-height: 46vh;
  }
  .hi0-controls { padding: 12px 14px 10px; gap: 12px; }
  .hi0-dock { padding: 10px 14px 12px; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}
`;

export const HI0_STUDIO_KIT_JS = `/* Hi0 Studio Kit v2 — Declarative Shell, State Persistence & Tactile Control Catalog */
(function () {
  if (window.hi0 && window.hi0.kit && window.hi0.kit.__v === 2) return;

  function applyTheme(t) {
    var mode = t === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = mode;
    document.documentElement.dataset.hi0Theme = mode;
  }
  var bootTheme =
    (window.hi0 && window.hi0.theme) ||
    document.documentElement.dataset.theme ||
    document.documentElement.dataset.hi0Theme ||
    (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  applyTheme(bootTheme);
  var hostThemeDriven = false;
  if (window.hi0 && typeof window.hi0.onThemeChange === 'function') {
    window.hi0.onThemeChange(function (nextTheme) {
      hostThemeDriven = true;
      applyTheme(nextTheme);
    });
  }
  if (window.matchMedia) {
    var mqLight = window.matchMedia('(prefers-color-scheme: light)');
    var onSysThemeChange = function (ev) {
      var standaloneNow = Boolean(
        (window.hi0 && window.hi0.isStandalone) ||
        (function () { try { return window.parent === window; } catch (_) { return false; } })()
      );
      if (standaloneNow || !hostThemeDriven) {
        applyTheme(ev.matches ? 'light' : 'dark');
      }
    };
    if (typeof mqLight.addEventListener === 'function') {
      mqLight.addEventListener('change', onSysThemeChange);
    }
  }

  function resolveKitLocale() {
    var raw =
      (window.hi0 && window.hi0.locale) ||
      (document.documentElement && document.documentElement.lang) ||
      (typeof navigator !== 'undefined' && navigator.language) ||
      'en';
    return /^zh/i.test(String(raw).trim()) ? 'zh-Hans' : 'en';
  }
  function isApplePlatform() {
    if (typeof navigator === 'undefined') return true;
    var ua = ((navigator.platform || '') + ' ' + (navigator.userAgent || '')).toLowerCase();
    return ua.indexOf('win') === -1 && ua.indexOf('linux') === -1;
  }
  var KIT_I18N = {
    'zh-Hans': {
      undo: '撤销',
      redo: '重做',
      resetHint: '双击恢复默认值',
      customColor: '自定义颜色',
      customSuffix: '自定义',
      studioParams: 'Studio 参数',
    },
    en: {
      undo: 'Undo',
      redo: 'Redo',
      resetHint: 'Double-click to reset',
      customColor: 'Custom color',
      customSuffix: 'custom',
      studioParams: 'Studio Parameters',
    },
  };
  function kt(key) {
    var loc = resolveKitLocale();
    var dict = KIT_I18N[loc] || KIT_I18N.en;
    return dict[key] || KIT_I18N.en[key] || key;
  }
  var uidSeq = 0;
  function nextUid(prefix) {
    uidSeq += 1;
    return 'hi0-kit-' + prefix + '-' + uidSeq;
  }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function sessionStorageKey() {
    try {
      return 'hi0.kit.state:' + (location.pathname || '/');
    } catch (_) {
      return 'hi0.kit.state:/';
    }
  }

  function readLocalFallbackState() {
    try {
      var raw = window.sessionStorage && window.sessionStorage.getItem(sessionStorageKey());
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function writeLocalFallbackState(snap) {
    try {
      if (window.sessionStorage) {
        window.sessionStorage.setItem(sessionStorageKey(), JSON.stringify(snap));
      }
    } catch (_) {}
  }

  function attachSlidingPill(container, getActiveBtn) {
    var pill = el('span', 'hi0-pill-indicator');
    pill.setAttribute('aria-hidden', 'true');
    pill.dataset.instant = '1';
    container.insertBefore(pill, container.firstChild);

    function sync(instant) {
      var btn = getActiveBtn();
      if (!btn) {
        pill.style.opacity = '0';
        delete container.dataset.pillReady;
        return;
      }
      var w = btn.offsetWidth;
      var x = btn.offsetLeft;
      if (w <= 0) {
        pill.style.opacity = '0';
        delete container.dataset.pillReady;
        return;
      }
      if (instant) pill.dataset.instant = '1';
      container.dataset.pillReady = '1';
      pill.style.opacity = '1';
      pill.style.width = w + 'px';
      pill.style.transform = 'translate3d(' + x + 'px, 0, 0)';
      if (instant) {
        requestAnimationFrame(function () {
          delete pill.dataset.instant;
        });
      }
    }

    requestAnimationFrame(function () { sync(true); });
    if (typeof ResizeObserver !== 'undefined') {
      var ro = new ResizeObserver(function () { sync(true); });
      ro.observe(container);
    }
    return sync;
  }

  function mount(rootOrSelector, spec) {
    // Support both canonical mount(rootOrSelector, spec) and single-object mount({ root, ...spec })
    if (
      spec === undefined &&
      rootOrSelector &&
      typeof rootOrSelector === 'object' &&
      typeof rootOrSelector.appendChild !== 'function'
    ) {
      spec = rootOrSelector;
      rootOrSelector = spec.root || '#app';
    }
    var root = typeof rootOrSelector === 'string'
      ? document.querySelector(rootOrSelector)
      : (rootOrSelector || document.body);
    if (!root) throw new Error('hi0.kit.mount: mount root not found');
    spec = spec || {};

    var state = {};
    var defaultState = {};
    var controls = Array.isArray(spec.controls) ? spec.controls : [];
    for (var i = 0; i < controls.length; i++) {
      var c = controls[i];
      if (c && c.id && c.value !== undefined) {
        state[c.id] = c.value;
        defaultState[c.id] = c.defaultValue !== undefined ? c.defaultValue : c.value;
      }
    }
    if (spec.initialState && typeof spec.initialState === 'object') {
      Object.assign(state, spec.initialState);
      Object.keys(spec.initialState).forEach(function (k) {
        if (defaultState[k] === undefined) defaultState[k] = spec.initialState[k];
      });
    }

    var activeStageView = spec.stageView || (Array.isArray(spec.stageViews) && spec.stageViews[0] ? spec.stageViews[0].value : '');

    // Hydrate persisted user adjustments seamlessly across sleep/wake & standalone pop-out
    var persistEnabled = spec.persist !== false;
    if (persistEnabled) {
      var saved = (window.hi0 && window.hi0.initialKitState) || readLocalFallbackState();
      if (saved && typeof saved === 'object') {
        if (saved.state && typeof saved.state === 'object') {
          Object.keys(saved.state).forEach(function (k) {
            if (!Object.prototype.hasOwnProperty.call(state, k)) return;
            var sv = saved.state[k];
            if (typeof sv === typeof state[k]) {
              state[k] = sv;
            }
          });
        }
        if (typeof saved.stageView === 'string' && Array.isArray(spec.stageViews)) {
          var validView = spec.stageViews.some(function (v) { return (v.value || v) === saved.stageView; });
          if (validView) activeStageView = saved.stageView;
        }
      }
    }

    var persistTimer = null;
    function schedulePersistState() {
      if (!persistEnabled) return;
      if (persistTimer !== null) clearTimeout(persistTimer);
      persistTimer = setTimeout(function () {
        persistTimer = null;
        var snap = { state: Object.assign({}, state), stageView: activeStageView };
        writeLocalFallbackState(snap);
        if (window.hi0 && typeof window.hi0.saveKitState === 'function') {
          window.hi0.saveKitState(snap);
        }
      }, 220);
    }

    root.innerHTML = '';
    if (root !== document.body && root.style) {
      root.style.width = '100%';
      root.style.height = '100%';
    }
    var studio = el('div', 'hi0-studio');

    // 1. Stage ('canvas' artboard for bounded deliverables vs 'bleed' for full-viewport 3D/charts/media)
    var stage = el('section', 'hi0-stage');
    stage.dataset.stageMode = spec.stageMode === 'bleed' ? 'bleed' : 'canvas';

    var stageViewButtons = {};
    var syncStageViewPill = null;
    var isStandalone = Boolean(
      (window.hi0 && window.hi0.isStandalone) ||
      (function () { try { return window.parent === window; } catch (_) { return false; } })()
    );
    var hasStageViews = Array.isArray(spec.stageViews) && spec.stageViews.length > 0;
    var standaloneUndoBtn = null;
    var standaloneRedoBtn = null;
    if (hasStageViews || isStandalone) {
      var topbar = el('div', 'hi0-stage-topbar');
      if (hasStageViews) {
        var viewBar = el('div', 'hi0-stage-views');
        spec.stageViews.forEach(function (v) {
          var val = typeof v === 'object' ? v.value : v;
          var lbl = typeof v === 'object' ? (v.label || v.value) : String(v);
          var b = el('button', '', lbl);
          b.type = 'button';
          b.setAttribute('aria-pressed', val === activeStageView ? 'true' : 'false');
          b.addEventListener('click', function () {
            if (val === activeStageView) return;
            if (historyCommitTimer !== null) commitHistoryNow();
            setStageView(val, true, true);
          });
          stageViewButtons[val] = b;
          viewBar.appendChild(b);
        });
        syncStageViewPill = attachSlidingPill(viewBar, function () {
          return stageViewButtons[activeStageView] || null;
        });
        topbar.appendChild(viewBar);
      }
      if (isStandalone) {
        var undoSc = isApplePlatform() ? '⌘Z' : 'Ctrl+Z';
        var redoSc = isApplePlatform() ? '⇧⌘Z' : 'Ctrl+Y';
        var histBar = el('div', 'hi0-stage-history');
        standaloneUndoBtn = el('button', '');
        standaloneUndoBtn.type = 'button';
        standaloneUndoBtn.disabled = true;
        standaloneUndoBtn.title = kt('undo') + ' (' + undoSc + ')';
        standaloneUndoBtn.setAttribute('aria-label', kt('undo'));
        standaloneUndoBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>';
        standaloneUndoBtn.addEventListener('click', function () { undo(); });
        standaloneRedoBtn = el('button', '');
        standaloneRedoBtn.type = 'button';
        standaloneRedoBtn.disabled = true;
        standaloneRedoBtn.title = kt('redo') + ' (' + redoSc + ')';
        standaloneRedoBtn.setAttribute('aria-label', kt('redo'));
        standaloneRedoBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="m15 14 5-5-5-5"/><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13"/></svg>';
        standaloneRedoBtn.addEventListener('click', function () { redo(); });
        histBar.appendChild(standaloneUndoBtn);
        histBar.appendChild(standaloneRedoBtn);
        topbar.appendChild(histBar);
      }
      stage.appendChild(topbar);
    }

    var stageCanvas = el('div', 'hi0-stage-canvas');
    if (spec.stage && typeof spec.stage === 'object' && spec.stage.nodeType === 1) {
      stageCanvas.appendChild(spec.stage);
    }
    stage.appendChild(stageCanvas);

    var captionWrap = el('div', 'hi0-caption');
    var captionTitle = el('div', 'hi0-caption-title');
    var captionMeta = el('div', 'hi0-caption-meta');
    var captionDot = el('span', 'hi0-caption-dot');
    var captionMetaText = el('span');
    captionMeta.appendChild(captionDot);
    captionMeta.appendChild(captionMetaText);
    captionWrap.appendChild(captionTitle);
    captionWrap.appendChild(captionMeta);
    captionWrap.dataset.empty = '1';
    captionWrap.style.display = 'none';
    stage.appendChild(captionWrap);

    function setCaption(title, meta) {
      var cleanTitle = title ? String(title).trim() : '';
      var cleanMeta = meta ? String(meta).trim() : '';
      var hasAny = Boolean(cleanTitle || cleanMeta);
      captionWrap.dataset.empty = hasAny ? '0' : '1';
      captionTitle.textContent = cleanTitle;
      captionTitle.style.display = cleanTitle ? 'block' : 'none';
      captionMetaText.textContent = cleanMeta;
      captionMeta.style.display = cleanMeta ? 'inline-flex' : 'none';
      captionWrap.style.display = hasAny && isStandalone ? 'inline-flex' : 'none';
    }
    if (spec.caption) {
      setCaption(spec.caption.title, spec.caption.meta);
    }

    // 2. Inspector Rail (suppress duplicate header when embedded inside present-card)
    var rail = el('aside', 'hi0-rail');
    if (isStandalone && (spec.title || spec.badge)) {
      var hdr = el('div', 'hi0-rail-hdr');
      var brand = el('div', 'hi0-rail-brand');
      brand.appendChild(el('span', 'hi0-rail-glyph'));
      brand.appendChild(el('span', 'hi0-rail-title', spec.title || 'Hi0 Studio'));
      hdr.appendChild(brand);
      if (spec.badge) hdr.appendChild(el('span', 'hi0-rail-badge', spec.badge));
      rail.appendChild(hdr);
    }

    var ctrlWrap = el('div', 'hi0-controls');
    var syncFns = {};
    var metricsWrap = null;

    // Built-in Undo/Redo history stack (tracks state + stageView with slider drag coalescing)
    var MAX_HISTORY = 50;
    var undoStack = [];
    var redoStack = [];
    var historyCommitTimer = null;

    function cloneSnapshot() {
      return { state: Object.assign({}, state), stageView: activeStageView };
    }
    function snapshotsEqual(a, b) {
      if (!a || !b || a.stageView !== b.stageView) return false;
      var ak = Object.keys(a.state);
      var bk = Object.keys(b.state);
      if (ak.length !== bk.length) return false;
      for (var j = 0; j < ak.length; j++) {
        if (a.state[ak[j]] !== b.state[ak[j]]) return false;
      }
      return true;
    }
    var committedSnapshot = cloneSnapshot();

    function syncHistoryUI() {
      var canUndo = undoStack.length > 0;
      var canRedo = redoStack.length > 0;
      if (standaloneUndoBtn) standaloneUndoBtn.disabled = !canUndo;
      if (standaloneRedoBtn) standaloneRedoBtn.disabled = !canRedo;
      if (window.hi0 && typeof window.hi0.setHistoryState === 'function') {
        window.hi0.setHistoryState({ supported: true, canUndo: canUndo, canRedo: canRedo });
      }
    }

    function commitHistoryNow() {
      if (historyCommitTimer !== null) {
        clearTimeout(historyCommitTimer);
        historyCommitTimer = null;
      }
      var cur = cloneSnapshot();
      if (snapshotsEqual(cur, committedSnapshot)) return;
      undoStack.push(committedSnapshot);
      if (undoStack.length > MAX_HISTORY) undoStack.shift();
      redoStack = [];
      committedSnapshot = cur;
      syncHistoryUI();
      schedulePersistState();
    }

    function scheduleHistoryCommit() {
      if (historyCommitTimer !== null) clearTimeout(historyCommitTimer);
      historyCommitTimer = setTimeout(commitHistoryNow, 320);
      schedulePersistState();
    }

    function applySnapshot(snap) {
      if (!snap) return;
      Object.keys(snap.state).forEach(function (k) {
        state[k] = snap.state[k];
        if (syncFns[k]) syncFns[k](snap.state[k]);
      });
      var viewChanged = snap.stageView !== activeStageView;
      if (viewChanged) {
        setStageView(snap.stageView, true, false);
      }
      schedulePersistState();
      emitChange(null);
    }

    function undo() {
      commitHistoryNow();
      if (undoStack.length === 0) return false;
      var prev = undoStack.pop();
      redoStack.push(committedSnapshot);
      committedSnapshot = prev;
      applySnapshot(prev);
      syncHistoryUI();
      return true;
    }

    function redo() {
      commitHistoryNow();
      if (redoStack.length === 0) return false;
      var next = redoStack.pop();
      undoStack.push(committedSnapshot);
      committedSnapshot = next;
      applySnapshot(next);
      syncHistoryUI();
      return true;
    }

    function emitChange(changedKey) {
      if (typeof spec.onChange === 'function') {
        spec.onChange(Object.assign({}, state), changedKey, api);
      }
    }

    function renderMetrics(items) {
      if (!metricsWrap) return;
      metricsWrap.innerHTML = '';
      (items || []).slice(0, 6).forEach(function (m) {
        var tile = el('div', 'hi0-metric');
        tile.appendChild(el('div', 'hi0-metric-k', m.label || ''));
        tile.appendChild(el('div', 'hi0-metric-v', m.value != null ? String(m.value) : '—'));
        if (m.delta) tile.appendChild(el('div', 'hi0-metric-d', m.delta));
        metricsWrap.appendChild(tile);
      });
    }

    controls.forEach(function (c) {
      if (!c || !c.type) return;

      if (c.type === 'metrics') {
        metricsWrap = el('div', 'hi0-metrics');
        renderMetrics(c.items || []);
        ctrlWrap.appendChild(metricsWrap);
        return;
      }

      var field = el('div', 'hi0-field');

      if (c.type === 'segmented') {
        if (c.label) {
          var lbl = el('div', 'hi0-label', c.label);
          field.appendChild(lbl);
        }
        var seg = el('div', 'hi0-seg');
        var btns = [];
        var syncSegPill = null;
        (c.options || []).forEach(function (opt) {
          var val = typeof opt === 'object' ? opt.value : opt;
          var label = typeof opt === 'object' ? (opt.label || opt.value) : String(opt);
          var b = el('button', '', label);
          b.type = 'button';
          b.dataset.value = String(val);
          b.addEventListener('click', function () {
            if (state[c.id] === val) return;
            if (historyCommitTimer !== null) commitHistoryNow();
            state[c.id] = val;
            syncFns[c.id] && syncFns[c.id](val);
            commitHistoryNow();
            emitChange(c.id);
          });
          btns.push({ val: val, btn: b });
          seg.appendChild(b);
        });
        syncSegPill = attachSlidingPill(seg, function () {
          var hit = btns.find(function (item) { return item.val === state[c.id]; });
          return hit ? hit.btn : null;
        });
        syncFns[c.id] = function (v) {
          btns.forEach(function (item) {
            item.btn.setAttribute('aria-pressed', item.val === v ? 'true' : 'false');
          });
          if (syncSegPill) syncSegPill(false);
        };
        syncFns[c.id](state[c.id]);
        field.appendChild(seg);
      } else if (c.type === 'slider') {
        var sliderId = nextUid('rng');
        var sLbl = el('label', 'hi0-label');
        sLbl.htmlFor = sliderId;
        sLbl.appendChild(el('span', '', c.label || c.id));
        var readout = el('span', 'hi0-readout');
        sLbl.appendChild(readout);
        var input = document.createElement('input');
        input.id = sliderId;
        input.type = 'range';
        input.className = 'hi0-range';
        var minNum = c.min != null ? Number(c.min) : 0;
        var maxNum = c.max != null ? Number(c.max) : 100;
        input.min = String(minNum);
        input.max = String(maxNum);
        input.step = c.step != null ? String(c.step) : '1';
        var defaultNum = Number(defaultState[c.id] != null ? defaultState[c.id] : minNum);
        var throttleMs = Number(c.throttleMs != null ? c.throttleMs : (spec.throttleMs || 0));
        var lastEmitAt = 0;
        var trailingTimer = null;

        var fmt = function (v) {
          if (typeof c.format === 'function') return String(c.format(v));
          return c.unit ? String(v) + ' ' + c.unit : String(v);
        };
        var updateFill = function (num) {
          var span = maxNum - minNum;
          var pct = span > 0 ? Math.max(0, Math.min(100, ((num - minNum) / span) * 100)) : 0;
          input.style.setProperty('--fill-pct', pct.toFixed(2) + '%');
          var isMod = Math.abs(num - defaultNum) > 1e-6;
          if (isMod) {
            readout.dataset.modified = '1';
            sLbl.title = kt('resetHint') + ' (' + fmt(defaultNum) + ')';
            input.title = sLbl.title;
          } else {
            delete readout.dataset.modified;
            sLbl.removeAttribute('title');
            input.removeAttribute('title');
          }
        };

        function emitSliderChange() {
          if (throttleMs <= 0) {
            emitChange(c.id);
            return;
          }
          var now = Date.now();
          var elapsed = now - lastEmitAt;
          if (elapsed >= throttleMs) {
            lastEmitAt = now;
            emitChange(c.id);
          } else if (trailingTimer === null) {
            trailingTimer = setTimeout(function () {
              trailingTimer = null;
              lastEmitAt = Date.now();
              emitChange(c.id);
            }, throttleMs - elapsed);
          }
        }

        function resetToDefault(e) {
          if (Math.abs(Number(state[c.id]) - defaultNum) <= 1e-6) return;
          if (e && typeof e.preventDefault === 'function') e.preventDefault();
          if (trailingTimer !== null) {
            clearTimeout(trailingTimer);
            trailingTimer = null;
          }
          if (historyCommitTimer !== null) commitHistoryNow();
          state[c.id] = defaultNum;
          syncFns[c.id](defaultNum);
          commitHistoryNow();
          emitChange(c.id);
          if (typeof spec.onCommit === 'function') {
            spec.onCommit(Object.assign({}, state), c.id, api);
          }
        }

        syncFns[c.id] = function (v) {
          var num = Number(v != null ? v : minNum);
          input.value = String(num);
          readout.textContent = fmt(num);
          updateFill(num);
        };
        input.addEventListener('input', function () {
          var v = Number(input.value);
          state[c.id] = v;
          readout.textContent = fmt(v);
          updateFill(v);
          scheduleHistoryCommit();
          emitSliderChange();
        });
        input.addEventListener('change', function () {
          if (trailingTimer !== null) {
            clearTimeout(trailingTimer);
            trailingTimer = null;
            emitChange(c.id);
          }
          commitHistoryNow();
          if (typeof spec.onCommit === 'function') {
            spec.onCommit(Object.assign({}, state), c.id, api);
          }
        });
        sLbl.addEventListener('dblclick', resetToDefault);
        input.addEventListener('dblclick', resetToDefault);

        syncFns[c.id](state[c.id]);
        field.appendChild(sLbl);
        field.appendChild(input);
        if (c.minLabel || c.maxLabel) {
          var bounds = el('div', 'hi0-range-bounds');
          bounds.appendChild(el('span', '', c.minLabel || ''));
          bounds.appendChild(el('span', '', c.maxLabel || ''));
          field.appendChild(bounds);
        }
      } else if (c.type === 'swatches') {
        var swLbl = el('div', 'hi0-label');
        swLbl.appendChild(el('span', '', c.label || c.id));
        var swReadout = el('span', 'hi0-readout');
        swLbl.appendChild(swReadout);
        var swWrap = el('div', 'hi0-swatches');
        var swBtns = [];
        (c.options || []).forEach(function (opt) {
          var color = typeof opt === 'object' ? opt.value : opt;
          var label = typeof opt === 'object' ? (opt.label || color) : color;
          var b = el('button', 'hi0-swatch');
          b.type = 'button';
          b.title = label;
          b.setAttribute('aria-label', label);
          b.style.setProperty('--sw-color', color);
          b.addEventListener('click', function () {
            if (String(state[c.id] || '').toLowerCase() === String(color).toLowerCase()) return;
            if (historyCommitTimer !== null) commitHistoryNow();
            state[c.id] = color;
            syncFns[c.id] && syncFns[c.id](color);
            commitHistoryNow();
            emitChange(c.id);
          });
          swBtns.push({ color: String(color).toLowerCase(), btn: b });
          swWrap.appendChild(b);
        });
        var picker = null;
        if (c.allowCustom !== false) {
          var pickWrap = el('span', 'hi0-color-wrap');
          pickWrap.title = kt('customColor');
          picker = document.createElement('input');
          picker.type = 'color';
          picker.className = 'hi0-color-pick';
          picker.setAttribute('aria-label', (c.label || c.id) + ' ' + kt('customSuffix'));
          picker.addEventListener('input', function () {
            var val = picker.value.toUpperCase();
            state[c.id] = val;
            syncFns[c.id] && syncFns[c.id](val);
            scheduleHistoryCommit();
            emitChange(c.id);
          });
          picker.addEventListener('change', function () {
            commitHistoryNow();
          });
          pickWrap.appendChild(picker);
          swWrap.appendChild(pickWrap);
        }
        syncFns[c.id] = function (v) {
          var norm = String(v || '').toLowerCase();
          swReadout.textContent = String(v || '').toUpperCase();
          // Only mutate global --hi0-accent when explicitly requested (c.accent === true)
          if (c.accent === true && /^#[0-9a-f]{6}$/i.test(norm)) {
            document.documentElement.style.setProperty('--hi0-accent', norm);
          }
          swBtns.forEach(function (item) {
            item.btn.setAttribute('aria-pressed', item.color === norm ? 'true' : 'false');
          });
          if (picker && /^#[0-9a-f]{6}$/i.test(norm)) picker.value = norm;
        };
        syncFns[c.id](state[c.id]);
        field.appendChild(swLbl);
        field.appendChild(swWrap);
      } else if (c.type === 'toggle') {
        var row = el('div', 'hi0-field-row');
        var tglLblId = nextUid('tgl');
        var tglLbl = el('span', 'hi0-label', c.label || c.id);
        tglLbl.id = tglLblId;
        row.appendChild(tglLbl);
        var sw = el('button', 'hi0-switch');
        sw.type = 'button';
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-labelledby', tglLblId);
        syncFns[c.id] = function (v) {
          sw.setAttribute('aria-checked', v ? 'true' : 'false');
        };
        sw.addEventListener('click', function () {
          if (historyCommitTimer !== null) commitHistoryNow();
          state[c.id] = !state[c.id];
          syncFns[c.id](state[c.id]);
          commitHistoryNow();
          emitChange(c.id);
        });
        syncFns[c.id](Boolean(state[c.id]));
        row.appendChild(sw);
        field.appendChild(row);
      } else if (c.type === 'select') {
        var selLblId = '';
        if (c.label) {
          selLblId = nextUid('sel');
          var selLbl = el('div', 'hi0-label', c.label);
          selLbl.id = selLblId;
          field.appendChild(selLbl);
        }
        var selWrap = el('div', 'hi0-select-wrap');
        var trigger = el('button', 'hi0-select-trigger');
        trigger.type = 'button';
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.setAttribute('aria-expanded', 'false');
        if (selLblId) {
          trigger.setAttribute('aria-labelledby', selLblId);
        } else {
          trigger.setAttribute('aria-label', String(c.id));
        }
        var valSpan = el('span', 'hi0-select-value');
        var chev = el('span', 'hi0-select-chevron');
        chev.setAttribute('aria-hidden', 'true');
        chev.innerHTML = '<svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>';
        trigger.appendChild(valSpan);
        trigger.appendChild(chev);

        var optsList = (c.options || []).map(function (opt) {
          var val = typeof opt === 'object' ? String(opt.value) : String(opt);
          var label = typeof opt === 'object' ? String(opt.label || opt.value) : String(opt);
          return { val: val, label: label };
        });
        var openMenuEl = null;

        function closeSelectMenu() {
          if (!openMenuEl) return;
          if (openMenuEl.parentNode) openMenuEl.parentNode.removeChild(openMenuEl);
          openMenuEl = null;
          trigger.setAttribute('aria-expanded', 'false');
        }

        function chooseSelectVal(nextVal) {
          closeSelectMenu();
          if (String(state[c.id]) === nextVal) return;
          if (historyCommitTimer !== null) commitHistoryNow();
          state[c.id] = nextVal;
          syncFns[c.id] && syncFns[c.id](nextVal);
          commitHistoryNow();
          emitChange(c.id);
        }

        function openSelectMenu() {
          if (openMenuEl) {
            closeSelectMenu();
            return;
          }
          var menu = el('div', 'hi0-select-menu');
          menu.setAttribute('role', 'listbox');
          optsList.forEach(function (item) {
            var optBtn = el('button', 'hi0-select-option');
            optBtn.type = 'button';
            optBtn.setAttribute('role', 'option');
            var isSel = String(state[c.id]) === item.val;
            optBtn.setAttribute('aria-selected', isSel ? 'true' : 'false');
            optBtn.appendChild(el('span', 'hi0-select-option-label', item.label));
            var chk = el('span', 'hi0-select-check');
            chk.setAttribute('aria-hidden', 'true');
            chk.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
            optBtn.appendChild(chk);
            optBtn.addEventListener('click', function (ev) {
              ev.stopPropagation();
              chooseSelectVal(item.val);
              trigger.focus();
            });
            menu.appendChild(optBtn);
          });
          document.body.appendChild(menu);
          var rect = trigger.getBoundingClientRect();
          menu.style.width = Math.max(140, rect.width) + 'px';
          menu.style.left = Math.max(8, Math.min(window.innerWidth - rect.width - 8, rect.left)) + 'px';
          var mHeight = menu.offsetHeight || Math.min(216, optsList.length * 29 + 10);
          var spaceBelow = window.innerHeight - rect.bottom;
          if (spaceBelow < mHeight + 10 && rect.top > mHeight + 10) {
            menu.style.top = Math.max(8, rect.top - mHeight - 5) + 'px';
          } else {
            menu.style.top = Math.min(window.innerHeight - mHeight - 8, rect.bottom + 5) + 'px';
          }
          openMenuEl = menu;
          trigger.setAttribute('aria-expanded', 'true');
        }

        trigger.addEventListener('click', function (ev) {
          ev.stopPropagation();
          openSelectMenu();
        });
        trigger.addEventListener('keydown', function (ev) {
          if (ev.key === 'Escape' && openMenuEl) {
            ev.preventDefault();
            closeSelectMenu();
          } else if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && !openMenuEl) {
            ev.preventDefault();
            var idx = optsList.findIndex(function (o) { return o.val === String(state[c.id]); });
            var nextIdx = ev.key === 'ArrowDown'
              ? Math.min(optsList.length - 1, idx + 1)
              : Math.max(0, idx - 1);
            if (optsList[nextIdx]) chooseSelectVal(optsList[nextIdx].val);
          }
        });
        document.addEventListener('click', function (ev) {
          if (openMenuEl && !selWrap.contains(ev.target) && !openMenuEl.contains(ev.target)) {
            closeSelectMenu();
          }
        });
        ctrlWrap.addEventListener('scroll', closeSelectMenu, { passive: true });
        window.addEventListener('resize', closeSelectMenu);

        syncFns[c.id] = function (v) {
          var str = v != null ? String(v) : '';
          var hit = optsList.find(function (o) { return o.val === str; }) || optsList[0];
          valSpan.textContent = hit ? hit.label : str;
        };
        syncFns[c.id](state[c.id]);
        selWrap.appendChild(trigger);
        field.appendChild(selWrap);
      }

      ctrlWrap.appendChild(field);
    });

    rail.appendChild(ctrlWrap);

    // 3. Sticky Action Dock
    var dock = el('div', 'hi0-dock');
    var actionBtns = {};
    var primaryBtn = null;
    var primaryFlashTimer = null;
    var actions = Array.isArray(spec.actions) ? spec.actions : [];
    var primary = actions.find(function (a) { return a && a.primary; }) || actions[0];
    var secondaries = actions.filter(function (a) { return a && a !== primary; });

    function bindAction(btn, act) {
      actionBtns[act.id] = btn;
      btn.addEventListener('click', function () {
        if (act.type === 'askAI' && window.hi0 && typeof window.hi0.askAI === 'function') {
          api.attachToChat(act.contextLabel || spec.title || kt('studioParams'));
          return;
        }
        if (typeof spec.onAction === 'function') {
          spec.onAction(act.id, Object.assign({}, state), api);
        } else if (typeof act.onClick === 'function') {
          Promise.resolve(act.onClick(Object.assign({}, state), api))
            .then(function (res) {
              if (res && typeof res === 'object' && res.status) {
                api.setStatus(String(res.status), res.tone || 'ok');
              }
            })
            .catch(function (err) {
              api.setStatus(String((err && err.message) || err || 'Error'), 'err');
            });
        }
      });
    }

    if (primary) {
      primaryBtn = el('button', 'hi0-btn-primary');
      primaryBtn.type = 'button';
      var spinGlyph = el('span', 'hi0-btn-glyph hi0-btn-glyph--spin');
      spinGlyph.setAttribute('aria-hidden', 'true');
      spinGlyph.innerHTML = '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-6.22-8.56"/></svg>';
      var okGlyph = el('span', 'hi0-btn-glyph hi0-btn-glyph--ok');
      okGlyph.setAttribute('aria-hidden', 'true');
      okGlyph.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
      primaryBtn.appendChild(spinGlyph);
      primaryBtn.appendChild(okGlyph);
      primaryBtn.appendChild(el('span', 'hi0-btn-label', primary.label || primary.id));
      bindAction(primaryBtn, primary);
      dock.appendChild(primaryBtn);
    }

    if (secondaries.length > 0) {
      var sRow = el('div', 'hi0-dock-secondary');
      secondaries.slice(0, 1).forEach(function (act) {
        var sBtn = el('button', 'hi0-btn-secondary', act.label || act.id);
        sBtn.type = 'button';
        bindAction(sBtn, act);
        sRow.appendChild(sBtn);
      });
      dock.appendChild(sRow);
    }

    var statusEl = el('p', 'hi0-status', spec.status || '');
    dock.appendChild(statusEl);
    if (actions.length > 0 || spec.status) {
      rail.appendChild(dock);
    }

    studio.appendChild(stage);
    studio.appendChild(rail);
    root.appendChild(studio);

    function setStageView(val, notify, recordHistory) {
      activeStageView = val;
      Object.keys(stageViewButtons).forEach(function (k) {
        stageViewButtons[k].setAttribute('aria-pressed', k === val ? 'true' : 'false');
      });
      if (syncStageViewPill) syncStageViewPill(false);
      if (recordHistory) commitHistoryNow();
      else schedulePersistState();
      if (notify && typeof spec.onStageView === 'function') {
        spec.onStageView(val, Object.assign({}, state), api);
      }
    }

    var api = {
      stageEl: stageCanvas,
      studioEl: studio,
      getState: function () { return Object.assign({}, state); },
      setState: function (patch, notify) {
        if (!patch || typeof patch !== 'object') return;
        Object.keys(patch).forEach(function (k) {
          state[k] = patch[k];
          if (syncFns[k]) syncFns[k](patch[k]);
        });
        commitHistoryNow();
        if (notify) emitChange(null);
      },
      undo: undo,
      redo: redo,
      canUndo: function () { return undoStack.length > 0; },
      canRedo: function () { return redoStack.length > 0; },
      pushHistory: commitHistoryNow,
      getStageView: function () { return activeStageView; },
      setStageView: function (val) { setStageView(val, false, false); },
      setCaption: setCaption,
      setMetrics: renderMetrics,
      setStatus: function (text, tone) {
        statusEl.textContent = text || '';
        if (tone) statusEl.dataset.tone = tone;
        else delete statusEl.dataset.tone;
        if (tone === 'ok' && primaryBtn && !primaryBtn.disabled) {
          if (primaryFlashTimer !== null) clearTimeout(primaryFlashTimer);
          primaryBtn.dataset.flash = 'ok';
          primaryFlashTimer = setTimeout(function () {
            primaryFlashTimer = null;
            if (primaryBtn) delete primaryBtn.dataset.flash;
          }, 1600);
        }
      },
      setBusy: function (actionId, busy) {
        var b = actionBtns[actionId];
        if (!b) return;
        b.disabled = Boolean(busy);
        if (busy) {
          delete b.dataset.flash;
          b.dataset.busy = '1';
        } else {
          delete b.dataset.busy;
        }
      },
      attachToChat: function (label) {
        if (!window.hi0 || typeof window.hi0.askAI !== 'function') {
          return Promise.resolve({ ok: false, error: 'askAI unavailable' });
        }
        var payload = Object.assign({}, state);
        if (activeStageView) payload.stageView = activeStageView;
        return window.hi0.askAI(JSON.stringify(payload, null, 2), label || spec.title || kt('studioParams'));
      },
    };

    if (window.hi0 && typeof window.hi0.onCommand === 'function') {
      window.hi0.onCommand(function (cmd) {
        if (cmd === 'undo') undo();
        else if (cmd === 'redo') redo();
      });
    }
    window.addEventListener('keydown', function (e) {
      var tag = e.target && e.target.tagName ? String(e.target.tagName).toUpperCase() : '';
      if (tag === 'TEXTAREA' || (tag === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'color')) return;
      var mod = e.metaKey || e.ctrlKey;
      if (!mod || e.altKey) return;
      var key = String(e.key || '').toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        if (undo()) e.preventDefault();
      } else if ((key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey && e.ctrlKey)) {
        if (redo()) e.preventDefault();
      }
    });
    syncHistoryUI();

    return api;
  }

  window.hi0 = window.hi0 || {};
  window.hi0.kit = { __v: 2, mount: mount };
})();
`;
