/** What the demo pages share: getting the program, and showing the pixels it writes. */
import { compile, instantiateIndy, runMain } from "../../src/indy.js";

/**
 * Compiles and starts examples/lab/<name>.indy, or the program in the
 * playground's editor, and gives its exports. Its main is not run.
 */
export async function load(name, env = {}) {
  const source = globalThis.__INDY_SOURCE__ ?? (await (await fetch(new URL(`./${name}.indy`, import.meta.url))).text());
  const { bytes, neededEnv } = compile(source);
  const instance = await instantiateIndy(bytes, console.log, neededEnv, env);
  return instance.exports;
}

/** Shows width × height RGBA pixels from the program's memory on a canvas. */
export function show(canvas, { memory }, offset, width, height) {
  if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
  const pixels = new Uint8ClampedArray(memory.buffer, offset, width * height * 4);
  canvas.getContext("2d").putImageData(new ImageData(pixels, width, height), 0, 0);
}

/** Calls step(seconds since the last call) on every frame the page is seen. */
export function everyFrame(step) {
  let last = performance.now();
  requestAnimationFrame(function frame(now) {
    // After a while in the background, one normal step.
    step(Math.min((now - last) / 1000, 0.05));
    last = now;
    requestAnimationFrame(frame);
  });
}

/** Where the pointer is on a canvas, from 0 to 1 each way. */
export function pointer(canvas, event) {
  const box = canvas.getBoundingClientRect();
  return { x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height };
}

/** A size for the picture with the page's shape: about `pixels` in all. */
export function sizeFor(pixels) {
  const scale = Math.min(devicePixelRatio, Math.sqrt(pixels / (innerWidth * innerHeight)));
  return [Math.max(16, Math.round(innerWidth * scale)), Math.max(16, Math.round(innerHeight * scale))];
}

export { runMain };
