/**
 * Runs a compiled program for the playground, in a worker of its own, so
 * that a loop that never ends leaves the page alone and can be stopped.
 * Where there are no workers (the jsdom test) the page runs it itself.
 *
 * The page sends one job: { bytes, neededEnv, sourceMap, tests }, tests being
 * the test blocks to run, or absent to run main. Back come { lines } as the
 * program prints, then one of { done: true, result, ms }, { done: true, passed,
 * failed } and { done: true, error }.
 */
import { instantiateIndy, runMain, describeError, sourceLocation } from "../src/host.js";
import { indyStdlib } from "../src/indy-stdlib.js";

const SEND_EVERY_MS = 50;
// A program that prints without end would fill the page's memory.
const MOST_LINES = 20000;

export async function runProgram({ bytes, neededEnv, sourceMap, tests }, send) {
  let waiting = [];
  let sent = 0;
  let last = -Infinity;
  let timer = null;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    last = performance.now();
    if (waiting.length) send({ lines: waiting });
    waiting = [];
  };
  const print = (line) => {
    if (sent > MOST_LINES) return;
    waiting.push(sent++ < MOST_LINES ? String(line) : `; only the first ${MOST_LINES} lines are shown`);
    // A busy program never gives a timer its turn, so the clock is read here.
    if (sent > MOST_LINES || performance.now() - last >= SEND_EVERY_MS) flush();
    else timer ??= setTimeout(flush, SEND_EVERY_MS);
  };
  const finish = (end) => {
    flush();
    send({ done: true, ...end });
  };
  let ms;
  try {
    const instance = await instantiateIndy(bytes, print, neededEnv, indyStdlib);
    if (!tests) {
      const start = performance.now();
      const result = await runMain(instance);
      ms = performance.now() - start;
      return finish({ result: result === undefined ? undefined : String(result), ms });
    }
    let failed = 0;
    for (const test of tests) {
      try {
        await instance.exports[test.export]();
        print(`ok    ${test.name}`);
      } catch (e) {
        failed++;
        print(`FAIL  ${test.name}: ${describeError(e, sourceMap).replace(/^panic: /, "")}`);
      }
    }
    finish({ passed: tests.length - failed, failed });
  } catch (e) {
    // Its place and words are worked out here: an error loses its stack on the way.
    finish({ error: { message: String(e?.message ?? e), described: describeError(e, sourceMap), where: sourceLocation(e, sourceMap) } });
  }
}

let worker = null;

/** Starts a job, ending the one before; `receive` gets what it sends. */
export function startProgram(job, receive) {
  stopProgram();
  if (typeof Worker !== "function") {
    const mine = {};
    worker = mine;
    runProgram(job, (message) => worker === mine && receive(message));
    return;
  }
  const mine = new Worker(new URL("./run-worker.js", import.meta.url), { type: "module" });
  worker = mine;
  mine.onmessage = ({ data }) => worker === mine && receive(data);
  mine.onerror = (e) => worker === mine && receive({ done: true, error: { message: e.message || "the program could not be started" } });
  mine.postMessage(job);
}

export function stopProgram() {
  worker?.terminate?.();
  worker = null;
}
