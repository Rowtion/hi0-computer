---
name: forms-and-applications
description: Use when completing multi-step web forms, applications, claims, or government/portal submissions requiring careful field verification.
---

# Long Forms & Applications Submission SOP

## Scope & Safety Rules
- Never fabricate legal, financial, medical, tax, or identity fields. If a required field is unknown, pause and ask the owner.
- Never bypass CAPTCHAs, proof-of-work gates, or electronic signature attestations; call `human_takeover` whenever CAPTCHA, identity verification, or legal signature is required.
- Never click final **Submit** on an application, claim, or binding agreement without explicit owner review and approval.

## Step-by-Step Procedure
1. **Inventory All Required Fields First**: Inspect every visible section/step and list required documents, file format/size limits, and missing owner inputs before typing.
2. **Map Fields Deterministically**: Verify date formats (`YYYY-MM-DD` vs `MM/DD/YYYY`), currency units, phone formatting, and dropdown values exactly as the portal expects.
3. **Save Draft Progress**: Use the portal's "Save Draft" button between multi-page steps whenever available so session timeouts do not discard work.
4. **Full Pre-Submit Audit**: Before submission, review the summary screen (or read back all entered values + uploaded filenames) and present a compact field-by-field summary for owner sign-off.
5. **Confirm Submission Receipt**: After owner-approved submission, wait for the confirmation page, record the application/reference ID, and download/save the PDF receipt to `/workspace/out/`.

## Verification Checklist
- [ ] Zero fabricated or guessed personal/legal/financial fields.
- [ ] All uploaded attachments match exact required format, size limit, and filename clarity.
- [ ] Owner explicitly approved the complete pre-submit review summary.
- [ ] Post-submit confirmation number or receipt PDF verified via DOM/file check (never assumed from button click).
