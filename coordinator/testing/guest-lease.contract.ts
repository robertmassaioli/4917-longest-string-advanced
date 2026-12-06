import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
  describe(`${name} GuestLeasePort contract`, () => {
    it("pins cookie-derived owner, canonical request identity, and exact retry assignment", async () => withFixture(factory, async fixture => {
      await fixture.createRun("lease-contract-run", "lease-contract-owner", 2, "16");
      const request = { runId: "lease-contract-run", requestId: "stable", requestedCandidates: "7", leaseDurationMs: 1000 };
      await assert.rejects(() => fixture.port.leaseOutcome(request, "foreign-owner"), /another guest|owner/i);
      const issued = await fixture.port.leaseOutcome(request, "lease-contract-owner");
      const retry = await fixture.port.leaseOutcome(request, "lease-contract-owner");
      assert.equal(issued.status, "leased");
      assert.deepEqual(retry, issued);
      if (issued.status !== "leased") return;
      assert.deepEqual(issued.assignment.interval, { startId: "0", endId: "7" });
    }));

    it("issues disjoint half-open intervals and clips length-16 space at 2^64", async () => withFixture(factory, async fixture => {
      await fixture.createRun("lease-contract-wide", "wide-owner", 16, "18446744073709551616");
      const first = await fixture.port.leaseOutcome({ runId: "lease-contract-wide", requestId: "first", requestedCandidates: "18446744073709551615", leaseDurationMs: 1000 }, "wide-owner");
      const last = await fixture.port.leaseOutcome({ runId: "lease-contract-wide", requestId: "last", requestedCandidates: "1", leaseDurationMs: 1000 }, "wide-owner");
      assert.equal(first.status, "leased"); assert.equal(last.status, "leased");
      if (first.status !== "leased" || last.status !== "leased") return;
      assert.deepEqual(first.assignment.interval, { startId: "0", endId: "18446744073709551615" });
      assert.deepEqual(last.assignment.interval, { startId: "18446744073709551615", endId: "18446744073709551616" });
    }));
  });
}
