import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { CANDIDATE_RANGE_SIZE, effectiveProgramLength } from "../../../../shared/domain.ts";
import { hashUnitResult, LocalDomainService } from "../../src/server/local-service.ts";
import { ReplaySupervisor } from "../../src/replay/replay-supervisor.ts";
import { WasmReplayExecutor } from "../../src/replay/wasm-replay-executor.ts";

const wasmDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../../wasm");

test("Node WASM replay resumes a winner from a bounded checkpoint", async () => {
  const executor = new WasmReplayExecutor({ modulePath: resolve(wasmDirectory, "machine.js"),
    binaryPath: resolve(wasmDirectory, "machine.wasm"), buildId: "wasm-test", semanticsRevision: "sem-v1",
    instructionBudget: 1 });
  const input = { replayId: "wasm-test-replay", semanticsRevision: "sem-v1", sourceEvaluatorBuildId: "source-build",
    length: 1, candidateId: "8", claimedScore: "1", generation: "1", checkpoint: null };
  const first = await executor.runSlice(input);
  assert.equal(first.status, "pending");
  assert.ok(first.checkpoint instanceof Uint8Array && first.checkpoint.byteLength > 0);

  const result = await executor.runSlice({ ...input, checkpoint: first.checkpoint! });
  assert.deepEqual({ status: result.status, actualScore: result.actualScore, steps: result.steps },
    { status: "halted", actualScore: "1", steps: "2" });
  assert.equal(result.checkpoint, undefined);
});

test("local winner validation commits replay evidence from the WASM executor", async context => {
  const directory = await mkdtemp(resolve(tmpdir(), "p18-wasm-winner-"));
  const service = new LocalDomainService(resolve(directory, "campaign.sqlite"));
  context.after(async () => { service.close(); await rm(directory, { recursive: true, force: true }); });
  service.createCampaign({ campaignId: "wasm-winner-campaign", length: 16,
    evaluator: { semanticsRevision: "sem-v1", buildId: "wasm-test" } });
  const guest = service.createGuest("wasm-winner-owner");
  service.createRun({ runId: "wasm-winner-run", guestId: guest.guestId,
    campaignId: "wasm-winner-campaign", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() });
  const assignment = service.lease({ runId: "wasm-winner-run", requestId: "wasm-winner-lease",
    requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
  assert.ok(assignment);
  const candidateId = assignment.interval.startId;
  const reportedCount = (BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId)).toString();
  const result = { protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId,
    campaignId: assignment.campaignId, runId: assignment.runId, leaseGeneration: assignment.lease.generation,
    outcomes: { halted: reportedCount, cycled: "0", pruned: "0", errors: "0" },
    evaluator: assignment.evaluator,
    winnersByLength: { [effectiveProgramLength(BigInt(candidateId), assignment.length)]: {
      bestScore: "0", winners: [{ id: candidateId }],
    } } };
  service.submit({ submissionId: "wasm-winner-submission", assignment, result,
    contentHash: hashUnitResult(result, assignment) });

  const executor = new WasmReplayExecutor({ modulePath: resolve(wasmDirectory, "machine.js"),
    binaryPath: resolve(wasmDirectory, "machine.wasm"), buildId: "wasm-test", semanticsRevision: "sem-v1",
    instructionBudget: 1_000 });
  const supervisor = new ReplaySupervisor(service, { executablePath: "unused-native-worker", executor });
  assert.equal(await supervisor.runOne(), "ingested");
  assert.equal(await supervisor.runOne(), "replayed");
  assert.deepEqual(service.reportEvidence("wasm-winner-submission").winners,
    [{ candidateId, claimedScore: "0", replayState: "replayed", actualScore: "0" }]);
  const effectiveLength = effectiveProgramLength(BigInt(candidateId), assignment.length);
  const effectiveCandidateId = (BigInt(candidateId) >> BigInt((assignment.length - effectiveLength) * 4)).toString();
  assert.deepEqual(service.verifiedBest("sem-v1", effectiveLength), { candidateId: effectiveCandidateId, score: "0" });
});
