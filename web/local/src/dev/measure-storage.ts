/**
 * Proposal 046, Q6: measure database bytes per candidate range.
 *
 * Drives ranges through the real lease → submit → ingest → validate →
 * commit flow with synthetic results (two independent accounts per range),
 * then reports bytes per table from SQLite's dbstat virtual table.
 *
 *   node --experimental-strip-types src/dev/measure-storage.ts [ranges=2000] [--compact] [--json]
 *
 * --compact advances past the settled-range grace period and runs the storage
 * tasks first, to measure what a settled range costs after compaction.
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { AssignedInterval } from "../../../../shared/domain.ts";
import { LocalDomainService } from "../server/local-service.ts";

export interface StorageMeasurement {
  ranges: number;
  totalBytes: number;
  bytesPerRange: number;
  tables: Array<{ name: string; bytes: number; rows: number }>;
}

function resultFor(assignment: AssignedInterval) {
  const width = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
  return { protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
    outcomes: { halted: "0", cycled: width.toString(), pruned: "0", errors: "0" }, winnersByLength: {} } as const;
}

/** Settle `count` ranges in a fresh database and measure it. */
export function measureSettledRanges(count: number, options: { compact?: boolean; maintain?: (service: LocalDomainService, path: string) => void } = {}): StorageMeasurement {
  const directory = mkdtempSync(join(tmpdir(), "p046-measure-"));
  const path = join(directory, "campaign.sqlite");
  let id = 0;
  const now = { value: 1_800_000_000_000 };
  const service = new LocalDomainService(path, { clock: () => now.value, idFactory: () => `m-${++id}` });
  try {
    service.createCampaign({ campaignId: "measure", length: 16, evaluator: { semanticsRevision: "m-1", buildId: "m-1" } });
    for (let index = 0; index < count; index++) {
      // Rotate accounts so no account hits its outstanding-work limits.
      const primaryAccount = `primary-${index % 50}`, replayAccount = `replay-${index % 50}`;
      const primary = service.requestCandidateRanges({ accountId: primaryAccount, campaignId: "measure", requestId: `p-${index}`, requestedRanges: 1 });
      if (primary.status !== "leased") throw new Error(`primary lease ${index}: ${primary.status}`);
      const replay = service.requestCandidateRanges({ accountId: replayAccount, campaignId: "measure", requestId: `r-${index}`, requestedRanges: 1 });
      if (replay.status !== "leased") throw new Error(`replay lease ${index}: ${replay.status}`);
      for (const [accountId, outcome] of [[primaryAccount, primary], [replayAccount, replay]] as const) {
        service.submit({ accountId, submissionId: `s-${outcome.assignment.jobId}`, assignment: outcome.assignment, result: resultFor(outcome.assignment) });
        const ingestion = service.nextPendingIngestion();
        if (!ingestion) throw new Error("expected a pending ingestion");
        service.ingestOne(ingestion.submissionId);
      }
      now.value += 1000;
    }
    if (options.compact) {
      // Past the settled-range grace period, then one round of storage tasks (Proposal 046).
      now.value += 2 * 60 * 60 * 1000;
      service.runStorageMaintenance();
    }
    options.maintain?.(service, path);
  } finally {
    service.close();
  }
  const db = new Database(path);
  try {
    db.exec("VACUUM");
    // In WAL mode VACUUM writes to the log; the main file shrinks only at a checkpoint.
    db.pragma("wal_checkpoint(TRUNCATE)");
    const tables = db.prepare(`SELECT m.name AS name, SUM(s.pgsize) AS bytes FROM dbstat s
        JOIN sqlite_master m ON m.name=s.name OR (m.type='table' AND s.name IN (SELECT name FROM sqlite_master i WHERE i.type='index' AND i.tbl_name=m.name))
      WHERE m.type='table' GROUP BY m.name`).all() as Array<{ name: string; bytes: number }>;
    const withRows = tables.map(table => ({ ...table,
      rows: (db.prepare(`SELECT COUNT(*) AS count FROM "${table.name.replaceAll('"', '""')}"`).get() as { count: number }).count }));
    const totalBytes = statSync(path).size;
    return { ranges: count, totalBytes, bytesPerRange: Math.round(totalBytes / count),
      tables: withRows.filter(table => table.rows > 0).sort((left, right) => right.bytes - left.bytes) };
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const count = Number(process.argv.find(argument => /^\d+$/.test(argument)) ?? 2000);
  const result = measureSettledRanges(count, { compact: process.argv.includes("--compact") });
  if (process.argv.includes("--json")) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    process.stdout.write(`${result.ranges} settled ranges: ${(result.totalBytes / 1024).toFixed(0)} KiB, ${result.bytesPerRange} bytes per range\n`);
    for (const table of result.tables)
      process.stdout.write(`${table.name.padEnd(42)} ${String(table.rows).padStart(8)} rows ${String(Math.round(table.bytes / count)).padStart(6)} B/range\n`);
  }
}
