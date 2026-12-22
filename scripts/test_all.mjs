#!/usr/bin/env node
/** Every test suite, with the fuzzers' whole fixed set of seeds: what CI runs. */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("test_quick.mjs", import.meta.url));
const { status } = spawnSync(process.execPath, [runner, "--full", ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(status ?? 1);
