import type { LeaseOutcome, LeaseRequest } from "./contracts.ts";

/** Minimal guest-authorized port for issuing the initial run lease. */
export interface GuestLeasePort {
  leaseOutcome(input: LeaseRequest, ownerId: string): Promise<LeaseOutcome>;
}
