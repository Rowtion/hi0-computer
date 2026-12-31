---
name: spreadsheets-and-ledgers
description: Use when reconciling CSV/Excel ledgers, auditing expenses, building financial models, verifying formulas, or detecting anomalous rows.
---

# Spreadsheets, Ledgers & Reconciliation SOP

## Scope & Integrity Rules
- Never overwrite the owner's original raw export file; write cleaned/reconciled outputs to a new file in `/workspace/out/` with a clear timestamped or versioned filename.
- Never silently drop rows, mix currencies without explicit conversion columns, or hardcode derived totals where live formulas belong.

## Step-by-Step Procedure
1. **Profile Raw Inputs**: Inspect encoding (UTF-8/BOM/Shift-JIS/GBK), delimiter, header rows, date format, currency column, sign conventions (debits negative vs. separate Debit/Credit columns), and duplicate/blank rows.
2. **Preserve Audit Trail**: Keep raw source IDs/row numbers alongside normalized columns (`iso_date`, `currency`, `amount_numeric`, `category`, `notes`) so every summary cell traces back to source rows.
3. **Reconcile Control Totals**: Cross-check row count, opening + net movements = closing balance, and per-currency subtotals before doing analysis.
4. **Flag Anomalies Explicitly**: Surface duplicate charges, missing receipts, currency mismatches, unexpected spikes (> 2x median), and uncategorized items in a dedicated `Exceptions` section/tab.
5. **Verify Formulas & Recalculation**: Confirm zero `#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`, or truncated formula ranges by evaluating outputs programmatically and inspecting the generated file.

## Verification Checklist
- [ ] Original source files remain untouched; output written cleanly to `/workspace/out/`.
- [ ] Row counts and per-currency sums reconcile exactly against raw statements.
- [ ] Zero spreadsheet formula errors (`#REF!`, `#VALUE!`, `#DIV/0!`, `#NAME?`) or stale cached totals.
- [ ] Anomalous or ambiguous entries are explicitly flagged rather than silently omitted.
