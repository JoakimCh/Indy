/**
 * A program in a link: #code= and { e, indy, page } as compressed JSON. The
 * part after # stays in the browser, so no server sees the program.
 */
const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
const MOST_CHARS = 2_000_000;

export async function encodeShare(program) {
  const bytes = await through(new TextEncoder().encode(JSON.stringify(program)), new CompressionStream("deflate-raw"));
  return `code=${bytes.toBase64({ alphabet: "base64url", omitPadding: true })}`;
}

/** The program in a link's hash; null when it holds none. Throws when it is damaged. */
export async function decodeShare(hash) {
  const code = /^#?code=(.+)$/.exec(hash)?.[1];
  if (!code) return null;
  try {
    const bytes = await through(Uint8Array.fromBase64(code, { alphabet: "base64url" }), new DecompressionStream("deflate-raw"));
    const program = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof program.indy !== "string" || program.indy.length > MOST_CHARS) throw new Error("no program");
    return { e: String(program.e ?? ""), indy: program.indy, page: typeof program.page === "string" ? program.page : null };
  } catch {
    throw new Error("the program in this link is damaged: was all of it copied?");
  }
}
