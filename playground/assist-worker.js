/** The language server that editors use, in a worker for the playground's editor. */
import { IndyLanguageServer } from "../src/lsp/server.js";

const server = new IndyLanguageServer((message) => self.postMessage(message));
self.onmessage = ({ data }) => server.handle(data);
self.postMessage({ ready: true });
