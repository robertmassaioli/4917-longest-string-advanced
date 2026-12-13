import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const workerUrl = new URL("./prefix-replay-pool-worker.mjs", import.meta.url);

function validateJob(job) {
  if (!Number.isInteger(job.prefixId) || job.prefixId < 0 || job.prefixId >= 2 ** 28)
    throw new RangeError("prefixId must be a 28-bit integer");
  if (!Number.isInteger(job.freeSuffixNibbles) || job.freeSuffixNibbles < 0 || job.freeSuffixNibbles > 9)
    throw new RangeError("freeSuffixNibbles must be from 0 through 9");
  const start = BigInt(job.suffixStart);
  const size = 1n << BigInt(4 * job.freeSuffixNibbles);
  const domain = 1n << 36n;
  if (start < 0n || start % size !== 0n || start + size > domain)
    throw new RangeError("suffix block must be aligned and inside the 36-bit prefix range");
  return { ...job, suffixStart: start.toString() };
}

function createWorker() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(workerUrl), { workerData: { startedAt: Date.now() } });
    const onError = error => { worker.terminate(); reject(error); };
    worker.once("error", onError);
    worker.once("message", message => {
      if (message.type !== "ready") return onError(new Error("worker initialized without ready message"));
      worker.off("error", onError);
      resolve(worker);
    });
  });
}

/** Persistent Node worker_threads pool; each worker initializes one WASM instance. */
export async function createPrefixReplayPool(size) {
  if (!Number.isInteger(size) || size < 1 || size > 128)
    throw new RangeError("pool size must be an integer from 1 through 128");
  const startupStarted = process.hrtime.bigint();
  const workers = await Promise.all(Array.from({ length: size }, createWorker));
  const startupMs = Number(process.hrtime.bigint() - startupStarted) / 1e6;
  let nextId = 1;
  let closed = false;

  async function run(jobs) {
    if (closed) throw new Error("pool is closed");
    const normalizedJobs = jobs.map(validateJob);
    const results = new Array(normalizedJobs.length);
    let nextIndex = 0;
    await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
      const onMessage = message => {
        if (message.id !== currentId) return;
        worker.off("message", onMessage);
        worker.off("error", onError);
        if (message.error) { reject(new Error(message.error)); return; }
        results[currentIndex] = message.result;
        dispatch();
      };
      const onError = error => {
        worker.off("message", onMessage);
        reject(error);
      };
      let currentId;
      let currentIndex;
      const dispatch = () => {
        if (nextIndex >= normalizedJobs.length) { resolve(); return; }
        currentIndex = nextIndex++;
        currentId = nextId++;
        worker.on("message", onMessage);
        worker.once("error", onError);
        worker.postMessage({ id: currentId, job: normalizedJobs[currentIndex] });
      };
      dispatch();
    })));
    return results;
  }

  async function close() {
    if (closed) return;
    closed = true;
    await Promise.all(workers.map(worker => worker.terminate()));
  }

  return { size, startupMs, run, close };
}

/** Exact BigInt reduction across disjoint worker jobs, retaining every tied ID. */
export function mergePrefixReplayResults(results) {
  const merged = Array.from({ length: 16 }, (_, index) => ({
    length: index + 1, halted: 0n, cycled: 0n, pruned: 0n, errors: 0n,
    bestScore: 0n, winnerCount: 0n, firstWinner: 0n, totalIds: 0n,
  }));
  const winnersByLength = {};
  for (const result of results) {
    for (const source of result.buckets) {
      const target = merged[source.length - 1];
      target.halted += BigInt(source.halted);
      target.cycled += BigInt(source.cycled);
      target.pruned += BigInt(source.pruned);
      target.errors += BigInt(source.errors);
      target.totalIds += BigInt(source.totalIds);
      const sourceCount = BigInt(source.winnerCount);
      const sourceScore = BigInt(source.bestScore);
      if (sourceScore > target.bestScore) {
        target.bestScore = sourceScore;
        delete winnersByLength[String(source.length)];
      }
      if (sourceCount && sourceScore === target.bestScore) {
        const dest = winnersByLength[String(source.length)] ??= { bestScore: source.bestScore, winners: [] };
        dest.winners.push(...(result.winnersByLength[String(source.length)]?.winners ?? []));
      }
    }
  }
  for (const bucket of merged) {
    const ids = winnersByLength[String(bucket.length)]?.winners;
    if (ids?.length) {
      ids.sort((a, b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
      bucket.firstWinner = BigInt(ids[0]);
      bucket.winnerCount = BigInt(ids.length);
    }
  }
  return {
    buckets: merged.map(bucket => Object.fromEntries(Object.entries(bucket).map(([key, value]) =>
      [key, typeof value === "bigint" ? value.toString() : value]))),
    winnersByLength,
  };
}
