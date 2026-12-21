import { statSync, statfsSync } from "node:fs";
import type Database from "better-sqlite3";

/**
 * The storage budget and its limits (Proposal 046, Q5, "Monitoring and limits").
 *
 * The database plus its write-ahead log targets 1 GB. Warnings start at 75%
 * of the budget or of the in-progress cap. New ranges stop at 2 GB, below 10%
 * free disk, or at the cap; work already handed out always continues.
 */
export const STORAGE_BUDGET_BYTES = 1024 ** 3;
export const STORAGE_STOP_BYTES = 2 * 1024 ** 3;
export const STORAGE_WARN_FRACTION = 0.75;
export const MIN_FREE_DISK_FRACTION = 0.1;
/** Ranges awaiting an administrator raise a warning past this share of the in-progress cap. */
export const REVIEW_BACKLOG_WARN_FRACTION = 0.01;

export interface StorageStatus {
  observedAt: string;
  databaseBytes: number;
  walBytes: number;
  objectStoreBytes: number | null;
  objectCount: number | null;
  freeDiskBytes: number | null;
  diskBytes: number | null;
  budgetBytes: number;
  stopBytes: number;
  liveRanges: number;
  maxRangesInProgress: number;
  rangesAwaitingReview: number;
  compactionBacklog: number;
  /** Plain-language warnings; empty when everything is within its limits. */
  warnings: string[];
  /** Why new ranges are refused, or null while they are handed out. */
  leasingStoppedReason: string | null;
}

export interface StorageInputs {
  db: Database.Database;
  databasePath: string;
  liveRanges: number;
  maxRangesInProgress: number;
  settledRangeGraceMs: number;
  nowMs: number;
  objectStoreUsage?: () => { objects: number; bytes: number };
  /** File system usage for the database's volume; without it the free-disk limit is not checked. */
  disk?: () => { freeBytes: number; totalBytes: number } | null;
  /** New ranges stop below this share of free disk; default 10%. */
  minFreeDiskFraction?: number;
}

const size = (path: string) => { try { return statSync(path).size; } catch { return 0; } };
const megabytes = (bytes: number) => `${Math.round(bytes / 1024 ** 2).toLocaleString("en")} MB`;

export function diskUsage(path: string): { freeBytes: number; totalBytes: number } | null {
  try {
    const stats = statfsSync(path);
    return { freeBytes: Number(stats.bavail) * Number(stats.bsize), totalBytes: Number(stats.blocks) * Number(stats.bsize) };
  } catch { return null; }
}

export function computeStorageStatus(input: StorageInputs): StorageStatus {
  const { db } = input;
  const databaseBytes = size(input.databasePath), walBytes = size(`${input.databasePath}-wal`);
  const objects = input.objectStoreUsage?.() ?? null;
  const disk = input.disk?.() ?? null;
  const minFree = input.minFreeDiskFraction ?? MIN_FREE_DISK_FRACTION;
  const count = (sql: string, ...parameters: unknown[]) => (db.prepare(sql).get(...parameters) as { count: number }).count;
  const rangesAwaitingReview = count("SELECT COUNT(*) AS count FROM validation_ranges WHERE state='needs_review'");
  const compactionBacklog = count(`SELECT COUNT(*) AS count FROM validation_ranges WHERE state='accepted' AND ingestion_complete=1
    AND cleanup_eligible_at<=?`, input.nowMs - input.settledRangeGraceMs);
  const stored = databaseBytes + walBytes;
  const warnings: string[] = [];
  let leasingStoppedReason: string | null = null;
  if (stored >= STORAGE_STOP_BYTES) leasingStoppedReason = `The database uses ${megabytes(stored)}, at or above the ${megabytes(STORAGE_STOP_BYTES)} stop limit.`;
  else if (stored >= STORAGE_BUDGET_BYTES * STORAGE_WARN_FRACTION)
    warnings.push(`The database uses ${megabytes(stored)}, ${Math.round((stored / STORAGE_BUDGET_BYTES) * 100)}% of its ${megabytes(STORAGE_BUDGET_BYTES)} budget.`);
  if (disk && disk.totalBytes > 0) {
    const freeFraction = disk.freeBytes / disk.totalBytes;
    if (freeFraction < minFree)
      leasingStoppedReason ??= `Only ${Math.round(freeFraction * 100)}% of the disk is free, below the ${Math.round(minFree * 100)}% limit.`;
    else if (freeFraction < minFree / STORAGE_WARN_FRACTION)
      warnings.push(`Only ${Math.round(freeFraction * 100)}% of the disk is free.`);
  }
  if (input.liveRanges >= input.maxRangesInProgress)
    leasingStoppedReason ??= `${input.liveRanges.toLocaleString("en")} ranges are in progress, the configured cap.`;
  else if (input.liveRanges >= input.maxRangesInProgress * STORAGE_WARN_FRACTION)
    warnings.push(`${input.liveRanges.toLocaleString("en")} of ${input.maxRangesInProgress.toLocaleString("en")} ranges in progress.`);
  if (rangesAwaitingReview > input.maxRangesInProgress * REVIEW_BACKLOG_WARN_FRACTION)
    warnings.push(`${rangesAwaitingReview.toLocaleString("en")} ranges are waiting for an administrator and count against the in-progress cap.`);
  return { observedAt: new Date(input.nowMs).toISOString(), databaseBytes, walBytes, objectStoreBytes: objects?.bytes ?? null,
    objectCount: objects?.objects ?? null, freeDiskBytes: disk?.freeBytes ?? null, diskBytes: disk?.totalBytes ?? null,
    budgetBytes: STORAGE_BUDGET_BYTES, stopBytes: STORAGE_STOP_BYTES, liveRanges: input.liveRanges,
    maxRangesInProgress: input.maxRangesInProgress, rangesAwaitingReview, compactionBacklog, warnings, leasingStoppedReason };
}

/** Bytes and rows per table from SQLite's dbstat; run hourly, never per request. */
export function tableReport(db: Database.Database): Array<{ table: string; bytes: number; rows: number }> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  const bytes = new Map((db.prepare(`SELECT COALESCE(i.tbl_name, s.name) AS name, SUM(s.pgsize) AS bytes FROM dbstat s
      LEFT JOIN sqlite_master i ON i.type='index' AND i.name=s.name GROUP BY 1`).all() as Array<{ name: string; bytes: number }>)
    .map(row => [row.name, row.bytes]));
  return tables.map(({ name }) => ({ table: name, bytes: bytes.get(name) ?? 0,
    rows: (db.prepare(`SELECT COUNT(*) AS count FROM "${name.replaceAll('"', '""')}"`).get() as { count: number }).count }))
    .sort((left, right) => right.bytes - left.bytes);
}
