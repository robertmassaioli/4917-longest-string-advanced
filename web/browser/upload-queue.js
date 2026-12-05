const DATABASE_NAME = "proposal18-browser-uploads-v1";
const STORE_NAME = "complete-units";
const QUEUE_KEY = "pending";
export const MAX_UPLOAD_RECORD_BYTES = 1_048_576;

let openDatabasePromise;

function openDatabase() {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB is unavailable; the complete result was not uploaded"));
  if (openDatabasePromise) return openDatabasePromise;
  openDatabasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: "key" });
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
      typeof payload.contentHash !== "string" || !/^[a-f0-9]{64}$/.test(payload.contentHash) ||
      !payload.assignment || !payload.result) {
    throw new TypeError("Complete upload record is malformed");
  }
  const { assignment, result } = payload;
  if (typeof assignment.runId !== "string" || typeof assignment.jobId !== "string" ||
      typeof assignment.lease?.generation !== "string" || typeof result.runId !== "string" ||
      typeof result.jobId !== "string" || typeof result.leaseGeneration !== "string" ||
      assignment.runId !== result.runId || assignment.jobId !== result.jobId ||
      assignment.lease.generation !== result.leaseGeneration ||
      assignment.interval?.startId !== result.interval?.startId || assignment.interval?.endId !== result.interval?.endId) {
    throw new TypeError("Complete upload record identity does not match its result");
  }
}

/** Persist one immutable whole-unit receipt payload before any network request. */
export async function putPendingUpload(payload) {
  validatePayload(payload);
  const payloadText = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(payloadText).byteLength;
  if (bytes > MAX_UPLOAD_RECORD_BYTES) throw new RangeError(`Upload queue record exceeds ${MAX_UPLOAD_RECORD_BYTES} bytes`);
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readwrite");
  const store = transaction.objectStore(STORE_NAME);
  const existing = await requestResult(store.get(QUEUE_KEY));
  if (existing && (existing.submissionId !== payload.submissionId || existing.payloadText !== payloadText)) {
    await transactionResult(transaction);
    throw new RangeError("Upload queue is full; resolve its saved result before evaluating another unit");
  }
  if (!existing) {
    store.put({ key: QUEUE_KEY, submissionId: payload.submissionId, contentHash: payload.contentHash,
      runId: payload.assignment.runId, payloadText, byteLength: bytes, storedAt: new Date().toISOString() });
  }
  await transactionResult(transaction);
  return { submissionId: payload.submissionId, byteLength: bytes };
}

export async function getPendingUpload() {
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readonly");
  const record = await requestResult(transaction.objectStore(STORE_NAME).get(QUEUE_KEY));
  await transactionResult(transaction);
  if (!record) return null;
  if (typeof record.payloadText !== "string" || new TextEncoder().encode(record.payloadText).byteLength > MAX_UPLOAD_RECORD_BYTES)
    throw new Error("Saved upload queue record is malformed or too large; its evidence remains stored");
  let payload;
  try { payload = JSON.parse(record.payloadText); }
  catch { throw new Error("Saved upload queue record is malformed; its evidence remains stored"); }
  validatePayload(payload);
  return { ...record, payload };
}

export async function deletePendingUpload(submissionId, contentHash) {
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, "readwrite");
  const store = transaction.objectStore(STORE_NAME);
  const record = await requestResult(store.get(QUEUE_KEY));
  if (record && record.submissionId === submissionId && record.contentHash === contentHash) store.delete(QUEUE_KEY);
  await transactionResult(transaction);
}
