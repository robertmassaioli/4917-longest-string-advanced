import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import type { Campaign } from "../core/contracts.ts";
import type { GuestRunPort } from "../core/guest-run-port.ts";
import type { Awaitable } from "../core/contracts.ts";

export interface GuestRunContractFixture {
  port: GuestRunPort;
  ensureCampaign(campaign: Campaign): Awaitable<Campaign>;
  advanceClock(milliseconds: number): void;
  close(): Awaitable<void>;
}
export type GuestRunContractFactory = () => Awaitable<GuestRunContractFixture>;

export function registerGuestRunContract(name: string, factory: GuestRunContractFactory): void {
  describe(`${name} GuestRunPort contract`, () => {
    it("creates guest sessions and inert runs with exact decimal capacity", async () => {
      const fixture = await factory();
      try {
        const hash = createHash("sha256").update(`${name}-guest-token`).digest("hex");
        const guest = await fixture.port.createGuestSession(hash, `${name}-guest`);
        assert.equal(await fixture.port.guestForTokenHash(hash), guest.guestId);
        await fixture.ensureCampaign({ campaignId: `${name}-wide`, length: 16, evaluator: { semanticsRevision: "contract-v1", buildId: "test" } });
        const run = await fixture.port.createRun({ runId: `${name}-wide-run`, guestId: guest.guestId, campaignId: `${name}-wide`,
          candidateAllowance: "18446744073709551616" });
        assert.equal(run.candidateAllowance, "18446744073709551616");
        assert.equal(run.allocatedCandidates, "0");
        assert.equal(run.state, "created");
        assert.equal(run.expiresAt, null);
        assert.deepEqual(await fixture.port.getRun(run.runId), run);
      } finally { await fixture.close(); }
    });

    it("starts duration at creation and expires exactly at its deadline", async () => {
      const fixture = await factory();
      try {
        const guest = await fixture.port.createGuestSession("a".repeat(64), `${name}-duration-guest`);
        await fixture.ensureCampaign({ campaignId: `${name}-duration`, length: 2, evaluator: { semanticsRevision: "v1", buildId: "test" } });
        const run = await fixture.port.createRun({ runId: `${name}-duration-run`, guestId: guest.guestId,
          campaignId: `${name}-duration`, candidateAllowance: "1", stopCondition: { kind: "duration", durationMs: 50 } });
        const deadline = Date.parse(run.createdAt) + 50;
        assert.equal(Date.parse(run.expiresAt!), deadline);
        fixture.advanceClock(49);
        assert.equal((await fixture.port.getRun(run.runId))?.state, "created");
        fixture.advanceClock(1);
        assert.equal((await fixture.port.getRun(run.runId))?.state, "expired");
      } finally { await fixture.close(); }
    });

    it("rejects invalid allowances and deadlines at the creation boundary", async () => {
      const fixture = await factory();
      try {
        const guest = await fixture.port.createGuestSession("b".repeat(64), `${name}-invalid-guest`);
        await fixture.ensureCampaign({ campaignId: `${name}-invalid`, length: 2, evaluator: { semanticsRevision: "v1", buildId: "test" } });
        const base = { guestId: guest.guestId, campaignId: `${name}-invalid` };
        const reference = await fixture.port.createRun({ ...base, runId: `${name}-reference`, candidateAllowance: "1" });
        await assert.rejects(async () => await fixture.port.createRun({ ...base, runId: `${name}-zero`, candidateAllowance: "0" }), /positive/);
        await assert.rejects(async () => await fixture.port.createRun({ ...base, runId: `${name}-too-large`, candidateAllowance: "257" }), /maximum|allowed|exceed/i);
        await assert.rejects(async () => await fixture.port.createRun({ ...base, runId: `${name}-deadline`, candidateAllowance: "1",
          stopCondition: { kind: "deadline", deadlineAt: reference.createdAt } }), /deadline/i);
      } finally { await fixture.close(); }
    });
  });
}
