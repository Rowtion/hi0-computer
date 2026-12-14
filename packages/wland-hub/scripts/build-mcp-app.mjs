#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');
const liveEntryFile = join(pkgRoot, 'mcp-app-ui', 'live-desktop.ts');
const liveOutHtmlFile = join(pkgRoot, 'dist', 'mcp-app-live.html');

async function bundleEntry(entry) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });
  return result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
}

const liveJsCode = await bundleEntry(liveEntryFile);

const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Hi0 Computer</title>
<style>
  :root {
    --bg: var(--color-background-primary, #0b0e13);
    --bar-bg: var(--color-background-secondary, #070a0e);
    --stage-bg: #05070a;
    --card-bg: #0b0e13;
    --sunken-bg: #0e131b;
    --fg: var(--color-text-primary, #eaf0f7);
    --fg-muted: var(--color-text-secondary, #92a2b4);
    --fg-faint: #77879a;
    --border: var(--color-border-primary, rgba(196, 226, 248, 0.08));
    --rim: rgba(196, 226, 248, 0.14);
    --btn-bg: rgba(196, 226, 248, 0.065);
    --btn-bg-hover: rgba(196, 226, 248, 0.12);
    --warn: #f2a63b;
    --live: #2bc268;
    --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
    --ease: cubic-bezier(0.22, 1, 0.36, 1);
  }
  [data-hi0-theme="light"],
  [data-theme="light"] {
    --bg: var(--color-background-primary, #ffffff);
    --bar-bg: var(--color-background-secondary, #f4f4f6);
    --stage-bg: #f9f9fa;
    --card-bg: #ffffff;
    --sunken-bg: #efeff2;
    --fg: var(--color-text-primary, #111318);
    --fg-muted: var(--color-text-secondary, #525866);
    --fg-faint: #616775;
    --border: var(--color-border-primary, rgba(17, 19, 24, 0.085));
    --rim: rgba(255, 255, 255, 0.92);
    --btn-bg: rgba(17, 19, 24, 0.05);
    --btn-bg-hover: rgba(17, 19, 24, 0.095);
    --warn: #a65d08;
    --live: #16803f;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    min-height: 440px;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font);
    font-size: 12px;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--bg);
  }
  .bar {
    flex: 0 0 36px;
    height: 36px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0 10px;
    background: var(--bar-bg);
    border-bottom: 1px solid var(--border);
  }
  .bar-left, .bar-right {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .status-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 240px;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--fg-muted);
    flex: 0 0 auto;
  }
  .dot-live { background: var(--live); box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.18); }
  .dot-takeover { background: var(--warn); box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.25); }
  .dot-awaiting { background: var(--warn); animation: pulse 1.3s ease-in-out infinite; }
  .dot-paused { background: #64748b; }
  .dot-offline { background: var(--fg-muted); opacity: 0.5; }
  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.45; transform: scale(0.85); }
  }
  .sub-label {
    color: var(--fg-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 220px;
  }
  .window-pills {
    display: none;
    align-items: center;
    gap: 4px;
    overflow: hidden;
  }
  .win-pill {
    appearance: none;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--fg-muted);
    border-radius: 6px;
    padding: 2px 7px;
    font: inherit;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
  }
  .win-pill.active { background: var(--btn-bg-hover); color: var(--fg); font-weight: 500; }
  .win-pill.pinned { border-color: var(--live); color: var(--fg); }
  .btn {
    appearance: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 24px;
    padding: 0 9px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--btn-bg);
    color: var(--fg);
    font: inherit;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
  }
  .btn:hover { background: var(--btn-bg-hover); }
  .btn:focus-visible { outline: 2px solid #3888f0; outline-offset: 2px; }
  .btn-icon {
    width: 26px;
    height: 26px;
    padding: 0;
    border-radius: 6px;
    border-color: transparent;
    background: transparent;
    color: var(--fg-muted);
    transition: background-color 120ms ease, color 120ms ease;
  }
  .btn-icon:hover { background: var(--btn-bg); color: var(--fg); }
  .btn-icon:disabled { opacity: 0.28; cursor: default; pointer-events: none; }
  .btn-icon svg { width: 14px; height: 14px; display: block; stroke: currentColor; fill: none; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  .bar-group { display: inline-flex; align-items: center; gap: 2px; }
  .bar-sep { width: 1px; height: 13px; background: var(--border); margin: 0 4px; flex: none; }
  .btn-primary { background: var(--fg); color: var(--bg); border-color: transparent; }
  .btn-primary:hover { filter: brightness(0.92); background: var(--fg); }
  .btn-accent { background: var(--warn); color: #111827; border-color: transparent; font-weight: 600; }
  .btn-accent:hover { filter: brightness(0.95); background: var(--warn); }
  [data-hi0-theme="light"] .btn-accent,
  [data-theme="light"] .btn-accent { color: #ffffff; }
  .stage {
    position: relative;
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--stage-bg);
    overflow: hidden;
    user-select: none;
  }
  .stage.live-watch canvas#screen { cursor: pointer; }
  .stage.takeover, .stage.takeover canvas#screen { cursor: default; }
  canvas#screen { width: 100%; height: 100%; object-fit: contain; display: none; }

  /* Live Named AI Collaborator Cursor + Target Highlight + Click Ripple */
  .agent-overlay {
    position: absolute;
    left: 0;
    top: 0;
    width: 0;
    height: 0;
    pointer-events: none;
    overflow: hidden;
    z-index: 12;
    display: none;
  }
  .agent-target-box {
    position: absolute;
    left: 0;
    top: 0;
    border-radius: 6px;
    border: 1.5px solid var(--cursor-color, #2bc268);
    background: rgba(43, 194, 104, 0.08);
    opacity: 0;
    transition: transform 160ms var(--ease), width 160ms var(--ease), height 160ms var(--ease), opacity 200ms ease;
  }
  .agent-target-box.visible { opacity: 1; }
  .agent-ripples {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .agent-ripple {
    position: absolute;
    width: 34px;
    height: 34px;
    margin-left: -17px;
    margin-top: -17px;
    border-radius: 50%;
    border: 2px solid var(--cursor-color, #2bc268);
    background: rgba(43, 194, 104, 0.16);
    animation: hi0-ripple 520ms var(--ease) forwards;
  }
  @keyframes hi0-ripple {
    0% { transform: scale(0.28); opacity: 0.95; }
    100% { transform: scale(1.45); opacity: 0; }
  }
  .agent-cursor {
    position: absolute;
    left: 0;
    top: 0;
    opacity: 0;
    transform: translate3d(0, 0, 0);
    transition: transform 180ms var(--ease), opacity 220ms ease;
    will-change: transform, opacity;
  }
  .agent-cursor.visible { opacity: 1; }
  .agent-cursor-arrow {
    width: 18px;
    height: 18px;
    display: block;
    filter: drop-shadow(0 2px 5px rgba(0, 0, 0, 0.36));
  }
  .agent-cursor-pill {
    position: absolute;
    left: 14px;
    top: 14px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 240px;
    padding: 4px 9px;
    border-radius: 7px;
    border-top-left-radius: 2px;
    background: var(--cursor-color, #16803f);
    color: #ffffff;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.32), 0 1px 2px rgba(0, 0, 0, 0.2);
    font-size: 11px;
    line-height: 1.25;
    white-space: nowrap;
    overflow: hidden;
  }
  .agent-cursor.flip-x .agent-cursor-pill {
    left: auto;
    right: 6px;
    border-top-left-radius: 7px;
    border-top-right-radius: 2px;
  }
  .agent-cursor.flip-y .agent-cursor-pill {
    top: auto;
    bottom: 20px;
  }
  .agent-cursor-name {
    font-weight: 620;
    flex: 0 0 auto;
  }
  .agent-cursor-sep {
    opacity: 0.68;
    flex: 0 0 auto;
  }
  .agent-cursor-action {
    opacity: 0.94;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Screen-Bound On-Canvas Live Action Pill (Cloud & Abyss v2.2 solid matte, glassBlur: 0px) */
  .screen-intent {
    position: absolute;
    left: 50%;
    bottom: 14px;
    z-index: 16;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    max-width: min(520px, calc(100% - 28px));
    padding: 7px 13px;
    border-radius: 999px;
    background: var(--card-bg);
    color: var(--fg);
    border: 1px solid var(--rim);
    box-shadow: inset 0 1px 0 var(--rim), 0 12px 30px rgba(0, 0, 0, 0.36);
    pointer-events: none;
    opacity: 0;
    transform: translate(-50%, 8px);
    transition: opacity 180ms var(--ease), transform 200ms var(--ease);
  }
  .screen-intent.visible {
    opacity: 1;
    transform: translate(-50%, 0);
  }
  [data-hi0-theme="light"] .screen-intent,
  [data-theme="light"] .screen-intent {
    border-color: rgba(17, 19, 24, 0.11);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.94), 0 10px 26px rgba(17, 19, 24, 0.12);
  }
  .screen-intent-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--live);
    flex: 0 0 auto;
  }
  .screen-intent[data-running="true"] .screen-intent-dot {
    animation: pulse 1.25s ease-in-out infinite;
  }
  .screen-intent-agent {
    font-weight: 600;
    font-size: 12px;
    color: var(--fg);
    flex: 0 0 auto;
    white-space: nowrap;
  }
  .screen-intent-sep {
    color: var(--fg-faint);
    flex: 0 0 auto;
  }
  .screen-intent-text {
    font-size: 12px;
    color: var(--fg-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .screen-intent-time {
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    color: var(--fg-faint);
    flex: 0 0 auto;
    margin-left: 2px;
  }

  /* Calm Matte Idle Stage & Active Live Console Viewport (zero stale debug history box) */
  .empty-state {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    pointer-events: none;
  }
  .idle-stage {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    max-width: 340px;
    text-align: center;
    pointer-events: auto;
  }
  .idle-badge {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 13px;
    border-radius: 999px;
    background: var(--card-bg);
    border: 1px solid var(--border);
    box-shadow: inset 0 1px 0 var(--rim);
    color: var(--fg);
    font-size: 12px;
    font-weight: 560;
    letter-spacing: -0.01em;
  }
  .idle-hint {
    margin: 0;
    color: var(--fg-muted);
    font-size: 12px;
    line-height: 1.5;
  }
  .idle-dock {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px;
    border-radius: 999px;
    background: var(--card-bg);
    border: 1px solid var(--border);
    box-shadow: inset 0 1px 0 var(--rim), 0 10px 26px rgba(0, 0, 0, 0.24);
  }
  [data-hi0-theme="light"] .idle-dock,
  [data-theme="light"] .idle-dock {
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.94), 0 8px 22px rgba(17, 19, 24, 0.08);
  }
  .idle-launch-btn {
    appearance: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 12px;
    border: 1px solid transparent;
    border-radius: 999px;
    background: transparent;
    color: var(--fg-muted);
    font: 540 11.5px/1 var(--font);
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }
  .idle-launch-btn:hover:not(:disabled) {
    background: var(--btn-bg-hover);
    color: var(--fg);
  }
  .idle-launch-btn:focus-visible {
    outline: 2px solid #3888f0;
    outline-offset: 1px;
  }
  .idle-launch-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .idle-launch-btn svg {
    width: 13px;
    height: 13px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
    flex: none;
  }
  .live-console {
    display: none;
    flex-direction: column;
    width: 100%;
    max-width: 560px;
    border-radius: 12px;
    background: var(--card-bg);
    border: 1px solid var(--border);
    box-shadow: inset 0 1px 0 var(--rim), 0 16px 40px rgba(0, 0, 0, 0.24);
    overflow: hidden;
    pointer-events: auto;
  }
  [data-hi0-theme="light"] .live-console,
  [data-theme="light"] .live-console {
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.94), 0 12px 32px rgba(17, 19, 24, 0.08);
  }
  .console-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    height: 36px;
    padding: 0 14px;
    border-bottom: 1px solid var(--border);
    background: var(--bar-bg);
  }
  .console-head-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .console-agent {
    font-weight: 600;
    font-size: 12px;
    color: var(--fg);
    flex: 0 0 auto;
  }
  .console-phase {
    color: var(--fg-muted);
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .console-meta {
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    color: var(--fg-faint);
    flex: 0 0 auto;
  }
  .console-stream {
    margin: 0;
    padding: 13px 15px;
    background: var(--sunken-bg);
    color: var(--fg);
    font-family: var(--mono);
    font-size: 11.5px;
    line-height: 1.58;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 260px;
    overflow-y: auto;
    scrollbar-width: thin;
    scrollbar-color: rgba(196, 226, 248, 0.16) transparent;
  }
  .console-stream::-webkit-scrollbar { width: 6px; height: 6px; }
  .console-stream::-webkit-scrollbar-track { background: transparent; }
  .console-stream::-webkit-scrollbar-thumb {
    background: rgba(196, 226, 248, 0.16);
    border-radius: 999px;
  }
  [data-hi0-theme="light"] .console-stream::-webkit-scrollbar-thumb,
  [data-theme="light"] .console-stream::-webkit-scrollbar-thumb {
    background: rgba(17, 19, 24, 0.16);
  }

  .handoff-bar {
    position: absolute;
    left: 12px;
    right: 12px;
    bottom: 12px;
    z-index: 20;
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 10px 8px 13px;
    border-radius: 12px;
    background: var(--card-bg);
    color: var(--fg);
    border: 1px solid var(--warn);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
  }
  .handoff-reason { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
  #ime-sink { position: absolute; left: -9999px; top: 0; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
  .console-frame {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    border: 0;
    display: block;
    visibility: hidden;
    pointer-events: none;
    background: var(--stage-bg);
    z-index: 40;
  }
  .shell.is-embed-loading .bar,
  .shell.is-embed-loading .stage {
    opacity: 0;
    pointer-events: none;
  }
  .shell.is-embedded .bar,
  .shell.is-embedded .stage {
    display: none !important;
  }
  .shell.is-embedded .console-frame {
    visibility: visible;
    pointer-events: auto;
  }
  .hub-offline {
    position: fixed;
    inset: 0;
    display: none;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 24px;
    background: var(--stage-bg);
    color: var(--fg);
    font-size: 14px;
    font-weight: 520;
    letter-spacing: 0.01em;
    text-align: center;
    user-select: none;
    z-index: 60;
  }
  .hub-offline-hint {
    margin: 0;
    max-width: 320px;
    color: var(--fg-muted);
    font-size: 12px;
    font-weight: 420;
    line-height: 1.5;
  }
  .shell.is-hub-offline {
    background: var(--stage-bg);
  }
  .shell.is-hub-offline .console-frame,
  .shell.is-hub-offline .bar,
  .shell.is-hub-offline .stage {
    display: none !important;
  }
  .shell.is-hub-offline .hub-offline {
    display: flex;
  }
  @media (prefers-reduced-motion: reduce) {
    .agent-cursor, .agent-target-box, .screen-intent { transition: none; }
    .agent-ripple, .dot-awaiting, .screen-intent-dot { animation: none; }
  }
</style>
</head>
<body>
<div id="live-shell" class="shell">
  <div id="hub-offline" class="hub-offline" role="status" aria-live="polite">
    <span id="hub-offline-label">Hi0 Computer is not running</span>
    <p id="hub-offline-hint" class="hub-offline-hint"></p>
    <button id="hub-offline-retry" class="btn" type="button">Retry</button>
  </div>
  <iframe id="console-frame" class="console-frame" allow="clipboard-read; clipboard-write" title="Hi0 Computer"></iframe>
  <div class="bar">
    <div class="bar-left">
      <span class="status-chip"><span id="status-dot" class="dot"></span><span id="status-label">Idle</span></span>
      <span id="sub-label" class="sub-label" style="display:none"></span>
    </div>
    <div class="bar-right">
      <div id="window-pills" class="window-pills"></div>
      <button id="btn-takeover" class="btn" type="button" style="display:none">Take Over</button>
      <button id="btn-open" class="btn btn-icon" type="button" style="display:none" title="Open Hi0 in browser" aria-label="Open Hi0 in browser"><svg viewBox="0 0 24 24"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg></button>
    </div>
  </div>
  <div id="stage" class="stage">
    <canvas id="screen"></canvas>
    <div id="agent-overlay" class="agent-overlay" aria-hidden="true">
      <div id="agent-target-box" class="agent-target-box"></div>
      <div id="agent-ripples" class="agent-ripples"></div>
      <div id="agent-cursor" class="agent-cursor">
        <svg class="agent-cursor-arrow" viewBox="0 0 24 24">
          <path d="M4.2 3.2L19.4 10.6L12.1 12.9L9.4 20.1L4.2 3.2Z" fill="var(--cursor-color, #16803f)" stroke="#ffffff" stroke-width="1.6" stroke-linejoin="round" />
        </svg>
        <div id="agent-cursor-pill" class="agent-cursor-pill">
          <span id="agent-cursor-name" class="agent-cursor-name">Agent</span>
          <span id="agent-cursor-sep" class="agent-cursor-sep" style="display:none">·</span>
          <span id="agent-cursor-action" class="agent-cursor-action"></span>
        </div>
      </div>
    </div>
    <div id="screen-intent" class="screen-intent" role="status" aria-live="polite">
      <span id="screen-intent-dot" class="screen-intent-dot" aria-hidden="true"></span>
      <span id="screen-intent-agent" class="screen-intent-agent">Agent</span>
      <span id="screen-intent-sep" class="screen-intent-sep" aria-hidden="true">·</span>
      <span id="screen-intent-text" class="screen-intent-text"></span>
      <span id="screen-intent-time" class="screen-intent-time" style="display:none"></span>
    </div>
    <div id="empty-state" class="empty-state">
      <div id="idle-stage" class="idle-stage">
        <div id="idle-badge" class="idle-badge"><span id="idle-dot" class="dot dot-offline"></span><span id="empty-label">Hi0 Computer</span></div>
        <p id="idle-hint" class="idle-hint"></p>
        <div id="idle-dock" class="idle-dock" role="toolbar" aria-label="Quick launch">
          <button class="idle-launch-btn" type="button" data-quick-app="chromium"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 0 0 18M12 3a14 14 0 0 1 0 18"/></svg><span data-quick-label="chromium">Browser</span></button>
          <button class="idle-launch-btn" type="button" data-quick-app="foot"><svg viewBox="0 0 24 24"><path d="m5 8 5 4-5 4"/><path d="M12 16h7"/></svg><span data-quick-label="foot">Terminal</span></button>
        </div>
      </div>
      <div id="live-console" class="live-console">
        <div class="console-head">
          <div class="console-head-left">
            <span id="console-dot" class="dot dot-awaiting"></span>
            <span id="console-agent" class="console-agent">Agent</span>
            <span id="console-phase" class="console-phase"></span>
          </div>
          <span id="console-meta" class="console-meta"></span>
        </div>
        <pre id="console-stream" class="console-stream" style="display:none"></pre>
      </div>
    </div>
    <div id="handoff-bar" class="handoff-bar">
      <span id="handoff-reason" class="handoff-reason"></span>
      <button id="btn-handoff-done" class="btn btn-accent" type="button">Hand Back</button>
    </div>
    <input id="ime-sink" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" aria-hidden="true" />
  </div>
</div>
<script>${liveJsCode}</script>
</body>
</html>
`;

mkdirSync(dirname(liveOutHtmlFile), { recursive: true });
writeFileSync(liveOutHtmlFile, html, 'utf8');
console.log(
  `Built MCP App bundle: live=${(Buffer.byteLength(html) / 1024).toFixed(1)} KB`,
);
