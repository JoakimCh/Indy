# Editors

Indy comes with a language server: `node scripts/indy.mjs lsp`. An editor starts it and talks to it over stdin and stdout, so one server works in VS Code, Neovim, Helix, Zed, Emacs, and any other editor that speaks the Language Server Protocol.

It gives you:

- **Errors as you type**, from the compiler itself, with its exact words. An error in a file you import is shown in that file, with a note at the top of yours.
- **Hover** over a variable or field shows its type, as the compiler worked it out: `xs: List[i32]`. Over a call it shows the function as called, with the types filled in: `fn List[i32].map[string](self, f: fn(i32) -> string) -> List[string]`. A name bound by a pattern, as in `let ((a, b), c) = ...`, `for (k, v) in pairs`, `let Point(x, y) = p`, or `Some(n) =>`, shows its type where it is bound too. A loop label shows the loop it names. Over a struct, enum, interface, or constant it shows the declaration. Each comes with the `#` comment written right above it, including for the methods of `List`, `Map`, `Option`, `Result`, and `string`. The built-in functions and types are known too.
- **Go to definition** for every name in the file: locals and parameters, fields, methods and variants of the type at hand, and names from modules and imported files, those of Indy's own `lib/` included.
- **Completion** of the variables in scope with their types, other names, and keywords, and after a `.` of what the type of the value before it has, whatever that value is (`xs.map(f)[0].`): its fields and methods. After an enum's name come its variants, and after a module's what is `pub` in it.
- **Find references** and **rename**. A local is found in its own scope only, so two loops that each have an `i` are kept apart; a parameter is found in the labeled arguments of its own function too, in any file (`f(size: 3)`). A top-level name is found everywhere in the file that a local of the same name does not hide, and in every file beside it, or open, that imports it (`shapes.area`, or `area` after `from shapes import area`). A rename to a name already taken in that scope is refused, and so is one in a file with a syntax error. A field, method, or variant belongs to a type: it is found where that type declares it, after each dot where the compiler found that type, and as a labeled argument (`Point(x: 1)`). A variant written alone in a pattern, as in `Circle(r) =>`, is the one of the enum matched, and `Shape.Circle` the one of `Shape`. Another type's member of the same name is left alone. A loop label is found with the `break` and `continue` that name it. Names inside `"\{...}"` count too. Library names such as `map` or `game.lerp` cannot be renamed, nor a method the language calls by its name, such as `add` for `+`.
- **Signature help**: while you type a call, the function's parameters, with the one you are at marked, by its label if it has one. A method's `self` is left out, and a struct shows its fields as the parameters it is made from.
- **Inlay hints**: the type the compiler gave each `let` that does not write it, as `let p: Point`. While a function has a mistake in it, the types after the mistake are those found before it was made.
- **An outline** of the file's functions, structs, and enums.
- **Formatting**, the same as `indy fmt`: two spaces per block, one space around binary operators and after commas and colons, none inside brackets or around `.` and `..`, and at most one blank line in a row. A line with a comment, or a statement that goes over several lines, keeps its own spacing and only gets its indent fixed. A file whose first line is `# fmt: off` is left as it is.

The server needs Node.js 26 or newer and an Indy checkout. Nothing has to be installed with npm. In the commands below, replace `/path/to/Indy` with where your checkout is.

Types come from the last time the file compiled far enough to say. While a line is half-written, the server uses what it learned before for the function it is in, and reads the rest of the file as it is.

## VS Code

The extension is in `editors/vscode`. It adds highlighting, indentation after `fn`, `if`, `for`, and other block starts, and `#` comments, and it starts the language server.

```sh
cd /path/to/Indy/editors/vscode
npm install
```

Then link it into VS Code's extensions folder and restart VS Code:

```sh
# macOS and Linux
ln -s /path/to/Indy/editors/vscode ~/.vscode/extensions/indy-language

# Windows (PowerShell)
New-Item -ItemType Junction -Path "$env:USERPROFILE\.vscode\extensions\indy-language" -Target "C:\path\to\Indy\editors\vscode"
```

Open any `.indy` file. Format it with Format Document (Shift+Alt+F).

The extension finds `scripts/indy.mjs` in the checkout it sits in. If you copy the extension somewhere else, set `indy.cliPath` to the full path of `scripts/indy.mjs`. If `node` on your PATH is older than 26, set `indy.nodePath` to a newer one.

## Neovim

Neovim 0.11 or newer:

```lua
vim.filetype.add({ extension = { indy = "indy" } })

vim.lsp.config("indy", {
  cmd = { "node", "/path/to/Indy/scripts/indy.mjs", "lsp" },
  filetypes = { "indy" },
  root_markers = { ".git" },
})
vim.lsp.enable("indy")
```

On Neovim 0.10, start it from an autocommand instead:

```lua
vim.filetype.add({ extension = { indy = "indy" } })
vim.api.nvim_create_autocmd("FileType", {
  pattern = "indy",
  callback = function()
    vim.lsp.start({ name = "indy", cmd = { "node", "/path/to/Indy/scripts/indy.mjs", "lsp" } })
  end,
})
```

`K` shows the hover, `gd` or `<C-]>` goes to a definition, and `vim.lsp.buf.format()` formats.

## Helix

In `~/.config/helix/languages.toml`:

```toml
[language-server.indy]
command = "node"
args = ["/path/to/Indy/scripts/indy.mjs", "lsp"]

[[language]]
name = "indy"
scope = "source.indy"
file-types = ["indy"]
comment-token = "#"
indent = { tab-width = 2, unit = "  " }
language-servers = ["indy"]
```

## Other editors

Any LSP client works. The command is `node /path/to/Indy/scripts/indy.mjs lsp`, the file extension is `.indy`, and the language id is `indy`. The server takes whole-document updates.
