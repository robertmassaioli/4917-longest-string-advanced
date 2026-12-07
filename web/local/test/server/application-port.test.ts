import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerApplicationPortContract } from "../../../../coordinator/testing/application-port.contract.ts";
import { registerGuestRunContract } from "../../../../coordinator/testing/guest-run.contract.ts";
import { registerGuestLeaseContract } from "../../../../coordinator/testing/guest-lease.contract.ts";
import { registerReceiptStoreContract } from "../../../../coordinator/testing/receipt-store.contract.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";

registerApplicationPortContract("SQLite local adapter", async () => {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-port-contract-"));
  const now = { value: 1_800_000_000_000 };
  let sequence = 0;
  const service = new LocalDomainService(join(directory, "campaign.sqlite"), {
    clock: () => now.value,
    idFactory: () => `contract-generated-${++sequence}`,
  });
  return {
    port: service,
    ensureCampaign: campaign => service.ensureCampaign(campaign),
    advanceClock: milliseconds => { now.value += milliseconds; },
    close: async () => {
      try { service.close(); } finally { await rm(directory, { recursive: true, force: true }); }
    },
  };
});

registerGuestRunContract("SQLite local adapter", async () => {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-guest-run-contract-"));
  const now = { value: 1_800_000_000_000 };
  let sequence = 0;
  const service = new LocalDomainService(join(directory, "campaign.sqlite"), {
    clock: () => now.value,
    idFactory: () => `guest-run-contract-generated-${++sequence}`,
  });
  return {
    port: service,
    ensureCampaign: campaign => service.ensureCampaign(campaign),
    advanceClock: milliseconds => { now.value += milliseconds; },
    close: async () => { try { service.close(); } finally { await rm(directory, { recursive: true, force: true }); } },
  };
});

registerGuestLeaseContract("SQLite local adapter", async () => {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-guest-lease-contract-"));
  const now = { value: 1_800_000_000_000 };
  let sequence = 0;
  const service = new LocalDomainService(join(directory, "campaign.sqlite"), {
    clock: () => now.value,
    idFactory: () => `guest-lease-contract-generated-${++sequence}`,
  });
  return {
    port: { leaseOutcome: async (input, ownerId) => {
      const run = service.getRun(input.runId);
      if (!run || run.guestId !== ownerId) throw new RangeError("run belongs to another guest or does not exist");
      return service.leaseOutcome(input);
    } },
    createRun: async (runId, ownerId, length, allowance) => {
      await service.ensureCampaign({ campaignId: `campaign-${runId}`, length, evaluator: { semanticsRevision: "lease-contract", buildId: "lease-contract" } });
      await service.createGuestSession("a".repeat(64), ownerId);
      await service.createRun({ runId, guestId: ownerId, campaignId: `campaign-${runId}`, candidateAllowance: allowance });
    },
    advanceClock: milliseconds => { now.value += milliseconds; },
    close: async () => { try { service.close(); } finally { await rm(directory, { recursive: true, force: true }); } },
  };
});

registerReceiptStoreContract("SQLite local adapter", async () => {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-receipt-store-contract-"));
  let sequence = 0;
  const service = new LocalDomainService(join(directory, "campaign.sqlite"), {
    clock: () => 1_800_000_000_000,
    idFactory: () => `receipt-contract-generated-${++sequence}`,
  });
  return {
    receipts: service,
    application: service,
    ensureCampaign: campaign => service.ensureCampaign(campaign),
    close: async () => {
      try { service.close(); } finally { await rm(directory, { recursive: true, force: true }); }
    },
  };
});
