import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export function openDb(dbPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);

  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS patients (
      anon_patient_id TEXT PRIMARY KEY,
      birth_date TEXT NOT NULL,
      death_date TEXT,
      gender TEXT,
      race TEXT,
      ethnicity TEXT,
      state TEXT,
      county TEXT
    );

    CREATE TABLE IF NOT EXISTS conditions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anon_patient_id TEXT NOT NULL,
      start_date TEXT NOT NULL,
      stop_date TEXT,
      code TEXT NOT NULL,
      description TEXT NOT NULL,
      row_hash TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS medications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anon_patient_id TEXT NOT NULL,
      start_date TEXT NOT NULL,
      stop_date TEXT,
      code TEXT NOT NULL,
      raw_description TEXT NOT NULL,
      generic_drug TEXT NOT NULL,
      row_hash TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anon_patient_id TEXT NOT NULL,
      obs_date TEXT NOT NULL,
      code TEXT NOT NULL,
      description TEXT NOT NULL,
      value_num REAL,
      value_text TEXT,
      units TEXT,
      row_hash TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS rejected_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_file TEXT NOT NULL,
      line_number INTEGER NOT NULL,
      reason_code TEXT NOT NULL,
      detail TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rule_stats (
      rule_name TEXT PRIMARY KEY,
      affected_rows INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_cond_patient_code ON conditions(anon_patient_id, code);
    CREATE INDEX IF NOT EXISTS idx_med_patient_drug ON medications(anon_patient_id, generic_drug);
    CREATE INDEX IF NOT EXISTS idx_obs_patient_code ON observations(anon_patient_id, code);
  `);

  return db;
}