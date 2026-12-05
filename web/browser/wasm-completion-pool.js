export const COMPLETION_WORKER_COUNT = 4;
export const COMPLETION_BATCH_SIZE = 16_384;
export const COMPLETION_MAX_OUTSTANDING = 8;

function mergeWinnerSummary(totals, lo, hi, winners, firstWinner) {
  if (!winners) return;
  const score = (BigInt(hi) << 32n) | BigInt(lo);
  if (score > totals.best) {
    totals.best = score;
    totals.winners = winners;
    totals.firstWinner = firstWinner;
  } else if (score === totals.best) {
    totals.winners += winners;
    if (totals.firstWinner === null || firstWinner < totals.firstWinner)
      totals.firstWinner = firstWinner;
  }
}

export function mergeWasmCompletion(totals, values, countVisited = true) {
  if (countVisited) totals.processed += values[0];
  totals.staticallyPruned += values[1];
  totals.halted += values[2];
  totals.cycled += values[3];
  totals.errors += values[4];
  mergeWinnerSummary(totals, values[5], values[6], values[7], values[8]);
}

export class WasmCompletionPool {
  constructor({ workerCount = COMPLETION_WORKER_COUNT,
    maxOutstanding = COMPLETION_MAX_OUTSTANDING } = {}) {
    if (!Number.isInteger(workerCount) || workerCount < 1)
      throw new RangeError("completion worker count must be positive");
    if (!Number.isInteger(maxOutstanding) || maxOutstanding < workerCount)
      throw new RangeError("completion outstanding limit must be at least the worker count");
    this.maxOutstanding = maxOutstanding;
    this.outstanding = 0;
    this.nextJobId = 1;
    this.queue = [];
    this.closed = false;
    this.workers = Array.from({ length: workerCount }, () => {
      const worker = new Worker(new URL("./wasm-completion-worker.js", import.meta.url), { type: "module" });
      const slot = { worker, task: null };
      worker.onmessage = ({ data }) => this.#complete(slot, data);
      worker.onerror = (event) => this.#fail(event.error || new Error(event.message));
      return slot;
    });
  }

  submit(length, ids) {
    if (this.closed) return Promise.reject(new Error("completion worker pool is closed"));
    if (this.outstanding >= this.maxOutstanding)
      return Promise.reject(new Error("completion worker pool is at its bounded capacity"));
    if (length !== 7 && length !== 8) return Promise.reject(new RangeError("completion length must be 7 or 8"));
    if (!(ids instanceof Uint32Array) || ids.length === 0 || ids.length > COMPLETION_BATCH_SIZE)
      return Promise.reject(new RangeError(`completion batch must contain 1 through ${COMPLETION_BATCH_SIZE} unsigned candidate IDs`));
    const jobId = this.nextJobId++;
    return new Promise((resolve, reject) => {
      this.outstanding++;
      this.queue.push({ jobId, length, ids, resolve, reject });
      this.#dispatch();
    });
  }

  #dispatch() {
    if (this.closed) return;
    for (const slot of this.workers) {
      if (slot.task || !this.queue.length) continue;
      const task = this.queue.shift();
      slot.task = task;
      try {
        slot.worker.postMessage({ type: "complete-ids", jobId: task.jobId,
          length: task.length, ids: task.ids }, [task.ids.buffer]);
      } catch (error) {
        slot.task = null;
        task.reject(error);
        this.outstanding--;
      }
    }
  }

  #complete(slot, data) {
    const task = slot.task;
    if (!task || data.jobId !== task.jobId) {
      this.#fail(new Error("completion worker returned an unexpected job ID"));
      return;
    }
    slot.task = null;
    this.outstanding--;
    if (data.error) task.reject(new Error(data.error));
    else task.resolve({ values: data.values, elapsedMs: data.elapsedMs });
    this.#dispatch();
  }

  #fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const slot of this.workers) {
      slot.worker.terminate();
      if (slot.task) {
        slot.task.reject(error);
        slot.task = null;
      }
    }
    for (const task of this.queue.splice(0)) task.reject(error);
    this.outstanding = 0;
  }

  close(reason = new Error("completion worker pool closed before finishing")) {
    if (this.closed) return;
    this.closed = true;
    for (const slot of this.workers) {
      slot.worker.terminate();
      if (slot.task) {
        slot.task.reject(reason);
        slot.task = null;
      }
    }
    for (const task of this.queue.splice(0)) task.reject(reason);
    this.outstanding = 0;
  }
}
