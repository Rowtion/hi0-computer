# Tier-3 Reference: Subscription Cancellation Dark Patterns & Verification

## Common Retention Obstacles to Watch For
1. **Multi-Step Retention Funnels**: Many SaaS and media portals show 3–5 sequential screens ("Pause instead?", "50% off for 2 months", "Tell us why", "Confirm cancellation"). Clicking "Continue" on step 1 does **not** cancel the subscription.
2. **Inverted Button Emphasis**: Primary bright buttons often say "Keep My Plan" or "Claim Discount", while the real cancellation action is a muted text link ("No thanks, continue to cancel"). Read exact button labels carefully before clicking.
3. **App-Store / Third-Party Billing Delegation**: If the web portal says "Managed via Apple App Store / Google Play / Stripe Link", web buttons cannot cancel it; report the exact store billing path to the owner.
4. **Chat-Only or Phone-Only Retention Gates**: If cancellation requires live agent chat or phone verification, pause and ask the owner before initiating live support negotiations, or hand over via `human_takeover`.

## Mandatory Read-After-Write Verification
- After final confirmation, reload the subscription management URL cleanly.
- Confirm the UI explicitly displays **Auto-renew: Off**, **Cancels on `<date>`**, or **Canceled**.
- Record the confirmation reference ID (if displayed) and check the inbox for the vendor's cancellation confirmation email.
- If the status remains `Active` or shows `Pending`, report the exact state honestly rather than claiming success.
