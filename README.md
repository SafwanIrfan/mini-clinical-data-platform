# Mini Clinical Data Platform

A local, low-RAM clinical data pipeline built with **Node.js, TypeScript, and SQLite**. It streams raw synthetic patient CSVs into a single de-identified database, enforces strict privacy suppression (`< 10`), and exposes a read-only CLI and localhost Query API for researchers.

> **Important:** Raw CSV datasets and generated SQLite databases (`out/`, `*.db`) are intentionally excluded from this repository. Judges supply their own local copy of the dataset folder when running ingestion.

## Key Results

**Research Question:** *How many patients aged 18 or over when they started metformin, with type 2 diabetes, had at least one HbA1c above 5.7% after their first metformin date?*

| Cohort Step | Patient Count |
| :--- | ---: |
| Type 2 Diabetes (`SNOMED 44054006`, any date) | 382 |
| + Metformin prescription (`24 hr metformin hydrochloride 500 mg extended release oral tablet`) | 215 |
| + Aged ≥ 18 at earliest metformin `START` calendar date | 215 |
| **+ At least one HbA1c (`LOINC 4548-4`, `%`) > 5.7 on a strictly later calendar day** | **66** |

### Data Reconciliation (`coherent-clinical-data-csv`)

| File | Total Rows | Ingested | Deduplicated | Rejected | Notes |
| :--- | ---: | ---: | ---: | ---: | :--- |
| `patients.csv` | 3,539 | 3,539 | 0 | 0 | PII stripped; IDs hashed |
| `conditions.csv` | 35,874 | 35,874 | 0 | 0 | Normalized `YYYY-MM-DD` |
| `medications.csv` | 371,210 | 371,046 | 94 | 70 | 70 rejected: `INVALID_DATE_RANGE` (`STOP < START`) |
| `observations.csv` | 1,480,409 | 1,478,834 | 1,575 | 0 | HbA1c units normalized to `%` |
| **Total** | **1,891,032** | **1,889,293** | **1,669** | **70** | **100% reconciled** |

## Setup

```bash
git clone [https://github.com/SafwanIrfan/mini-clinical-data-platform.git](https://github.com/SafwanIrfan/mini-clinical-data-platform.git)
cd mini-clinical-data-platform
npm install