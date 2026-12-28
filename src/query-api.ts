import fs from "node:fs";
import http from "node:http";
import Database from "better-sqlite3";
import { PRIVACY_MIN_COUNT, queryResearchCohort } from "./cohort-query.js";

export type LabOperator = ">" | ">=" | "<" | "<=" | "=";

export interface LabQueryOptions {
  code: string;
  op?: LabOperator | undefined;
  value?: number | undefined;
  min?: number | undefined;
  max?: number | undefined;
}

export interface QueryCountResult {
  queryType: "diagnosis" | "drug" | "lab";
  criteria: Record<string, string | number>;
  suppressed: boolean;
  status: "OK" | "BLOCKED";
  count: number | null;
  display: string;
  privacyThreshold: number;
  httpStatus: 200 | 403;
  elapsedMs: number;
}

function formatPrivacyResult(
  queryType: QueryCountResult["queryType"],
  criteria: Record<string, string | number>,
  rawCount: number,
  elapsedMs: number
): QueryCountResult {
  if (rawCount < PRIVACY_MIN_COUNT) {
    return {
      queryType,
      criteria,
      suppressed: true,
      status: "BLOCKED",
      count: null,
      display: `SUPPRESSED (< ${PRIVACY_MIN_COUNT})`,
      privacyThreshold: PRIVACY_MIN_COUNT,
      httpStatus: 403,
      elapsedMs,
    };
  }

  return {
    queryType,
    criteria,
    suppressed: false,
    status: "OK",
    count: rawCount,
    display: rawCount.toLocaleString("en-US"),
    privacyThreshold: PRIVACY_MIN_COUNT,
    httpStatus: 200,
    elapsedMs,
  };
}

function openReadOnlyDb(dbPath: string): Database.Database {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file not found: ${dbPath}`);
  }
  return new Database(dbPath, { readonly: true });
}

export function countByDiagnosis(dbPath: string, code: string): QueryCountResult {
  const trimmedCode = code.trim();
  if (!trimmedCode) {
    throw new Error("Diagnosis code is required");
  }

  const startMs = Date.now();
  const db = openReadOnlyDb(dbPath);
  try {
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT anon_patient_id) AS cnt
         FROM conditions
         WHERE code = ?`
      )
      .get(trimmedCode) as { cnt: number };

    return formatPrivacyResult(
      "diagnosis",
      { code: trimmedCode },
      row.cnt,
      Date.now() - startMs
    );
  } finally {
    db.close();
  }
}

export function countByDrug(dbPath: string, drug: string): QueryCountResult {
  const normalized = drug.trim().toLowerCase();
  if (!normalized) {
    throw new Error("Drug name is required");
  }

  const startMs = Date.now();
  const db = openReadOnlyDb(dbPath);
  try {
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT anon_patient_id) AS cnt
         FROM medications
         WHERE LOWER(generic_drug) LIKE ?`
      )
      .get(`%${normalized}%`) as { cnt: number };

    return formatPrivacyResult(
      "drug",
      { generic_drug_contains: normalized },
      row.cnt,
      Date.now() - startMs
    );
  } finally {
    db.close();
  }
}

export function normalizeLabOperator(raw: string): LabOperator {
  const s = raw.trim().toLowerCase();
  switch (s) {
    case ">":
    case "gt":
      return ">";
    case ">=":
    case "gte":
      return ">=";
    case "<":
    case "lt":
      return "<";
    case "<=":
    case "lte":
      return "<=";
    case "=":
    case "eq":
      return "=";
    default:
      throw new Error(`Unsupported lab operator: ${raw}`);
  }
}

export function countByLab(
  dbPath: string,
  opts: LabQueryOptions
): QueryCountResult {
  const trimmedCode = opts.code.trim();
  if (!trimmedCode) {
    throw new Error("Lab LOINC code is required");
  }

  const clauses: string[] = ["code = ?"];
  const params: Array<string | number> = [trimmedCode];
  const criteria: Record<string, string | number> = { code: trimmedCode };

  if (opts.op !== undefined || opts.value !== undefined) {
    if (opts.op === undefined || opts.value === undefined || !Number.isFinite(opts.value)) {
      throw new Error("Both operator and numeric value must be provided together");
    }
    clauses.push(`value_num IS NOT NULL AND value_num ${opts.op} ?`);
    params.push(opts.value);
    criteria["op"] = opts.op;
    criteria["value"] = opts.value;
  }

  if (opts.min !== undefined) {
    if (!Number.isFinite(opts.min)) {
      throw new Error("Lab min value must be a finite number");
    }
    clauses.push("value_num IS NOT NULL AND value_num >= ?");
    params.push(opts.min);
    criteria["min"] = opts.min;
  }

  if (opts.max !== undefined) {
    if (!Number.isFinite(opts.max)) {
      throw new Error("Lab max value must be a finite number");
    }
    clauses.push("value_num IS NOT NULL AND value_num <= ?");
    params.push(opts.max);
    criteria["max"] = opts.max;
  }

  const startMs = Date.now();
  const db = openReadOnlyDb(dbPath);
  try {
    const sql = `
      SELECT COUNT(DISTINCT anon_patient_id) AS cnt
      FROM observations
      WHERE ${clauses.join(" AND ")}
    `;
    const row = db.prepare(sql).get(...params) as { cnt: number };

    return formatPrivacyResult(
      "lab",
      criteria,
      row.cnt,
      Date.now() - startMs
    );
  } finally {
    db.close();
  }
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown
): void {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload, null, 2));
}

function parseOptionalNumber(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") {
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid numeric parameter: ${raw}`);
  }
  return n;
}

export function createQueryServer(dbPath: string): http.Server {
  return http.createServer((req, res) => {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "Method not allowed; read-only GET only" });
      return;
    }

    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (pathname === "/health") {
        sendJson(res, 200, { status: "ok" });
        return;
      }

      if (pathname === "/cohort") {
        const result = queryResearchCohort(dbPath);
        const statusCode = result.cohort.suppressed ? 403 : 200;
        sendJson(res, statusCode, result);
        return;
      }

      if (pathname === "/count/diagnosis") {
        const code = url.searchParams.get("code") ?? "";
        if (!code.trim()) {
          sendJson(res, 400, { error: "Missing required query param: code" });
          return;
        }
        const result = countByDiagnosis(dbPath, code);
        sendJson(res, result.httpStatus, result);
        return;
      }

      if (pathname === "/count/drug") {
        const drug =
          url.searchParams.get("name") ?? url.searchParams.get("drug") ?? "";
        if (!drug.trim()) {
          sendJson(res, 400, { error: "Missing required query param: name" });
          return;
        }
        const result = countByDrug(dbPath, drug);
        sendJson(res, result.httpStatus, result);
        return;
      }

      if (pathname === "/count/lab") {
        const code = url.searchParams.get("code") ?? "";
        if (!code.trim()) {
          sendJson(res, 400, { error: "Missing required query param: code" });
          return;
        }
        const rawOp = url.searchParams.get("op");
        const op = rawOp ? normalizeLabOperator(rawOp) : undefined;
        const value = parseOptionalNumber(url.searchParams.get("value"));
        const min = parseOptionalNumber(url.searchParams.get("min"));
        const max = parseOptionalNumber(url.searchParams.get("max"));

        const result = countByLab(dbPath, { code, op, value, min, max });
        sendJson(res, result.httpStatus, result);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
    }
  });
}

export function startQueryServer(
  dbPath: string,
  port = 3000
): Promise<http.Server> {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file not found: ${dbPath}`);
  }
  const server = createQueryServer(dbPath);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve(server);
    });
  });
}

