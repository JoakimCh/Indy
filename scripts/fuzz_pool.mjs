/**
 * Seeds checked in parallel, results seen in seed order. A fuzzer gives
 * runSeeds the work for one seed; with more than one job, workers of the
 * same script, started with the same arguments, each do seeds as they come
 * free. The script calls serveSeeds(work) when inWorker is true. Whatever the
 * number of jobs, onResult sees the same results in the same order, so a run
 * prints the same lines.
 */
import { availableParallelism } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

export const inWorker = !isMainThread && workerData?.seedWorker === true;

/**
 * The --jobs value, or one job for each core but one, up to 8. One job
 * already keeps about one and a half cores busy, the rest of the time in
 * V8's background threads compiling Wasm and collecting garbage; on four
 * cores, three jobs run 600 seeds of test_fuzz in 26 s, four in 36 s.
 */
export function jobsFrom(value) {
  if (value === undefined) return Math.max(1, Math.min(8, availableParallelism() - 1));
  const jobs = Number(value);
  if (!Number.isInteger(jobs) || jobs < 1) {
    console.error(`--jobs takes a whole number of at least 1, not '${value}'`);
    process.exit(2);
  }
  return jobs;
}

/**
 * task(seed, slot) for every seed, at most jobs at a time, slot telling
 * which of them. onResult(seed, result) sees them in seed order; when it
 * returns false, no more seeds start and later results are dropped.
 */
export async function ordered(seeds, jobs, task, onResult) {
  const results = new Map();
  let next = 0;
  let deliver = 0;
  let stopped = false;
  const lane = async (slot) => {
    while (!stopped && next < seeds.length) {
      const k = next++;
      results.set(k, await task(seeds[k], slot));
      while (!stopped && results.has(deliver)) {
        const result = results.get(deliver);
        results.delete(deliver);
        if (onResult(seeds[deliver], result) === false) stopped = true;
        deliver++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, seeds.length) }, (_, slot) => lane(slot)));
}

/** work(seed) for every seed, in this thread or in jobs workers of the script at url. */
export async function runSeeds(url, seeds, jobs, work, onResult) {
  if (jobs <= 1) return ordered(seeds, 1, (seed) => work(seed), onResult);
  const workers = Array.from({ length: Math.min(jobs, seeds.length) }, () => new Worker(new URL(url), { workerData: { seedWorker: true }, argv: process.argv.slice(2) }));
  const call = (worker, seed) =>
    new Promise((resolve, reject) => {
      const onMessage = (result) => {
        worker.off("error", onError);
        resolve(result);
      };
      const onError = (error) => {
        worker.off("message", onMessage);
        reject(error);
      };
      worker.once("message", onMessage);
      worker.once("error", onError);
      worker.postMessage(seed);
    });
  try {
    await ordered(seeds, workers.length, (seed, slot) => call(workers[slot], seed), onResult);
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
}

/** In a worker: answer each seed with work(seed). */
export function serveSeeds(work) {
  parentPort.on("message", async (seed) => parentPort.postMessage(await work(seed)));
}
