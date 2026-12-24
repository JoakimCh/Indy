/** Playground examples (`../examples/lab/<id>.*`). */
export const EXAMPLE_GROUPS = ["Showcase", "Start", "Flow", "Data", "Memory", "Numbers", "Web"];

export const EXAMPLES = [
  { id: "tour", title: "tour", group: "Showcase", blurb: "a first look at the language" },
  { id: "web_tracer", title: "path tracer", group: "Showcase", blurb: "glass, metal and soft light; drag to look around", web: true },
  { id: "web_fluid", title: "fluid", group: "Showcase", blurb: "stir ink with the pointer", web: true },
  { id: "web_maze", title: "maze", group: "Showcase", blurb: "walk a 3D maze and find the gems", web: true },
  { id: "web_blocks", title: "blocks", group: "Showcase", blurb: "a game of falling blocks, with tests", web: true },
  { id: "web_swarm", title: "swarm", group: "Showcase", blurb: "particle life: Indy SIMD and threads vs JS vs WebGL2", web: true },
  { id: "web_mandelbrot", title: "mandelbrot", group: "Showcase", blurb: "zoom in a trillion times", web: true },
  { id: "web_spectrum", title: "spectrum", group: "Showcase", blurb: "FFT waterfall, tone or mic", web: true },
  { id: "lisp", title: "lisp", group: "Showcase", blurb: "an interpreter: enums, match, closures" },
  { id: "json", title: "json", group: "Showcase", blurb: "a parser that says where the mistake is" },
  { id: "sudoku", title: "sudoku", group: "Showcase", blurb: "solved by trying the tightest cell first" },
  { id: "hello", title: "hello", group: "Start", blurb: "strings, arithmetic, if/else" },
  { id: "strings", title: "strings", group: "Start", blurb: "concat, greet, interpolation" },
  { id: "points", title: "points", group: "Start", blurb: "structs, arrays, for" },
  { id: "stdlib_demo", title: "stdlib", group: "Start", blurb: "math builtins, and sin from JavaScript" },
  { id: "testing", title: "testing", group: "Start", blurb: "test blocks, assert, assert_eq" },
  { id: "conditionals", title: "conditionals", group: "Flow", blurb: "elif, for-in, and/not" },
  { id: "control_flow", title: "control flow", group: "Flow", blurb: "break, continue, const" },
  { id: "match_demo", title: "match", group: "Flow", blurb: "match arms, ranges, and for i, x in xs" },
  { id: "fizzbuzz", title: "fizzbuzz", group: "Flow", blurb: "classic nested ifs" },
  { id: "enums", title: "enums", group: "Flow", blurb: "variants with values, match, a generic tree" },
  { id: "results", title: "results", group: "Flow", blurb: "Option, Result, and ?" },
  { id: "panics", title: "panics", group: "Flow", blurb: "catch_panic turns a panic into an Err" },
  { id: "lambdas", title: "lambdas", group: "Flow", blurb: "functions as values, closures" },
  { id: "labels", title: "labeled loops", group: "Flow", blurb: "break outer, continue outer, if let ... then" },
  { id: "arrays", title: "arrays", group: "Data", blurb: "sum, max, reverse" },
  { id: "lists", title: "lists", group: "Data", blurb: "List: push, sort, map, filter, find" },
  { id: "maps", title: "maps", group: "Data", blurb: "Map: count words, for k, v in m" },
  { id: "tuples", title: "tuples", group: "Data", blurb: "let (q, r), zip, enumerate, Point(..p, x: 10)" },
  { id: "interfaces", title: "interfaces", group: "Data", blurb: "generics, T: Shape, keys of your own" },
  { id: "structs", title: "structs", group: "Data", blurb: "nested Vec2 and Rect" },
  { id: "matrix", title: "matrix", group: "Data", blurb: "3×3 multiply" },
  { id: "nullable", title: "nullable", group: "Data", blurb: "T?, null, if let, ??" },
  { id: "aliases", title: "aliases", group: "Data", blurb: "type aliases and const" },
  { id: "arena", title: "arena", group: "Memory", blurb: "arena allocation and aligned buffers" },
  { id: "arena_particles", title: "arena particles", group: "Memory", blurb: "particle updates in checked f32 slices" },
  { id: "arena_particles_packed", title: "packed particles", group: "Memory", blurb: "interleaved particle records in one f32 slice" },
  { id: "arena_particles_simd", title: "SIMD particles", group: "Memory", blurb: "four particle updates per vector" },
  { id: "simd_bytes", title: "SIMD bytes", group: "Memory", blurb: "count a letter 16 bytes at a time" },
  { id: "memories", title: "memories", group: "Memory", blurb: "a named second memory for scratch work" },
  { id: "fibonacci", title: "fibonacci", group: "Numbers", blurb: "recursion" },
  { id: "primes", title: "primes", group: "Numbers", blurb: "trial division" },
  { id: "sieve", title: "sieve", group: "Numbers", blurb: "Eratosthenes" },
  { id: "collatz", title: "collatz", group: "Numbers", blurb: "3n+1 steps" },
  { id: "gcd", title: "gcd", group: "Numbers", blurb: "Euclid" },
  { id: "pythagoras", title: "pythagoras", group: "Numbers", blurb: "integer triples" },
  { id: "floats", title: "floats", group: "Numbers", blurb: "lerp and f64" },
  { id: "web_greet", title: "greet", group: "Web", blurb: "a page compiles and loads Indy", web: true },
  { id: "web_counter", title: "counter", group: "Web", blurb: "buttons call an export", web: true },
  { id: "web_bounce", title: "bounce", group: "Web", blurb: "canvas, Indy answers the physics", web: true },
  { id: "web_frame", title: "frame", group: "Web", blurb: "globals, a byte buffer, one blit", web: true },
  { id: "web_particles", title: "particles", group: "Web", blurb: "views, memory_fill, blit", web: true },
  { id: "web_plasma", title: "plasma", group: "Web", blurb: "a sine field in view_u8", web: true },
  { id: "web_life", title: "life", group: "Web", blurb: "Conway, click a cell", web: true },
  { id: "extern_demo", title: "extern", group: "Web", blurb: "extern fn supplied by the page", web: true },
  { id: "web_fetch", title: "fetch", group: "Web", blurb: "extern async fn: Indy waits for fetch", web: true },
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
