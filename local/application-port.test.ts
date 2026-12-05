import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerApplicationPortContract } from "../coordinator/testing/application-port.contract.ts";
import { LocalDomainService } from "./local-service.ts";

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
