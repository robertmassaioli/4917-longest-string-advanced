import Database from "better-sqlite3";

/**
 * Storage upkeep on a fixed cadence (Proposal 046, "Returning space to the disk").
 *
 * The runtime calls `tick` about once a minute. Each task runs when its
 * interval has passed since its last recorded run; runs are recorded in
 * `storage_maintenance_runs` with what they did and how long they took, so the
 * cadence survives restarts and can be tuned from measurements.
 */
export const STORAGE_MAINTENANCE_DDL = `
  CREATE TABLE IF NOT EXISTS storage_maintenance_runs (
    task TEXT PRIMARY KEY, last_run_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
    result_json TEXT NOT NULL, error TEXT
  );
`;

export const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
export const INCREMENTAL_VACUUM_MAX_BYTES = 64 * 1024 * 1024;
export const INCREMENTAL_VACUUM_MAX_FREE_FRACTION = 0.25;

export interface StorageTask {
  name: string;
  intervalMs: number;
  /** Returns a small summary of what the run did, recorded with the run. */
  run(nowMs: number): Record<string, number | string | boolean>;
}

export interface StorageTaskRun { task: string; lastRunMs: number; durationMs: number; result: Record<string, unknown>; error?: string }

/**
 * Switch a database file to incremental auto-vacuum. The mode can only change
 * with a full VACUUM, so this runs once, before any store opens the file, and
 * does nothing when the mode is already incremental.
 */
export function ensureIncrementalAutoVacuum(path: string): "already-incremental" | "converted" {
  const db = new Database(path);
  try {
    db.pragma("busy_timeout = 5000");
    if (db.pragma("auto_vacuum", { simple: true }) === 2) return "already-incremental";
    db.pragma("auto_vacuum = INCREMENTAL");
    db.exec("VACUUM");
    if (db.pragma("auto_vacuum", { simple: true }) !== 2) throw new Error("SQLite did not switch to incremental auto-vacuum");
    return "converted";
  } finally {
    db.close();
  }
}

/** Return at most 25% of the free pages or 64 MB to the file system, whichever is smaller. */
export function incrementalVacuum(db: Database.Database): { freePagesBefore: number; pagesFreed: number } {
  const freePagesBefore = db.pragma("freelist_count", { simple: true }) as number;
  const pageSize = db.pragma("page_size", { simple: true }) as number;
  const pages = Math.min(Math.ceil(freePagesBefore * INCREMENTAL_VACUUM_MAX_FREE_FRACTION), Math.floor(INCREMENTAL_VACUUM_MAX_BYTES / pageSize));
  if (pages > 0) db.pragma(`incremental_vacuum(${pages})`);
  return { freePagesBefore, pagesFreed: freePagesBefore - (db.pragma("freelist_count", { simple: true }) as number) };
}

/** Truncate the write-ahead log. A busy result means a reader or writer held it; the next run retries. */
export function checkpointWal(db: Database.Database): { busy: boolean; logFrames: number; checkpointedFrames: number } {
  const [row] = db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number; log: number; checkpointed: number }>;
  return { busy: row?.busy === 1, logFrames: row?.log ?? 0, checkpointedFrames: row?.checkpointed ?? 0 };
}

export class StorageMaintenance {
  readonly #db: Database.Database;
  readonly #tasks: StorageTask[] = [];
  readonly #clock: () => number;

  constructor(db: Database.Database, options: { clock?: () => number } = {}) {
    this.#db = db;
    this.#clock = options.clock ?? Date.now;
    this.#db.exec(STORAGE_MAINTENANCE_DDL);
    this.#db.pragma(`journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES}`);
  }

  register(task: StorageTask): void {
    if (!Number.isSafeInteger(task.intervalMs) || task.intervalMs <= 0) throw new RangeError("storage task interval must be positive");
    if (this.#tasks.some(existing => existing.name === task.name)) throw new RangeError(`storage task ${task.name} is already registered`);
    this.#tasks.push(task);
  }

  /** Run every task that is due. A failing task is recorded and does not stop the others. */
  tick(): StorageTaskRun[] {
    const ran: StorageTaskRun[] = [];
    for (const task of this.#tasks) {
      const nowMs = this.#clock();
      const last = this.#db.prepare("SELECT last_run_ms FROM storage_maintenance_runs WHERE task=?").get(task.name) as { last_run_ms: number } | undefined;
      if (last && nowMs - last.last_run_ms < task.intervalMs) continue;
      const started = performance.now();
      let result: Record<string, unknown> = {}, error: string | undefined;
      try { result = task.run(nowMs); } catch (caught) { error = caught instanceof Error ? caught.message : String(caught); }
      const durationMs = Math.round(performance.now() - started);
      this.#db.prepare(`INSERT INTO storage_maintenance_runs (task, last_run_ms, duration_ms, result_json, error) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(task) DO UPDATE SET last_run_ms=excluded.last_run_ms, duration_ms=excluded.duration_ms,
          result_json=excluded.result_json, error=excluded.error`).run(task.name, nowMs, durationMs, JSON.stringify(result), error ?? null);
      ran.push({ task: task.name, lastRunMs: nowMs, durationMs, result, ...(error ? { error } : {}) });
    }
    return ran;
  }

  runs(): StorageTaskRun[] {
    return (this.#db.prepare("SELECT * FROM storage_maintenance_runs ORDER BY task").all() as Array<{ task: string; last_run_ms: number;
      duration_ms: number; result_json: string; error: string | null }>).map(row => ({ task: row.task, lastRunMs: row.last_run_ms,
      durationMs: row.duration_ms, result: JSON.parse(row.result_json), ...(row.error ? { error: row.error } : {}) }));
  }
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
