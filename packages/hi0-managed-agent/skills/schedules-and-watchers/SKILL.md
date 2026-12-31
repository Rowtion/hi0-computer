---
name: schedules-and-watchers
description: Use when setting up recurring monitors, price or release alerts, or cron tasks preferring $0-LLM cursor watchers over polling prompts.
---

# Schedules & $0-LLM Cursor Watchers SOP

## Scope & Cost/Security Discipline
- Prefer a deterministic **$0-LLM `script_watcher`** over an LLM-polling `prompt_schedule` whenever checking for changes (price drops, new releases, stock status, inbox headers, API status).
- Never attempt to raise spending limits or bypass quiet-hours / proactive budget controls; budget gates are strictly monotonic and owner-controlled.
- Keep watcher scripts strictly **read-only**—never perform purchases, sends, or mutations inside a background polling probe.

## Step-by-Step Procedure
1. **Determine Trigger Semantics**: Clarify exact target URL/feed/source, what constitutes a meaningful change (threshold, regex, ETag, item ID), check cadence, and urgency level.
2. **Design a Deterministic Cursor Probe (<= 80 lines)**:
   - Fetch only the minimal target endpoint/resource in the sandboxed read-only runner.
   - Normalize noisy dynamic fields (timestamps, ads, tracking params) before comparing against `prevCursor`.
   - Output strict JSON: `{ "changed": boolean, "nextCursor": string, "summary"?: string }`.
3. **Dry-Run Twice Before Activating**: Run the probe twice back-to-back to verify:
   - Run 1 initializes the cursor cleanly.
   - Run 2 with identical upstream state returns `changed: false` (zero false-positive alerts).
4. **Configure Delivery & Quiet Hours**: Route routine findings to `update` / morning digest during quiet hours (default `22:00–08:00` local time); use `waiting_on_you` only when an owner decision is genuinely needed.
5. **Confirm Budget & Sleep Policy**: Inform the owner of cadence, quiet-hours handling, and automatic idle sleep after inactivity.

## Verification Checklist
- [ ] Read-only deterministic probe used instead of waking an LLM on unchanged polls.
- [ ] Back-to-back dry run confirmed `changed: false` when upstream state did not drift.
- [ ] No credentials, private IPs, or mutating actions embedded in the watcher script.
- [ ] Quiet-hours and escalation intent (`update` vs `final` vs `waiting_on_you`) configured accurately.
