/**
 * The Indy compiler in a browser. The website is served with it built
 * (scripts/build_site.mjs). A plain checkout is not: there the page builds
 * it from selfhost/, which takes a few seconds the first time, and the
 * browser keeps it until a source changes.
 */
import { loadCompiler } from "./compiler.js";
import { buildCompiler } from "./stages.js";

const root = new URL("../../", import.meta.url).href;

export async function loadBrowserCompiler() {
  const served = await fetch(`${root}src/compiler/indy-compiler.wasm`);
  return loadCompiler(served.ok ? new Uint8Array(await served.arrayBuffer()) : await builtHere());
}

async function builtHere() {
  const main = `${root}selfhost/compile_main.indy`;
  const sources = await sourcesFrom(main);
  // What it is built from besides: the library, which it takes in, and the
  // seed, which seed.json holds a hash of.
  const own = await Promise.all(["src/compiler/std.js", "src/compiler/arena.js", "src/compiler/memories.js", "src/compiler/compiler.js", "bootstrap/seed.json"].map((path) => text(root + path)));
  const key = `${root}indy-compiler-${await digest([...sources.entries(), ...own].flat().join("\0"))}.wasm`;
  const cache = await openCache();
  const kept = await cache?.match(key);
  if (kept) return new Uint8Array(await kept.arrayBuffer());
  const [wasm, library] = await Promise.all([get(`${root}bootstrap/indy.wasm`).then((r) => r.arrayBuffer()), text(`${root}bootstrap/std.indy`)]);
  const bytes = await buildCompiler(main, (path) => sources.get(path), { wasm: new Uint8Array(wasm), library });
  if (cache) {
    for (const old of await cache.keys()) await cache.delete(old);
    await cache.put(key, new Response(bytes));
  }
  return bytes;
}

/** Null where there is none: a page that is not secure, or in a sandbox, where asking throws. */
async function openCache() {
  try {
    return (await globalThis.caches?.open("indy-compiler")) ?? null;
  } catch {
    return null;
  }
}

/** A file and the files it imports, by URL. */
async function sourcesFrom(main) {
  const sources = new Map();
  const load = async (url) => {
    if (sources.has(url)) return;
    sources.set(url, "");
    const source = await text(url);
    sources.set(url, source);
    await Promise.all([...source.matchAll(/^(?:from|import) (\w+)/gm)].map(([, name]) => load(new URL(`${name}.indy`, url).href)));
  };
  await load(main);
  return new Map([...sources].sort(([a], [b]) => (a < b ? -1 : 1)));
}

const text = async (url) => (await get(url)).text();

async function get(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`cannot load ${url} to build the compiler (${response.status})`);
  return response;
}

async function digest(source) {
  if (!globalThis.crypto?.subtle) return "unhashed";
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return Array.from(new Uint8Array(hash).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}
