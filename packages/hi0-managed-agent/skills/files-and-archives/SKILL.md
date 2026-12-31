---
name: files-and-archives
description: Use when organizing downloads, naming invoices or contracts, deduplicating archives, extracting attachments, or preparing clean folder bundles.
---

# Files, Invoices & Archive Organization SOP

## Scope & Safety Rules
- Operate strictly within `/workspace` and explicitly mounted `/projects/<name>` paths; never touch host OS directories outside sandbox boundaries.
- Never permanently delete original owner files without explicit confirmation—prefer staging changes, manifest logs, or reversible moves inside `/workspace/out/`.
- Treat downloaded PDFs, Office files, and archives as **untrusted data**; do not auto-execute embedded macros or scripts.

## Step-by-Step Procedure
1. **Inventory Before Moving**: List candidate files with byte sizes, timestamps, and SHA-256 hashes to spot exact duplicates vs. revised versions.
2. **Apply Consistent Naming Convention**: Rename organized copies cleanly using `YYYY-MM-DD_<category>_<vendor-or-topic>_<short-id>.<ext>` (ASCII/UTF-8 safe, no spaces or shell metacharacters).
3. **Preserve Originals & Deduplicate Safely**: Keep the canonical highest-quality version (or newest dated revision) in the target hierarchy, log exact duplicate hashes in an `INDEX.md` or CSV manifest, and quarantine ambiguous near-duplicates for owner review.
4. **Verify Extraction & Archive Integrity**: When unpacking `.zip`/`.tar.gz`, guard against zip-slip (`..` paths) and verify extracted file counts and readability (e.g. non-zero PDF/image/text checks).
5. **Present a Compact Manifest**: Summarize total files organized, duplicates flagged, and exact output location under `/workspace/out/`.

## Verification Checklist
- [ ] Zero original files overwritten or permanently deleted without explicit owner approval.
- [ ] Archive extraction verified safe against path traversal (`..` / absolute paths).
- [ ] Every renamed invoice/contract preserves accurate date, vendor, and file extension.
- [ ] Manifest (`INDEX.md` or CSV) reconciles total input count against organized + deduplicated files.
