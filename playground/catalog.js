/** Playground examples (`../examples/lab/<id>.*`). */
export const EXAMPLES = [
  { id: "hello", title: "hello", blurb: "strings, arithmetic, if/else" },
  { id: "points", title: "points", blurb: "structs, arrays, for, interpolation" },
  { id: "strings", title: "strings", blurb: "concat, greet, interpolation" },
  { id: "countdown", title: "countdown", blurb: "while loops" },
  { id: "conditionals", title: "conditionals", blurb: "elif, for-in, and/not" },
  { id: "control_flow", title: "control_flow", blurb: "break / continue / const" },
  { id: "match_demo", title: "match_demo", blurb: "match + for i, x in xs" },
  { id: "nullable", title: "nullable", blurb: "T?, null, if let, ??" },
  { id: "aliases", title: "aliases", blurb: "type aliases + const" },
  { id: "stdlib_demo", title: "stdlib_demo", blurb: "extern math via indy-stdlib" },
  { id: "fibonacci", title: "fibonacci", blurb: "recursion" },
  { id: "factorial", title: "factorial", blurb: "recursive factorial" },
  { id: "recursion_tree", title: "recursion_tree", blurb: "binary tree node count" },
  { id: "fizzbuzz", title: "fizzbuzz", blurb: "classic nested ifs" },
  { id: "primes", title: "primes", blurb: "trial division" },
  { id: "sieve", title: "sieve", blurb: "Eratosthenes" },
  { id: "collatz", title: "collatz", blurb: "3n+1 steps" },
  { id: "gcd", title: "gcd", blurb: "Euclid algorithm" },
  { id: "arrays", title: "arrays", blurb: "sum, max, reverse" },
  { id: "stats", title: "stats", blurb: "mean over scores" },
  { id: "matrix", title: "matrix", blurb: "3x3 multiply" },
  { id: "structs", title: "structs", blurb: "nested Vec2/Rect" },
  { id: "linked_like", title: "linked_like", blurb: "array-as-list walk" },
  { id: "floats", title: "floats", blurb: "lerp and f64" },
  { id: "temperature", title: "temperature", blurb: "C ↔ F" },
  { id: "pythagoras", title: "pythagoras", blurb: "integer triples" },
  { id: "nested_loops", title: "nested_loops", blurb: "times table" },
  { id: "web_greet", title: "web_greet", blurb: "HTML compiles + loads Indy", web: true },
  { id: "web_counter", title: "web_counter", blurb: "button + Indy add()", web: true },
  { id: "web_fib", title: "web_fib", blurb: "page UI around fib()", web: true },
  { id: "web_bounce", title: "web_bounce", blurb: "canvas · Indy physics", web: true },
  { id: "web_particles", title: "web_particles", blurb: "views · memory_fill · blit", web: true },
  { id: "web_spectrum", title: "web_spectrum", blurb: "mic FFT · views · memory_copy", web: true },
  { id: "extern_demo", title: "extern_demo", blurb: "extern fn → JS host", web: true },
];

/** Default page when an example has no .html — still shows the load pattern. */
export const EMPTY_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Indy page</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 2rem; background: #0f1419; color: #e7ecf3; }
    pre { opacity: 0.85; }
  </style>
</head>
<body>
  <h1>Indy page</h1>
  <p>This HTML compiles the sibling <code>.indy</code> (or the lab Indy panel) and runs it.</p>
  <pre id="out"></pre>
  <script type="module">
    import { compile, instantiateIndy, runMain } from "../../src/indy.js";

    const source =
      globalThis.__INDY_SOURCE__ ??
      (await fetch(new URL("./hello.indy", import.meta.url)).then((r) => r.text()));

    const { bytes, neededEnv } = compile(source);
    const out = document.getElementById("out");
    const instance = await instantiateIndy(
      bytes,
      (line) => { out.textContent += line + "\\n"; },
      neededEnv
    );
    if (typeof instance.exports.main === "function") runMain(instance);
  </script>
</body>
</html>
`;
