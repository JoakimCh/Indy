import { readFileSync } from "node:fs";
import { compile, instantiateIndy, runMain } from "../src/indy.js";

const path = process.argv[2] ?? "examples/lab/hello.indy";
const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const { wat, bytes, neededEnv } = compile(source);
console.log("--- WAT ---");
console.log(wat);
console.log("--- bytes ---", bytes.length, "env", neededEnv);
const lines = [];
const instance = await instantiateIndy(bytes, (s) => lines.push(s), neededEnv);
if (typeof instance.exports.main === "function") runMain(instance);
console.log("--- output ---");
console.log(lines.join("\n"));
