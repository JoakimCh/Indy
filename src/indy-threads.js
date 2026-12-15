/**
 * Threads for Indy: run a module's exported functions on Web Workers (or
 * Node worker threads), every one over the same shared memory.
 *
 *   const pool = await startThreads(bytes, { memory: app.exports.memory });
 *   await pool.run("simulate_part", swarmHeader);   // simulate_part(i, header) on worker i
 *   pool.close();
 *
 * The module says `memory 1..N shared`. Each worker has an instance of its
 * own: its own globals, GC objects and arena, and the one memory they share.
 * Pass offsets and lengths through that memory, and use atomics to agree on
 * who does what. In a browser the page must be cross-origin isolated (COOP
 * and COEP headers): see HOST.md.
 */
import { compileOptions, sharedMemoryImports, createSharedMemory } from "./indy-runtime.js";

const workerUrl = new URL("./indy-worker.js", import.meta.url);
const inNode = typeof process !== "undefined" && !!process.versions?.node && typeof window === "undefined";

/** How many threads this machine runs at once. */
export async function hardwareThreads() {
  if (globalThis.navigator?.hardwareConcurrency) return navigator.hardwareConcurrency;
  if (inNode) return (await import("node:os")).availableParallelism();
  return 4;
}

/** A worker and a way to hear from it, the same in a browser and in Node. */
async function spawn() {
  if (inNode) {
    const { Worker } = await import("node:worker_threads");
    const worker = new Worker(workerUrl);
    return {
      post: (message) => worker.postMessage(message),
      listen: (handle) => {
        worker.on("message", handle);
        worker.on("error", (error) => handle({ kind: "failed", message: String(error?.message ?? error) }));
      },
      close: () => worker.terminate(),
    };
  }
  const worker = new Worker(workerUrl, { type: "module" });
  return {
    post: (message) => worker.postMessage(message),
    listen: (handle) => {
      worker.onmessage = (event) => handle(event.data);
      worker.onerror = (event) => handle({ kind: "failed", message: event.message });
    },
    close: () => worker.terminate(),
  };
}

/**
 * Starts `count` workers (by default one per hardware thread) running the
 * module. `memory` is the shared memory the main instance uses, as
 * `exports.memory`, and `memories` its shared named ones, as
 * { scratch: exports.scratch }; any not given is made new for the workers.
 * `env` is the URL of a JavaScript module whose default export holds the
 * module's extern functions, since functions cannot be sent to a worker.
 */
export async function startThreads(source, { memory = null, memories = {}, count = null, env = null } = {}) {
  const module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source, compileOptions);
  const bytes = source instanceof WebAssembly.Module ? null : source;
  memories = { ...memories };
  for (const { name } of bytes ? sharedMemoryImports(bytes) : []) {
    if (name === "memory") memory ??= createSharedMemory(bytes);
    else memories[name.slice("memory.".length)] ??= createSharedMemory(bytes, name);
  }
  count ??= await hardwareThreads();

  const pending = new Map();
  let nextId = 1;
  const workers = await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const worker = await spawn();
      await new Promise((resolve, reject) => {
        worker.listen((message) => {
          if (message.kind === "ready") return resolve();
          const job = pending.get(message.id);
          if (message.id === undefined) return reject(new Error(`worker ${index} did not start: ${message.message}`));
          if (!job) return;
          job.left--;
          if (message.kind === "done") job.results[index] = message.value;
          else job.errors.push(new Error(`worker ${index}: ${message.message}`));
          if (job.left === 0) {
            pending.delete(message.id);
            if (job.errors.length) job.reject(job.errors[0]);
            else job.resolve(job.results);
          }
        });
        worker.post({ kind: "start", module, memory, memories, index, env: env && String(env) });
      });
      return worker;
    })
  );

  return {
    count,
    memory,
    memories,
    /**
     * Calls the export `name` on every worker at once, as name(i, ...args)
     * on worker i, and gives back what each returned, in worker order.
     */
    run(name, ...args) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { left: workers.length, results: new Array(workers.length), errors: [], resolve, reject });
        for (const worker of workers) worker.post({ kind: "run", id, name, args });
      });
    },
    /** Stops every worker. */
    close() {
      for (const worker of workers) worker.close();
    },
  };
}
