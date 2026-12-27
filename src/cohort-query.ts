import fs from "node:fs";
import Database from "better-sqlite3";

export const PRIVACY_MIN_COUNT = 10;
export const DIABETES_SNOMED = "44054006";
export const HBA1C_LOINC = "4548-4";
export const HBA1C_THRESHOLD = 5.7;
export const MIN_AGE_YEARS = 18;

export interface SuppressedCount {
  count: number | null;
  suppressed: boolean;
  display: string;
}

export interface CohortQueryResult {
  question: string;
  privacyThreshold: number;
  cohort: SuppressedCount;
  breakdown: {
    type2DiabetesPatients: SuppressedCount;
    withMetformin: SuppressedCount;
    aged18OrOverAtFirstMetformin: SuppressedCount;
    withElevatedHbA1cAfterFirstMetformin: SuppressedCount;
  };
  elapsedMs: number;
}

function applyPrivacyThreshold(rawCount: number): SuppressedCount {
  if (rawCount < PRIVACY_MIN_COUNT) {
    return {
      count: null,
      suppressed: true,
      display: `SUPPRESSED (< ${PRIVACY_MIN_COUNT})`,
    };
  }
  return {
    count: rawCount,
    suppressed: false,
    display: rawCount.toLocaleString("en-US"),
  };
}

export function queryResearchCohort(dbPath: string): CohortQueryResult {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file not found: ${dbPath}`);
  }

  const startMs = Date.now();
  const db = new Database(dbPath, { readonly: true });

  try {
    const row = db
      .prepare(
        `
        WITH diabetes_patients AS (
          SELECT DISTINCT anon_patient_id
          FROM conditions
          WHERE code = ?
        ),
        first_metformin AS (
          SELECT
            m.anon_patient_id,
            MIN(m.start_date) AS first_metformin_date
          FROM medications m
          INNER JOIN diabetes_patients d
            ON d.anon_patient_id = m.anon_patient_id
          WHERE LOWER(m.generic_drug) LIKE '%metformin%'
          GROUP BY m.anon_patient_id
        ),
        adult_metformin AS (
          SELECT
            fm.anon_patient_id,
            fm.first_metformin_date
          FROM first_metformin fm
          INNER JOIN patients p
            ON p.anon_patient_id = fm.anon_patient_id
          WHERE (
            (CAST(substr(fm.first_metformin_date, 1, 4) AS INTEGER) - CAST(substr(p.birth_date, 1, 4) AS INTEGER))
            - (CASE WHEN substr(fm.first_metformin_date, 6) < substr(p.birth_date, 6) THEN 1 ELSE 0 END)
          ) >= ?
        ),
        elevated_hba1c_after AS (
          SELECT DISTINCT am.anon_patient_id
          FROM adult_metformin am
          WHERE EXISTS (
            SELECT 1
            FROM observations o
            WHERE o.anon_patient_id = am.anon_patient_id
              AND o.code = ?
              AND o.units = '%'
              AND o.value_num > ?
              AND o.obs_date > am.first_metformin_date
          )
        )
        SELECT
          (SELECT COUNT(*) FROM diabetes_patients) AS diabetes_count,
          (SELECT COUNT(*) FROM first_metformin) AS metformin_count,
          (SELECT COUNT(*) FROM adult_metformin) AS adult_count,
          (SELECT COUNT(*) FROM elevated_hba1c_after) AS final_count
        `
      )
      .get(
        DIABETES_SNOMED,
        MIN_AGE_YEARS,
        HBA1C_LOINC,
        HBA1C_THRESHOLD
      ) as {
      diabetes_count: number;
      metformin_count: number;
      adult_count: number;
      final_count: number;
    };

    const finalSuppressed = applyPrivacyThreshold(row.final_count);

    return {
      question:
        "Patients aged >= 18 when starting metformin, with Type 2 diabetes (SNOMED 44054006), and >= 1 HbA1c (LOINC 4548-4) > 5.7% after their first metformin date",
      privacyThreshold: PRIVACY_MIN_COUNT,
      cohort: finalSuppressed,
      breakdown: {
        type2DiabetesPatients: applyPrivacyThreshold(row.diabetes_count),
        withMetformin: applyPrivacyThreshold(row.metformin_count),
        aged18OrOverAtFirstMetformin: applyPrivacyThreshold(row.adult_count),
        withElevatedHbA1cAfterFirstMetformin: finalSuppressed,
      },
      elapsedMs: Date.now() - startMs,
    };
  } finally {
    db.close();
  }
}

