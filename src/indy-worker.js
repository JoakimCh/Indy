/**
 * One thread of an Indy module: started by startThreads in indy-threads.js.
 * It makes an instance of the module over the shared memory it is given,
 * then calls the exports it is asked to, as name(index, ...args).
 */
import { indyEnv, stringConstantImports, functionValueImports, panicImports, describeError, instantiateModule } from "./indy-runtime.js";

const inNode = typeof self === "undefined";
const port = inNode ? (await import("node:worker_threads")).parentPort : self;
const listen = (handle) => (inNode ? port.on("message", handle) : (self.onmessage = (event) => handle(event.data)));

let exports = null;
let index = 0;

listen(async (message) => {
  if (message.kind === "start") {
    try {
      const extra = message.env ? (await import(message.env)).default : {};
      const fns = functionValueImports();
      const { instance, exports: wrapped } = await instantiateModule(message.module, {
        "": stringConstantImports(),
        env: { ...indyEnv, ...extra },
        "indy:fn": fns.module,
        "indy:panic": panicImports,
        "indy:math": Math,
        "indy:thread": {
          ...(message.memory ? { memory: message.memory } : {}),
          ...Object.fromEntries(Object.entries(message.memories ?? {}).map(([name, m]) => [`memory.${name}`, m])),
        },
      });
      fns.bind(instance, wrapped);
      exports = wrapped;
      index = message.index;
      port.postMessage({ kind: "ready" });
    } catch (error) {
      port.postMessage({ kind: "failed", message: String(error?.message ?? error) });
    }
    return;
  }
  if (message.kind === "run") {
    try {
      const run = exports[message.name];
      if (typeof run !== "function") throw new Error(`the module exports no function ${message.name}`);
      // An export that waits for an extern async fn gives a promise.
      port.postMessage({ kind: "done", id: message.id, value: await run(index, ...message.args) });
    } catch (error) {
      port.postMessage({ kind: "failed", id: message.id, message: describeError(error, null) });
    }
  }
});
