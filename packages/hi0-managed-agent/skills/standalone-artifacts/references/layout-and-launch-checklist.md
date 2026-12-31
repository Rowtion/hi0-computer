# Tier-3 Reference: Standalone Artifact Layout & Launch Checklist

## Visual & Ergonomic Standards
1. **Above-the-Fold Clarity**: Place the title, last-verified timestamp, and 3–4 headline KPI cards (e.g., Total Annual Spend, Potential Savings, Active Count) at the top so the owner grasps the answer within 2 seconds.
2. **Clean Visual Hierarchy**:
   - Use generous whitespace, high-contrast typography, tabular numerals (`font-variant-numeric: tabular-nums`) for all currency/date columns, and subtle row dividers.
   - Support both desktop wide viewports and narrower split-screen windows cleanly (`min-width: 360px` safe).
3. **Interactive Value Without Bloat**:
   - Add client-side sorting, search/filter pills (by category, currency, or status), and a one-click CSV download or Print-friendly stylesheet (`@media print`).
   - Avoid unnecessary heavy CDN dependencies when inline SVG charts or clean CSS bars render faster and work 100% offline.

## Security & Launch Verification
- Escape `<`, `>`, `&`, `"`, `'` for every external vendor name, email subject, or scraped snippet rendered in DOM (`textContent` preferred over `innerHTML`).
- Validate every outbound link starts with `https://` or `http://` (block `javascript:` and `data:` URLs).
- Confirm `hi0_artifact_check` passes with zero runtime exceptions, zero horizontal overflow clipping, and reconciled summary totals matching the raw data.
