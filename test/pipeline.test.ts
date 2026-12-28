import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import Database from "better-sqlite3";
import { queryResearchCohort } from "../src/cohort-query.js";
import { ingestDataset } from "../src/ingest.js";
import {
  countByDiagnosis,
  countByDrug,
  countByLab,
  createQueryServer,
} from "../src/query-api.js";

const P_HEADER =
  "Id,BIRTHDATE,DEATHDATE,SSN,DRIVERS,PASSPORT,PREFIX,FIRST,LAST,SUFFIX,MAIDEN,MARITAL,RACE,ETHNICITY,GENDER,BIRTHPLACE,ADDRESS,CITY,STATE,COUNTY,ZIP,LAT,LON,HEALTHCARE_EXPENSES,HEALTHCARE_COVERAGE";
const C_HEADER = "START,STOP,PATIENT,ENCOUNTER,CODE,DESCRIPTION";
const M_HEADER =
  "START,STOP,PATIENT,PAYER,ENCOUNTER,CODE,DESCRIPTION,BASE_COST,PAYER_COVERAGE,DISPENSES,TOTALCOST,REASONCODE,REASONDESCRIPTION";
const O_HEADER = "DATE,PATIENT,ENCOUNTER,CODE,DESCRIPTION,VALUE,UNITS,TYPE";

function writeCsvSet(
  dir: string,
  files: {
    patients: string[];
    conditions: string[];
    medications: string[];
    observations: string[];
  }
): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "patients.csv"),
    [P_HEADER, ...files.patients].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(dir, "conditions.csv"),
    [C_HEADER, ...files.conditions].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(dir, "medications.csv"),
    [M_HEADER, ...files.medications].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(dir, "observations.csv"),
    [O_HEADER, ...files.observations].join("\n") + "\n"
  );
}

describe("Mini Clinical Data Platform Pipeline", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clinical-platform-"));

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("rejects bad inputs with explicit reason_codes, deduplicates rows, and is idempotent on re-run", async () => {
    const dataDir = path.join(tmpRoot, "bad_inputs");
    const dbPath = path.join(tmpRoot, "bad_inputs.db");

    writeCsvSet(dataDir, {
      patients: [
        // Valid patient
        "p-valid,1980-05-10,,999-11-1111,S999,X999,Mr.,John,Doe,,,M,white,nonhispanic,M,Boston MA US,123 Main St,Boston,Massachusetts,Suffolk,02101,42.3,-71.0,100,50",
        // Missing Id
        ",1980-05-10,,999-11-2222,S999,X999,Mr.,No,Id,,,M,white,nonhispanic,M,Boston MA US,123 Main St,Boston,Massachusetts,Suffolk,02101,42.3,-71.0,100,50",
        // Impossible calendar date
        "p-bad-bday,2020-02-30,,999-11-3333,S999,X999,Mr.,Bad,Date,,,M,white,nonhispanic,M,Boston MA US,123 Main St,Boston,Massachusetts,Suffolk,02101,42.3,-71.0,100,50",
        // DEATHDATE < BIRTHDATE
        "p-bad-death,1990-05-10,1989-01-01,999-11-4444,S999,X999,Mr.,Bad,Death,,,M,white,nonhispanic,M,Boston MA US,123 Main St,Boston,Massachusetts,Suffolk,02101,42.3,-71.0,100,50",
      ],
      conditions: [
        // Valid condition
        "2015-01-01,,p-valid,enc-1,44054006,Diabetes",
        // Duplicate condition
        "2015-01-01,,p-valid,enc-1,44054006,Diabetes",
        // Orphan patient
        "2015-01-01,,p-unknown,enc-2,44054006,Diabetes",
        // Inverted range STOP < START
        "2018-05-10,2018-05-01,p-valid,enc-3,59621000,Hypertension",
        // Missing required PATIENT
        "2015-01-01,,,enc-4,44054006,Diabetes",
      ],
      medications: [
        // Valid medication (normalized generic_drug)
        "2020-06-01T10:00:00Z,,p-valid,payer-1,enc-m1,860975,24 HR Metformin hydrochloride 500 MG Extended Release Oral Tablet,1.0,0.0,1,1.0,44054006,Diabetes",
        // Inverted range STOP < START
        "2020-06-10T10:00:00Z,2020-06-01T10:00:00Z,p-valid,payer-1,enc-m2,310965,Ibuprofen 200 MG Oral Tablet,1.0,0.0,1,1.0,,",
      ],
      observations: [
        // Valid HbA1c with 'percent' unit normalized to '%'
        "2020-09-01T08:30:00Z,p-valid,enc-o1,4548-4,HbA1c,6.8,percent,numeric",
        // Duplicate HbA1c
        "2020-09-01T08:30:00Z,p-valid,enc-o1,4548-4,HbA1c,6.8,%,numeric",
        // Wrong unit: mg/dL
        "2020-09-02T08:30:00Z,p-valid,enc-o2,4548-4,HbA1c,6.8,mg/dL,numeric",
        // Wrong unit: mmol/mol
        "2020-09-03T08:30:00Z,p-valid,enc-o3,4548-4,HbA1c,51,mmol/mol,numeric",
        // Impossible observation date
        "2021-13-01T08:30:00Z,p-valid,enc-o4,8302-2,Body Height,175,cm,numeric",
        // Orphan patient observation
        "2020-09-04T08:30:00Z,p-ghost,enc-o5,4548-4,HbA1c,6.5,%,numeric",
      ],
    });

    const summary1 = await ingestDataset({ dataDir, dbPath });
    assert.equal(summary1.totalIngested, 4);
    assert.equal(summary1.totalDeduplicated, 2);
    assert.equal(summary1.totalRejected, 11);
    assert.equal(summary1.ruleStats["deduplicate_row"], 2);

    // Re-running on same DB must be idempotent (no double-counting)
    const summary2 = await ingestDataset({ dataDir, dbPath });
    assert.equal(summary2.totalIngested, 4);
    assert.equal(summary2.totalDeduplicated, 2);
    assert.equal(summary2.totalRejected, 11);
    assert.equal(summary2.ruleStats["deduplicate_row"], 2);

    const db = new Database(dbPath, { readonly: true });
    try {
      const reasons = db
        .prepare("SELECT reason_code, COUNT(*) AS cnt FROM rejected_rows GROUP BY reason_code")
        .all() as Array<{ reason_code: string; cnt: number }>;
      const reasonMap = new Map(reasons.map((r) => [r.reason_code, r.cnt]));

      assert.equal(reasonMap.get("MISSING_PATIENT_ID"), 1);
      assert.equal(reasonMap.get("INVALID_BIRTHDATE"), 1);
      assert.equal(reasonMap.get("INVALID_DATE_RANGE"), 3);
      assert.equal(reasonMap.get("ORPHAN_PATIENT"), 2);
      assert.equal(reasonMap.get("MISSING_REQUIRED_FIELD"), 1);
      assert.equal(reasonMap.get("INVALID_UNIT"), 2);
      assert.equal(reasonMap.get("INVALID_DATE"), 1);

      // Verify PII columns are stripped and raw ID is absent
      const patientCols = (
        db.prepare("PRAGMA table_info(patients)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      for (const piiCol of ["SSN", "FIRST", "LAST", "ADDRESS", "ZIP", "Id"]) {
        assert.equal(patientCols.includes(piiCol), false);
      }
      const pRow = db.prepare("SELECT anon_patient_id FROM patients").get() as {
        anon_patient_id: string;
      };
      assert.match(pRow.anon_patient_id, /^[a-f0-9]{64}$/);
      assert.notEqual(pRow.anon_patient_id, "p-valid");

      // Verify HbA1c unit normalized to '%'
      const obsRow = db
        .prepare("SELECT units FROM observations WHERE code = '4548-4'")
        .get() as { units: string };
      assert.equal(obsRow.units, "%");
    } finally {
      db.close();
    }
  });

  it("enforces < 10 suppression in query API, HTTP server, and preserves cohort count under date shifting", async () => {
    const dataDir = path.join(tmpRoot, "cohort_fixture");
    const origDb = path.join(tmpRoot, "orig.db");
    const shiftedDb = path.join(tmpRoot, "shifted.db");

    const patients: string[] = [];
    const conditions: string[] = [];
    const medications: string[] = [];
    const observations: string[] = [];

    // 11 matching patients (>= 10 threshold)
    for (let i = 1; i <= 11; i += 1) {
      const id = `pat-${i}`;
      patients.push(
        `${id},1980-05-10,,999-00-000${i},S999,X999,Mr.,Test,User,,,M,white,nonhispanic,M,Boston MA US,123 Main St,Boston,Massachusetts,Suffolk,02101,42.3,-71.0,100,50`
      );
      conditions.push(`2015-01-01,,${id},enc-c-${i},44054006,Diabetes`);
      medications.push(
        `2020-06-01T10:00:00Z,,${id},payer-1,enc-m-${i},860975,24 HR Metformin hydrochloride 500 MG Extended Release Oral Tablet,1.0,0.0,1,1.0,44054006,Diabetes`
      );
      observations.push(
        `2020-09-01T08:30:00Z,${id},enc-o-${i},4548-4,HbA1c,6.8,%,numeric`
      );
    }

    // 1 minor (< 18 at first metformin) -> excluded
    patients.push(
      "pat-minor,2005-05-10,,999-00-9001,S999,X999,Mr.,Minor,User,,,S,white,nonhispanic,M,Boston MA US,123 Main St,Boston,Massachusetts,Suffolk,02101,42.3,-71.0,100,50"
    );
    conditions.push("2018-01-01,,pat-minor,enc-c-m,44054006,Diabetes");
    medications.push(
      "2020-06-01T10:00:00Z,,pat-minor,payer-1,enc-m-m,860975,24 HR Metformin hydrochloride 500 MG Extended Release Oral Tablet,1.0,0.0,1,1.0,44054006,Diabetes"
    );
    observations.push(
      "2020-09-01T08:30:00Z,pat-minor,enc-o-m,4548-4,HbA1c,7.1,%,numeric"
    );

    // 1 same-day HbA1c -> excluded
    patients.push(
      "pat-same,1975-03-15,,999-00-9002,S999,X999,Ms.,Same,Day,,,S,black,nonhispanic,F,Boston MA US,123 Main St,Boston,Massachusetts,Suffolk,02101,42.3,-71.0,100,50"
    );
    conditions.push("2019-01-01,,pat-same,enc-c-s,44054006,Diabetes");
    medications.push(
      "2020-06-01T10:00:00Z,,pat-same,payer-1,enc-m-s,860975,24 HR Metformin hydrochloride 500 MG Extended Release Oral Tablet,1.0,0.0,1,1.0,44054006,Diabetes"
    );
    observations.push(
      "2020-06-01T18:00:00Z,pat-same,enc-o-s,4548-4,HbA1c,8.0,%,numeric"
    );

    // 1 rare condition (< 10) for suppression test
    conditions.push("2019-01-01,,pat-1,enc-c-rare,99999999,RareCondition");

    writeCsvSet(dataDir, { patients, conditions, medications, observations });

    await ingestDataset({ dataDir, dbPath: origDb });
    await ingestDataset({
      dataDir,
      dbPath: shiftedDb,
      shiftDaysSeed: "test-shift-seed-2026",
    });

    const origCohort = queryResearchCohort(origDb);
    const shiftedCohort = queryResearchCohort(shiftedDb);

    assert.equal(origCohort.cohort.count, 11);
    assert.equal(shiftedCohort.cohort.count, 11);
    assert.equal(origCohort.cohort.suppressed, false);

    // Verify dates actually shifted
    const dbO = new Database(origDb, { readonly: true });
    const dbS = new Database(shiftedDb, { readonly: true });
    try {
      const oDates = dbO
        .prepare("SELECT anon_patient_id, birth_date FROM patients ORDER BY anon_patient_id")
        .all() as Array<{ anon_patient_id: string; birth_date: string }>;
      const sDates = dbS
        .prepare("SELECT anon_patient_id, birth_date FROM patients ORDER BY anon_patient_id")
        .all() as Array<{ anon_patient_id: string; birth_date: string }>;
      const anyChanged = oDates.some((r, idx) => r.birth_date !== sDates[idx]?.birth_date);
      assert.equal(anyChanged, true);
    } finally {
      dbO.close();
      dbS.close();
    }

    // Verify query API functions & < 10 suppression
    const diagOk = countByDiagnosis(origDb, "44054006");
    assert.equal(diagOk.suppressed, false);
    assert.equal(diagOk.count, 13);

    const drugOk = countByDrug(origDb, "metformin");
    assert.equal(drugOk.suppressed, false);
    assert.equal(drugOk.count, 13);

    const labSuppressed = countByLab(origDb, { code: "4548-4", op: ">", value: 99 });
    assert.equal(labSuppressed.suppressed, true);
    assert.equal(labSuppressed.count, null);
    assert.equal(labSuppressed.display, "SUPPRESSED (< 10)");
    assert.equal(labSuppressed.httpStatus, 403);

    const diagSuppressed = countByDiagnosis(origDb, "99999999");
    assert.equal(diagSuppressed.suppressed, true);
    assert.equal(diagSuppressed.httpStatus, 403);

    // Verify HTTP server responses & no patient IDs in JSON
    const server = createQueryServer(origDb);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;

      const okRes = await fetch(`${base}/count/diagnosis?code=44054006`);
      assert.equal(okRes.status, 200);
      const okText = await okRes.text();
      assert.equal(okText.includes("anon_patient_id"), false);
      assert.equal(okText.includes("pat-1"), false);

      const blockedRes = await fetch(`${base}/count/diagnosis?code=99999999`);
      assert.equal(blockedRes.status, 403);
      const blockedJson = (await blockedRes.json()) as {
        suppressed: boolean;
        count: number | null;
        display: string;
      };
      assert.equal(blockedJson.suppressed, true);
      assert.equal(blockedJson.count, null);
      assert.equal(blockedJson.display, "SUPPRESSED (< 10)");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
