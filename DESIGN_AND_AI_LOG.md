```markdown
# Design, Limitations & AI Log — Mini Clinical Data Platform

## 1. Architecture & Design Decisions

- **Low-RAM Streaming Pipeline:** `src/ingest.ts` streams all four CSVs line-by-line (`fs.createReadStream` + `csv-parse`) and writes to SQLite in 20,000-row transactions (`INSERT OR IGNORE`). Processing 1.89M rows requires minimal memory and scales cleanly to larger files.
- **Zero Silent Drops:** Every rejected row is written to `rejected_rows` with a non-PII reason code (`MISSING_PATIENT_ID`, `MISSING_REQUIRED_FIELD`, `ORPHAN_PATIENT`, `INVALID_BIRTHDATE`, `INVALID_DATE`, `INVALID_DATE_RANGE`, `INVALID_UNIT`). Every deduplicated row is tracked in `rule_stats` via `row_hash` checks. Re-running ingestion clears all 6 tables inside a single transaction so counts remain idempotent.
- **Normalization Rules:**
  - **Dates:** Extracts literal `YYYY-MM-DD` calendar dates as written (no timezone drift) and validates real calendar dates and logical ranges (`DEATHDATE >= BIRTHDATE`, `STOP >= START`).
  - **Drugs:** Trims and lowercases `DESCRIPTION` into `generic_drug` while preserving `raw_description`.
  - **Labs (HbA1c `4548-4`):** Validates numeric range `0–100`, normalizes `%`, `percent`, `pct`, and `% of total hgb` to `%`, and rejects incompatible units (`mg/dL`, `mmol/mol`) as `INVALID_UNIT`.
- **Privacy by Design:**
  - Direct PII columns (`SSN`, `DRIVERS`, `PASSPORT`, `PREFIX`, `FIRST`, `LAST`, `SUFFIX`, `MAIDEN`, `ADDRESS`, `CITY`, `ZIP`, `LAT`, `LON`, `BIRTHPLACE`) are stripped before storage.
  - Original patient IDs are replaced with deterministic salted SHA-256 hashes (`anon_patient_id`).
  - All researcher queries return `COUNT(DISTINCT anon_patient_id)` only—never patient IDs or row-level data—and hard-block counts `< 10` (`SUPPRESSED (< 10)`, HTTP `403`).
  - The HTTP API binds exclusively to loopback (`127.0.0.1`).
- **Bonus — Deterministic Date Shifting:** `--shift-days-seed <seed>` applies the same per-patient day offset across all four tables. Tested on a 14-patient synthetic 4-CSV fixture: birth dates shifted per patient while the cohort funnel remained identical (`11 = 11`).

## 2. Limitations & What Was Left Out

- **No Web UI:** Intentionally omitted in favor of a reliable CLI, read-only localhost HTTP API, and automated test suite.
- **Multi-Query Differencing Protection (Documented Only):** Small-cell suppression (`< 10`) is enforced on every query, but cross-query overlap tracking / differential privacy budgets are documented in `PRIVACY_NOTES.md` rather than coded.
- **No Production Auth / TLS:** Designed for local execution (`127.0.0.1`). A production deployment would require authentication, HTTPS, audit logging, and a secret manager for `ANON_SALT`.
- **Single-Node SQLite:** Ideal for ~1.9M rows locally; multi-user clinical workloads would migrate to PostgreSQL with role-based access control.

## 3. Bad-Input & Privacy Verification (`npm test`)

Automated tests in `test/pipeline.test.ts` (`node:test`) run against isolated temporary directories and verify:
1. Missing IDs and orphan `PATIENT` references are logged to `rejected_rows`.
2. Impossible dates (`2020-02-30`, `2021-13-01`) and inverted ranges (`STOP < START`, `DEATHDATE < BIRTHDATE`) are rejected.
3. Invalid HbA1c units (`mg/dL`, `mmol/mol`) are rejected with `INVALID_UNIT`; `percent` normalizes to `%`.
4. Duplicate rows are deduplicated, accurately counted in `rule_stats`, and idempotent on re-run.
5. No PII columns or patient IDs appear in API/CLI outputs; counts `< 10` return `SUPPRESSED (< 10)` / HTTP `403`.
6. Per-patient date shifting preserves the cohort count (`11 = 11`).

## 4. AI Log (What Was Used, Caught & Changed)

- **What AI was used for:** Scaffolding TypeScript schemas, streaming CSV ingestion, cohort SQL drafting, localhost query server boilerplate, test fixtures, and documentation review.
- **What AI got wrong / needed correction:**
  1. **Silent deduplication counting risk:** Initial `INSERT OR IGNORE` logic risked skipping duplicate tallies in `rule_stats` and double-counting on re-runs. **Fix:** Audited `res.changes === 0` tracking and wrapped table resets in a transaction at the start of `ingestDataset` for idempotency.
  2. **Module configuration mismatch:** Generated `tsconfig.json` (`nodenext` + `verbatimModuleSyntax`) conflicted with `package.json` (`"type": "commonjs"`), causing `npx tsc --noEmit` to fail. **Fix:** Aligned `package.json` to `"type": "module"` so `tsc --noEmit` exits `0`.
  3. **Metformin string-matching check:** The cohort query initially matched `'24 hr metformin hydrochloride 500 mg extended release oral tablet'`. Rather than trusting that blindly, we queried all distinct `generic_drug` and `raw_description` rows matching `%metformin%` and `glucophage` to confirm no other formulations existed (28,062 rows total; cohort count remained `66`).
  4. **Lab vs. Cohort clarity:** Ensured docs distinguish between `--lab 4548-4 --op gt --value 5.7` (`1,400` patients with any elevated HbA1c) and the constrained research cohort (`66` patients).