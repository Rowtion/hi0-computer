---
name: standalone-artifacts
description: Use when building interactive dashboards, bill comparisons, trackers, or visual reports to deliver via Hi0 Launch Standalone in the host browser.
---

# Standalone Artifacts & Workbench Delivery SOP

## Scope & Hi0 Workbench Philosophy
- Hi0's sandbox is the **forging workbench**; finished interactive web apps, bill comparisons, travel boards, and visual reports belong in the owner's native host browser via **Launch Standalone** (`hi0_artifact_publish` + `hi0_artifact_check`), not trapped inside cramped chat text.
- Build self-contained, zero-broken-asset HTML/JS/CSS deliverables under `/workspace/out/` that render cleanly offline or online with real owner data (no placeholder `Lorem ipsum` or fake rows).

## Step-by-Step Procedure
1. **Decide When an Artifact Beats Plain Text**: Produce a standalone artifact whenever the deliverable has >= 4 structured comparison items, financial/budget tables, interactive filters/charts, multi-day itineraries, or visual calculators.
2. **Structure Self-Contained Output**: Emit clean semantic HTML with responsive CSS, inline or bundled JS/SVG charts, clear currency/date formatting, and export controls (CSV/print) where helpful. See Tier-3 reference `layout-and-launch-checklist.md` for visual polish and verification standards.
3. **Bind Real Verified Data Only**: Embed only verified figures, links, and dates from the current task; escape all untrusted external strings (HTML-encode text nodes, never pass untrusted HTML into `innerHTML`).
4. **Publish & Visually Verify**: Publish via `hi0_artifact_publish`, then run `hi0_artifact_check` (or open and inspect rendered layout + console errors) before presenting to the owner.
5. **Keep Spoken/Chat Reply Crisp**: Once published for Launch Standalone, reply in 1–2 concise sentences stating what is ready rather than repeating every table row in chat.

## Verification Checklist
- [ ] Artifact is self-contained under `/workspace/out/` with zero broken external script/image URLs.
- [ ] All untrusted scraped/email strings are safely escaped against XSS before rendering.
- [ ] Layout, totals, charts, and interactive controls verified via `hi0_artifact_check` with zero console errors.
- [ ] Final chat reply stays concise (1–2 sentences) while the full experience launches cleanly standalone.
