// Starts Indy's language server (node scripts/indy.mjs lsp) for .indy files.
const path = require("node:path");
const vscode = require("vscode");
const { LanguageClient } = require("vscode-languageclient/node");

let client;

function activate(context) {
  const config = vscode.workspace.getConfiguration("indy");
  const cli = config.get("cliPath") || path.join(__dirname, "..", "..", "scripts", "indy.mjs");
  const node = config.get("nodePath") || "node";
  const server = { command: node, args: [cli, "lsp"] };
  client = new LanguageClient(
    "indy",
    "Indy",
    { run: server, debug: server },
    { documentSelector: [{ scheme: "file", language: "indy" }, { scheme: "untitled", language: "indy" }] }
  );
  client.start();
  context.subscriptions.push({ dispose: () => client && client.stop() });
}

function deactivate() {
  return client ? client.stop() : undefined;
}

module.exports = { activate, deactivate };
