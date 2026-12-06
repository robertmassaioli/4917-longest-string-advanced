import assert from "node:assert/strict";
import test from "node:test";
import { GetItemCommand, QueryCommand } from "@aws-sdk/client-dynamodb";
import { DynamoRunReadModel } from "./dynamo-run-read-model.ts";

const s = (S: string) => ({ S }), n = (N: number) => ({ N: String(N) });
const keyOf = (table: string, key: Record<string, any>) => `${table}\0${Object.keys(key)[0]}\0${Object.values(key)[0].S}`;

class ReadFake {
  items = new Map<string, Record<string, any>>();
  claimsQueries = 0;
  replayReads = 0;
  async send(command: unknown): Promise<any> {
    if (command instanceof GetItemCommand) {
      if (command.input.TableName === "replay") this.replayReads++;
      const item = this.items.get(keyOf(command.input.TableName!, command.input.Key as any));
      return item ? { Item: structuredClone(item) } : {};
    }
    assert.ok(command instanceof QueryCommand);
    const input = command.input as any, names = input.ExpressionAttributeNames, values = input.ExpressionAttributeValues;
    if (input.TableName === "claims") this.claimsQueries++;
    const partitionName = Object.keys(names).find(key => key !== "#sort")!;
    const partition = names[partitionName], partitionValue = values[Object.keys(values).find(key => key !== ":after")!];
    const sortName = names["#sort"], after = values[":after"]?.S;
    const rows = [...this.items.entries()].filter(([key, row]) => key.startsWith(`${input.TableName}\0`) && row[partition]?.S === partitionValue.S &&
      (!sortName || (input.KeyConditionExpression.includes(" > ") ? row[sortName]?.S! > after : row[sortName]?.S === after)))
      .map(([, row]) => row).sort((a, b) => (a[sortName]?.S ?? "").localeCompare(b[sortName]?.S ?? ""));
    return { Items: structuredClone(rows.slice(0, input.Limit)) };
  }
  seed(table: string, item: Record<string, any>, keyName: string) { this.items.set(keyOf(table, { [keyName]: item[keyName] }), structuredClone(item)); }
}

const result = { protocolVersion: 1, kind: "unit-result", jobId: "job-1", campaignId: "c", runId: "r", length: 1,
  interval: { startId: "0", endId: "1" }, leaseGeneration: "1", evaluator: { semanticsRevision: "s", buildId: "b" },
  outcomes: { halted: "1", cycled: "0", pruned: "0", errors: "0" }, bestScore: "0", winners: [{ id: "0", score: "0" }] };

test("Dynamo read model bounds run pages and nested winners, binds cursors, and reads authoritative pending N", async () => {
  const fake = new ReadFake(), tables = { runs: "runs", receipts: "receipts", reportedCoverage: "coverage", verificationClaims: "claims", replayJobs: "replay" };
  fake.seed(tables.runs, { runId: s("r"), pendingIngestionCount: n(2) }, "runId");
  for (let i = 0; i < 3; i++) {
    const submissionId = `s${i}`, sort = `2026-01-01T00:00:0${i}.000Z#${submissionId}`;
    fake.seed(tables.receipts, { submissionId: s(submissionId), runId: s("r"), receiptRunId: s("r"), receiptSortKey: s(sort),
      jobId: s(`job-${i}`), contentHash: s(`hash-${i}`), resultJson: s(JSON.stringify({ ...result, jobId: `job-${i}` })), receivedAt: s(sort.slice(0, 24)) }, "submissionId");
    fake.seed(tables.reportedCoverage, { jobId: s(`job-${i}`), runId: s("r"), evidenceRunId: s("r"), evidenceSortKey: s(sort),
      submissionId: s(submissionId), winnerCount: n(i === 0 ? 105 : 1) }, "jobId");
    for (let w = 0; w < (i === 0 ? 105 : 1); w++) {
      const claimId = `${submissionId}#${w}`;
      fake.seed(tables.verificationClaims, { claimId: s(claimId), submissionId: s(submissionId), replayId: s(`replay-${claimId}`),
        candidateId: s(String(w)), claimedScore: s("0"), winnerSortKey: s(String(w).padStart(10, "0")) }, "claimId");
      fake.seed(tables.replayJobs, { replayId: s(`replay-${claimId}`), state: s("PENDING") }, "replayId");
    }
  }
  const model = new DynamoRunReadModel({ client: fake, tables, receiptsByRunIndex: "receiptsByRun", evidenceByRunIndex: "evidenceByRun", claimsBySubmissionIndex: "claimsBySubmission" });
  const first = await model.listRunReceipts("r", { limit: 2 });
  assert.deepEqual(first.items.map(row => row.submissionId), ["s0", "s1"]);
  assert.ok(first.nextCursor);
  const second = await model.listRunReceipts("r", { limit: 2, cursor: first.nextCursor! });
  assert.deepEqual(second.items.map(row => row.submissionId), ["s2"]);
  assert.equal(second.nextCursor, null);
  await assert.rejects(model.listRunReceipts("other", { cursor: first.nextCursor! }), /cursor is invalid/);
  const evidence = await model.listRunEvidence("r", { limit: 1 });
  assert.equal(evidence.items[0].winnerCount, 105);
  assert.deepEqual(evidence.items[0], { submissionId: "s0", intervalReported: true, assurance: "unselected", winnerCount: 105 });
  assert.equal(fake.claimsQueries, 0, "evidence summaries must not query the winner index");
  assert.equal(fake.replayReads, 0, "evidence summaries must not fetch replay rows");
  const winners = await model.listEvidenceWinners("r", "s0", { limit: 2 });
  assert.deepEqual(winners.items.map(row => row.candidateId), ["0", "1"]);
  assert.ok(winners.nextCursor);
  const allWinners = await model.listEvidenceWinners("r", "s0", { limit: 100 });
  const remainingWinners = await model.listEvidenceWinners("r", "s0", { limit: 100, cursor: allWinners.nextCursor! });
  assert.equal(allWinners.items.length + remainingWinners.items.length, 105);
  assert.equal(remainingWinners.items.length, 5);
  assert.equal(remainingWinners.nextCursor, null);
  assert.equal(await model.pendingIngestionCount("r"), 2);
  await assert.rejects(model.listEvidenceWinners("other", "s0"), /does not exist/);
});
