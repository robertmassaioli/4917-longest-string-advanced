import assert from "node:assert/strict";
import test from "node:test";
import { createSiteController } from "./site-controller.js";

const jsonResponse = (body, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

test("signed-in account keeps a personal best and its candidate range for each program length", async () => {
  const fetchImpl = async url => {
    if (url === "/api/account/session") return jsonResponse({ authenticated: true, processedRanges: "128", bestByProgramLength: [
      { programLength: 8, outputLength: "103", program: "RRLLRLRR", candidateRange: "prefix 4C90A1E · candidates 1400–17FF" },
      { programLength: 4, outputLength: "18", program: "RLLR", candidateRange: "prefix 8F31B72 · candidates 0000–03FF" },
    ] });
    if (url === "/api/campaigns") return jsonResponse({ items: [] });
    return jsonResponse({ refreshedAtMs: 0, rows: [] });
  };
  const controller = createSiteController({ fetchImpl, WorkerImpl: class {} });
  await controller.initialize();
  assert.deepEqual(controller.getSnapshot().account, {
    state: "signed-in",
    processedRanges: "128",
    bestByProgramLength: [
      { programLength: 4, outputLength: "18", program: "RLLR", candidateRange: "prefix 8F31B72 · candidates 0000–03FF" },
      { programLength: 8, outputLength: "103", program: "RRLLRLRR", candidateRange: "prefix 4C90A1E · candidates 1400–17FF" },
    ],
  });
});

test("invalid or duplicate per-length records are not shown as trusted account stats", async () => {
  const fetchImpl = async url => {
    if (url === "/api/account/session") return jsonResponse({ authenticated: true, processedRanges: "128", bestByProgramLength: [
      { programLength: 4, outputLength: "18", program: "RLLR", candidateRange: "range-1" },
      { programLength: 4, outputLength: "20", program: "RRLR", candidateRange: "range-2" },
    ] });
    if (url === "/api/campaigns") return jsonResponse({ items: [] });
    return jsonResponse({ refreshedAtMs: 0, rows: [] });
  };
  const controller = createSiteController({ fetchImpl, WorkerImpl: class {} });
  await controller.initialize();
  assert.deepEqual(controller.getSnapshot().account, { state: "signed-in", processedRanges: "128" });
});
