import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse } from "csv-parse";
import type Database from "better-sqlite3";
import { openDb } from "./db.js";

const DEV_FALLBACK_SALT = "dev-fallback-salt-not-for-prod";
const BATCH_SIZE = 20000;
const HBA1C_LOINC = "4548-4";

export interface IngestOptions {
  dataDir: string;
  dbPath: string;
  shiftDaysSeed?: string | undefined;
}

export interface FileStats {
  file: string;
  totalRows: number;
  ingested: number;
  deduplicated: number;
  rejected: number;
}

export interface IngestSummary {
  files: FileStats[];
  totalIngested: number;
  totalDeduplicated: number;
  totalRejected: number;
  ruleStats: Record<string, number>;
  elapsedMs: number;
  usedDevFallbackSalt: boolean;
}

type CsvRow = Record<string, string | undefined>;

interface RejectedEntry {
  sourceFile: string;
  lineNumber: number;
  reasonCode: string;
  detail: string;
}

interface PatientRow {
  anon_patient_id: string;
  birth_date: string;
  death_date: string | null;
  gender: string | null;
  race: string | null;
  ethnicity: string | null;
  state: string | null;
  county: string | null;
}

interface ConditionRow {
  anon_patient_id: string;
  start_date: string;
  stop_date: string | null;
  code: string;
  description: string;
  row_hash: string;
}

interface MedicationRow {
  anon_patient_id: string;
  start_date: string;
  stop_date: string | null;
  code: string;
  raw_description: string;
  generic_drug: string;
  row_hash: string;
}

interface ObservationRow {
  anon_patient_id: string;
  obs_date: string;
  code: string;
  description: string;
  value_num: number | null;
  value_text: string | null;
  units: string | null;
  row_hash: string;
}

function resolveAnonSalt(): { salt: string; usedFallback: boolean } {
  const envSalt = process.env.ANON_SALT?.trim();
  if (envSalt && envSalt.length > 0) {
    return { salt: envSalt, usedFallback: false };
  }
  console.warn(
    "[WARN] ANON_SALT is not set; using non-secret dev fallback salt. Set ANON_SALT in production."
  );
  return { salt: DEV_FALLBACK_SALT, usedFallback: true };
}

function anonymizePatientId(
  rawId: string,
  salt: string,
  cache: Map<string, string>
): string {
  const cached = cache.get(rawId);
  if (cached !== undefined) {
    return cached;
  }
  const hashed = crypto
    .createHash("sha256")
    .update(`${salt}:${rawId}`)
    .digest("hex");
  cache.set(rawId, hashed);
  return hashed;
}

function computeRowHash(parts: Array<string | number | null>): string {
  let payload = "";
  for (let i = 0; i < parts.length; i += 1) {
    if (i > 0) payload += "\x1f";
    const p = parts[i];
    payload += p === null ? "\x00" : String(p);
  }
  return crypto.createHash("sha256").update(payload).digest("hex");
}

/**
 * Modular date-shifting hook (disabled by default unless shiftDaysSeed is provided).
 * Deterministic per-patient offset in [-180, 180] days.
 */
function computeShiftDays(anonPatientId: string, seed: string): number {
  const digest = crypto
    .createHash("sha256")
    .update(`${seed}:${anonPatientId}`)
    .digest();
  const val = digest.readUInt32BE(0);
  return (val % 361) - 180;
}

function applyDateShiftIfEnabled(
  isoDate: string,
  anonPatientId: string,
  shiftDaysSeed: string | undefined
): string {
  if (!shiftDaysSeed) {
    return isoDate;
  }
  const shiftDays = computeShiftDays(anonPatientId, shiftDaysSeed);
  if (shiftDays === 0) {
    return isoDate;
  }
  const [yStr, mStr, dStr] = isoDate.split("-");
  const ms = Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr));
  const shifted = new Date(ms + shiftDays * 86_400_000);
  const y = String(shifted.getUTCFullYear()).padStart(4, "0");
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const DATE_OR_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function normalizeDate(
  raw: string | undefined
): { ok: true; value: string; strippedTimestamp: boolean } | { ok: false } {
  if (!raw) {
    return { ok: false };
  }
  const trimmed = raw.trim();
  const match = DATE_OR_TIMESTAMP_RE.exec(trimmed);
  if (!match) {
    return { ok: false };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (year < 1800 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false };
  }

  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return { ok: false };
  }

  const iso = `${match[1]}-${match[2]}-${match[3]}`;
  return { ok: true, value: iso, strippedTimestamp: trimmed.length > 10 };
}

function normalizeOptionalText(raw: string | undefined): {
  value: string | null;
  wasBlank: boolean;
} {
  if (raw === undefined) {
    return { value: null, wasBlank: true };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { value: null, wasBlank: true };
  }
  return { value: trimmed, wasBlank: false };
}

function normalizeHbA1cUnit(
  raw: string | undefined
): { ok: true; unit: "%"; normalized: boolean } | { ok: false } {
  const trimmed = raw?.trim() ?? "";
  const lower = trimmed.toLowerCase();
  if (lower === "%") {
    return { ok: true, unit: "%", normalized: trimmed !== "%" };
  }
  if (lower === "percent" || lower === "pct" || lower === "% of total hgb") {
    return { ok: true, unit: "%", normalized: true };
  }
  return { ok: false };
}

function bumpRule(
  ruleCounts: Map<string, number>,
  ruleName: string,
  delta = 1
): void {
  ruleCounts.set(ruleName, (ruleCounts.get(ruleName) ?? 0) + delta);
}

function createCsvStream(filePath: string) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Required CSV file not found: ${filePath}`);
  }
  return fs.createReadStream(filePath, { encoding: "utf8" }).pipe(
    parse({
      columns: true,
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
    })
  );
}

function flushRuleStats(
  db: Database.Database,
  ruleCounts: Map<string, number>
): void {
  const stmt = db.prepare(`
    INSERT INTO rule_stats (rule_name, affected_rows)
    VALUES (?, ?)
    ON CONFLICT(rule_name) DO UPDATE SET
      affected_rows = affected_rows + excluded.affected_rows
  `);
  const tx = db.transaction((entries: Array<[string, number]>) => {
    for (const [ruleName, count] of entries) {
      if (count > 0) {
        stmt.run(ruleName, count);
      }
    }
  });
  tx(Array.from(ruleCounts.entries()));
}

async function ingestPatients(
  db: Database.Database,
  filePath: string,
  salt: string,
  anonCache: Map<string, string>,
  shiftDaysSeed: string | undefined,
  knownPatients: Set<string>,
  ruleCounts: Map<string, number>
): Promise<FileStats> {
  const fileName = "patients.csv";
  const stats: FileStats = {
    file: fileName,
    totalRows: 0,
    ingested: 0,
    deduplicated: 0,
    rejected: 0,
  };

  const insertPatient = db.prepare(`
    INSERT OR IGNORE INTO patients (
      anon_patient_id, birth_date, death_date, gender, race, ethnicity, state, county
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertRejected = db.prepare(`
    INSERT INTO rejected_rows (source_file, line_number, reason_code, detail)
    VALUES (?, ?, ?, ?)
  `);

  const flushBatch = db.transaction(
    (rows: PatientRow[], rejected: RejectedEntry[]) => {
      for (const r of rows) {
        const res = insertPatient.run(
          r.anon_patient_id,
          r.birth_date,
          r.death_date,
          r.gender,
          r.race,
          r.ethnicity,
          r.state,
          r.county
        );
        if (res.changes > 0) {
          stats.ingested += 1;
        } else {
          stats.deduplicated += 1;
          bumpRule(ruleCounts, "deduplicate_row");
        }
      }
      for (const rej of rejected) {
        insertRejected.run(
          rej.sourceFile,
          rej.lineNumber,
          rej.reasonCode,
          rej.detail
        );
      }
    }
  );

  let batchRows: PatientRow[] = [];
  let batchRejected: RejectedEntry[] = [];
  let lineNumber = 1; // header is line 1

  for await (const rawRecord of createCsvStream(filePath)) {
    lineNumber += 1;
    stats.totalRows += 1;
    const row = rawRecord as CsvRow;

    const rawId = row["Id"]?.trim() ?? "";
    if (!rawId) {
      stats.rejected += 1;
      bumpRule(ruleCounts, "reject_missing_required");
      batchRejected.push({
        sourceFile: fileName,
        lineNumber,
        reasonCode: "MISSING_PATIENT_ID",
        detail: "Missing required Id column",
      });
    } else {
      const birthParsed = normalizeDate(row["BIRTHDATE"]);
      if (!birthParsed.ok) {
        stats.rejected += 1;
        bumpRule(ruleCounts, "reject_invalid_date");
        batchRejected.push({
          sourceFile: fileName,
          lineNumber,
          reasonCode: "INVALID_BIRTHDATE",
          detail: `Invalid BIRTHDATE="${row["BIRTHDATE"] ?? ""}"`,
        });
      } else {
        const rawDeath = row["DEATHDATE"]?.trim() ?? "";
        let deathDate: string | null = null;
        let deathInvalid = false;

        if (rawDeath.length > 0) {
          const deathParsed = normalizeDate(rawDeath);
          if (!deathParsed.ok) {
            deathInvalid = true;
            stats.rejected += 1;
            bumpRule(ruleCounts, "reject_invalid_date");
            batchRejected.push({
              sourceFile: fileName,
              lineNumber,
              reasonCode: "INVALID_DEATHDATE",
              detail: `Invalid DEATHDATE="${rawDeath}"`,
            });
          } else if (deathParsed.value < birthParsed.value) {
            deathInvalid = true;
            stats.rejected += 1;
            bumpRule(ruleCounts, "reject_invalid_date_range");
            batchRejected.push({
              sourceFile: fileName,
              lineNumber,
              reasonCode: "INVALID_DATE_RANGE",
              detail: `DEATHDATE=${deathParsed.value} precedes BIRTHDATE=${birthParsed.value}`,
            });
          } else {
            deathDate = deathParsed.value;
            if (deathParsed.strippedTimestamp) {
              bumpRule(ruleCounts, "normalize_date_format");
            }
          }
        } else {
          bumpRule(ruleCounts, "normalize_blank_optional");
        }

        if (!deathInvalid) {
          if (birthParsed.strippedTimestamp) {
            bumpRule(ruleCounts, "normalize_date_format");
          }
          const anonId = anonymizePatientId(rawId, salt, anonCache);
          knownPatients.add(anonId);
          bumpRule(ruleCounts, "anonymize_patient_id");
          bumpRule(ruleCounts, "strip_pii_fields");

          const gender = normalizeOptionalText(row["GENDER"]);
          const race = normalizeOptionalText(row["RACE"]);
          const ethnicity = normalizeOptionalText(row["ETHNICITY"]);
          const state = normalizeOptionalText(row["STATE"]);
          const county = normalizeOptionalText(row["COUNTY"]);

          if (
            gender.wasBlank ||
            race.wasBlank ||
            ethnicity.wasBlank ||
            state.wasBlank ||
            county.wasBlank
          ) {
            bumpRule(ruleCounts, "normalize_blank_optional");
          }

          batchRows.push({
            anon_patient_id: anonId,
            birth_date: applyDateShiftIfEnabled(
              birthParsed.value,
              anonId,
              shiftDaysSeed
            ),
            death_date: deathDate
              ? applyDateShiftIfEnabled(deathDate, anonId, shiftDaysSeed)
              : null,
            gender: gender.value,
            race: race.value,
            ethnicity: ethnicity.value,
            state: state.value,
            county: county.value,
          });
        }
      }
    }

    if (batchRows.length + batchRejected.length >= BATCH_SIZE) {
      flushBatch(batchRows, batchRejected);
      batchRows = [];
      batchRejected = [];
    }
  }

  if (batchRows.length > 0 || batchRejected.length > 0) {
    flushBatch(batchRows, batchRejected);
  }

  console.log(
    `[ingest] ${fileName}: ${stats.ingested} ingested, ${stats.deduplicated} deduplicated, ${stats.rejected} rejected`
  );
  return stats;
}

async function ingestConditions(
  db: Database.Database,
  filePath: string,
  salt: string,
  anonCache: Map<string, string>,
  shiftDaysSeed: string | undefined,
  knownPatients: Set<string>,
  ruleCounts: Map<string, number>
): Promise<FileStats> {
  const fileName = "conditions.csv";
  const stats: FileStats = {
    file: fileName,
    totalRows: 0,
    ingested: 0,
    deduplicated: 0,
    rejected: 0,
  };

  const insertCondition = db.prepare(`
    INSERT OR IGNORE INTO conditions (
      anon_patient_id, start_date, stop_date, code, description, row_hash
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertRejected = db.prepare(`
    INSERT INTO rejected_rows (source_file, line_number, reason_code, detail)
    VALUES (?, ?, ?, ?)
  `);

  const flushBatch = db.transaction(
    (rows: ConditionRow[], rejected: RejectedEntry[]) => {
      for (const r of rows) {
        const res = insertCondition.run(
          r.anon_patient_id,
          r.start_date,
          r.stop_date,
          r.code,
          r.description,
          r.row_hash
        );
        if (res.changes > 0) {
          stats.ingested += 1;
        } else {
          stats.deduplicated += 1;
          bumpRule(ruleCounts, "deduplicate_row");
        }
      }
      for (const rej of rejected) {
        insertRejected.run(
          rej.sourceFile,
          rej.lineNumber,
          rej.reasonCode,
          rej.detail
        );
      }
    }
  );

  let batchRows: ConditionRow[] = [];
  let batchRejected: RejectedEntry[] = [];
  let lineNumber = 1;

  for await (const rawRecord of createCsvStream(filePath)) {
    lineNumber += 1;
    stats.totalRows += 1;
    const row = rawRecord as CsvRow;

    const rawPatient = row["PATIENT"]?.trim() ?? "";
    const code = row["CODE"]?.trim() ?? "";
    const description = row["DESCRIPTION"]?.trim() ?? "";

    if (!rawPatient || !code || !description) {
      stats.rejected += 1;
      bumpRule(ruleCounts, "reject_missing_required");
      batchRejected.push({
        sourceFile: fileName,
        lineNumber,
        reasonCode: "MISSING_REQUIRED_FIELD",
        detail: `Missing required field (PATIENT=${Boolean(rawPatient)}, CODE=${Boolean(code)}, DESCRIPTION=${Boolean(description)})`,
      });
    } else {
      const anonId = anonymizePatientId(rawPatient, salt, anonCache);
      if (!knownPatients.has(anonId)) {
        stats.rejected += 1;
        bumpRule(ruleCounts, "reject_orphan_patient");
        batchRejected.push({
          sourceFile: fileName,
          lineNumber,
          reasonCode: "ORPHAN_PATIENT",
          detail: `Unknown patient anon_id=${anonId.slice(0, 12)}...`,
        });
      } else {
        const startParsed = normalizeDate(row["START"]);
        if (!startParsed.ok) {
          stats.rejected += 1;
          bumpRule(ruleCounts, "reject_invalid_date");
          batchRejected.push({
            sourceFile: fileName,
            lineNumber,
            reasonCode: "INVALID_START_DATE",
            detail: `Invalid START="${row["START"] ?? ""}"`,
          });
        } else {
          const rawStop = row["STOP"]?.trim() ?? "";
          let stopDate: string | null = null;
          let stopInvalid = false;

          if (rawStop.length > 0) {
            const stopParsed = normalizeDate(rawStop);
            if (!stopParsed.ok) {
              stopInvalid = true;
              stats.rejected += 1;
              bumpRule(ruleCounts, "reject_invalid_date");
              batchRejected.push({
                sourceFile: fileName,
                lineNumber,
                reasonCode: "INVALID_STOP_DATE",
                detail: `Invalid STOP="${rawStop}"`,
              });
            } else if (stopParsed.value < startParsed.value) {
              stopInvalid = true;
              stats.rejected += 1;
              bumpRule(ruleCounts, "reject_invalid_date_range");
              batchRejected.push({
                sourceFile: fileName,
                lineNumber,
                reasonCode: "INVALID_DATE_RANGE",
                detail: `STOP=${stopParsed.value} precedes START=${startParsed.value}`,
              });
            } else {
              stopDate = stopParsed.value;
              if (stopParsed.strippedTimestamp) {
                bumpRule(ruleCounts, "normalize_date_format");
              }
            }
          } else {
            bumpRule(ruleCounts, "normalize_blank_optional");
          }

          if (!stopInvalid) {
            if (startParsed.strippedTimestamp) {
              bumpRule(ruleCounts, "normalize_date_format");
            }
            bumpRule(ruleCounts, "anonymize_patient_id");

            const shiftedStart = applyDateShiftIfEnabled(
              startParsed.value,
              anonId,
              shiftDaysSeed
            );
            const shiftedStop = stopDate
              ? applyDateShiftIfEnabled(stopDate, anonId, shiftDaysSeed)
              : null;

            const rowHash = computeRowHash([
              anonId,
              shiftedStart,
              shiftedStop,
              code,
              description,
            ]);

            batchRows.push({
              anon_patient_id: anonId,
              start_date: shiftedStart,
              stop_date: shiftedStop,
              code,
              description,
              row_hash: rowHash,
            });
          }
        }
      }
    }

    if (batchRows.length + batchRejected.length >= BATCH_SIZE) {
      flushBatch(batchRows, batchRejected);
      batchRows = [];
      batchRejected = [];
    }
  }

  if (batchRows.length > 0 || batchRejected.length > 0) {
    flushBatch(batchRows, batchRejected);
  }

  console.log(
    `[ingest] ${fileName}: ${stats.ingested} ingested, ${stats.deduplicated} deduplicated, ${stats.rejected} rejected`
  );
  return stats;
}

async function ingestMedications(
  db: Database.Database,
  filePath: string,
  salt: string,
  anonCache: Map<string, string>,
  shiftDaysSeed: string | undefined,
  knownPatients: Set<string>,
  ruleCounts: Map<string, number>
): Promise<FileStats> {
  const fileName = "medications.csv";
  const stats: FileStats = {
    file: fileName,
    totalRows: 0,
    ingested: 0,
    deduplicated: 0,
    rejected: 0,
  };

  const insertMedication = db.prepare(`
    INSERT OR IGNORE INTO medications (
      anon_patient_id, start_date, stop_date, code, raw_description, generic_drug, row_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertRejected = db.prepare(`
    INSERT INTO rejected_rows (source_file, line_number, reason_code, detail)
    VALUES (?, ?, ?, ?)
  `);

  const flushBatch = db.transaction(
    (rows: MedicationRow[], rejected: RejectedEntry[]) => {
      for (const r of rows) {
        const res = insertMedication.run(
          r.anon_patient_id,
          r.start_date,
          r.stop_date,
          r.code,
          r.raw_description,
          r.generic_drug,
          r.row_hash
        );
        if (res.changes > 0) {
          stats.ingested += 1;
        } else {
          stats.deduplicated += 1;
          bumpRule(ruleCounts, "deduplicate_row");
        }
      }
      for (const rej of rejected) {
        insertRejected.run(
          rej.sourceFile,
          rej.lineNumber,
          rej.reasonCode,
          rej.detail
        );
      }
    }
  );

  let batchRows: MedicationRow[] = [];
  let batchRejected: RejectedEntry[] = [];
  let lineNumber = 1;

  for await (const rawRecord of createCsvStream(filePath)) {
    lineNumber += 1;
    stats.totalRows += 1;
    const row = rawRecord as CsvRow;

    const rawPatient = row["PATIENT"]?.trim() ?? "";
    const code = row["CODE"]?.trim() ?? "";
    const rawDescOriginal = row["DESCRIPTION"] ?? "";
    const rawDescTrimmed = rawDescOriginal.trim();

    if (!rawPatient || !code || !rawDescTrimmed) {
      stats.rejected += 1;
      bumpRule(ruleCounts, "reject_missing_required");
      batchRejected.push({
        sourceFile: fileName,
        lineNumber,
        reasonCode: "MISSING_REQUIRED_FIELD",
        detail: `Missing required field (PATIENT=${Boolean(rawPatient)}, CODE=${Boolean(code)}, DESCRIPTION=${Boolean(rawDescTrimmed)})`,
      });
    } else {
      const anonId = anonymizePatientId(rawPatient, salt, anonCache);
      if (!knownPatients.has(anonId)) {
        stats.rejected += 1;
        bumpRule(ruleCounts, "reject_orphan_patient");
        batchRejected.push({
          sourceFile: fileName,
          lineNumber,
          reasonCode: "ORPHAN_PATIENT",
          detail: `Unknown patient anon_id=${anonId.slice(0, 12)}...`,
        });
      } else {
        const startParsed = normalizeDate(row["START"]);
        if (!startParsed.ok) {
          stats.rejected += 1;
          bumpRule(ruleCounts, "reject_invalid_date");
          batchRejected.push({
            sourceFile: fileName,
            lineNumber,
            reasonCode: "INVALID_START_DATE",
            detail: `Invalid START="${row["START"] ?? ""}"`,
          });
        } else {
          const rawStop = row["STOP"]?.trim() ?? "";
          let stopDate: string | null = null;
          let stopInvalid = false;

          if (rawStop.length > 0) {
            const stopParsed = normalizeDate(rawStop);
            if (!stopParsed.ok) {
              stopInvalid = true;
              stats.rejected += 1;
              bumpRule(ruleCounts, "reject_invalid_date");
              batchRejected.push({
                sourceFile: fileName,
                lineNumber,
                reasonCode: "INVALID_STOP_DATE",
                detail: `Invalid STOP="${rawStop}"`,
              });
            } else if (stopParsed.value < startParsed.value) {
              stopInvalid = true;
              stats.rejected += 1;
              bumpRule(ruleCounts, "reject_invalid_date_range");
              batchRejected.push({
                sourceFile: fileName,
                lineNumber,
                reasonCode: "INVALID_DATE_RANGE",
                detail: `STOP=${stopParsed.value} precedes START=${startParsed.value}`,
              });
            } else {
              stopDate = stopParsed.value;
              if (stopParsed.strippedTimestamp) {
                bumpRule(ruleCounts, "normalize_date_format");
              }
            }
          } else {
            bumpRule(ruleCounts, "normalize_blank_optional");
          }

          if (!stopInvalid) {
            if (startParsed.strippedTimestamp) {
              bumpRule(ruleCounts, "normalize_date_format");
            }
            bumpRule(ruleCounts, "anonymize_patient_id");

            const genericDrug = rawDescTrimmed.toLowerCase().replace(/\s+/g, " ");
            if (genericDrug !== rawDescOriginal) {
              bumpRule(ruleCounts, "normalize_generic_drug");
            }

            const shiftedStart = applyDateShiftIfEnabled(
              startParsed.value,
              anonId,
              shiftDaysSeed
            );
            const shiftedStop = stopDate
              ? applyDateShiftIfEnabled(stopDate, anonId, shiftDaysSeed)
              : null;

            const rowHash = computeRowHash([
              anonId,
              shiftedStart,
              shiftedStop,
              code,
              genericDrug,
            ]);

            batchRows.push({
              anon_patient_id: anonId,
              start_date: shiftedStart,
              stop_date: shiftedStop,
              code,
              raw_description: rawDescTrimmed,
              generic_drug: genericDrug,
              row_hash: rowHash,
            });
          }
        }
      }
    }

    if (batchRows.length + batchRejected.length >= BATCH_SIZE) {
      flushBatch(batchRows, batchRejected);
      batchRows = [];
      batchRejected = [];
    }
  }

  if (batchRows.length > 0 || batchRejected.length > 0) {
    flushBatch(batchRows, batchRejected);
  }

  console.log(
    `[ingest] ${fileName}: ${stats.ingested} ingested, ${stats.deduplicated} deduplicated, ${stats.rejected} rejected`
  );
  return stats;
}

async function ingestObservations(
  db: Database.Database,
  filePath: string,
  salt: string,
  anonCache: Map<string, string>,
  shiftDaysSeed: string | undefined,
  knownPatients: Set<string>,
  ruleCounts: Map<string, number>
): Promise<FileStats> {
  const fileName = "observations.csv";
  const stats: FileStats = {
    file: fileName,
    totalRows: 0,
    ingested: 0,
    deduplicated: 0,
    rejected: 0,
  };

  const insertObservation = db.prepare(`
    INSERT OR IGNORE INTO observations (
      anon_patient_id, obs_date, code, description, value_num, value_text, units, row_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertRejected = db.prepare(`
    INSERT INTO rejected_rows (source_file, line_number, reason_code, detail)
    VALUES (?, ?, ?, ?)
  `);

  const flushBatch = db.transaction(
    (rows: ObservationRow[], rejected: RejectedEntry[]) => {
      for (const r of rows) {
        const res = insertObservation.run(
          r.anon_patient_id,
          r.obs_date,
          r.code,
          r.description,
          r.value_num,
          r.value_text,
          r.units,
          r.row_hash
        );
        if (res.changes > 0) {
          stats.ingested += 1;
        } else {
          stats.deduplicated += 1;
          bumpRule(ruleCounts, "deduplicate_row");
        }
      }
      for (const rej of rejected) {
        insertRejected.run(
          rej.sourceFile,
          rej.lineNumber,
          rej.reasonCode,
          rej.detail
        );
      }
    }
  );

  let batchRows: ObservationRow[] = [];
  let batchRejected: RejectedEntry[] = [];
  let lineNumber = 1;

  for await (const rawRecord of createCsvStream(filePath)) {
    lineNumber += 1;
    stats.totalRows += 1;
    const row = rawRecord as CsvRow;

    const rawPatient = row["PATIENT"]?.trim() ?? "";
    const code = row["CODE"]?.trim() ?? "";
    const description = row["DESCRIPTION"]?.trim() ?? "";
    const rawValue = row["VALUE"]?.trim() ?? "";

    if (!rawPatient || !code || !description || !rawValue) {
      stats.rejected += 1;
      bumpRule(ruleCounts, "reject_missing_required");
      batchRejected.push({
        sourceFile: fileName,
        lineNumber,
        reasonCode: "MISSING_REQUIRED_FIELD",
        detail: `Missing required field (PATIENT=${Boolean(rawPatient)}, CODE=${Boolean(code)}, DESCRIPTION=${Boolean(description)}, VALUE=${Boolean(rawValue)})`,
      });
    } else {
      const anonId = anonymizePatientId(rawPatient, salt, anonCache);
      if (!knownPatients.has(anonId)) {
        stats.rejected += 1;
        bumpRule(ruleCounts, "reject_orphan_patient");
        batchRejected.push({
          sourceFile: fileName,
          lineNumber,
          reasonCode: "ORPHAN_PATIENT",
          detail: `Unknown patient anon_id=${anonId.slice(0, 12)}...`,
        });
      } else {
        const dateParsed = normalizeDate(row["DATE"]);
        if (!dateParsed.ok) {
          stats.rejected += 1;
          bumpRule(ruleCounts, "reject_invalid_date");
          batchRejected.push({
            sourceFile: fileName,
            lineNumber,
            reasonCode: "INVALID_DATE",
            detail: `Invalid DATE="${row["DATE"] ?? ""}"`,
          });
        } else {
          const obsType = row["TYPE"]?.trim().toLowerCase() ?? "";
          const parsedNum = Number(rawValue);
          const isNumeric =
            obsType === "numeric"
              ? Number.isFinite(parsedNum)
              : obsType === "" && Number.isFinite(parsedNum);

          const valueNum = isNumeric ? parsedNum : null;
          const valueText = isNumeric ? null : rawValue;

          let units: string | null = null;
          let rowValid = true;

          if (code === HBA1C_LOINC) {
            if (valueNum === null || valueNum < 0 || valueNum > 100) {
              rowValid = false;
              stats.rejected += 1;
              bumpRule(ruleCounts, "reject_invalid_value");
              batchRejected.push({
                sourceFile: fileName,
                lineNumber,
                reasonCode: "INVALID_HBA1C_VALUE",
                detail: `Invalid HbA1c value="${rawValue}"`,
              });
            } else {
              const unitCheck = normalizeHbA1cUnit(row["UNITS"]);
              if (!unitCheck.ok) {
                rowValid = false;
                stats.rejected += 1;
                bumpRule(ruleCounts, "reject_invalid_unit");
                batchRejected.push({
                  sourceFile: fileName,
                  lineNumber,
                  reasonCode: "INVALID_UNIT",
                  detail: `code=${HBA1C_LOINC} invalid units="${row["UNITS"] ?? ""}"`,
                });
              } else {
                units = unitCheck.unit;
                if (unitCheck.normalized) {
                  bumpRule(ruleCounts, "normalize_hba1c_unit");
                }
              }
            }
          } else {
            const unitOpt = normalizeOptionalText(row["UNITS"]);
            units = unitOpt.value;
            if (unitOpt.wasBlank) {
              bumpRule(ruleCounts, "normalize_blank_optional");
            }
          }

          if (rowValid) {
            if (dateParsed.strippedTimestamp) {
              bumpRule(ruleCounts, "normalize_date_format");
            }
            bumpRule(ruleCounts, "anonymize_patient_id");

            const shiftedDate = applyDateShiftIfEnabled(
              dateParsed.value,
              anonId,
              shiftDaysSeed
            );

            const rowHash = computeRowHash([
              anonId,
              shiftedDate,
              code,
              description,
              valueNum,
              valueText,
              units,
            ]);

            batchRows.push({
              anon_patient_id: anonId,
              obs_date: shiftedDate,
              code,
              description,
              value_num: valueNum,
              value_text: valueText,
              units,
              row_hash: rowHash,
            });
          }
        }
      }
    }

    if (batchRows.length + batchRejected.length >= BATCH_SIZE) {
      flushBatch(batchRows, batchRejected);
      batchRows = [];
      batchRejected = [];
    }
  }

  if (batchRows.length > 0 || batchRejected.length > 0) {
    flushBatch(batchRows, batchRejected);
  }

  console.log(
    `[ingest] ${fileName}: ${stats.ingested} ingested, ${stats.deduplicated} deduplicated, ${stats.rejected} rejected`
  );
  return stats;
}

export async function ingestDataset(
  options: IngestOptions
): Promise<IngestSummary> {
  const startMs = Date.now();
  const { salt, usedFallback } = resolveAnonSalt();
  const db = openDb(options.dbPath);

  try {
    // Reset store for idempotent re-runs so rule_stats, rejected_rows, and deduplicate_row
    // reflect only the current dataset rather than double-counting prior runs.
    db.transaction(() => {
      db.exec(`
        DELETE FROM observations;
        DELETE FROM medications;
        DELETE FROM conditions;
        DELETE FROM patients;
        DELETE FROM rejected_rows;
        DELETE FROM rule_stats;
      `);
    })();

    const knownPatients = new Set<string>();

    const ruleCounts = new Map<string, number>();
    const anonCache = new Map<string, string>();

    const patientStats = await ingestPatients(
      db,
      path.join(options.dataDir, "patients.csv"),
      salt,
      anonCache,
      options.shiftDaysSeed,
      knownPatients,
      ruleCounts
    );

    const conditionStats = await ingestConditions(
      db,
      path.join(options.dataDir, "conditions.csv"),
      salt,
      anonCache,
      options.shiftDaysSeed,
      knownPatients,
      ruleCounts
    );

    const medicationStats = await ingestMedications(
      db,
      path.join(options.dataDir, "medications.csv"),
      salt,
      anonCache,
      options.shiftDaysSeed,
      knownPatients,
      ruleCounts
    );

    const observationStats = await ingestObservations(
      db,
      path.join(options.dataDir, "observations.csv"),
      salt,
      anonCache,
      options.shiftDaysSeed,
      knownPatients,
      ruleCounts
    );

    flushRuleStats(db, ruleCounts);

    const files = [
      patientStats,
      conditionStats,
      medicationStats,
      observationStats,
    ];

    const totalIngested = files.reduce((acc, f) => acc + f.ingested, 0);
    const totalDeduplicated = files.reduce((acc, f) => acc + f.deduplicated, 0);
    const totalRejected = files.reduce((acc, f) => acc + f.rejected, 0);

    const ruleStatsRows = db
      .prepare("SELECT rule_name, affected_rows FROM rule_stats ORDER BY affected_rows DESC")
      .all() as Array<{ rule_name: string; affected_rows: number }>;

    const ruleStats: Record<string, number> = {};
    for (const r of ruleStatsRows) {
      ruleStats[r.rule_name] = r.affected_rows;
    }

    return {
      files,
      totalIngested,
      totalDeduplicated,
      totalRejected,
      ruleStats,
      elapsedMs: Date.now() - startMs,
      usedDevFallbackSalt: usedFallback,
    };
  } finally {
    db.close();
  }
}

