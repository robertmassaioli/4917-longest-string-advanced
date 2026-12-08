import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CANDIDATE_RANGE_SIZE } from "../../shared/domain.ts";
import type { GuestLeasePort } from "../core/guest-lease-port.ts";

export interface GuestLeaseContractFixture {
  port: GuestLeasePort;
  createRun(runId: string, ownerId: string, length: number, allowance: string): Promise<void>;
  advanceClock(milliseconds: number): void;
  close(): void | Promise<void>;
}
export type GuestLeaseContractFactory = () => GuestLeaseContractFixture | Promise<GuestLeaseContractFixture>;

async function withFixture(factory: GuestLeaseContractFactory, action: (fixture: GuestLeaseContractFixture) => Promise<void>) {
  const fixture = await factory();
  try { await action(fixture); } finally { await fixture.close(); }
}

/** Shared behavior tests for adapters that issue initial guest-owned leases. */
export function registerGuestLeaseContract(name: string, factory: GuestLeaseContractFactory): void {
  const rangeSize = CANDIDATE_RANGE_SIZE.toString();
  const twoRanges = (CANDIDATE_RANGE_SIZE * 2n).toString();
  describe(`${name} GuestLeasePort contract`, () => {
    it("pins cookie-derived owner, canonical request identity, and exact retry assignment", async () => withFixture(factory, async fixture => {
      await fixture.createRun("lease-contract-run", "lease-contract-owner", 16, rangeSize);
      const request = { runId: "lease-contract-run", requestId: "stable", requestedCandidates: rangeSize, leaseDurationMs: 1000 };
      await assert.rejects(() => fixture.port.leaseOutcome(request, "foreign-owner"), /another guest|owner/i);
      const issued = await fixture.port.leaseOutcome(request, "lease-contract-owner");
      const retry = await fixture.port.leaseOutcome(request, "lease-contract-owner");
      assert.equal(issued.status, "leased");
      assert.deepEqual(retry, issued);
      if (issued.status !== "leased") return;
      assert.equal(BigInt(issued.assignment.interval.endId) - BigInt(issued.assignment.interval.startId), CANDIDATE_RANGE_SIZE);
    }));

    it("issues disjoint complete half-open candidate ranges", async () => withFixture(factory, async fixture => {
      await fixture.createRun("lease-contract-wide", "wide-owner", 16, twoRanges);
      const request = { runId: "lease-contract-wide", requestId: "first", requestedCandidates: rangeSize, leaseDurationMs: 1000 };
      const first = await fixture.port.leaseOutcome(request, "wide-owner");
      const next = await fixture.port.leaseOutcome({ ...request, requestId: "next" }, "wide-owner");
      assert.equal(first.status, "leased"); assert.equal(next.status, "leased");
      if (first.status !== "leased" || next.status !== "leased") return;
      assert.equal(BigInt(first.assignment.interval.endId) - BigInt(first.assignment.interval.startId), CANDIDATE_RANGE_SIZE);
      assert.equal(first.assignment.interval.endId, next.assignment.interval.startId);
      assert.equal(BigInt(next.assignment.interval.endId) - BigInt(next.assignment.interval.startId), CANDIDATE_RANGE_SIZE);
    }));
  });
}
