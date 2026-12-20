/**
 * Contributor profile tables (Proposal 045) shared by the stores that write them.
 *
 * The daily rollup is written by two stores in their own transactions: the
 * contribution store adds credit when a ledger event is appended, and the
 * range validation service adds a submitted range when a primary result is
 * received. Both create the table, so either can start first.
 */
export const CONTRIBUTION_DAILY_TOTALS_DDL = `
  CREATE TABLE IF NOT EXISTS contribution_daily_totals (
    account_id TEXT NOT NULL,
    day INTEGER NOT NULL,
    search TEXT NOT NULL DEFAULT '0',
    validation TEXT NOT NULL DEFAULT '0',
    ranges INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, day)
  ) WITHOUT ROWID;
`;

export const DAY_MS = 86_400_000;

/** Whole UTC days since the Unix epoch. */
export function utcDay(epochMs: number): number { return Math.floor(epochMs / DAY_MS); }
