import Database from "better-sqlite3";
import { NO_ALIAS_SELECTED } from "../../../../shared/contribution.ts";

export interface ValidatedWinner {
  programLength: number;
  program: string;
  candidateId: string;
  outputLength: string;
  semanticsRevision: string;
  candidateRange: { startId: string; endId: string };
}
export interface PublicValidatedWinner extends ValidatedWinner { alias: string; aliasSelected: boolean; robohashId: string; contributionRank: number; }
export interface PublicWinnerContributor { alias: string; aliasSelected: boolean; robohashId: string; }
export interface CurrentPublicWinner extends ValidatedWinner { contributors: PublicWinnerContributor[]; }
/** `tiedPrograms` counts every program found at the winning score, including any beyond the tie cap (Proposal 046). */
export interface CurrentPublicWinnerLength { programLength: number; winners: CurrentPublicWinner[]; tiedPrograms: number; }
export interface CurrentWinnerCampaign { campaignId: string; evaluator: { semanticsRevision: string }; }
/** A contributor's best program at one length, for their public profile (Proposal 045). */
export interface ProfileFind extends ValidatedWinner { currentWinner: boolean; sharedWithOthers: number; }

type WinnerSource = {
  account_id: string; rank: number; length: number; candidate_id: string; score: string; semantics_revision: string;
  start_id: string; end_id: string;
};
type CurrentWinnerSource = {
  campaign_id: string; semantics_revision: string; program_length: number; candidate_id: string; output_length: string;
  start_id: string; end_id: string; contributor_account_id: string | null; alias: string | null; opted_in: number | null;
  deleted: number | null; robohash_id: string | null;
};

/** Bounded, provenance-preserving winner examples reconstructed only from successful replay evidence. */
export class SqliteWinnerReadStore {
  readonly #db: Database.Database;
  constructor(path: string) {
    this.#db = new Database(path);
    this.#db.pragma("busy_timeout = 5000");
  }
  close(): void { this.#db.close(); }

  readPublic(memberships: Array<{accountId:string;rank:number}>, limit = 20): PublicValidatedWinner[] {
    return this.#db.transaction(() => this.#readPublic(memberships, limit)).deferred();
  }

  readCurrentWinners(campaigns: CurrentWinnerCampaign[]): CurrentPublicWinnerLength[] {
    if (campaigns.length === 0) return [];
    const hasProductProjection = this.#db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table'
      AND name='leaderboard_program_contributors'`).get();
    if (!hasProductProjection) return [];
    const activeCampaigns = [...new Map(campaigns.map(campaign =>
      [`${campaign.campaignId}\0${campaign.evaluator.semanticsRevision}`, campaign])).values()];
    const values = activeCampaigns.map(() => "(?, ?)").join(", ");
    const parameters = activeCampaigns.flatMap(campaign => [campaign.campaignId, campaign.evaluator.semanticsRevision]);
    const rows = this.#db.transaction(() => this.#db.prepare(`
      WITH active_campaigns(campaign_id, semantics_revision) AS (VALUES ${values}),
      current_scores AS (
        SELECT p.program_length, p.output_length
        FROM leaderboard_programs p
        JOIN active_campaigns active ON active.campaign_id=p.campaign_id AND active.semantics_revision=p.semantics_revision
        WHERE NOT EXISTS (
          SELECT 1 FROM leaderboard_programs stronger
          JOIN active_campaigns stronger_active ON stronger_active.campaign_id=stronger.campaign_id
            AND stronger_active.semantics_revision=stronger.semantics_revision
          WHERE stronger.program_length=p.program_length
            AND (length(stronger.output_length)>length(p.output_length)
              OR (length(stronger.output_length)=length(p.output_length) AND stronger.output_length>p.output_length))
        )
        GROUP BY p.program_length, p.output_length
      )
      SELECT p.campaign_id, p.semantics_revision, p.program_length, p.candidate_id, p.output_length,
        p.start_id, p.end_id, c.contributor_account_id, x.alias, x.opted_in, x.deleted, a.robohash_id
      FROM leaderboard_programs p
      JOIN active_campaigns active ON active.campaign_id=p.campaign_id AND active.semantics_revision=p.semantics_revision
      JOIN current_scores best ON best.program_length=p.program_length AND best.output_length=p.output_length
      LEFT JOIN leaderboard_program_contributors c ON c.campaign_id=p.campaign_id
        AND c.semantics_revision=p.semantics_revision AND c.program_length=p.program_length AND c.candidate_id=p.candidate_id
      LEFT JOIN accounts a ON a.account_id=c.contributor_account_id
        AND NOT EXISTS (SELECT 1 FROM contribution_suppressed s WHERE s.identity_key='account:'||c.contributor_account_id)
      LEFT JOIN contribution_aliases x ON x.account_id=c.contributor_account_id AND a.account_id IS NOT NULL
      ORDER BY p.program_length, length(p.candidate_id), p.candidate_id, p.campaign_id, c.contributor_account_id
    `).all(...parameters) as CurrentWinnerSource[]).deferred();

    const programs = new Map<string, CurrentPublicWinner>();
    const lengths = new Map<number, CurrentPublicWinner[]>();
    for (const row of rows) {
      const identity = `${row.semantics_revision}\0${row.program_length}\0${row.candidate_id}`;
      let winner = programs.get(identity);
      if (!winner) {
        const record = this.#winnerFromSource({ account_id: "", rank: 0, length: row.program_length,
          candidate_id: row.candidate_id, score: row.output_length, semantics_revision: row.semantics_revision,
          start_id: row.start_id, end_id: row.end_id });
        if (!record) continue;
        winner = { ...record, contributors: [] };
        programs.set(identity, winner);
        const group = lengths.get(row.program_length) ?? [];
        group.push(winner);
        lengths.set(row.program_length, group);
      }
      if (!row.contributor_account_id || !row.robohash_id || winner.contributors.some(contributor => contributor.robohashId === row.robohash_id)) continue;
      const aliasSelected = row.alias !== null && row.opted_in === 1 && row.deleted === 0;
      winner.contributors.push({ alias: aliasSelected ? row.alias! : NO_ALIAS_SELECTED, aliasSelected, robohashId: row.robohash_id });
    }
    const tied = this.#tiedProgramCounts(activeCampaigns);
    return [...lengths.entries()].sort(([left], [right]) => left - right)
      .map(([programLength, winners]) => ({ programLength, winners,
        tiedPrograms: Math.max(winners.length, tied.get(`${programLength}\0${winners[0]!.outputLength}`) ?? 0) }));
  }

  /** Tie counts per (length, score) summed over the active campaigns. */
  #tiedProgramCounts(campaigns: CurrentWinnerCampaign[]): Map<string, number> {
    const counts = new Map<string, number>();
    const columns = this.#db.prepare("PRAGMA table_info(leaderboard_score_batches)").all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === "tied_programs")) return counts;
    const read = this.#db.prepare(`SELECT program_length, output_length, tied_programs FROM leaderboard_score_batches
      WHERE campaign_id=? AND semantics_revision=?`);
    for (const campaign of campaigns)
      for (const row of read.all(campaign.campaignId, campaign.evaluator.semanticsRevision) as Array<{ program_length: number; output_length: string; tied_programs: number }>) {
        const key = `${row.program_length}\0${row.output_length}`;
        counts.set(key, (counts.get(key) ?? 0) + row.tied_programs);
      }
    return counts;
  }

  #readPublic(memberships: Array<{accountId:string;rank:number}>, limit: number): PublicValidatedWinner[] {
    const cap = Math.min(20, Math.max(0, Math.floor(limit)));
    const rows: PublicValidatedWinner[] = [];
    for (const member of memberships.slice(0, 20)) {
      const current = this.#db.prepare(`SELECT a.robohash_id, x.alias, x.opted_in, x.deleted FROM accounts a
        LEFT JOIN contribution_aliases x ON x.account_id=a.account_id
        WHERE a.account_id=? AND NOT EXISTS (SELECT 1 FROM contribution_suppressed WHERE identity_key='account:'||? LIMIT 1)`)
        .get(member.accountId, member.accountId) as {robohash_id:string;alias:string|null;opted_in:number|null;deleted:number|null}|undefined;
      if (!current?.robohash_id) continue;
      const aliasSelected = current.alias !== null && current.opted_in === 1 && current.deleted === 0;
      const alias = aliasSelected ? current.alias! : NO_ALIAS_SELECTED;
      for (const winner of bestByLength(this.#readAccount(member.accountId, member.rank)))
        rows.push({ ...winner, alias, aliasSelected, robohashId: current.robohash_id, contributionRank: member.rank });
    }
    rows.sort(compareWinners);
    return rows.slice(0, cap);
  }

  /**
   * Best program per length for a profile, flagged when it is a current
   * winner. Co-contributors are counted, never identified.
   */
  readProfileFinds(accountId: string, campaigns: CurrentWinnerCampaign[]): ProfileFind[] {
    const bests = this.#personalBests(accountId);
    if (bests) {
      // A find is a current winner when it matches the best score at its length
      // among active campaigns, even if the tie cap dropped its program (Proposal 046).
      const active = new Set(campaigns.map(campaign => `${campaign.campaignId}\0${campaign.evaluator.semanticsRevision}`));
      const top = new Map<number, string>();
      for (const batch of this.#tableExists("leaderboard_score_batches") ? this.#db.prepare(`SELECT campaign_id, semantics_revision,
          program_length, output_length FROM leaderboard_score_batches`).all() as Array<{ campaign_id: string; semantics_revision: string;
          program_length: number; output_length: string }> : []) {
        if (!active.has(`${batch.campaign_id}\0${batch.semantics_revision}`)) continue;
        const current = top.get(batch.program_length);
        if (current === undefined || compareDecimalText(batch.output_length, current) > 0) top.set(batch.program_length, batch.output_length);
      }
      return bests.map(best => ({ ...best.winner,
        currentWinner: active.has(`${best.campaignId}\0${best.winner.semanticsRevision}`) && top.get(best.winner.programLength) === best.winner.outputLength,
        sharedWithOthers: Math.max(0, best.contributors - 1) }));
    }
    const finds = this.readAccount(accountId, 16);
    if (!finds.length) return [];
    const current = new Set(this.readCurrentWinners(campaigns).flatMap(group =>
      group.winners.map(winner => `${winner.semanticsRevision}\0${winner.programLength}\0${winner.candidateId}`)));
    const hasProjection = this.#tableExists("leaderboard_program_contributors");
    const contributors = hasProjection ? this.#db.prepare(`SELECT COUNT(DISTINCT contributor_account_id) AS count
      FROM leaderboard_program_contributors WHERE semantics_revision=? AND program_length=? AND candidate_id=?
        AND contributor_account_id IS NOT NULL AND contributor_account_id<>?`) : undefined;
    return finds.map(find => ({ ...find,
      currentWinner: current.has(`${find.semanticsRevision}\0${find.programLength}\0${find.candidateId}`),
      sharedWithOthers: contributors ? (contributors.get(find.semanticsRevision, find.programLength, find.candidateId, accountId) as {count:number}).count : 0 }));
  }

  /** One best per length from account_personal_bests, or undefined when it holds nothing for the account. */
  #personalBests(accountId: string): Array<{ winner: ValidatedWinner; campaignId: string; contributors: number }> | undefined {
    if (!this.#tableExists("account_personal_bests")) return undefined;
    if (this.#db.prepare("SELECT 1 FROM contribution_suppressed WHERE identity_key=?").get(`account:${accountId}`)) return undefined;
    const rows = this.#db.prepare(`SELECT campaign_id, semantics_revision, program_length, output_length, candidate_id, start_id, end_id,
        contributors FROM account_personal_bests WHERE account_id=?`).all(accountId) as Array<{ campaign_id: string;
        semantics_revision: string; program_length: number; output_length: string; candidate_id: string; start_id: string; end_id: string;
        contributors: number }>;
    if (!rows.length) return undefined;
    const byLength = new Map<number, { winner: ValidatedWinner; campaignId: string; contributors: number }>();
    for (const row of rows) {
      const winner = this.#winnerFromSource({ account_id: accountId, rank: 0, length: row.program_length, candidate_id: row.candidate_id,
        score: row.output_length, semantics_revision: row.semantics_revision, start_id: row.start_id, end_id: row.end_id });
      if (!winner) continue;
      const kept = byLength.get(winner.programLength);
      if (!kept || compareDecimalText(winner.outputLength, kept.winner.outputLength) > 0)
        byLength.set(winner.programLength, { winner, campaignId: row.campaign_id, contributors: row.contributors });
    }
    return [...byLength.values()].sort((a, b) => a.winner.programLength - b.winner.programLength);
  }

  #tableExists(name: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  }

  readAccount(accountId: string, limit = 16): ValidatedWinner[] {
    return this.#db.transaction(() => this.#readAccountPublicProjection(accountId, limit)).deferred();
  }
  #readAccountPublicProjection(accountId: string, limit: number): ValidatedWinner[] {
    if (this.#db.prepare("SELECT 1 FROM contribution_suppressed WHERE identity_key=?").get(`account:${accountId}`)) return [];
    return bestByLength(this.#readAccount(accountId, 0)).sort((a,b) => a.programLength-b.programLength)
      .slice(0, Math.min(16, Math.max(0, Math.floor(limit))));
  }

  #readAccount(accountId: string, rank: number): ValidatedWinner[] {
    const bests = this.#personalBests(accountId);
    if (bests) return bests.map(best => best.winner);
    const hasProductProjection = this.#db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table'
      AND name='leaderboard_program_contributors'`).get();
    if (hasProductProjection) {
      const retained = this.#db.prepare(`SELECT ? AS account_id, ? AS rank, p.program_length AS length,
          p.candidate_id, p.output_length AS score, p.semantics_revision, p.start_id, p.end_id
        FROM leaderboard_program_contributors c JOIN leaderboard_programs p
          ON p.campaign_id=c.campaign_id AND p.semantics_revision=c.semantics_revision
          AND p.program_length=c.program_length AND p.candidate_id=c.candidate_id
        WHERE c.contributor_account_id=?
          AND NOT EXISTS (SELECT 1 FROM contribution_suppressed s WHERE s.identity_key='account:'||c.contributor_account_id)
        ORDER BY p.program_length, length(p.output_length), p.output_length DESC, p.candidate_id`)
        .all(accountId, rank, accountId) as WinnerSource[];
      if (retained.length > 0) return retained.map(row => this.#winnerFromSource(row)).filter((row): row is ValidatedWinner => !!row);
    }
    const source = this.#db.prepare(`SELECT j.account_id AS account_id, ? AS rank,
        j.length, c.candidate_id, p.actual_score AS score, j.semantics_revision, j.start_id, j.end_id
      FROM jobs j
      JOIN submission_receipts receipt ON receipt.job_id=j.job_id
      JOIN submission_replay_claims c ON c.submission_id=receipt.submission_id
      JOIN replay_jobs p ON p.replay_id=c.replay_id
      WHERE j.account_id=?
        AND p.state='replayed' AND p.termination='halted' AND p.actual_score=p.claimed_score
        AND c.claimed_score=p.claimed_score AND c.candidate_id=p.candidate_id
        AND p.semantics_revision=j.semantics_revision AND p.length=j.length
        AND NOT EXISTS (SELECT 1 FROM contribution_suppressed s WHERE s.identity_key='account:'||j.account_id)
      ORDER BY j.length, j.start_id, j.end_id`)
      .all(rank, accountId) as WinnerSource[];
    return source.map(row => this.#winnerFromSource(row)).filter((row): row is ValidatedWinner => !!row);
  }

  #winnerFromSource(row: WinnerSource): ValidatedWinner | undefined {
    const id = BigInt(row.candidate_id), start = BigInt(row.start_id), end = BigInt(row.end_id);
    if (!Number.isInteger(row.length) || row.length < 1 || row.length > 16 || id < start || id >= end || id >= (1n << 64n)) return undefined;
    // The candidate ID remains in its assigned 16-nibble space for provenance.
    // Its effective program is the same ID with its zero suffix removed.
    const program = id.toString(16).toUpperCase().padStart(16, "0").replace(/0+$/, "");
    if (program.length !== row.length) return undefined;
    return { programLength: row.length, program, candidateId: row.candidate_id, outputLength: row.score,
      semanticsRevision: row.semantics_revision, candidateRange: { startId: row.start_id, endId: row.end_id } };
  }
}

function compareWinners(a: ValidatedWinner & Partial<PublicValidatedWinner>, b: ValidatedWinner & Partial<PublicValidatedWinner>): number {
  const score = BigInt(b.outputLength) - BigInt(a.outputLength);
  return score < 0n ? -1 : score > 0n ? 1 : (a.contributionRank ?? 0)-(b.contributionRank ?? 0) || a.programLength-b.programLength ||
    (BigInt(a.candidateId)<BigInt(b.candidateId)?-1:BigInt(a.candidateId)>BigInt(b.candidateId)?1:0) ||
    compareDecimal(a.candidateRange.startId,b.candidateRange.startId);
}
function bestByLength(rows: ValidatedWinner[]): ValidatedWinner[] {
  rows.sort((a,b) => {
    const score = BigInt(b.outputLength)-BigInt(a.outputLength);
    return score < 0n ? -1 : score > 0n ? 1 : (BigInt(a.candidateId)<BigInt(b.candidateId)?-1:BigInt(a.candidateId)>BigInt(b.candidateId)?1:0) ||
      compareDecimal(a.candidateRange.startId,b.candidateRange.startId);
  });
  const best = new Map<number, ValidatedWinner>();
  for (const row of rows) if (!best.has(row.programLength)) best.set(row.programLength,row);
  return [...best.values()];
}
function compareDecimal(a:string,b:string):number { const left=BigInt(a),right=BigInt(b); return left<right?-1:left>right?1:0; }
function compareDecimalText(a: string, b: string): number { return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0); }
