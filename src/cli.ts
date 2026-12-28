import fs from "node:fs";
import path from "node:path";
import { queryResearchCohort } from "./cohort-query.js";
import { ingestDataset } from "./ingest.js";
import {
  countByDiagnosis,
  countByDrug,
  countByLab,
  normalizeLabOperator,
  startQueryServer,
  type QueryCountResult,
} from "./query-api.js";

type CliCommand =
  | {
      command: "ingest";
      dataDir: string;
      dbPath: string;
      shiftDaysSeed?: string | undefined;
    }
  | {
      command: "cohort";
      dbPath: string;
    }
  | {
      command: "query";
      dbPath: string;
      diagnosisCode?: string | undefined;
      drugName?: string | undefined;
      labCode?: string | undefined;
      op?: string | undefined;
      value?: number | undefined;
      min?: number | undefined;
      max?: number | undefined;
    }
  | {
      command: "serve";
      dbPath: string;
      port: number;
    };

function printUsage(): void {
  console.log(`Usage:
  tsx src/cli.ts [ingest] --data-dir <path> [--db <path>] [--shift-days-seed <string>]
  tsx src/cli.ts cohort [--db <path>]
  tsx src/cli.ts query (--diagnosis <code> | --drug <name> | --lab <code> [--op <op> --value <num>] [--min <num>] [--max <num>]) [--db <path>]
  tsx src/cli.ts serve [--db <path>] [--port <number>]

Commands:
  ingest                     Ingest and normalize CSV files into SQLite (default if omitted)
  cohort                     Run Problem 3 research cohort query with <10 privacy suppression
  query                      Run read-only aggregate count query (diagnosis, drug, or lab)
  serve                      Start read-only localhost HTTP query API (default port 3000)

Options:
  --data-dir <path>          Directory containing patients.csv, conditions.csv, medications.csv, observations.csv
  --db <path>                SQLite database path (default: ./out/clinical.db)
  --shift-days-seed <string> Optional seed for deterministic per-patient date shifting (disabled by default)
  --diagnosis <code>         SNOMED diagnosis code for query
  --drug <name>              Generic drug substring for query
  --lab <code>               LOINC lab code for query
  --op <op>                  Comparison operator (>, >=, <, <=, =, gt, gte, lt, lte, eq)
  --value <num>              Numeric threshold for --op
  --min <num>                Minimum numeric lab value (inclusive)
  --max <num>                Maximum numeric lab value (inclusive)
  --port <number>            HTTP server port for serve (default: 3000)
  -h, --help                 Show this help message`);
}

function parseNumericArg(raw: string, flagName: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid numeric value for ${flagName}: ${raw}`);
  }
  return n;
}

function parseArgs(argv: string[]): CliCommand {
  if (argv.includes("-h") || argv.includes("--help")) {
    printUsage();
    process.exit(0);
  }

  let command: CliCommand["command"] = "ingest";
  let startIdx = 0;

  if (
    argv[0] === "cohort" ||
    argv[0] === "ingest" ||
    argv[0] === "query" ||
    argv[0] === "serve"
  ) {
    command = argv[0];
    startIdx = 1;
  }

  let dataDir: string | undefined;
  let dbPath = "./out/clinical.db";
  let shiftDaysSeed: string | undefined;
  let diagnosisCode: string | undefined;
  let drugName: string | undefined;
  let labCode: string | undefined;
  let op: string | undefined;
  let value: number | undefined;
  let min: number | undefined;
  let max: number | undefined;
  let port = 3000;

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;

    const readValue = (): string => {
      if (inlineVal !== undefined) {
        return inlineVal;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case "--data-dir":
        dataDir = readValue();
        break;
      case "--db":
        dbPath = readValue();
        break;
      case "--shift-days-seed":
        shiftDaysSeed = readValue();
        break;
      case "--diagnosis":
        diagnosisCode = readValue();
        break;
      case "--drug":
        drugName = readValue();
        break;
      case "--lab":
        labCode = readValue();
        break;
      case "--op":
        op = readValue();
        break;
      case "--value":
        value = parseNumericArg(readValue(), "--value");
        break;
      case "--min":
        min = parseNumericArg(readValue(), "--min");
        break;
      case "--max":
        max = parseNumericArg(readValue(), "--max");
        break;
      case "--port":
        port = parseNumericArg(readValue(), "--port");
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const resolvedDbPath = path.resolve(dbPath);

  if (command === "cohort") {
    return { command: "cohort", dbPath: resolvedDbPath };
  }

  if (command === "serve") {
    return { command: "serve", dbPath: resolvedDbPath, port };
  }

  if (command === "query") {
    const modeCount = [diagnosisCode, drugName, labCode].filter(
      (x) => x !== undefined
    ).length;
    if (modeCount !== 1) {
      throw new Error(
        "query requires exactly one of --diagnosis <code>, --drug <name>, or --lab <code>"
      );
    }
    return {
      command: "query",
      dbPath: resolvedDbPath,
      diagnosisCode,
      drugName,
      labCode,
      op,
      value,
      min,
      max,
    };
  }

  if (!dataDir) {
    throw new Error("--data-dir <path> is required");
  }

  const resolvedDataDir = path.resolve(dataDir);
  if (
    !fs.existsSync(resolvedDataDir) ||
    !fs.statSync(resolvedDataDir).isDirectory()
  ) {
    throw new Error(`Data directory does not exist: ${resolvedDataDir}`);
  }

  return {
    command: "ingest",
    dataDir: resolvedDataDir,
    dbPath: resolvedDbPath,
    shiftDaysSeed,
  };
}

function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

function printSummaryTable(
  summary: Awaited<ReturnType<typeof ingestDataset>>,
  dbPath: string
): void {
  const rows = summary.files.map((f) => ({
    File: f.file,
    Total: formatNumber(f.totalRows),
    Ingested: formatNumber(f.ingested),
    Deduplicated: formatNumber(f.deduplicated),
    Rejected: formatNumber(f.rejected),
  }));

  const totalRows = summary.files.reduce((acc, f) => acc + f.totalRows, 0);
  rows.push({
    File: "TOTAL",
    Total: formatNumber(totalRows),
    Ingested: formatNumber(summary.totalIngested),
    Deduplicated: formatNumber(summary.totalDeduplicated),
    Rejected: formatNumber(summary.totalRejected),
  });

  console.log(
    `\nIngestion complete -> ${dbPath} (${(summary.elapsedMs / 1000).toFixed(2)}s)`
  );
  console.table(rows);

  const ruleEntries = Object.entries(summary.ruleStats);
  if (ruleEntries.length > 0) {
    console.log("Rule stats (affected rows):");
    console.table(
      ruleEntries.map(([rule, count]) => ({
        Rule: rule,
        AffectedRows: formatNumber(count),
      }))
    );
  }
}

function printCohortResult(
  result: ReturnType<typeof queryResearchCohort>,
  dbPath: string
): void {
  console.log(`\nResearch Cohort Query -> ${dbPath} (${result.elapsedMs}ms)`);
  console.log(`Question: ${result.question}`);
  console.log(`Privacy rule: counts < ${result.privacyThreshold} are suppressed\n`);

  console.table([
    {
      Step: "1. Type 2 Diabetes (SNOMED 44054006)",
      Patients: result.breakdown.type2DiabetesPatients.display,
      Suppressed: result.breakdown.type2DiabetesPatients.suppressed,
    },
    {
      Step: "2. + Metformin prescription",
      Patients: result.breakdown.withMetformin.display,
      Suppressed: result.breakdown.withMetformin.suppressed,
    },
    {
      Step: "3. + Aged >= 18 at first metformin",
      Patients: result.breakdown.aged18OrOverAtFirstMetformin.display,
      Suppressed: result.breakdown.aged18OrOverAtFirstMetformin.suppressed,
    },
    {
      Step: "4. + HbA1c > 5.7% after first metformin",
      Patients: result.breakdown.withElevatedHbA1cAfterFirstMetformin.display,
      Suppressed: result.breakdown.withElevatedHbA1cAfterFirstMetformin.suppressed,
    },
  ]);

  if (result.cohort.suppressed) {
    console.log(
      `[PRIVACY] Final cohort count suppressed because count < ${result.privacyThreshold}.`
    );
  } else {
    console.log(`Final cohort count: ${result.cohort.display}`);
  }
}

function printQueryResult(result: QueryCountResult, dbPath: string): void {
  console.log(`\nAggregate Query -> ${dbPath} (${result.elapsedMs}ms)`);
  console.table([
    {
      QueryType: result.queryType,
      Criteria: JSON.stringify(result.criteria),
      Status: result.status,
      PatientCount: result.display,
      Suppressed: result.suppressed,
    },
  ]);
  if (result.suppressed) {
    console.log(
      `[PRIVACY] Query blocked: count < ${result.privacyThreshold} (${result.display}).`
    );
  }
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));

  if (parsed.command === "cohort") {
    const result = queryResearchCohort(parsed.dbPath);
    printCohortResult(result, parsed.dbPath);
    return;
  }

  if (parsed.command === "query") {
    let result: QueryCountResult;
    if (parsed.diagnosisCode !== undefined) {
      result = countByDiagnosis(parsed.dbPath, parsed.diagnosisCode);
    } else if (parsed.drugName !== undefined) {
      result = countByDrug(parsed.dbPath, parsed.drugName);
    } else {
      result = countByLab(parsed.dbPath, {
        code: parsed.labCode ?? "",
        op: parsed.op ? normalizeLabOperator(parsed.op) : undefined,
        value: parsed.value,
        min: parsed.min,
        max: parsed.max,
      });
    }
    printQueryResult(result, parsed.dbPath);
    return;
  }

  if (parsed.command === "serve") {
    await startQueryServer(parsed.dbPath, parsed.port);
    console.log(
      `Read-only Clinical Query API listening on http://127.0.0.1:${parsed.port} (db: ${parsed.dbPath})`
    );
    console.log(
      "Endpoints: GET /health | GET /cohort | GET /count/diagnosis?code=... | GET /count/drug?name=... | GET /count/lab?code=...&op=gt&value=..."
    );
    return;
  }

  const summary = await ingestDataset({
    dataDir: parsed.dataDir,
    dbPath: parsed.dbPath,
    shiftDaysSeed: parsed.shiftDaysSeed,
  });
  printSummaryTable(summary, parsed.dbPath);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[ERROR] ${message}`);
  process.exit(1);
});
