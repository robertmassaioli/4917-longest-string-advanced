import { MAX_LISTED_WINNERS } from "./candidate-range.js";

const DATABASE_NAME = "proposal18-browser-uploads-v1";
const STORE_NAME = "complete-units";
const QUEUE_KEY = "pending";
const scopedQueueKey = accountIdentity => accountIdentity ? `${QUEUE_KEY}:${accountIdentity}` : QUEUE_KEY;
export const MAX_PENDING_UPLOADS = 5;
export const MAX_UPLOAD_RECORD_BYTES = 1_048_576;

function canonicalReceiptResult(result) {
  if (!result || typeof result !== "object") return null;
  const winners = result.winnersByLength;
  if (!winners || typeof winners !== "object" || Array.isArray(winners)) return null;
  const outcomes = result.outcomes;
  const evaluator = result.evaluator;
  if (!outcomes || !evaluator) return null;
  return JSON.stringify({
    kind: result.kind,
    jobId: result.jobId,
    campaignId: result.campaignId,
    leaseGeneration: String(result.leaseGeneration),
    evaluator: { semanticsRevision: evaluator.semanticsRevision, buildId: evaluator.buildId },
    outcomes: {
      halted: String(outcomes.halted),
      cycled: String(outcomes.cycled),
      pruned: String(outcomes.pruned),
      errors: String(outcomes.errors),
    },
    winnersByLength: Object.keys(winners)
      .sort((left, right) => Number(left) - Number(right))
      .map((length) => {
        const bucket = winners[length];
        if (!bucket || !Array.isArray(bucket.winners)) return null;
        return [length, String(bucket.bestScore), bucket.winners.map(winner => String(winner.id))
          .sort((left, right) => BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0)
          // The server trims results saved before the limit, which list every tie.
          .slice(0, MAX_LISTED_WINNERS),
          String(bucket.tiedPrograms ?? bucket.winners.length)];
      }),
  });
}

export function receiptMatchesPayload(receipt, payload) {
  const receiptResult = receipt?.result && typeof receipt.result === "object" ? receipt.result : null;
  const envelopeMatches = receipt?.state === "received" && receipt.validation === "pending" &&
    receipt.submissionId === payload?.submissionId &&
    receipt.jobId === payload?.assignment?.jobId &&
    receiptResult?.campaignId === payload.assignment.campaignId &&
    receiptResult.jobId === payload.assignment.jobId &&
    String(receiptResult.leaseGeneration) === String(payload.assignment.lease.generation);
  const resultMatches = canonicalReceiptResult(receiptResult) !== null &&
    canonicalReceiptResult(receiptResult) === canonicalReceiptResult(payload?.result);
  return envelopeMatches && resultMatches;
}

let openDatabasePromise;

function openDatabase() {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB is unavailable; the complete result was not uploaded"));
  if (openDatabasePromise) return openDatabasePromise;
  openDatabasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 3);
    request.onupgradeneeded = event => {
      const db = request.result;
      const store = db.objectStoreNames.contains(STORE_NAME)
        ? request.transaction.objectStore(STORE_NAME) : db.createObjectStore(STORE_NAME, { keyPath: "key" });
      if (event.oldVersion < 3) {
        const legacy = store.get(QUEUE_KEY);
        legacy.onsuccess = () => {
          const record = legacy.result;
          if (record?.payloadText) store.put({ key: QUEUE_KEY, items: [{
            submissionId: record.submissionId, campaignId: record.campaignId, payloadText: record.payloadText,
            byteLength: record.byteLength, storedAt: record.storedAt,
          }] });
        };
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open the upload queue"));
    request.onblocked = () => reject(new Error("Upload queue is blocked by another page"));
  }).catch(error => {
    openDatabasePromise = undefined;
    throw error;
  });
  return openDatabasePromise;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionResult(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

function validatePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      typeof payload.submissionId !== "string" || payload.submissionId.length < 1 || payload.submissionId.length > 200 ||
      !payload.assignment || !payload.result) {
    throw new TypeError("Complete upload record is malformed");
  }
  const { assignment, result } = payload;
  if (typeof assignment.campaignId !== "string" || typeof assignment.jobId !== "string" ||
      typeof assignment.lease?.generation !== "string" || typeof result.campaignId !== "string" ||
      typeof result.jobId !== "string" || typeof result.leaseGeneration !== "string" ||
      assignment.campaignId !== result.campaignId || assignment.jobId !== result.jobId ||
      assignment.lease.generation !== result.leaseGeneration) {
    throw new TypeError("Complete upload record identity does not match its result");
  }
}

/** Persist immutable complete results before any network request. */
export async function putPendingUploads(payloads, accountIdentity) {
  if (!Array.isArray(payloads) || payloads.length < 1 || payloads.length > MAX_PENDING_UPLOADS)
    throw new RangeError(`Upload batch must contain between 1 and ${MAX_PENDING_UPLOADS} results`);
  const newItems = payloads.map(payload => {
    validatePayload(payload);
    const payloadText = JSON.stringify(payload);
    const byteLength = new TextEncoder().encode(payloadText).byteLength;
    if (byteLength > MAX_UPLOAD_RECORD_BYTES) throw new RangeError(`Upload queue record exceeds ${MAX_UPLOAD_RECORD_BYTES} bytes`);
    return { submissionId: payload.submissionId, campaignId: payload.assignment.campaignId, payloadText, byteLength,
      storedAt: new Date().toISOString() };
  });
  if (new Set(newItems.map(item => item.submissionId)).size !== newItems.length)
    throw new RangeError("Upload batch contains duplicate submission IDs");
  if (new Set(newItems.map(item => item.campaignId)).size !== 1)
    throw new RangeError("Upload batch results must belong to the same campaign");
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readwrite");
  const store = transaction.objectStore(STORE_NAME);
  const key = scopedQueueKey(accountIdentity);
  const existing = await requestResult(store.get(key));
  const items = Array.isArray(existing?.items) ? existing.items : [];
  for (const item of newItems) {
    const sameId = items.find(saved => saved.submissionId === item.submissionId);
    if (sameId && sameId.payloadText !== item.payloadText) {
      await transactionResult(transaction);
      throw new RangeError("Submission ID already has different saved evidence");
    }
  }
  const additions = newItems.filter(item => !items.some(saved => saved.submissionId === item.submissionId));
  if (items.length + additions.length > MAX_PENDING_UPLOADS) {
    await transactionResult(transaction);
    throw new RangeError("Upload queue is full; resolve the saved batch before evaluating another unit");
  }
  if (items.some(saved => saved.campaignId !== newItems[0].campaignId)) {
    await transactionResult(transaction);
    throw new RangeError("Saved upload batch belongs to another campaign");
  }
  if (additions.length) store.put({ key, items: [...items, ...additions] });
  await transactionResult(transaction);
  return newItems.map(({ submissionId, byteLength }) => ({ submissionId, byteLength }));
}

export async function putPendingUpload(payload, accountIdentity) {
  return (await putPendingUploads([payload], accountIdentity))[0];
}

export async function getPendingUploads(accountIdentity) {
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readonly");
  const record = await requestResult(transaction.objectStore(STORE_NAME).get(scopedQueueKey(accountIdentity)));
  await transactionResult(transaction);
  if (!record) return null;
  const items = Array.isArray(record.items) ? record.items : (record.payloadText ? [record] : []);
  return items.map(item => {
    if (typeof item.payloadText !== "string" || new TextEncoder().encode(item.payloadText).byteLength > MAX_UPLOAD_RECORD_BYTES)
      throw new Error("Saved upload queue record is malformed or too large; its evidence remains stored");
    let payload;
    try { payload = JSON.parse(item.payloadText); }
    catch { throw new Error("Saved upload queue record is malformed; its evidence remains stored"); }
    validatePayload(payload);
    return { ...item, payload };
  });
}

export async function getPendingUpload(accountIdentity) {
  return (await getPendingUploads(accountIdentity))?.[0] ?? null;
}

export async function deletePendingUploads(submissionIds, accountIdentity) {
  const remove = new Set(submissionIds);
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readwrite");
  const store = transaction.objectStore(STORE_NAME);
  const key = scopedQueueKey(accountIdentity);
  const record = await requestResult(store.get(key));
  if (record) {
    const items = Array.isArray(record.items) ? record.items : (record.payloadText ? [record] : []);
    const remaining = items.filter(item => !remove.has(item.submissionId));
    if (remaining.length === 0) store.delete(key);
    else if (remaining.length !== items.length || !Array.isArray(record.items)) store.put({ key, items: remaining });
  }
  await transactionResult(transaction);
}

export async function deletePendingUpload(submissionId, accountIdentity) {
  return deletePendingUploads([submissionId], accountIdentity);
}
