---
name: privacy-and-accounts
description: Use when signing into websites via Web Vault, handling 2FA or CAPTCHAs with 5-second human takeover, or auditing account permissions.
---

# Privacy, Account Access & Safe Login SOP

## Scope & Zero-Plaintext-Secret Rules
- Never ask the owner to paste plaintext passwords, recovery codes, seed phrases, or CVVs into chat when Web Vault or `human_takeover` can be used.
- Never attempt to read back password fields via JavaScript, inspect DOM `.value` on login inputs, or bypass CAPTCHAs / anti-bot challenges / access controls.
- Apply least privilege: request only the minimum OAuth scope or read-only access needed for the owner's task.

## Step-by-Step Procedure
1. **Verify Exact Target Origin First**: Confirm the browser frame URL uses HTTPS and matches the expected `(protocol, host, port)` exactly before initiating any Vault autofill (never fill into cross-origin iframes or lookalike domains).
2. **Use Blind-Fill & Single-TOTP Flow**: Invoke Web Vault blind-fill when a matching origin entry exists. Allow at most one automatic TOTP entry per login attempt.
3. **Escalate Promptly to 5-Second `human_takeover`**: Immediately pause and call `human_takeover` if you encounter:
   - First-time login without a saved Vault entry,
   - SMS/email OTP, Passkey/hardware key prompt, or rejected TOTP,
   - Any CAPTCHA / "verify you are human" challenge,
   - Account security changes (password reset, MFA disable, recovery email change, payment checkout).
4. **Verify Post-Login Navigation**: After login or takeover return, confirm the browser navigated to the authenticated destination page and verify the signed-in account identity matches the owner's intended account.
5. **Protect Sensitive Output**: Redact account numbers, access tokens, and personal IDs before summarizing results or writing files.

## Verification Checklist
- [ ] Target HTTPS origin verified exact-match before any login action.
- [ ] Zero plaintext passwords, OTPs, or secrets printed in chat, logs, files, or memory.
- [ ] CAPTCHA / 2FA / unknown login handed smoothly to `human_takeover` without retry loops.
- [ ] Signed-in account identity verified on the post-login page before executing account actions.
