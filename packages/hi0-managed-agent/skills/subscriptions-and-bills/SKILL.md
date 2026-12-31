---
name: subscriptions-and-bills
description: Use when auditing recurring charges, spotting price increases, navigating cancellation flows, or verifying billing and refund status.
---

# Subscriptions, Recurring Bills & Safe Cancellation SOP

## Scope & Safety Rules
- Never expose or log plaintext payment card numbers, CVVs, or account passwords; use Hi0 Web Vault blind-fill or request 5-second `human_takeover` for login/2FA.
- Never finalize a cancellation, plan downgrade, or payment without explicit owner confirmation specifying the exact service name, renewal date, and financial impact.

## Step-by-Step Procedure
1. **Inventory All Recurring Charges**: Cross-check billing emails, bank/card statements, and vendor billing portals to list service name, billing cadence, exact currency + amount, last charge date, and next renewal date.
2. **Detect Anomalies & Price Creep**: Compare current billing amounts against prior cycles in the same currency; flag duplicate accounts, expired promotional rates, and unused seats.
3. **Locate True Cancellation Path**: Navigate to Account -> Billing / Plan / Manage Subscription. Watch for retention dark patterns (see Tier-3 reference `cancellation-dark-patterns.md`).
4. **Pause for Owner Approval**: Before clicking final "Cancel Subscription" or accepting a retention discount offer, present service name, cancellation effective date, refund/proration terms, and data-retention consequences.
5. **Confirm Post-Cancellation State**: Do not stop at the first "Are you sure?" screen or a spinner. Reload the billing page and verify both the on-screen status (`Canceled` / `Ends on <date>`) and the confirmation ID or email.

## Verification Checklist
- [ ] Exact vendor, plan tier, currency + amount, and next renewal/end date verified from live billing UI or invoice.
- [ ] Explicit owner approval obtained before executing any cancellation or plan change.
- [ ] Read-after-write verification performed by refreshing the billing status page (never rely on click exit code alone).
- [ ] Confirmation number or screenshot evidence captured for the owner's records.
