import fs from "node:fs";
import path from "node:path";
import { queryResearchCohort } from "./cohort-query.js";
import { ingestDataset } from "./ingest.js";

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
    };

function printUsage(): void {
  console.log(`Usage:
  tsx src/cli.ts [ingest] --data-dir <path> [--db <path>] [--shift-days-seed <string>]
  tsx src/cli.ts cohort [--db <path>]

Commands:
  ingest                     Ingest and normalize CSV files into SQLite (default if omitted)
  cohort                     Run Problem 3 research cohort query with <10 privacy suppression

Options:
  --data-dir <path>          Directory containing patients.csv, conditions.csv, medications.csv, observations.csv
  --db <path>                SQLite database path (default: ./out/clinical.db)
  --shift-days-seed <string> Optional seed for deterministic per-patient date shifting (disabled by default)
  -h, --help                 Show this help message`);
}

function parseArgs(argv: string[]): CliCommand {
  if (argv.includes("-h") || argv.includes("--help")) {
    printUsage();
    process.exit(0);
  }

  let command: "ingest" | "cohort" = "ingest";
  let startIdx = 0;

  if (argv[0] === "cohort" || argv[0] === "ingest") {
    command = argv[0];
    startIdx = 1;
  }

  let dataDir: string | undefined;
  let dbPath = "./out/clinical.db";
  let shiftDaysSeed: string | undefined;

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
      if (!next || next.startsWith("-")) {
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
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const resolvedDbPath = path.resolve(dbPath);

  if (command === "cohort") {
    return {
      command: "cohort",
      dbPath: resolvedDbPath,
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

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));

  if (parsed.command === "cohort") {
    const result = queryResearchCohort(parsed.dbPath);
    printCohortResult(result, parsed.dbPath);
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
